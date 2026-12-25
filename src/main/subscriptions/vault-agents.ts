import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parse } from 'smol-toml'
import type { VaultAgent, VaultAgentState } from '@shared/ipc'
import { BACKUP_SUFFIX } from '../clients/codex'
import { backupOnce, exists, writeJsonAtomic, writeTextAtomic } from '../fsutil'
import type { Runner } from '../proxy/exec'

/**
 * Adds the agents' vault to Claude Code and Codex, for all projects of the user. The key never goes on a command
 * line: Claude Code's entry (made by its own `mcp add-json`) names a file of ours to read the header from, and
 * Codex's is a marked block at the end of config.toml, as `codex mcp add` cannot set a header.
 */

const NAME = 'vault'

/** Where agents beside the app reach the vault: also in a container, whose public address may lead through an ingress. */
export const localVaultUrl = (port: number): string => `http://127.0.0.1:${port}/mcp/vault`

const MARKER = "# Added by AI Desktop Proxy (agents' vault); disconnect Codex on the API tab to remove it."
const BLOCK = new RegExp(`\\n?${MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n\\[mcp_servers\\.${NAME}\\]\\nurl = .*\\nhttp_headers = .*\\n?`)

export interface VaultAgentsDeps {
  /** The app's data folder, for the file with the header. */
  root: string
  /** Claude Code's user config (~/.claude.json) and Codex's folder. */
  claudeConfig: string
  codexHome: string
  find: (name: string) => Promise<string | null>
  run: Runner
}

type Table = Record<string, unknown>
const table = (v: unknown): Table => v && typeof v === 'object' ? v as Table : {}

/** The config without our server, to check that an edit changed nothing else. */
function others(text: string): Table {
  const config = parse(text) as Table
  const { [NAME]: _, ...servers } = table(config.mcp_servers)
  const { mcp_servers: __, ...rest } = config
  return Object.keys(servers).length ? { ...rest, mcp_servers: servers } : rest
}

export class VaultAgents {
  constructor(private readonly deps: VaultAgentsDeps) {}

  private get headerFile(): string {
    return join(this.deps.root, 'vault-mcp-headers.json')
  }

  /** Claude Code runs this in a shell. */
  private get helper(): string {
    return `cat '${this.headerFile.replaceAll("'", `'\\''`)}'`
  }

  private get codexConfig(): string {
    return join(this.deps.codexHome, 'config.toml')
  }

  private read(file: string): Promise<string> {
    return fs.readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return ''; throw err })
  }

  private async entry(agent: VaultAgent): Promise<{ entry: Table | null; ours: boolean }> {
    const text = await this.read(agent === 'claude' ? this.deps.claudeConfig : this.codexConfig)
    const servers = agent === 'claude' ? table(JSON.parse(text || '{}')).mcpServers : (parse(text) as Table).mcp_servers
    const found = table(servers)[NAME]
    const entry = found ? table(found) : null
    return { entry, ours: agent === 'claude' ? entry?.headersHelper === this.helper : BLOCK.test(text) }
  }

  async state(url: string, key: string): Promise<Record<VaultAgent, VaultAgentState>> {
    const one = async (agent: VaultAgent): Promise<VaultAgentState> => {
      try {
        if (!(agent === 'claude' ? await this.deps.find('claude') : await exists(this.deps.codexHome))) return 'missing'
        const { entry, ours } = await this.entry(agent)
        if (!entry) return 'off'
        const header = ours && agent === 'claude' ? table(JSON.parse(await this.read(this.headerFile) || '{}'))
          : table(agent === 'claude' ? entry.headers : entry.http_headers)
        if (entry.url === url && header.Authorization === `Bearer ${key}`) return ours ? 'on' : 'by-hand'
        return ours ? 'stale' : 'foreign'
      } catch { return 'unreadable' }
    }
    const [claude, codex] = await Promise.all([one('claude'), one('codex')])
    return { claude, codex }
  }

  /** Adds the server, or updates the entry the app made. */
  async connect(agent: VaultAgent, url: string, key: string): Promise<void> {
    const { entry, ours } = await this.entry(agent)
    if (entry && !ours) throw new Error(`${agent === 'claude' ? 'Claude Code' : 'Codex'} already has an MCP server named "${NAME}" that this app did not add; remove it there first`)
    if (agent === 'claude') {
      await writeJsonAtomic(this.headerFile, { Authorization: `Bearer ${key}` })
      if (entry?.url === url) return
      if (entry) await this.claude(['mcp', 'remove', '--scope', 'user', NAME])
      return this.claude(['mcp', 'add-json', '--scope', 'user', NAME, JSON.stringify({ type: 'http', url, headersHelper: this.helper })])
    }
    if (!(await exists(this.deps.codexHome))) throw new Error('Codex is not installed')
    await this.editCodex((text) => {
      const rest = text.replace(BLOCK, '')
      const block = `${MARKER}\n[mcp_servers.${NAME}]\nurl = ${JSON.stringify(url)}\nhttp_headers = { Authorization = ${JSON.stringify(`Bearer ${key}`)} }\n`
      return `${rest}${!rest || rest.endsWith('\n') ? '' : '\n'}${rest ? '\n' : ''}${block}`
    })
  }

  /** Removes the entry the app made; anything else stays. */
  async disconnect(agent: VaultAgent): Promise<void> {
    if (!(await this.entry(agent)).ours) return
    if (agent === 'codex') return this.editCodex((text) => text.replace(BLOCK, ''))
    await this.claude(['mcp', 'remove', '--scope', 'user', NAME])
    await fs.rm(this.headerFile, { force: true })
  }

  private async claude(args: string[]): Promise<void> {
    const claude = await this.deps.find('claude')
    if (!claude) throw new Error('Claude Code is not installed')
    const { code, stdout, stderr } = await this.deps.run(claude, args)
    if (code !== 0) throw new Error(`claude mcp: ${(stderr || stdout).trim() || `exit code ${code}`}`)
  }

  private async editCodex(edit: (text: string) => string): Promise<void> {
    const before = await this.read(this.codexConfig)
    const after = edit(before)
    // Lines added inside our block would otherwise end up in the table above it.
    if (!isDeepStrictEqual(others(before), others(after)) || (!BLOCK.test(after) && table((parse(after) as Table).mcp_servers)[NAME])) {
      throw new Error(`the "${NAME}" server in ${this.codexConfig} was edited by hand; remove it there`)
    }
    await backupOnce(this.codexConfig, this.codexConfig + BACKUP_SUFFIX)
    // Before the key goes in, as the write keeps the file's mode (a new file is private anyway).
    if (BLOCK.test(after) && (await exists(this.codexConfig))) {
      const { mode } = await fs.stat(this.codexConfig)
      if (mode & 0o077) await fs.chmod(this.codexConfig, mode & 0o700)
    }
    await writeTextAtomic(this.codexConfig, after)
  }
}
