import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic, writeTextAtomic } from '../fsutil'

/**
 * Agents for JetBrains AI Assistant that answer through the local API. The IDE starts ACP agents listed in
 * ~/.jetbrains/acp.json with their own environment; the IDE's own "API Key" sign-in never reaches a local
 * provider, so these entries point the agents at the API directly. Codex reads its provider (with the key)
 * from a CODEX_HOME the app keeps; Claude Agent checks for a key in its environment before it starts, so its
 * key is in the entry itself.
 */

/** Packages the IDE runs with npx, the versions its own agent registry ships. */
export const ACP_PACKAGES = {
  codex: '@agentclientprotocol/codex-acp@2.15.0',
  claude: '@agentclientprotocol/claude-agent-acp@0.117.1'
} as const

/** Names the agents have in the IDE's agent menu (keys of agent_servers). */
export const ACP_NAMES = { codex: 'Codex (AI Desktop Proxy)', claude: 'Claude Agent (AI Desktop Proxy)' } as const

/** In each entry's environment: marks the entries this app wrote, the only ones it changes or removes. */
const MARK = 'AI_DESKTOP_PROXY'

export interface JetbrainsTarget {
  /** The API's address, e.g. http://127.0.0.1:8879. */
  base: string
  key: string
  /** Model Codex asks for ('' leaves Codex's default, which a ChatGPT login may not have). */
  codexModel: string
}

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v)

export class JetbrainsAgents {
  /** `root` is the app's own folder for the agents (their CODEX_HOME and CLAUDE_CONFIG_DIR). */
  constructor(private readonly o: { home: string; root: string }) {}

  get file(): string {
    return join(this.o.home, '.jetbrains', 'acp.json')
  }

  /** Writes the agents for `target`, or removes the app's entries when it is null. */
  async apply(target: JetbrainsTarget | null): Promise<void> {
    let config: Json = {}
    let text: string | null = null
    try {
      text = await fs.readFile(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    if (text !== null && text.trim()) {
      let parsed: unknown
      try { parsed = JSON.parse(text) } catch { throw new Error(`${this.file} is not valid JSON; fix it, then try again`) }
      if (!isObject(parsed)) throw new Error(`${this.file} does not hold a JSON object`)
      config = parsed
    }
    if (config.agent_servers !== undefined && !isObject(config.agent_servers)) throw new Error(`agent_servers in ${this.file} is not an object`)
    const servers: Json = { ...(config.agent_servers as Json | undefined) }
    const ours = (name: string): boolean => isObject(servers[name]) && isObject((servers[name] as Json).env) && ((servers[name] as Json).env as Json)[MARK] === '1'

    for (const name of Object.values(ACP_NAMES)) {
      if (servers[name] !== undefined && !ours(name)) throw new Error(`${this.file} already has an agent named "${name}" that this app did not write`)
    }
    if (target) {
      const codexHome = join(this.o.root, 'codex')
      const claudeDir = join(this.o.root, 'claude')
      await fs.mkdir(claudeDir, { recursive: true, mode: 0o700 })
      await writeTextAtomic(join(codexHome, 'config.toml'), codexConfig(target))
      servers[ACP_NAMES.codex] = { command: 'npx', args: ['--yes', ACP_PACKAGES.codex], env: { CODEX_HOME: codexHome, [MARK]: '1' } }
      servers[ACP_NAMES.claude] = {
        command: 'npx', args: ['--yes', ACP_PACKAGES.claude],
        env: { CLAUDE_CONFIG_DIR: claudeDir, ANTHROPIC_BASE_URL: target.base, ANTHROPIC_AUTH_TOKEN: target.key, ANTHROPIC_API_KEY: '', [MARK]: '1' }
      }
    } else {
      if (text === null) return
      for (const name of Object.values(ACP_NAMES)) delete servers[name]
    }
    const next: Json = { ...config, agent_servers: servers }
    if (!Object.keys(servers).length && config.agent_servers === undefined) delete next.agent_servers
    if (text === null || JSON.stringify(next) !== JSON.stringify(config)) await writeJsonAtomic(this.file, next)
    // Claude Agent's entry holds the API key: nobody else may read the file then.
    if (target) {
      const mode = (await fs.stat(this.file)).mode & 0o777
      if (mode & 0o077) await fs.chmod(this.file, mode & 0o700)
    }
  }
}

/** Codex's config in the app's CODEX_HOME: the local API as its only provider. */
export function codexConfig(t: JetbrainsTarget): string {
  return [
    '# Written by AI Desktop Proxy for its JetBrains agent; rewritten when the API settings change.',
    ...(t.codexModel ? [`model = ${JSON.stringify(t.codexModel)}`] : []),
    'model_provider = "ai-desktop-proxy"',
    '',
    '[model_providers.ai-desktop-proxy]',
    'name = "AI Desktop Proxy"',
    `base_url = ${JSON.stringify(`${t.base}/v1`)}`,
    'wire_api = "responses"',
    `experimental_bearer_token = ${JSON.stringify(t.key)}`,
    ''
  ].join('\n')
}
