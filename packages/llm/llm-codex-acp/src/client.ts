/** Operation-scoped Codex ACP sessions over the shared managed subprocess service. */
import { Readable, Writable } from 'node:stream'
import {
  client as createClient,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ClientConnection,
  type SessionConfigOption,
  type SessionConfigSelectOption,
  type SessionNotification,
} from '@agentclientprotocol/sdk'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { CodexAcpLauncher } from './launcher.ts'

/** Safe error categories exposed to the enclosing LLM or subagent adapter. */
export type CodexAcpErrorCode = 'AUTH' | 'TRANSPORT' | 'PROTOCOL' | 'ABORTED' | 'TIMEOUT' | 'PROVIDER' | 'UNKNOWN_MODEL' | 'UNSUPPORTED_OPTION'

/** A fixed user-facing message with no raw ACP error, stderr or credential material. */
export class CodexAcpError extends Error {
  constructor(message: string, readonly code: CodexAcpErrorCode) {
    super(message)
    this.name = 'CodexAcpError'
  }
}

/** Model and reasoning choices advertised by the active Codex ACP session. */
export interface CodexAcpModel {
  readonly modelId: string
  readonly name: string
  readonly contextWindow?: number
  readonly efforts: readonly { readonly id: string; readonly name: string }[]
  readonly defaultEffort?: string
}

/** Native ACP session update forwarded to the enclosing adapter. */
export type CodexSessionUpdate = SessionNotification['update']

/** Explicit deployment time bounds for ACP operations and managed-range cleanup. */
export interface CodexAcpClientOptions {
  readonly requestTimeoutMs: number
  readonly turnTimeoutMs: number
  readonly disposeGraceMs: number
}

/** A prompt uses the server-selected model when model is omitted. */
export interface CodexPromptRequest {
  readonly cwd: string
  readonly model?: string | undefined
  readonly reasoningEffort?: string | undefined
  readonly prompt: string
  readonly signal?: AbortSignal | undefined
  readonly permission?: 'allow' | 'reject'
  readonly onUpdate: (update: CodexSessionUpdate) => void
}

/** Published only after the ACP child has initialized and configured its session. */
export interface CodexPromptRun {
  readonly result: Promise<{ stopReason: string }>
  cancel(): void
  dispose(): Promise<void>
}

type SelectOption = Extract<SessionConfigOption, { type: 'select' }>
type Spawn = (spec: SubprocessSpawnSpec) => SubprocessHandle
type GetLauncher = () => CodexAcpLauncher | Promise<CodexAcpLauncher>

function selectOption(options: readonly SessionConfigOption[], id: string): SelectOption | undefined {
  return options.find((option): option is SelectOption => option.id === id && option.type === 'select')
}

function choices(option: SelectOption): SessionConfigSelectOption[] {
  return option.options.flatMap(item => 'group' in item ? item.options : [item])
}

