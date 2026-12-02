/** Model metadata, response chunks, and owned-turn cancellation. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { GenerateOptions, ReasoningEffortId, StreamChunk } from '@deepseek-ai/dsh-llm'
import { CodexAcpAdapter } from '../src/adapter.ts'
import { CodexAcpClient } from '../src/client.ts'

const route = 'codex-acp'
const request: GenerateOptions = {
  provider: route,
  model: 'fixture-model',
  reasoningEffort: brandString<ReasoningEffortId>('high'),
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize the report.' }] }],
}

function adapter(enableToolShim = true): CodexAcpAdapter {
  const client = new CodexAcpClient(
    async () => { throw new Error('the ACP mock must intercept this launch') },
    () => { throw new Error('the adapter tests must not spawn a process') },
    { requestTimeoutMs: 1000, turnTimeoutMs: 1000, disposeGraceMs: 1000 },
  )
  return new CodexAcpAdapter(client, {
    displayName: 'Codex (ACP)',
    enableToolShim,
    workspaceDir: process.cwd(),
    contextWindow: 128_000,
    maxTokens: 16_384,
  })
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

afterEach(() => { vi.restoreAllMocks() })

describe('Codex ACP model adapter', () => {
  it('returns the catalog, uses negotiated model metadata, and rejects absent ids', async () => {
    const list = vi.spyOn(CodexAcpClient.prototype, 'listModels').mockResolvedValue([
      {
        modelId: request.model, name: 'Fixture model', contextWindow: 200_000,
        efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
        defaultEffort: 'high',
      },
      { modelId: 'default-context', name: 'Default context', efforts: [] },
    ])
    const runtime = adapter()
    expect(await runtime.listModels(route)).toEqual([
      { provider: route, id: request.model, name: 'Fixture model', inputModalities: ['text'] },
      { provider: route, id: 'default-context', name: 'Default context', inputModalities: ['text'] },
    ])
    expect(await runtime.resolveModel(route, request.model)).toEqual({
      provider: route, id: request.model, name: 'Fixture model',
      inputModalities: ['text'], context: { contextWindow: 200_000 }, defaultMaxTokens: 16_384,
      reasoning: {
        efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
        defaultEffort: 'high',
      },
    })
    expect(await runtime.resolveModel(route, 'default-context')).toEqual({
      provider: route, id: 'default-context', name: 'Default context',
      inputModalities: ['text'], context: { contextWindow: 128_000 }, defaultMaxTokens: 16_384,
    })
    expect(list).toHaveBeenCalledExactlyOnceWith(process.cwd())
    await expect(runtime.resolveModel(route, 'absent')).rejects.toMatchObject({ code: 'UNKNOWN' })
  })

  it('forwards reasoning effort and emits reasoning, text and a chunk-split tool call in order', async () => {
    const callArguments = '{"name":"summary"}'
    const prompt = vi.spyOn(CodexAcpClient.prototype, 'prompt').mockImplementation(async ({ onUpdate }) => {
      onUpdate?.({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Find the report.' } })
      onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Looking up <dsh_' } })
      onUpdate?.({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'tool_call>{"name":"read_report","arguments":{"name":"summary"}}</dsh_tool_call>' },
      })
      return { stopReason: 'end_turn' }
    })
    const chunks = await collect(adapter().stream({
      ...request,
      system: 'Be concise.',
      tools: [{ name: 'read_report', description: 'Read one report.', parameters: { type: 'object' } }],
    }))
    expect(prompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      cwd: process.cwd(), model: request.model, reasoningEffort: 'high',
    }))
    const sent = prompt.mock.calls[0]?.[0].prompt
    expect(sent).toContain('Be concise.')
    expect(sent).toContain('[HARNESS TOOL BRIDGE]')
    expect(sent).toContain('read_report')
    expect(sent).toContain('Summarize the report.')
    const call = chunks.find(chunk => chunk.type === 'tool-call-delta')
    expect(call?.id).toBeTruthy()
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'Find the report.' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Find the report.' } },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: 'Looking up ' },
      { type: 'block-end', index: 1, block: { type: 'text', text: 'Looking up ' } },
      { type: 'block-start', index: 2, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 2, id: call?.id, name: 'read_report', argumentsDelta: callArguments },
      { type: 'block-end', index: 2, block: { type: 'tool-call', id: call?.id, name: 'read_report', arguments: callArguments } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ])
  })

  it('passes tool tags through as text when the shim is disabled and maps the model limit', async () => {
    const text = '<dsh_tool_call>{"name":"read_report","arguments":{}}</dsh_tool_call>'
    const prompt = vi.spyOn(CodexAcpClient.prototype, 'prompt').mockImplementation(async ({ onUpdate }) => {
      onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
      return { stopReason: 'max_tokens' }
    })
    const chunks = await collect(adapter(false).stream({
      ...request,
      tools: [{ name: 'read_report', description: 'Read one report.', parameters: {} }],
    }))
    expect(prompt.mock.calls[0]?.[0].prompt).toBe('Summarize the report.')
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text },
      { type: 'block-end', index: 0, block: { type: 'text', text } },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ])
  })

  it('reports a transport failure without exposing the external diagnostic', async () => {
    const privateDiagnostic = 'external runtime echoed its private fixture credential'
    vi.spyOn(CodexAcpClient.prototype, 'prompt').mockRejectedValue(new Error(privateDiagnostic))
    const chunks = await collect(adapter().stream(request))
    expect(chunks).toHaveLength(1)
    expect(chunks[0]).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT' } } })
    expect(JSON.stringify(chunks)).not.toContain(privateDiagnostic)
  })

  it('does not open an ACP turn for an already aborted request', async () => {
    const prompt = vi.spyOn(CodexAcpClient.prototype, 'prompt')
    const chunks = await collect(adapter().stream({ ...request, signal: AbortSignal.abort() }))
    expect(prompt).not.toHaveBeenCalled()
    expect(chunks).toEqual([
      { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Codex request cancelled.' } } },
    ])
  })

  it('propagates caller cancellation while waiting for the first reply', async () => {
    const caller = new AbortController()
    const started = Promise.withResolvers<undefined>()
    const rpcAbort = vi.fn()
    vi.spyOn(CodexAcpClient.prototype, 'prompt').mockImplementation(async ({ signal }) => {
      if (signal === undefined) throw new Error('the turn must carry a cancellation signal')
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => {
          rpcAbort()
          resolve()
        }, { once: true })
        started.resolve(undefined)
      })
      return { stopReason: 'cancelled' }
    })
    const reply = collect(adapter().stream({ ...request, signal: caller.signal }))
    await started.promise
    caller.abort()
    expect(await reply).toMatchObject([{ type: 'finish', reason: { kind: 'aborted' } }])
    expect(rpcAbort).toHaveBeenCalledTimes(1)
  })

  it('aborts the owned turn and awaits cleanup when the stream consumer exits early', async () => {
    const aborted = Promise.withResolvers<undefined>()
    const quiesce = Promise.withResolvers<undefined>()
    vi.spyOn(CodexAcpClient.prototype, 'prompt').mockImplementation(async ({ signal, onUpdate }) => {
      if (signal === undefined) throw new Error('the turn must carry a cancellation signal')
      signal.addEventListener('abort', () => aborted.resolve(undefined), { once: true })
      onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'First chunk.' } })
      await quiesce.promise
      return { stopReason: 'cancelled' }
    })
    const stream = adapter().stream(request)
    const iterator = stream[Symbol.asyncIterator]()
    try {
      expect(await iterator.next()).toMatchObject({
        done: false, value: { type: 'block-start', blockType: 'text' },
      })
      const closed = iterator.return?.()
      await aborted.promise
      expect(await Promise.race([closed, Promise.resolve('open')])).toBe('open')
      quiesce.resolve(undefined)
      await expect(closed).resolves.toMatchObject({ done: true })
    } finally {
      quiesce.resolve(undefined)
      await iterator.return?.()
    }
  })
})
