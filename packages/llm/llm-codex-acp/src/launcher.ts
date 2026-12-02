/** Resolve the pinned Codex ACP entry and an explicit child authentication environment. */
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { extname, isAbsolute, resolve } from 'node:path'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'

/** Authentication and permission choices for one ACP child. */
export interface CodexAcpLauncherOptions {
  readonly authMode: 'chatgpt' | 'api-key'
  /** Resolved credential supplied by the plugin's credential service for API mode. */
  readonly apiKey?: string | undefined
  /** API mode requires a dedicated absolute home. Login mode defaults to the normal Codex home. */
  readonly codexHome?: string | undefined
  /** Optional absolute ACP script or executable. Empty selects the pinned package dependency. */
  readonly cliPath?: string | undefined
  /** Optional absolute Node executable used for a JavaScript ACP entry. Empty uses the current runtime. */
  readonly nodePath?: string | undefined
  /** Native Codex sandbox preset. Omitted selects read-only. */
  readonly mode?: 'read-only' | 'workspace-write'
  /** Allow Codex's own command and web tools for a delegated native agent. Omitted disables them. */
  readonly nativeTools?: boolean
}

/** Fully resolved argv and environment handed to the subprocess service. */
export interface CodexAcpLauncher {
  readonly command: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly authMode: 'chatgpt' | 'api-key'
  readonly mode: 'read-only' | 'workspace-write'
}

const require = createRequire(import.meta.url)

function requireFile(path: string, label: string): string {
  if (!isAbsolute(path) || !existsSync(path) || !statSync(path).isFile()) {
    throw new Error(`Configure an existing absolute ${label} path.`)
  }
  return resolve(path)
}

/**
 * Resolve the adapter without shell wrappers or runtime dependency installation.
 * @param options - child authentication, home, ACP entry and sandbox preset.
 * @returns the child executable, argument list and scrubbed environment.
 */
export function resolveCodexAcpLauncher(options: CodexAcpLauncherOptions): CodexAcpLauncher {
  let entry = options.cliPath?.trim()
  if (!entry) {
    try {
      entry = require.resolve('@agentclientprotocol/codex-acp')
    } catch (error: unknown) {
      throw new Error('Install the pinned Codex ACP dependency before starting this provider.', { cause: error })
    }
  }
  entry = requireFile(entry, 'Codex ACP')
  const extension = extname(entry).toLowerCase()
  if (['.cmd', '.bat', '.ps1', '.sh'].includes(extension)) {
    throw new Error('Select the Codex ACP JavaScript entry or native executable.')
  }
  const node = options.nodePath?.trim() || process.execPath
  const isScript = ['.js', '.mjs', '.cjs'].includes(extension)
  const command = isScript ? requireFile(node, 'Node.js') : entry
  const mode = options.mode ?? 'read-only'
  const normalHome = resolve(homedir(), '.codex')
  const chosenHome = options.codexHome?.trim() || (options.authMode === 'chatgpt' ? normalHome : '')
  if (!chosenHome || !isAbsolute(chosenHome)) {
    throw new Error('Codex API ACP requires a dedicated absolute Codex home directory.')
  }
  let codexHome = resolve(chosenHome)
  const loginHome = existsSync(normalHome) ? realpathSync(normalHome) : normalHome
  if (existsSync(codexHome)) codexHome = realpathSync(codexHome)
  const sameLoginHome = process.platform === 'win32'
    ? codexHome.toLowerCase() === loginHome.toLowerCase()
    : codexHome === loginHome
  if (options.authMode === 'api-key' && sameLoginHome) {
    throw new Error('Choose a dedicated Codex API home separate from the ChatGPT login directory.')
  }
  if (options.authMode === 'api-key' && !options.apiKey?.trim()) {
    throw new Error('Configure the OpenAI API key in DSH Models before using Codex API (ACP).')
  }
  if (options.authMode === 'api-key') {
    try {
      mkdirSync(codexHome, { recursive: true })
      codexHome = realpathSync(codexHome)
    } catch (error: unknown) {
      throw new Error('Could not initialize the dedicated Codex API home directory.', { cause: error })
    }
    const sameCanonicalHome = process.platform === 'win32'
      ? codexHome.toLowerCase() === loginHome.toLowerCase()
      : codexHome === loginHome
    if (sameCanonicalHome) {
      throw new Error('Choose a dedicated Codex API home separate from the ChatGPT login directory.')
    }
  }

  const env: NodeJS.ProcessEnv = scrubbedParentEnv()
  // Tombstones also remove these names from the subprocess service's ambient base.
  for (const key of Object.keys(process.env)) {
    if (/^(?:CODEX_|OPENAI_|MODEL_PROVIDER$|DEFAULT_AUTH_REQUEST$|INITIAL_AGENT_MODE$|APP_SERVER_LOGS$|NO_BROWSER$)/i.test(key)) {
      env[key] = undefined
    }
  }
  env.CODEX_HOME = codexHome
  env.MODEL_PROVIDER = 'openai'
  env.NO_BROWSER = '1'
  env.INITIAL_AGENT_MODE = mode
  env.CODEX_CONFIG = JSON.stringify({
    model_provider: 'openai',
    sandbox_mode: mode,
    approval_policy: 'never',
    forced_login_method: options.authMode === 'api-key' ? 'api' : 'chatgpt',
    ...(options.nativeTools === true ? {} : { features: { shell_tool: false, apps: false, plugins: false }, web_search: 'disabled' }),
  })
  env.DEFAULT_AUTH_REQUEST = options.authMode === 'api-key' ? JSON.stringify({ methodId: 'api-key' }) : '{}'
  if (options.authMode === 'api-key') env.CODEX_API_KEY = options.apiKey
  return { command, args: isScript ? [entry] : [], env, authMode: options.authMode, mode }
}
