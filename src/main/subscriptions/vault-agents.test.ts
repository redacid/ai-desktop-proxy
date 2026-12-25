import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { VaultAgents } from './vault-agents'

const URL = 'http://127.0.0.1:8879/mcp/vault'
let dir: string
let calls: string[][]
let agents: VaultAgents
const claudeConfig = (): string => join(dir, '.claude.json')
const codexConfig = (): string => join(dir, '.codex', 'config.toml')

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "adp-agent's-"))
  await mkdir(join(dir, '.codex'))
  calls = []
  agents = new VaultAgents({
    root: dir, claudeConfig: claudeConfig(), codexHome: join(dir, '.codex'), find: async (n) => `/bin/${n}`,
    // What `claude mcp add-json` and `remove` do to the user config.
    run: async (_cmd, args) => {
      calls.push(args)
      await writeFile(claudeConfig(), JSON.stringify({ mcpServers: args[1] === 'add-json' ? { vault: JSON.parse(args[5]) } : {} }))
      return { code: 0, stdout: '', stderr: '' }
    }
  })
})
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('VaultAgents', () => {
  it('adds, updates and removes the Codex block, leaving the rest as it was', async () => {
    const before = '# mine\nmodel = "x"\n\n[mcp_servers.idea]\nurl = "http://127.0.0.1:1/"'
    await writeFile(codexConfig(), before)
    await chmod(codexConfig(), 0o644)
    await agents.connect('codex', URL, 'k1')
    expect(await agents.state(URL, 'k1')).toMatchObject({ codex: 'on' })
    expect((await stat(codexConfig())).mode & 0o777).toBe(0o600)
    expect(await agents.state(URL, 'k2')).toMatchObject({ codex: 'stale' })
    await agents.connect('codex', URL, 'k2')
    expect(await agents.state(URL, 'k2')).toMatchObject({ codex: 'on' })
    expect((await readFile(codexConfig(), 'utf8')).match(/mcp_servers\.vault/g)).toHaveLength(1)
    await agents.disconnect('codex')
    expect((await readFile(codexConfig(), 'utf8')).trimEnd()).toBe(before)
  })

  it('does not touch a server it did not add, a block edited by hand or a broken file', async () => {
    const theirs = `[mcp_servers.vault]\nurl = "${URL}"\nhttp_headers = { Authorization = "Bearer k" }\n`
    await writeFile(codexConfig(), theirs)
    expect(await agents.state(URL, 'k')).toMatchObject({ codex: 'by-hand' })
    expect(await agents.state(URL, 'other')).toMatchObject({ codex: 'foreign' })
    await expect(agents.connect('codex', URL, 'k')).rejects.toThrow(/did not add/)
    await agents.disconnect('codex')
    expect(await readFile(codexConfig(), 'utf8')).toBe(theirs)

    await writeFile(codexConfig(), '[a]\nb = 1\n')
    await agents.connect('codex', URL, 'k')
    const edited = await readFile(codexConfig(), 'utf8') + 'enabled = false\n'
    await writeFile(codexConfig(), edited)
    await expect(agents.disconnect('codex')).rejects.toThrow(/edited by hand/)
    expect(await readFile(codexConfig(), 'utf8')).toBe(edited)

    await writeFile(codexConfig(), 'not toml [')
    expect(await agents.state(URL, 'k')).toMatchObject({ codex: 'unreadable' })
    await expect(agents.connect('codex', URL, 'k')).rejects.toThrow()
    expect(await readFile(codexConfig(), 'utf8')).toBe('not toml [')
  })

  it('adds the vault to Claude Code for all projects, with the key in a private file and not on the command line', async () => {
    expect(await agents.state(URL, 'k1')).toMatchObject({ claude: 'off' })
    await agents.connect('claude', URL, 'k1')
    expect(calls[0].slice(0, 5)).toEqual(['mcp', 'add-json', '--scope', 'user', 'vault'])
    expect(JSON.stringify(calls)).not.toContain('k1')
    expect(await agents.state(URL, 'k1')).toMatchObject({ claude: 'on' })
    const file = join(dir, 'vault-mcp-headers.json')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    await agents.connect('claude', URL, 'k2')
    expect(await agents.state(URL, 'k2')).toMatchObject({ claude: 'on' })
    await agents.disconnect('claude')
    expect(await agents.state(URL, 'k2')).toMatchObject({ claude: 'off' })
    await expect(stat(file)).rejects.toThrow()
  })
})
