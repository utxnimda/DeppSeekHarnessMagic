/** Codex ACP model and delegated-agent registrations, with independent account and API routes. */
import { randomUUID } from 'node:crypto'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { credentialRef, isCredentialRefName, resolveCredentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmError, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentProvider, SubagentResult, SubagentStopReason } from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-subprocess'
import { CodexAcpAdapter } from './adapter.ts'
import { CodexAcpClient } from './client.ts'
import { resolveCodexAcpLauncher } from './launcher.ts'

export const name = 'llm-codex-acp'
export const inject = ['llm', 'subprocess']

/** One instance owns one Codex authentication route. Secrets are credential references. */
export interface Config {
  /** Unique main-chat provider identifier for this plugin instance. */
  provider: string
  /** Provider label shown in model settings and selection. */
  displayName: string
  /** Use existing ChatGPT login or an independent OpenAI API credential. */
  authMode: 'chatgpt' | 'api-key'
  /** Credential reference resolved for each API operation; empty for account login. */
  apiKeyEnv: Volatile<string>
  /** Absolute Codex home; API mode requires a directory separate from account login. */
  codexHome: string
  /** Absolute ACP JavaScript or executable path; empty uses the pinned package. */
  cliPath: string
  /** Absolute Node executable for ACP scripts; empty uses the current runtime. */
  nodePath: string
  /** Working directory for main-chat requests; empty uses the host working directory. */
  workspaceDir: string
  /** Expose registered DSH tools through the textual conversation bridge. */
  enableToolShim: boolean
  /** Register this instance as a native ACP subagent provider. */
  enableAcpSubagent: boolean
  /** Unique identifier of the optional native subagent provider. */
  acpProviderName: string
  /** Native delegated model identifier; empty uses the ACP default. */
  acpModel: string
  /** Allow or reject native ACP permission requests. */
  acpPermission: 'allow' | 'reject'
  /** Native sandbox preset for delegated requests; main-chat requests remain read-only. */
  acpMode: 'read-only' | 'workspace-write'
  /** Fallback input context capacity when ACP omits model metadata. */
  contextWindow: number
  /** Fallback output token capacity when ACP omits model metadata. */
  maxTokens: number
  /** Maximum wait in milliseconds for ACP protocol requests. */
  requestTimeoutMs: number
  /** Maximum wait in milliseconds for a prompted ACP turn. */
  turnTimeoutMs: number
  /** Grace period in milliseconds before forcibly terminating an owned ACP child. */
  disposeGraceMs: number
}

export const Config = z.object({
  provider: z.string().default('codex-acp'),
  displayName: z.string().default('Codex (ACP)'),
  authMode: z.union(['chatgpt', 'api-key'] as const).default('chatgpt'),
  apiKeyEnv: z.string().role('credential-ref').default('').volatile(),
  codexHome: z.string().default(''),
  cliPath: z.string().default(''),
  nodePath: z.string().default(''),
  workspaceDir: z.string().default(''),
  enableToolShim: z.boolean().default(true),
  enableAcpSubagent: z.boolean().default(true),
  acpProviderName: z.string().default('codex-acp'),
  acpModel: z.string().default(''),
  acpPermission: z.union(['allow', 'reject'] as const).default('reject'),
  acpMode: z.union(['read-only', 'workspace-write'] as const).default('read-only'),
  contextWindow: z.number().default(128_000),
  maxTokens: z.number().default(16_384),
  requestTimeoutMs: z.number().default(30_000),
  turnTimeoutMs: z.number().default(1_800_000),
  disposeGraceMs: z.number().default(3_000),
})

function subagentStopReason(reason: string): SubagentStopReason {
  switch (reason) {
    case 'end_turn': return 'completed'
    case 'cancelled': return 'aborted'
    case 'max_tokens': return 'max-tokens'
    case 'refusal': return 'refusal'
    default: return 'error'
  }
}