function contextWindow(option: SessionConfigSelectOption): number | undefined {
  const value = option._meta?.contextWindow ?? option._meta?.maxInputTokens
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function aborted(): CodexAcpError {
  return new CodexAcpError('The Codex ACP request was cancelled.', 'ABORTED')
}

function safeFailure(error: unknown): CodexAcpError {
  if (error instanceof CodexAcpError) return error
  if (error instanceof RequestError && error.code === -32000) {
    return new CodexAcpError('Codex ACP authentication is required. Sign in to Codex or configure the OpenAI API credential for the selected provider.', 'AUTH')
  }
  return new CodexAcpError('The Codex ACP operation failed. Check the provider connection and authentication.', 'TRANSPORT')
}

/** Retain only the auth kind; account details are not needed by the model bridge. */
function authStatusKind(params: unknown): string {
  if (typeof params !== 'object' || params === null || !('authStatus' in params)) return 'invalid'
  const status = params.authStatus
  if (typeof status !== 'object' || status === null || !('kind' in status)) return 'invalid'
  return typeof status.kind === 'string' ? status.kind : 'invalid'
}

/** The pinned adapter exposes terminal provider errors through its negotiated AIR extension. */
function terminalProviderFailure(meta: unknown): boolean {
  if (typeof meta !== 'object' || meta === null || !('jetbrains' in meta)) return false
  const jetbrains = meta.jetbrains
  if (typeof jetbrains !== 'object' || jetbrains === null || !('air' in jetbrains)) return false
  const air = jetbrains.air
  if (typeof air !== 'object' || air === null || !('sessionFailure' in air)) return false
  return air.sessionFailure !== undefined && air.sessionFailure !== null
}
class Operation {
  private readonly controller = new AbortController()
  private readonly connection: ClientConnection
  private readonly firstAuthStatus = Promise.withResolvers<string>()
  private sessionId: string | undefined
  private teardown: Promise<void> | undefined
  private readonly detachSignal: () => void
  options: readonly SessionConfigOption[] = []

  constructor(
    private readonly child: SubprocessHandle,
    private readonly bounds: CodexAcpClientOptions,
    onUpdate: (update: CodexSessionUpdate) => void,
    permission: 'allow' | 'reject',
    signal: AbortSignal | undefined,
    private readonly onDisposed: () => void,
  ) {
    if (this.child.stdin === undefined || this.child.stdout === undefined) {
      throw new CodexAcpError('The subprocess provider did not expose the ACP protocol streams.', 'TRANSPORT')
    }
    this.connection = createClient({ name: 'deepseek-harness-codex-acp' })
      .onNotification('_auth/status_update', authStatusKind, ({ params }) => {
        this.firstAuthStatus.resolve(params)
        return Promise.resolve()
      })
      .onNotification(methods.client.session.update, ({ params }) => {
        if (params.sessionId === this.sessionId && !this.controller.signal.aborted) {
          onUpdate(params.update)
        }
        return Promise.resolve()
      })
      .onRequest(methods.client.session.requestPermission, ({ params }) => {
        const allowed = permission === 'allow' && !this.controller.signal.aborted
          ? params.options.find(item => item.kind === 'allow_once' || item.kind === 'allow_always')
          : undefined
        return Promise.resolve(allowed === undefined
          ? { outcome: { outcome: 'cancelled' as const } }
          : { outcome: { outcome: 'selected' as const, optionId: allowed.optionId } })
      })
      .connect(ndJsonStream(
        Writable.toWeb(this.child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(this.child.stdout) as ReadableStream<Uint8Array>,
      ))
    this.child.stderr?.resume()
    // Observe launch failures after the transport handle exists.
    void this.child.done.catch((_error: unknown) => {
      this.connection.close(new CodexAcpError('The Codex ACP process exited before its request completed.', 'TRANSPORT'))
    })
    const onAbort = (): void => { this.cancel() }
    signal?.addEventListener('abort', onAbort, { once: true })
    this.detachSignal = () => { signal?.removeEventListener('abort', onAbort) }
    if (signal?.aborted) this.cancel()
  }

  async initialize(launcher: CodexAcpLauncher, cwd: string): Promise<void> {
    this.ensureActive()
    const initialized = await this.request(this.connection.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { _meta: { jetbrains: { air: { version: 1, capabilities: ['sessionFailure'] } } } },
    }))
    if (initialized.protocolVersion !== PROTOCOL_VERSION) {
      throw new CodexAcpError('Codex ACP returned an unsupported protocol version.', 'PROTOCOL')
    }
    if (launcher.authMode === 'api-key') {
      this.ensureActive()
      await this.request(this.connection.agent.request(methods.agent.authenticate, { methodId: 'api-key' }))
    } else {
      this.ensureActive()
      const kind = await this.request(this.firstAuthStatus.promise)
      if (kind !== 'account') {
        throw new CodexAcpError('Codex (ACP) requires an existing ChatGPT account login. Sign in with ChatGPT in Codex CLI, or select Codex API (ACP) and configure its OpenAI API key.', 'AUTH')
      }
    }
    this.ensureActive()
    const session = await this.request(this.connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] }))
    this.sessionId = session.sessionId
    this.options = session.configOptions ?? []
    if (!session.modes?.availableModes.some(mode => mode.id === launcher.mode)) {
      throw new CodexAcpError('Codex ACP did not advertise the configured sandbox mode.', 'PROTOCOL')
    }
    if (session.modes.currentModeId !== launcher.mode) {
      this.ensureActive()
      await this.request(this.connection.agent.request(methods.agent.session.setMode, {
        sessionId: session.sessionId, modeId: launcher.mode,
      }))
    }
  }

  async setOption(id: string, value: string): Promise<void> {
    this.ensureActive()
    if (this.sessionId === undefined) throw new CodexAcpError('Codex ACP has no initialized session.', 'PROTOCOL')
    const advertised = selectOption(this.options, id)
    if (advertised === undefined || !choices(advertised).some(item => item.value === value)) {
      throw new CodexAcpError(id === 'model' ? 'The selected Codex model is unavailable. Refresh the model list.' : 'The selected Codex reasoning option is unavailable for this model.', id === 'model' ? 'UNKNOWN_MODEL' : 'UNSUPPORTED_OPTION')
    }
    if (advertised.currentValue === value) return
    const updated = await this.request(this.connection.agent.request(methods.agent.session.setConfigOption, {
      sessionId: this.sessionId, configId: id, value,
    }))
    this.options = updated.configOptions
    if (selectOption(this.options, id)?.currentValue !== value) {
      throw new CodexAcpError('Codex ACP did not confirm the requested model configuration.', 'PROTOCOL')
    }
  }

  async prompt(text: string): Promise<{ stopReason: string }> {
    this.ensureActive()
    if (this.sessionId === undefined) throw new CodexAcpError('Codex ACP has no initialized session.', 'PROTOCOL')
    const response = await this.request(this.connection.agent.request(methods.agent.session.prompt, {
      sessionId: this.sessionId, prompt: [{ type: 'text', text }],
    }), this.bounds.turnTimeoutMs)
    if (terminalProviderFailure(response._meta)) {
      throw new CodexAcpError('Codex rejected the turn. Check that the selected model is available to this account or API key, and check provider limits.', 'PROVIDER')
    }
    return { stopReason: response.stopReason }
  }

  cancel(): void {
    if (this.controller.signal.aborted) return
    this.controller.abort()
    if (this.sessionId !== undefined) {
      // Process disposal confirms cancellation even when the peer has already disconnected.
      void this.connection.agent.notify(methods.agent.session.cancel, { sessionId: this.sessionId }).catch((_error: unknown) => {
        // Managed-range disposal still confirms exit after a disconnected cancel notification.
      })
    }
  }

  ensureActive(): void {
    if (this.controller.signal.aborted) throw aborted()
  }

  async request<T>(pending: Promise<T>, timeoutMs = this.bounds.requestTimeoutMs): Promise<T> {
    const controller = this.controller
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const interrupted = new Promise<never>((_resolve, reject) => {
      onAbort = () => { reject(aborted()) }
      controller.signal.addEventListener('abort', onAbort, { once: true })
      if (controller.signal.aborted) onAbort()
      timer = setTimeout(() => { reject(new CodexAcpError('The Codex ACP request timed out.', 'TIMEOUT')) }, timeoutMs)
    })
    try {
      return await Promise.race([pending, interrupted])
    } catch (error: unknown) {
      throw safeFailure(error)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort !== undefined) controller.signal.removeEventListener('abort', onAbort)
    }
  }

  dispose(): Promise<void> {
    this.teardown ??= this.close().catch((error: unknown) => {
      this.teardown = undefined
      throw safeFailure(error)
    })
    return this.teardown
  }

  private async close(): Promise<void> {
    this.detachSignal()
    this.cancel()
    this.child.stdin?.end()
    const bound = new AbortController()
    const timer = setTimeout(() => { bound.abort() }, this.bounds.disposeGraceMs)
    try {
      if (!await this.child.waitForExit(bound.signal)) {
        this.child.terminate()
        if (!await this.child.waitForExit()) {
          throw new CodexAcpError('The Codex ACP process has not confirmed shutdown.', 'TRANSPORT')
        }
      }
      await this.child.done
      this.onDisposed()
    } finally {
      clearTimeout(timer)
      this.connection.close()
    }
  }
}

