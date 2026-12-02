/** DSH model streaming over an operation-scoped Codex ACP session. */
import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  LlmAdapter, LlmError,
  type GenerateOptions, type LlmModelInfo, type LlmProviderInfo,
  type LlmResolvedModelInfo, type ReasoningEffortId, type StreamChunk, type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import {
  buildWorkBuddyPrompt as buildHarnessPrompt, ToolShimParser,
} from '@deepseek-ai/dsh-llm-workbuddy-acp'
import { CodexAcpError, type CodexAcpClient, type CodexAcpModel } from './client.ts'

/** Provider metadata and the fallback token budgets used when ACP omits them. */
export interface AdapterOptions {
  readonly displayName: string
  readonly enableToolShim: boolean
  readonly workspaceDir: string
  readonly contextWindow: number
  readonly maxTokens: number
}

/**
 * Routes structured local credential failures and hides external protocol diagnostics.
 * @param error - failure from credential resolution or the native ACP client.
 * @returns the structured DSH model failure.
 */
export function modelFailure(error: unknown): LlmError {
  if (error instanceof LlmError) return error
  if (error instanceof CodexAcpError) {
    const code = error.code === 'PROTOCOL' ? 'INVALID_RESPONSE'
      : error.code === 'PROVIDER' ? 'UNKNOWN'
        : error.code === 'UNKNOWN_MODEL' ? 'UNKNOWN_MODEL'
          : error.code === 'UNSUPPORTED_OPTION' ? 'UNSUPPORTED_OPTION'
            : error.code
    return new LlmError(error.message, code, { cause: error })
  }
  return new LlmError(
    'Codex ACP request failed. Check the CLI login, model access and provider configuration.',
    'TRANSPORT',
    { cause: error },
  )
}

/** One adapter instance owns one authentication route and its model catalog. */
export class CodexAcpAdapter extends LlmAdapter {
  private models: readonly CodexAcpModel[] = []

  constructor(private readonly client: CodexAcpClient, private readonly options: AdapterOptions) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.options.displayName }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    try {
      this.models = await this.client.listModels(this.options.workspaceDir || process.cwd())
      return this.models.map(model => ({ provider, id: model.modelId, name: model.name, inputModalities: ['text'] }))
    } catch (error) {
      if (error instanceof LlmError && error.code === 'MISSING_CREDENTIAL') return []
      throw modelFailure(error)
    }
  }

  /**
   * Resolve an advertised model for this authentication route.
   * @param provider - main-chat provider identifier.
   * @param id - model identifier advertised by ACP.
   * @returns model capabilities and fallback token accounting limits.
   */
  override async resolveModel(provider: string, id: string): Promise<LlmResolvedModelInfo> {
    if (!this.models.some(model => model.modelId === id)) await this.listModels(provider)
    const selected = this.models.find(model => model.modelId === id)
    if (selected === undefined) {
      throw new LlmError('The selected Codex model is unavailable. Refresh the model list after configuring authentication.', 'UNKNOWN')
    }
    return {
      provider, id, name: selected.name,
      inputModalities: ['text'],
      context: { contextWindow: selected.contextWindow ?? this.options.contextWindow },
      defaultMaxTokens: this.options.maxTokens,
      ...selected.efforts.length === 0 ? {} : {
        reasoning: {
          efforts: selected.efforts.map(effort => ({
            id: brandString<ReasoningEffortId>(effort.id), name: effort.name,
          })),
          ...selected.defaultEffort === undefined ? {} : {
            defaultEffort: brandString<ReasoningEffortId>(selected.defaultEffort),
          },
        },
      },
    }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.signal?.aborted) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Codex request cancelled.' } } }
      return
    }
    if (options.messages.some(message => message.content.some(block => block.type === 'image' || block.type === 'file'))) {
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'UNSUPPORTED_CONTENT', message: 'Codex ACP main-model calls currently accept text content only.' } },
      }
      return
    }
    const queue: StreamChunk[] = []
    let wake: (() => void) | undefined
    let done = false
    let failure: unknown
    let stopReason = ''
    let nextIndex = 0
    let current: { kind: 'text' | 'reasoning'; index: number; text: string } | undefined
    let toolCalls = 0
    const push = (chunk: StreamChunk): void => {
      queue.push(chunk)
      const resolve = wake
      wake = undefined
      resolve?.()
    }
    const closeBlock = (): void => {
      if (current === undefined) return
      push({ type: 'block-end', index: current.index, block: { type: current.kind, text: current.text } })
      current = undefined
    }
    const emitText = (kind: 'text' | 'reasoning', text: string): void => {
      if (!text) return
      if (current?.kind !== kind) {
        closeBlock()
        current = { kind, index: nextIndex++, text: '' }
        push({ type: 'block-start', index: current.index, blockType: kind })
      }
      current.text += text
      if (kind === 'text') push({ type: 'text-delta', index: current.index, text })
      else push({ type: 'reasoning-delta', index: current.index, text })
    }
    const tools = new Set(this.options.enableToolShim ? options.tools?.map(tool => tool.name) ?? [] : [])
    const parser = new ToolShimParser(tools, {
      onText: text => emitText('text', text),
      onToolCall: (call) => {
        closeBlock()
        const index = nextIndex++
        const id = brandString<ToolCallId>(`codex_${randomUUID()}`)
        toolCalls += 1
        push({ type: 'block-start', index, blockType: 'tool-call' })
        push({ type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: call.argumentsJson })
        push({ type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: call.argumentsJson } })
      },
    })
    // A private signal also ends the owned operation when its stream consumer leaves early.
    const cancelled = new AbortController()
    const abort = (): void => cancelled.abort()
    options.signal?.addEventListener('abort', abort, { once: true })
    const running = this.client.prompt({
      cwd: this.options.workspaceDir || process.cwd(),
      model: options.model,
      reasoningEffort: options.reasoningEffort === undefined ? undefined : String(options.reasoningEffort),
      prompt: buildHarnessPrompt(options, { enableToolShim: this.options.enableToolShim }),
      signal: cancelled.signal,
      onUpdate: (update) => {
        if (update.sessionUpdate !== 'agent_thought_chunk' && update.sessionUpdate !== 'agent_message_chunk') return
        if (update.content.type !== 'text') return
        if (update.sessionUpdate === 'agent_thought_chunk') emitText('reasoning', update.content.text)
        if (update.sessionUpdate === 'agent_message_chunk') parser.push(update.content.text)
      },
    }).then((result) => { stopReason = result.stopReason }, (error) => { failure = error }).finally(() => {
      parser.finish()
      closeBlock()
      done = true
      const resolve = wake
      wake = undefined
      resolve?.()
    })
    try {
      while (!done || queue.length > 0) {
        const next = queue.shift()
        if (next !== undefined) yield next
        else await new Promise<void>((resolve) => { wake = resolve })
      }
      await running
    } finally {
      cancelled.abort()
      options.signal?.removeEventListener('abort', abort)
      await running
    }
    if (options.signal?.aborted || stopReason === 'cancelled') {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Codex request cancelled.' } } }
    } else if (failure !== undefined) {
      yield { type: 'finish', reason: { kind: 'error', failure: modelFailure(failure).failure } }
    } else if (stopReason === 'max_tokens') {
      yield { type: 'finish', reason: { kind: 'max-tokens' } }
    } else if (stopReason !== 'end_turn') {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UNKNOWN', message: 'Codex did not complete the requested turn.' } } }
    } else {
      yield { type: 'finish', reason: toolCalls > 0 ? { kind: 'tool-calls' } : { kind: 'stop' } }
    }
  }
}
