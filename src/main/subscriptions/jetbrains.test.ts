import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ACP_NAMES, ACP_PACKAGES, JetbrainsAgents } from './jetbrains'

let dir: string
let agents: JetbrainsAgents
const target = { base: 'http://127.0.0.1:8879', key: 'adp-key', claudeConfigDir: '/selected/profile', codexModel: 'gpt-6-luna' }
const file = (): string => join(dir, 'home', '.jetbrains', 'acp.json')
const read = async (): Promise<Record<string, any>> => JSON.parse(await fs.readFile(file(), 'utf8'))

beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'adp-jetbrains-'))
  agents = new JetbrainsAgents({ home: join(dir, 'home'), root: join(dir, 'data', 'jetbrains') })
})
afterEach(() => fs.rm(dir, { recursive: true, force: true }))

describe('JetbrainsAgents', () => {
  it('adds both agents next to the user\'s settings and agents, and takes only its own out again', async () => {
    await fs.mkdir(join(dir, 'home', '.jetbrains'), { recursive: true })
    const own = { default_mcp_settings: { use_idea_mcp: true }, agent_servers: { Mine: { command: 'my-agent' } } }
    await fs.writeFile(file(), JSON.stringify(own), { mode: 0o664 })
    await agents.apply(target)
    expect((await fs.stat(file())).mode & 0o777).toBe(0o600)
    const written = await read()
    expect(written.default_mcp_settings).toEqual(own.default_mcp_settings)
    expect(written.agent_servers.Mine).toEqual(own.agent_servers.Mine)
    const codex = written.agent_servers[ACP_NAMES.codex]
    expect(codex).toMatchObject({ command: 'npx', args: ['--yes', ACP_PACKAGES.codex] })
    expect(codex.env.CODEX_HOME).toBe(join(dir, 'data', 'jetbrains', 'codex'))
    expect(JSON.stringify(codex)).not.toContain('adp-key')
    expect(written.agent_servers[ACP_NAMES.claude].env).toMatchObject({
      CLAUDE_CONFIG_DIR: '/selected/profile', ANTHROPIC_BASE_URL: 'http://127.0.0.1:8879', ANTHROPIC_AUTH_TOKEN: '',
      ANTHROPIC_API_KEY: '', ANTHROPIC_CUSTOM_HEADERS: 'x-adp-api-key: adp-key'
    })
    const toml = parseToml(await fs.readFile(join(codex.env.CODEX_HOME, 'config.toml'), 'utf8')) as Record<string, any>
    expect(toml).toMatchObject({
      model: 'gpt-6-luna', model_provider: 'ai-desktop-proxy',
      model_providers: { 'ai-desktop-proxy': { base_url: 'http://127.0.0.1:8879/v1', wire_api: 'responses', experimental_bearer_token: 'adp-key' } }
    })

    await agents.apply(null)
    expect(await read()).toEqual(own)
  })

  it('creates the file when there is none, and leaves no file behind when off', async () => {
    await agents.apply(null)
    await expect(fs.access(file())).rejects.toThrow()
    await agents.apply(target)
    expect(Object.keys((await read()).agent_servers)).toEqual([ACP_NAMES.codex, ACP_NAMES.claude])
    await agents.apply({ ...target, key: 'new-key' })
    expect((await read()).agent_servers[ACP_NAMES.claude].env.ANTHROPIC_CUSTOM_HEADERS).toBe('x-adp-api-key: new-key')
  })

  it('writes AIR\'s list too only while AIR is installed, and one broken file does not stop the other', async () => {
    const air = join(dir, 'home', '.config', 'JetBrains', 'Air', 'acp.json')
    await agents.apply(target)
    await expect(fs.access(join(dir, 'home', '.config'))).rejects.toThrow()

    await fs.mkdir(join(dir, 'home', '.config', 'JetBrains', 'Air'), { recursive: true })
    const own = { agent_servers: { '': { command: '', args: [], env: {} } } }
    await fs.writeFile(air, JSON.stringify(own), { mode: 0o664 })
    await agents.apply(target)
    const written = JSON.parse(await fs.readFile(air, 'utf8'))
    expect(written.agent_servers['']).toEqual(own.agent_servers[''])
    expect(written.agent_servers[ACP_NAMES.claude]).toEqual((await read()).agent_servers[ACP_NAMES.claude])
    expect((await fs.stat(air)).mode & 0o777).toBe(0o600)

    await fs.writeFile(file(), '{ broken')
    await expect(agents.apply(null)).rejects.toThrow(/not valid JSON/)
    expect(JSON.parse(await fs.readFile(air, 'utf8'))).toEqual(own)
  })

  it('writes nothing over a file it cannot parse or an agent of the same name it did not write', async () => {
    await fs.mkdir(join(dir, 'home', '.jetbrains'), { recursive: true })
    await fs.writeFile(file(), '{ broken')
    await expect(agents.apply(target)).rejects.toThrow(/not valid JSON/)
    expect(await fs.readFile(file(), 'utf8')).toBe('{ broken')

    const theirs = { agent_servers: { [ACP_NAMES.codex]: { command: 'other' } } }
    await fs.writeFile(file(), JSON.stringify(theirs))
    await expect(agents.apply(target)).rejects.toThrow(/did not write/)
    await expect(agents.apply(null)).rejects.toThrow(/did not write/)
    expect(await read()).toEqual(theirs)
  })
})
