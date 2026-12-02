/** A deterministic ACP peer for real stdio tests. It never launches Codex or uses the network. */
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const rpc = { jsonrpc: '2.0' }
const sessionId = 'fixture-session'
const modes = [
  { id: 'read-only', name: 'Read only' },
  { id: 'workspace-write', name: 'Workspace write' },
]
const models = [
  { value: 'model-a', name: 'Model A', _meta: { contextWindow: 100_000 } },
  { value: 'model-b', name: 'Model B' },
]
let mode = 'workspace-write'
let model = 'model-a'
let effort = 'low'
let pendingPrompt

function write(message) {
  process.stdout.write(JSON.stringify({ ...rpc, ...message }) + '\n')
}

function record(message) {
  appendFileSync(process.env.ACP_TEST_TRACE, JSON.stringify(message) + '\n')
}

function options() {
  const reasoning = [{ value: 'low', name: 'Low' }]
  if (model === 'model-b') reasoning.push({ value: 'high', name: 'High' })
  return [
    { id: 'model', name: 'Model', type: 'select', currentValue: model, options: models },
    { id: 'reasoning_effort', name: 'Effort', type: 'select', currentValue: effort,
      options: [{ group: 'effort-choices', name: 'Effort choices', options: reasoning }] },
  ]
}

function response(id, result) {
  write({ id, result })
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const { id, method, params } = JSON.parse(line)
  record({ method, params })
  switch (method) {
    case 'initialize': {
      const kind = process.env.ACP_TEST_AUTH_STATUS
      write({ method: '_auth/status_update', params: {
        authStatus: { kind, label: kind === 'account' ? 'Fixture ChatGPT account' : 'OpenAI API key' },
      } })
      response(id, {
        protocolVersion: 1, agentCapabilities: {},
        authMethods: [{ id: 'api-key', name: 'OpenAI API key' }],
      })
      break
    }
    case 'authenticate':
      if (params.methodId === 'api-key' && process.env.CODEX_API_KEY === 'fixture-openai-key') {
        response(id, {})
      } else {
        write({ id, error: { code: -32000, message: 'Fake API credential absent.' } })
      }
      break
    case 'session/new':
      response(id, {
        sessionId,
        modes: { currentModeId: mode, availableModes: modes },
        configOptions: options(),
      })
      break
    case 'session/set_mode':
      mode = params.modeId
      response(id, {})
      break
    case 'session/set_config_option':
      if (params.configId === 'model') {
        model = params.value
        effort = 'low'
      } else if (params.configId === 'reasoning_effort') {
        effort = params.value
      }
      response(id, { configOptions: options() })
      break
    case 'session/prompt':
      write({ method: 'session/update', params: {
        sessionId: 'unrelated-fixture-session',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Other session.' } },
      } })
      write({ method: 'session/update', params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fixture reply.' } },
      } })
      if (params.prompt[0]?.text === 'Wait for cancellation.') pendingPrompt = id
      else if (params.prompt[0]?.text === 'Exercise a provider failure.') {
        response(id, {
          stopReason: 'end_turn',
          _meta: { jetbrains: { air: { sessionFailure: {
            id: 'fixture-failure', revision: 1, category: 'provider_error',
            severity: 'error', title: 'secret fixture error',
          } } } },
        })
      } else response(id, { stopReason: 'end_turn' })
      break
    case 'session/cancel':
      if (pendingPrompt !== undefined) {
        response(pendingPrompt, { stopReason: 'cancelled' })
        pendingPrompt = undefined
      }
      break
    default:
      write({ id, error: { code: -32601, message: 'Unexpected fixture method.' } })
  }
}
record({ method: 'fixture/eof' })