/** Owns concurrent ACP operations and awaits their subprocess shutdown on plugin disposal. */
export class CodexAcpClient {
  private readonly operations = new Set<Operation>()
  private closed = false
  private readonly bounds: CodexAcpClientOptions

  constructor(private readonly getLauncher: GetLauncher, private readonly spawn: Spawn, bounds: Partial<CodexAcpClientOptions> = {}) {
    this.bounds = { requestTimeoutMs: 30_000, turnTimeoutMs: 1_800_000, disposeGraceMs: 3_000, ...bounds }
  }

  private async open(cwd: string, onUpdate: (update: CodexSessionUpdate) => void, permission: 'allow' | 'reject', signal?: AbortSignal): Promise<Operation> {
    const launcher = await this.getLauncher()
    if (this.closed || signal?.aborted) throw aborted()
    const child = this.spawn({
      argv: [launcher.command, ...launcher.args], cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: this.bounds.disposeGraceMs, env: launcher.env,
    })
    let operation: Operation
    try {
      operation = new Operation(child, this.bounds, onUpdate, permission, signal, () => { this.operations.delete(operation) })
    } catch (error: unknown) {
      // Startup has not published an operation, so this frame owns rollback.
      void child.done.catch((_failure: unknown) => {
        // The constructor failure below is the startup result.
      })
      child.terminate()
      await child.waitForExit()
      throw safeFailure(error)
    }
    this.operations.add(operation)
    try {
      await operation.initialize(launcher, cwd)
      return operation
    } catch (error: unknown) {
      await operation.dispose()
      throw safeFailure(error)
    }
  }

