/** Negotiation and shutdown against a real managed stdio process. */
import { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { CodexAcpClient, type CodexSessionUpdate } from '../src/client.ts'
import { resolveCodexAcpLauncher } from '../src/launcher.ts'

const cliPath = fileURLToPath(new URL('./fixtures/mock-acp.mjs', import.meta.url))

async function withPeer(
  authMode: 'chatgpt' | 'api-key',
  run: (fixture: {
    readonly client: CodexAcpClient
    readonly children: readonly SubprocessHandle[]
    readonly cwd: string
    readonly trace: () => Promise<unknown[]>
  }) => Promise<void>,
  authStatus: 'account' | 'api_key' = 'account',
): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-codex-acp-'))
  const traceFile = join(cwd, 'trace.jsonl')
  const ctx = new Context()
  const children: SubprocessHandle[] = []
  const launcher = resolveCodexAcpLauncher({
    cliPath, authMode, codexHome: cwd,
    ...(authMode === 'api-key' ? { apiKey: 'fixture-openai-key' } : {}),
  })
  const client = new CodexAcpClient(
    () => ({ ...launcher, env: { ...launcher.env, ACP_TEST_TRACE: traceFile, ACP_TEST_AUTH_STATUS: authStatus } }),
    (spec) => {
      const child = ctx.subprocess.spawn(spec)
      children.push(child)
      return child
    },
    { requestTimeoutMs: 5000, turnTimeoutMs: 5000, disposeGraceMs: 2000 },
  )
  try {
    await ctx.plugin(LocalSubprocessRuntime)
    const trace = async (): Promise<unknown[]> => (await readFile(traceFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    await run({ client, children, cwd, trace })
  } finally {
    try {
      await client.dispose()
      await ctx.fiber.dispose()
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  }
}

it('confirms ChatGPT login and lists model-specific reasoning without generating a reply', async () => {
  await withPeer('chatgpt', async ({ client, children, cwd, trace }) => {
    expect(await client.listModels(cwd)).toEqual([
      { modelId: 'model-a', name: 'Model A', contextWindow: 100_000, efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' },
      { modelId: 'model-b', name: 'Model B', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
    ])
    expect(children).toHaveLength(1)
    expect(await children[0]?.waitForExit()).toBe(true)
    const records = await trace()
    expect(records.slice(0, 4)).toMatchObject([
      { method: 'initialize' },
      { method: 'session/new', params: { cwd, mcpServers: [] } },
      { method: 'session/set_mode', params: { modeId: 'read-only' } },
      { method: 'session/set_config_option', params: { configId: 'model', value: 'model-b' } },
    ])
    expect(records).not.toContainEqual(expect.objectContaining({ method: 'authenticate' }))
    expect(records).not.toContainEqual(expect.objectContaining({ method: 'session/prompt' }))
    expect(records.at(-1)).toEqual({ method: 'fixture/eof' })
  })
})

it('queries a new ACP session on every model discovery and closes both subprocesses', async () => {
  await withPeer('chatgpt', async ({ client, children, cwd, trace }) => {
    await client.listModels(cwd)
    expect(await children[0]?.waitForExit()).toBe(true)
    await client.listModels(cwd)
    expect(children).toHaveLength(2)
    expect(await children[1]?.waitForExit()).toBe(true)
    const records = await trace()
    for (const method of ['initialize', 'session/new', 'fixture/eof']) {
      expect(records.filter(record => typeof record === 'object' && record !== null
        && 'method' in record && record.method === method)).toHaveLength(2)
    }
    expect(records).not.toContainEqual(expect.objectContaining({ method: 'session/prompt' }))
  })
})

it('rejects API authentication on the ChatGPT route before creating a session', async () => {
  await withPeer('chatgpt', async ({ client, children, cwd, trace }) => {
    await expect(client.listModels(cwd)).rejects.toMatchObject({ code: 'AUTH' })
    expect(children).toHaveLength(1)
    expect(await children[0]?.waitForExit()).toBe(true)
    expect(await trace()).toMatchObject([
      { method: 'initialize' },
      { method: 'fixture/eof' },
    ])
  }, 'api_key')
})

it('authenticates the API route and applies model and reasoning before receiving the turn', async () => {
  await withPeer('api-key', async ({ client, children, cwd, trace }) => {
    const updates: CodexSessionUpdate[] = []
    expect(await client.prompt({
      cwd, model: 'model-b', reasoningEffort: 'high', prompt: 'Say hello.',
      onUpdate: update => updates.push(update),
    })).toEqual({ stopReason: 'end_turn' })
    expect(updates).toEqual([
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fixture reply.' } },
    ])
    expect(await children[0]?.waitForExit()).toBe(true)
    expect((await trace()).slice(0, 7)).toMatchObject([
      { method: 'initialize' },
      { method: 'authenticate', params: { methodId: 'api-key' } },
      { method: 'session/new' },
      { method: 'session/set_mode', params: { modeId: 'read-only' } },
      { method: 'session/set_config_option', params: { configId: 'model', value: 'model-b' } },
      { method: 'session/set_config_option', params: { configId: 'reasoning_effort', value: 'high' } },
      { method: 'session/prompt', params: { prompt: [{ type: 'text', text: 'Say hello.' }] } },
    ])
  })
})

it('declares typed session failures and rejects them even when ACP reports end_turn', async () => {
  await withPeer('chatgpt', async ({ client, children, cwd, trace }) => {
    const outcome = await client.prompt({
      cwd, prompt: 'Exercise a provider failure.', onUpdate: () => {},
    }).catch((error: unknown) => error)
    expect(outcome).toMatchObject({ code: 'PROVIDER' })
    expect(String(outcome)).not.toContain('secret fixture error')
    expect(children).toHaveLength(1)
    expect(await children[0]?.waitForExit()).toBe(true)
    const records = await trace()
    expect(records[0]).toMatchObject({
      method: 'initialize',
      params: { clientCapabilities: { _meta: { jetbrains: { air: {
        version: 1, capabilities: ['sessionFailure'],
      } } } } },
    })
    expect(records.at(-1)).toEqual({ method: 'fixture/eof' })
  })
})

it('cancels an in-flight ACP turn and waits for the subprocess to exit', async () => {
  await withPeer('chatgpt', async ({ client, children, cwd, trace }) => {
    const ready = Promise.withResolvers<undefined>()
    const abort = new AbortController()
    const turn = await client.startPrompt({
      cwd, prompt: 'Wait for cancellation.', signal: abort.signal,
      onUpdate: () => ready.resolve(undefined),
    })
    try {
      await ready.promise
      abort.abort()
      await expect(turn.result).rejects.toMatchObject({ code: 'ABORTED' })
      expect(await children[0]?.waitForExit()).toBe(true)
      const records = await trace()
      expect(records).toContainEqual({
        method: 'session/cancel', params: { sessionId: 'fixture-session' },
      })
      expect(records.at(-1)).toEqual({ method: 'fixture/eof' })
    } finally {
      await turn.dispose()
    }
  })
})