export function apply(ctx: Context, config: Config): void {
  for (const [field, value] of Object.entries({
    contextWindow: config.contextWindow, maxTokens: config.maxTokens,
    requestTimeoutMs: config.requestTimeoutMs, turnTimeoutMs: config.turnTimeoutMs,
    disposeGraceMs: config.disposeGraceMs,
  })) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
      throw new Error(`llm-codex-acp: ${field} must be a positive timer-safe integer.`)
    }
  }
  const getLauncher = async (mode: 'read-only' | 'workspace-write', nativeTools: boolean) => {
    const apiKeyEnv = config.authMode === 'api-key' ? config.apiKeyEnv.get() : ''
    if (apiKeyEnv && !isCredentialRefName(apiKeyEnv)) {
      throw new LlmError('Select a valid credential reference for Codex API in DSH Models.', 'INVALID_CREDENTIAL')
    }
    const apiKey = apiKeyEnv ? await resolveCredentialRef(ctx, credentialRef(apiKeyEnv)) : undefined
    if (config.authMode === 'api-key' && !apiKey) {
      throw new LlmError(
        'Add a Codex API credential in DSH Models or export the selected variable before launch.',
        'MISSING_CREDENTIAL',
      )
    }
    return resolveCodexAcpLauncher({
      authMode: config.authMode, apiKey,
      codexHome: config.codexHome, cliPath: config.cliPath, nodePath: config.nodePath, mode, nativeTools,
    })
  }
  const createClient = (mode: 'read-only' | 'workspace-write', nativeTools: boolean) => new CodexAcpClient(
    () => getLauncher(mode, nativeTools),
    spec => ctx.subprocess.spawn(spec),
    {
      requestTimeoutMs: config.requestTimeoutMs,
      turnTimeoutMs: config.turnTimeoutMs,
      disposeGraceMs: config.disposeGraceMs,
    },
  )
  const client = createClient('read-only', false)
  const adapter = new CodexAcpAdapter(client, config)
  ctx.effect(() => {
    const unregister = ctx.llm.registerAdapter([config.provider], adapter)
    return async () => {
      unregister()
      await client.dispose()
    }
  }, 'llm-codex-acp: model route')
  ctx.llm.registerConfigurableProviders([{
    provider: config.provider,
    displayName: config.displayName,
    settingsNs: ctx.fiber.entry?.options.id ?? name,
    settingsPath: [],
    ...(config.authMode === 'api-key'
      ? { defaultBaseURL: 'https://api.openai.com/v1' }
      : { nativeAuth: { env: [], oauth: true } }),
  }])

  if (!config.enableAcpSubagent) return
  ctx.inject(['subagents'], (child) => {
    const native = createClient(config.acpMode, true)
    const provider: SubagentProvider = {
      name: config.acpProviderName,
      inheritsParentContext: false,
      capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
      async start(request) {
        if (request.prompt.some(block => block.type !== 'text')) {
          throw new Error('Codex ACP delegated tasks currently accept text content only.')
        }
        let text = ''
        const run = await native.startPrompt({
          cwd: request.cwd,
          model: config.acpModel || undefined,
          prompt: request.prompt.map(block => block.type === 'text' ? block.text : '').join('\n'),
          signal: request.signal,
          permission: config.acpPermission,
          onUpdate: (update) => {
            if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
              text += update.content.text
            }
          },
        })
        const output = (): readonly ContentBlock[] => text ? [{ type: 'text', text }] : []
        const result: Promise<SubagentResult> = run.result.then(
          outcome => ({ output: output(), stopReason: subagentStopReason(outcome.stopReason) }),
          () => ({
            output: output(),
            stopReason: request.signal.aborted ? 'aborted' : 'error',
            diagnostic: 'Codex ACP delegated task failed. Check authentication and the selected provider.',
          }),
        )
        return {
          id: brandString<SessionId>(`codex-acp-${randomUUID()}`),
          result,
          dispose: () => run.dispose(),
        }
      },
    }
    child.subagents.registerProvider(provider)
    child.effect(() => () => native.dispose(), 'llm-codex-acp: delegated sessions')
  })
}