  /**
   * Query the server's model choices and each model's advertised reasoning options without inference.
   * @param cwd - existing workspace used for the temporary ACP session.
   * @returns the model choices with their current reasoning defaults.
   */
  async listModels(cwd: string): Promise<readonly CodexAcpModel[]> {
    const operation = await this.open(cwd, () => {}, 'reject')
    try {
      const modelOption = selectOption(operation.options, 'model')
      if (modelOption === undefined || choices(modelOption).length === 0) {
        throw new CodexAcpError('Codex ACP returned no selectable models.', 'PROTOCOL')
      }
      const models: CodexAcpModel[] = []
      for (const model of choices(modelOption)) {
        await operation.setOption('model', model.value)
        const reasoning = selectOption(operation.options, 'reasoning_effort')
        const advertisedContext = contextWindow(model)
        models.push({
          modelId: model.value, name: model.name,
          ...(advertisedContext === undefined ? {} : { contextWindow: advertisedContext }),
          efforts: reasoning === undefined ? [] : choices(reasoning).map(item => ({ id: item.value, name: item.name })),
          ...(reasoning === undefined ? {} : { defaultEffort: reasoning.currentValue }),
        })
      }
      return models
    } finally {
      await operation.dispose()
    }
  }

  /**
   * Publish one configured native run after initialization, without waiting for generation.
   * @param request - prompt, optional model and reasoning choice, callbacks and cancellation.
   * @returns the live generation result and its owned cancellation and shutdown methods.
   */
  async startPrompt(request: CodexPromptRequest): Promise<CodexPromptRun> {
    const operation = await this.open(request.cwd, request.onUpdate, request.permission ?? 'reject', request.signal)
    try {
      if (request.model !== undefined) await operation.setOption('model', request.model)
      if (request.reasoningEffort !== undefined) await operation.setOption('reasoning_effort', request.reasoningEffort)
      operation.ensureActive()
    } catch (error: unknown) {
      await operation.dispose()
      throw safeFailure(error)
    }
    const result = operation.prompt(request.prompt).finally(() => operation.dispose())
    // A caller may publish the handle before installing its result consumer.
    void result.catch((_error: unknown) => {
      // The returned handle exposes this same rejection to its result consumer.
    })
    return { result, cancel: () => { operation.cancel() }, dispose: () => operation.dispose() }
  }

  /**
   * Generate one response and confirm shutdown of its owned process range.
   * @param request - temporary ACP session and generation request.
   * @returns the native terminal reason after subprocess disposal.
   */
  async prompt(request: CodexPromptRequest): Promise<{ stopReason: string }> {
    const run = await this.startPrompt(request)
    return run.result
  }

  /** Stop every owned operation and wait until all managed process ranges have exited. */
  async dispose(): Promise<void> {
    this.closed = true
    const results = await Promise.allSettled([...this.operations].map(operation => operation.dispose()))
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (failures.length > 0) throw new AggregateError(failures, 'Codex ACP process cleanup failed.')
  }
}
