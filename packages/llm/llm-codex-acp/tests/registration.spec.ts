/** Real Cordis route and delegated-provider registrations with a missing API credential. */
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createInboxStub, unsupportedModel } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import SubprocessRuntime from '@deepseek-ai/dsh-subprocess'
import { expect, it, vi } from 'vitest'
import * as CodexAcp from '../src/index.ts'
import { CodexAcpClient } from '../src/client.ts'

class NoChildProcesses extends SubprocessRuntime {
  override resolveExecutable(): never { throw new Error('unexpected executable lookup') }
  override terminalEnvironment(): never { throw new Error('unexpected terminal lookup') }
  override spawn(): never { throw new Error('unconfigured ACP must not spawn') }
  override spawnTerminal(): never { throw new Error('unexpected terminal spawn') }
}

class UnusedWorkingDirectory extends Service {
  constructor(ctx: Context) { super(ctx, 'workingDirectory') }
}

async function mountProviders(ctx: Context): Promise<void> {
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(NoChildProcesses)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(UnusedWorkingDirectory)
  await ctx.plugin(SubagentRuntime)
}

it('exposes the API credential reference as an editable setting without a default key for login', () => {
  expect(CodexAcp.Config.dict?.apiKeyEnv?.meta).toMatchObject({ default: '', role: 'credential-ref', volatile: true })
  expect(CodexAcp.Config().apiKeyEnv.get()).toBe('')
  expect(CodexAcp.Config({ apiKeyEnv: 'CODEX_API_KEY' }).apiKeyEnv.get()).toBe('CODEX_API_KEY')
})

it('leaves API models dormant without a key and unloads main and delegated routes independently', async () => {
  const ctx = new Context()
  const apiKeyEnv = 'DSH_TEST_UNCONFIGURED_CODEX_API_KEY'
  vi.stubEnv(apiKeyEnv, undefined)
  try {
    await mountProviders(ctx)
    const chatgpt = await ctx.plugin(CodexAcp, {})
    const api = await ctx.plugin(CodexAcp, {
      provider: 'codex-api-acp', displayName: 'Codex API (ACP)',
      authMode: 'api-key', apiKeyEnv, acpProviderName: 'codex-api-acp',
    })
    expect(ctx.llm.listProviders()).toEqual([
      { id: 'codex-acp', name: 'Codex (ACP)' },
      { id: 'codex-api-acp', name: 'Codex API (ACP)' },
    ])
    expect(ctx.llm.listConfigurableProviders()).toEqual([
      {
        provider: 'codex-acp', displayName: 'Codex (ACP)', settingsNs: 'llm-codex-acp', settingsPath: [],
        nativeAuth: { env: [], oauth: true },
      },
      {
        provider: 'codex-api-acp', displayName: 'Codex API (ACP)', settingsNs: 'llm-codex-acp',
        settingsPath: [], defaultBaseURL: 'https://api.openai.com/v1',
      },
    ])
    expect(ctx.subagents.getProvider('codex-acp')).toMatchObject({
      name: 'codex-acp', inheritsParentContext: false, start: expect.any(Function),
    })
    expect(ctx.subagents.getProvider('codex-api-acp')).toMatchObject({
      name: 'codex-api-acp', inheritsParentContext: false, start: expect.any(Function),
    })
    await expect(ctx.llm.listModels('codex-api-acp')).resolves.toEqual([])

    await api.dispose()
    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['codex-acp'])
    expect(ctx.llm.listConfigurableProviders().map(provider => provider.provider)).toEqual(['codex-acp'])
    expect(ctx.subagents.getProvider('codex-api-acp')).toBeUndefined()
    expect(ctx.subagents.getProvider('codex-acp')).toBeDefined()

    await chatgpt.dispose()
    expect(ctx.llm.listProviders()).toEqual([])
    expect(ctx.llm.listConfigurableProviders()).toEqual([])
    expect(ctx.subagents.getProvider('codex-acp')).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
  }
})

it('passes the configured model to a native Codex subagent and returns its reply', async () => {
  const ctx = new Context()
  const dispose = vi.fn(async () => {})
  const startPrompt = vi.spyOn(CodexAcpClient.prototype, 'startPrompt').mockImplementation(async (request) => {
    request.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Delegated reply.' } })
    return {
      result: Promise.resolve({ stopReason: 'end_turn' }),
      cancel: vi.fn(),
      dispose,
    }
  })
  try {
    await mountProviders(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(CodexAcp, { acpModel: 'fixture-delegated-model' })
    const provider = ctx.subagents.getProvider('codex-acp')
    if (provider?.start === undefined) throw new Error('native Codex provider did not register')
    const id = brandString<SessionId>('codex-registration-parent')
    const session = ctx.sessions.create(id)
    const unused = (): never => { throw new Error('delegation must not drive its parent') }
    const parent: Agent = {
      id, session, ctx, options: {}, status: 'idle',
      model: unsupportedModel(), inbox: createInboxStub(),
      send: unused, followup: unused, steer: unused, inject: unused, cancel: unused,
      whenIdle: unused, runMaintenance: unused,
    }
    const signal = new AbortController().signal
    const run = await provider.start({
      cwd: process.cwd(), parent, signal, prompt: [{ type: 'text', text: 'Summarize the report.' }],
    })
    expect(startPrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      cwd: process.cwd(), model: 'fixture-delegated-model', prompt: 'Summarize the report.', signal,
    }))
    expect(await run.result).toEqual({
      output: [{ type: 'text', text: 'Delegated reply.' }], stopReason: 'completed',
    })
    await run.dispose()
    expect(dispose).toHaveBeenCalledTimes(1)
  } finally {
    startPrompt.mockRestore()
    await ctx.fiber.dispose()
  }
})
