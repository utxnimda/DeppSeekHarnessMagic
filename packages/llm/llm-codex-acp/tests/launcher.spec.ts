/** Route isolation in the executable and authentication environment. */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resolveCodexAcpLauncher } from '../src/launcher.ts'

const cliPath = fileURLToPath(new URL('./fixtures/mock-acp.mjs', import.meta.url))
let root: string
let loginHome: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-codex-launcher-')))
  const home = join(root, 'user')
  loginHome = join(home, '.codex')
  mkdirSync(home)
  vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', home)
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

it('uses the login home without creating it and removes inherited API endpoint, model and key overrides', () => {
  vi.stubEnv('CODEX_HOME', resolve(root, 'some-other-codex'))
  vi.stubEnv('CODEX_API_KEY', 'ambient-codex-api-key')
  vi.stubEnv('OPENAI_API_KEY', 'ambient-openai-api-key')
  vi.stubEnv('OPENAI_BASE_URL', 'https://unit-test.invalid/v1')
  vi.stubEnv('INITIAL_AGENT_MODE', 'workspace-write')
  const login = resolveCodexAcpLauncher({ authMode: 'chatgpt', cliPath })
  expect(login.command).toBe(process.execPath)
  expect(login.args).toEqual([cliPath])
  expect(login.env).toMatchObject({
    CODEX_HOME: loginHome, CODEX_API_KEY: undefined, OPENAI_API_KEY: undefined,
    OPENAI_BASE_URL: undefined, INITIAL_AGENT_MODE: 'read-only', MODEL_PROVIDER: 'openai',
  })
  expect(login.env.DEFAULT_AUTH_REQUEST).toBe('{}')
  expect(JSON.parse(login.env.CODEX_CONFIG ?? '')).toMatchObject({
    forced_login_method: 'chatgpt', model_provider: 'openai', sandbox_mode: 'read-only',
    features: { shell_tool: false }, web_search: 'disabled',
  })
  expect(existsSync(loginHome)).toBe(false)
})

it('creates an isolated API home only after a key is supplied and passes only the resolved credential', () => {
  vi.stubEnv('CODEX_API_KEY', 'ambient-codex-api-key')
  vi.stubEnv('OPENAI_BASE_URL', 'https://unit-test.invalid/v1')
  const codexHome = join(root, 'codex-api-home')
  expect(() => resolveCodexAcpLauncher({ authMode: 'api-key', codexHome, cliPath })).toThrow('Configure the OpenAI API key')
  expect(existsSync(codexHome)).toBe(false)

  const api = resolveCodexAcpLauncher({ authMode: 'api-key', apiKey: 'fixture-openai-key', codexHome, cliPath })
  expect(api.env).toMatchObject({
    CODEX_HOME: realpathSync(codexHome), CODEX_API_KEY: 'fixture-openai-key',
    OPENAI_BASE_URL: undefined, MODEL_PROVIDER: 'openai',
  })
  expect(JSON.parse(api.env.DEFAULT_AUTH_REQUEST ?? '')).toEqual({ methodId: 'api-key' })
  expect(JSON.parse(api.env.CODEX_CONFIG ?? '')).toMatchObject({ forced_login_method: 'api' })
  expect(api.args.join(' ')).not.toContain('fixture-openai-key')
  expect(api.env.CODEX_CONFIG).not.toContain('fixture-openai-key')
})

it('rejects the login home and filesystem aliases to it for API mode', () => {
  mkdirSync(loginHome)
  const alias = join(root, 'linked-codex-home')
  symlinkSync(loginHome, alias, process.platform === 'win32' ? 'junction' : 'dir')
  for (const codexHome of [loginHome, alias]) {
    expect(() => resolveCodexAcpLauncher({
      authMode: 'api-key', apiKey: 'fixture-openai-key', codexHome, cliPath,
    })).toThrow('separate from the ChatGPT login directory')
  }
})
