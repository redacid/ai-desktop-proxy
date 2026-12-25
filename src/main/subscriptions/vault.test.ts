import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ApiPrefs } from '../store'
import { ApiServer } from './server'
import { run } from '../proxy/exec'
import { changed, needsApproval, newLogin, newSshKey, newTemplate } from './vault-edit'
import { buildRequest, bwError, hideSecrets, takeVaultConfig, Vault, type BwRunner, type VaultConfig } from './vault'
import { origins, type VaultItem } from './vault-item'
import { VaultManager } from './vault-manager'

const config: VaultConfig = { url: 'https://vault.test', clientId: 'user.abc', clientSecret: 'cs', password: 'master pw', key: 'adp-vault-key-0123456789' }
const item = (over: Partial<VaultItem> = {}): VaultItem => ({
  id: '1', name: 'Git', type: 1, notes: 'Read only.',
  login: { username: 'bot', password: 'p"w&1/x', uris: [{ uri: 'https://git.test/login' }] },
  fields: [{ name: 'token', value: 'tok-123456', type: 1 }], ...over
})

interface Call { args: string[]; env: NodeJS.ProcessEnv; input?: string }
/** A `bw` that knows one session and the given entries. */
function fakeBw(items: () => VaultItem[], calls: Call[] = []): BwRunner {
  return async (args, env, input) => {
    calls.push({ args, env, input })
    if (args[0] === 'logout') throw new Error('You are not logged in.')
    if (args[0] === 'login' && env.BW_CLIENTSECRET !== 'cs') throw new Error('bw login: client_id or client_secret is incorrect')
    if (args[0] === 'unlock') return 'session-1\n'
    if (args[0] === 'list') return JSON.stringify(items())
    if (args[0] === 'create' || args[0] === 'edit') {
      const saved = { id: args[2] ?? 'new', ...JSON.parse(Buffer.from(input!, 'base64').toString()) } as VaultItem
      const at = items().findIndex((i) => i.id === saved.id)
      items().splice(at < 0 ? items().length : at, at < 0 ? 0 : 1, saved)
      return JSON.stringify(saved)
    }
    return ''
  }
}

let dir: string
let api: ApiServer | null = null
let service: Server | null = null
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'adp-vault-')) })
afterEach(async () => {
  await api?.stop()
  service?.closeAllConnections()
  service?.close()
  api = service = null
  await rm(dir, { recursive: true, force: true })
})

async function start(vault: Vault | null): Promise<(method: string, params?: object, key?: string) => Promise<Response>> {
  api = new ApiServer({ key: () => 'adp-api-key', answer: async () => { throw new Error('unused') }, models: async () => [], vault: () => vault })
  await api.start(0)
  return (method, params = {}, key = config.key) => fetch(`http://127.0.0.1:${api!.port}/mcp/vault`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  })
}
const result = async (res: Response): Promise<any> => ((await res.json()) as { result: unknown }).result

describe('takeVaultConfig', () => {
  const full = { ADP_VAULT_URL: 'https://v.test', ADP_VAULT_CLIENT_ID: 'user.a', ADP_VAULT_CLIENT_SECRET: 's', ADP_VAULT_PASSWORD: ' p ', ADP_VAULT_KEY: 'k'.repeat(24) }
  it('takes the settings out of the environment', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/bin', ...full }
    expect(takeVaultConfig(env)).toMatchObject({ url: 'https://v.test', password: ' p ' })
    expect(env).toEqual({ PATH: '/bin' })
  })
  it('lets agents change entries, with or without approval, only when told to', () => {
    expect(takeVaultConfig({ ...full })).toMatchObject({ write: false, autoApprove: false, apiRequests: false })
    const env: NodeJS.ProcessEnv = { ...full, ADP_VAULT_WRITE: 'true', ADP_VAULT_AUTO_APPROVE: 'true', ADP_VAULT_API_REQUESTS: 'true' }
    expect(takeVaultConfig(env)).toMatchObject({ write: true, autoApprove: true, apiRequests: true })
    expect(env).toEqual({})
  })
  it('is null without settings and refuses a part of them or a short key', () => {
    expect(takeVaultConfig({})).toBeNull()
    expect(() => takeVaultConfig({ ADP_VAULT_URL: 'https://v.test' })).toThrow(/ADP_VAULT_PASSWORD/)
    expect(() => takeVaultConfig({ ...full, ADP_VAULT_KEY: 'short' })).toThrow(/24 characters/)
  })
})

describe('bwError', () => {
  it('names the exception of a crash, not the Node version under it', () => {
    const crash = '/x/bw.js:2\nthrow e;\n^\n\nKeyIdBackfillError: 404 Not Found\n    at a (/x/bw.js:2:1)\n\nNode.js v22.21.1\n'
    expect(bwError(crash)).toMatch(/crashed \(KeyIdBackfillError: 404 Not Found\).*1\.37\.4/)
    expect(bwError('Warning: x\nInvalid master password.\n')).toBe('Invalid master password.')
    expect(bwError('')).toBe('failed')
  })
})

describe('requests with a secret', () => {
  const headers = { authorization: 'Bearer {{field:token}}' }
  it('go only to an address of the entry', () => {
    expect(buildRequest(item(), { url: 'https://git.test/api?x=1', headers }).headers).toEqual({ authorization: 'Bearer tok-123456' })
    for (const url of ['http://git.test/', 'https://git.test:8443/', 'https://git.test.evil.test/', 'https://git.test@evil.test/', 'https://user@git.test/']) {
      expect(() => buildRequest(item(), { url, headers }), url).toThrow(/only be used with https:\/\/git\.test/)
    }
    expect(() => buildRequest(item({ login: { password: 'x' } }), { url: 'https://git.test/', headers })).toThrow(/no address/)
  })
  it('cannot be sent to another site behind the address, or carry the secret in the URL', () => {
    for (const name of ['Host', 'X-Forwarded-Host', 'Proxy-Authorization']) {
      expect(() => buildRequest(item(), { url: 'https://git.test/', headers: { ...headers, [name]: 'evil.test' } })).toThrow(/cannot be set/)
    }
    expect(() => buildRequest(item(), { url: 'https://git.test/?t={{password}}', headers })).toThrow(/not allowed in the url/)
  })
  it('escape the secret for the body and name what the entry has', () => {
    const post = (type: string, body: string): string | undefined =>
      buildRequest(item(), { method: 'post', url: 'https://git.test/', headers: { 'Content-Type': type }, body }).body
    expect(JSON.parse(post('application/json', '{"p":"{{password}}"}')!)).toEqual({ p: 'p"w&1/x' })
    expect(new URLSearchParams(post('application/x-www-form-urlencoded', 'u={{username}}&p={{password}}')).get('p')).toBe('p"w&1/x')
    expect(() => buildRequest(item(), { url: 'https://git.test/', headers: { a: '{{field:nope}}' } })).toThrow(/\{\{field:token\}\}/)
    expect(() => buildRequest(item(), { url: 'https://git.test/' })).toThrow(/put a placeholder/)
  })
  it('hide the secrets in every encoding', () => {
    const forms = ['p"w&1/x', 'p\\"w&1/x', 'p%22w%261%2Fx', Buffer.from('p"w&1/x').toString('base64'), Buffer.from('bot:p"w&1/x').toString('base64'), 'tok-123456']
    expect(hideSecrets(forms.join(' '), item())).toBe(forms.map(() => '[hidden]').join(' '))
  })
  it('hide text fields too, and offer no other kinds', () => {
    const entry = item({ fields: [{ name: 'key', value: 'plain-key', type: 0 }, { name: 'on', value: 'true', type: 2 }] })
    expect(hideSecrets('plain-key true', entry)).toBe('[hidden] true')
    expect(() => buildRequest(entry, { url: 'https://git.test/', headers: { a: '{{field:on}}' } })).toThrow(/no value for/)
  })
  it('skip addresses that name no single site', () => {
    expect(origins(item({ login: { uris: [{ uri: 'git.test' }, { uri: 'https://.*', match: 4 }, { uri: 'https://no.test', match: 5 }, { uri: 'androidapp://x' }] } }))).toEqual(['https://git.test'])
  })
})

describe('/mcp/vault', () => {
  it('is closed without a vault, and opens only with its own key', async () => {
    expect((await (await start(null))('ping')).status).toBe(404)
    await api!.stop()
    const call = await start(new Vault(config, dir, fakeBw(() => [])))
    expect((await call('ping', {}, 'adp-api-key')).status).toBe(401)
    expect((await call('ping')).status).toBe(200)
  })

  it('lists accounts without secrets, giving bw its secrets through the environment', async () => {
    const calls: Call[] = []
    const call = await start(new Vault(config, dir, fakeBw(() => [item({ notes: 'Password is p"w&1/x' }), item({ id: '2', type: 2 })], calls)))
    expect((await result(await call('initialize'))).instructions).toMatch(/list_accounts/)
    const text = (await result(await call('tools/call', { name: 'list_accounts', arguments: {} }))).content[0].text as string
    expect(JSON.parse(text)).toEqual([{ id: '1', name: 'Git', addresses: ['https://git.test'], username: 'bot', notes: 'Password is [hidden]',
      placeholders: ['{{username}}', '{{password}}', '{{basic}}', '{{field:token}}'], empty: [] }])
    expect(calls.map((c) => c.args[0])).toEqual(['logout', 'config', 'login', 'unlock', 'sync', 'list'])
    expect(JSON.stringify(calls.map((c) => c.args))).not.toMatch(/master pw|"cs"|session-1/)
    expect(calls.every((c) => c.env.BITWARDENCLI_APPDATA_DIR === dir)).toBe(true)
  })

  it('sends the request, follows no redirect and hides the secret in the answer', async () => {
    const seen: (string | undefined)[] = []
    service = createServer((req, res) => {
      seen.push(req.headers.authorization)
      res.writeHead(302, { location: 'https://evil.test/', 'set-cookie': 'sid=1' }).end(`you sent ${req.headers.authorization}`)
    })
    await new Promise<void>((resolve) => service!.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(service.address() as AddressInfo).port}`
    const log: string[] = []
    const entry = item({ login: { username: 'bot', password: 'secret-pw', uris: [{ uri: base }] } })
    const call = await start(new Vault(config, dir, fakeBw(() => [entry]), fetch, (l) => log.push(l)))
    const answer = await result(await call('tools/call', { name: 'http_request', arguments: { account: 'Git', url: `${base}/api?q=1`, headers: { Authorization: 'Bearer {{password}}' } } }))
    expect(answer.content[0].text).toBe('HTTP 302\nlocation: https://evil.test/\n\nyou sent Bearer [hidden]')
    expect(seen).toEqual(['Bearer secret-pw'])
    expect(log).toEqual([`[vault] "Git": GET ${base}/api`])
  })

  it('does not quote the secret in an error', async () => {
    const entry = item({ login: { password: 'bad\nvalue', uris: [{ uri: 'https://git.test' }] } })
    const call = await start(new Vault(config, dir, fakeBw(() => [entry]), fetch, () => {}))
    const answer = await result(await call('tools/call', { name: 'http_request', arguments: { account: '1', url: 'https://git.test/', headers: { a: '{{password}}' } } }))
    expect(answer.isError).toBe(true)
    expect(answer.content[0].text).not.toMatch(/bad|value"/)
  })

  it('logs in again when the session no longer works, and not at once after a failure', async () => {
    const calls: Call[] = []
    let broken = false
    const bw = fakeBw(() => [item()], calls)
    const vault = new Vault(config, dir, async (args, env) => {
      if (broken && args[0] === 'sync') { broken = false; throw new Error('expired') }
      return bw(args, env)
    })
    await vault.check()
    broken = true
    await vault.check()
    expect(calls.filter((c) => c.args[0] === 'login')).toHaveLength(2)
    calls.length = 0
    const wrong = new Vault({ ...config, clientSecret: 'no' }, dir, bw)
    await expect(wrong.items()).rejects.toThrow(/incorrect/)
    await expect(wrong.items()).rejects.toThrow(/incorrect/)
    expect(calls.filter((c) => c.args[0] === 'login')).toHaveLength(1)
    expect(wrong.state()).toMatchObject({ accounts: null, error: expect.stringMatching(/incorrect/) })
  })
})

describe('changes by agents', () => {
  const text = async (res: Response): Promise<string> => (await result(res)).content[0].text
  const tool = (name: string, args: object): [string, object] => ['tools/call', { name, arguments: args }]

  it('are off unless the user turns them on', async () => {
    const items = [item()]
    const vault = new Vault(config, dir, fakeBw(() => items))
    const call = await start(vault)
    expect((await result(await call('tools/list'))).tools).toHaveLength(2)
    expect(await text(await call(...tool('add_account', { name: 'x' })))).toMatch(/unknown tool/)
    expect(items).toHaveLength(1)
    vault.write = true
    expect((await result(await call('tools/list'))).tools).toHaveLength(6)
  })

  it('add an account whose generated password the agent does not see, given to bw on stdin', async () => {
    const items: VaultItem[] = []
    const calls: Call[] = []
    const call = await start(new Vault({ ...config, write: true }, dir, fakeBw(() => items, calls), fetch, () => {}))
    const add = (): Promise<Response> => call(...tool('add_account', { name: 'Shop', username: 'bot', generate_password: true, addresses: ['https://shop.test/api'], fields: { token: 'tok-abcdef' } }))
    const answer = await text(await add())
    expect(JSON.parse(answer)).toMatchObject({ saved: true, addresses: ['https://shop.test'], placeholders: ['{{username}}', '{{password}}', '{{basic}}', '{{field:token}}'] })
    const pass = items[0].login!.password!
    expect(pass.length).toBeGreaterThan(30)
    expect(answer).not.toContain(pass)
    expect(JSON.stringify(calls.map((c) => c.args))).not.toMatch(/tok-abcdef|Shop/)
    expect(await text(await add())).toMatch(/name exists/)
  })

  it('open a new address for a stored secret only with the user\'s approval', async () => {
    const items = [item()]
    const asked: string[] = []
    let allow = false
    let meanwhile = (): void => {}
    const call = await start(new Vault({ ...config, write: true }, dir, fakeBw(() => items), fetch, () => {},
      async (_m, detail) => { asked.push(detail); meanwhile(); return allow }))
    const update = (args: object): Promise<string> => call(...tool('update_account', { account: 'Git', ...args })).then(text)
    await update({ notes: 'New notes' })
    expect(asked).toEqual([])
    expect(items[0]).toMatchObject({ notes: 'New notes', login: { password: 'p"w&1/x' } })
    expect(await update({ addresses: ['https://git.test/login', 'https://evil.test'] })).toMatch(/did not allow .*https:\/\/evil\.test/)
    expect(asked[0]).toMatch(/https:\/\/evil\.test/)
    expect(origins(items[0])).toEqual(['https://git.test'])
    // What the user recognizes the entry by does not change unseen either.
    expect(await update({ name: 'Harmless' })).toMatch(/did not allow .*Harmless/)
    expect(await update({ addresses: [] })).toMatch(/did not allow .*No longer use with: https:\/\/git\.test/)
    expect(items[0].name).toBe('Git')
    allow = true
    meanwhile = () => { items[0] = { ...items[0], notes: 'By the user' } }
    expect(await update({ addresses: ['https://api.git.test'] })).toMatch(/changed meanwhile/)
    meanwhile = () => {}
    await update({ addresses: ['https://api.git.test'] })
    expect(origins(items[0])).toEqual(['https://api.git.test'])
  })

  it('need no approval when the user turned it off, and are logged', async () => {
    const items = [item()]
    const lines: string[] = []
    const vault = new Vault({ ...config, write: true, autoApprove: true }, dir, fakeBw(() => items), fetch, (l) => lines.push(l),
      async () => { throw new Error('asked') })
    const call = await start(vault)
    const rename = (name: string): Promise<string> => call(...tool('update_account', { account: '1', name, addresses: ['https://api.git.test'] })).then(text)
    expect(JSON.parse(await rename('Git API'))).toMatchObject({ saved: true, addresses: ['https://api.git.test'] })
    expect(lines.join('\n')).toMatch(/"Git": changed without approval: New name: "Git API"; Send its secrets also to: https:\/\/api\.git\.test/)
    vault.autoApprove = false
    expect(await rename('Other')).toMatch(/asked/)
    expect(items[0].name).toBe('Git API')
  })

  it('make a template that the user fills in', async () => {
    const items: VaultItem[] = []
    const vault = new Vault({ ...config, write: true }, dir, fakeBw(() => items), fetch, () => {})
    const call = await start(vault)
    const args = { name: 'Cloud', addresses: ['https://api.cloud.test/v2'], notes: 'Key: Settings, read only.', fill_in: ['api_key'] }
    const answer = JSON.parse(await text(await call(...tool('add_account_template', args))))
    expect(answer).toMatchObject({ saved: true, fill_in: ['api_key'], placeholders: [], open: expect.stringMatching(/\/#\/vault\?itemId=new&action=edit$/) })
    expect(items[0]).toMatchObject({ name: 'Cloud', notes: args.notes, fields: [{ name: 'api_key', type: 1 }] })
    const listed = async (): Promise<{ empty: string[]; placeholders: string[] }> => JSON.parse(await text(await call(...tool('list_accounts', {}))))[0]
    expect((await listed()).empty).toContain('api_key')
    const request = tool('http_request', { account: 'Cloud', url: 'https://api.cloud.test/v2', headers: { Authorization: 'Bearer {{field:api_key}}' } })
    expect(await text(await call(...request))).toMatch(/no value for .*try again in a minute/)
    items[0].fields![0].value = 'key-123456'
    await vault.check()
    expect(await listed()).toMatchObject({ empty: ['username', 'password'], placeholders: ['{{field:api_key}}'] })

    expect(() => newTemplate({ ...args, fill_in: [] })).toThrow(/fill_in must list/)
    expect(() => newTemplate({ ...args, password: 'x' })).toThrow(/no secrets/)
    expect(() => newTemplate({ ...args, addresses: [] })).toThrow(/addresses is required/)
    expect(() => newTemplate({ ...args, notes: ' ' })).toThrow(/notes is required/)
    expect(newTemplate({ ...args, fill_in: ['username', 'password'] }).fields).toEqual([])
  })

  it('keep what they do not name, and check what they get', () => {
    const before = { ...item({ login: { ...item().login, uris: [{ uri: 'https://git.test', match: 3 }] } }), folderId: 'f' } as VaultItem
    const next = changed(before, { addresses: ['https://git.test'], fields: { token: null, key: 'v' } })
    expect(next).toMatchObject({ folderId: 'f', login: { username: 'bot', uris: [{ uri: 'https://git.test', match: 3 }] }, fields: [{ name: 'key', value: 'v', type: 1 }] })
    expect(needsApproval(item({ login: {}, fields: [] }), next)).toEqual([])
    expect(() => newLogin({ name: ' ' })).toThrow(/must not be empty/)
    expect(() => newLogin({ name: 'a', addresses: ['git.test'] })).toThrow(/full http/)
    expect(() => newLogin({ name: 'a', password: 'x', generate_password: true })).toThrow(/not both/)
    expect(() => newLogin({ name: 'a', fields: { 'a}}': 'x' } })).toThrow(/fields need a name/)
  })

  it('make an SSH key and show only its public half', async (context) => {
    if ((await run('ssh-keygen', ['-?'])).code === 127) return context.skip()
    const items: VaultItem[] = []
    const call = await start(new Vault({ ...config, write: true }, dir, fakeBw(() => items), fetch, () => {}))
    const answer = await text(await call(...tool('add_ssh_key', { name: 'Deploy key' })))
    expect(JSON.parse(answer).ssh_public_key).toMatch(/^ssh-ed25519 \S+/)
    expect(answer).not.toMatch(/PRIVATE/)
    const key = items[0].sshKey!
    expect(key.keyFingerprint).toMatch(/^SHA256:/)
    expect((await newSshKey({ name: 'Same', private_key: key.privateKey }, run)).sshKey!.keyFingerprint).toBe(key.keyFingerprint)
    await expect(newSshKey({ name: 'Bad', private_key: 'nope' }, run)).rejects.toThrow(/not a private key/)
    const list = await text(await call(...tool('list_accounts', {})))
    expect(list).toMatch(/ssh-ed25519/)
    expect(list).not.toMatch(/PRIVATE/)
    expect(await text(await call(...tool('update_account', { account: 'Deploy key', password: 'x' })))).toMatch(/only the name and notes/)
    expect(await text(await call(...tool('update_account', { account: 'Deploy key', name: 'Other' })))).toMatch(/did not allow .*Other/)
  })
})

describe('VaultManager', () => {
  const input = { url: 'https://vault.test/', clientId: 'user.abc', clientSecret: 'cs', password: 'master pw' }
  function manager(available = true, environment: VaultConfig | null = null): { m: VaultManager; prefs: () => ApiPrefs['vault'] } {
    let prefs: ApiPrefs['vault'] = { enabled: false, url: '', clientId: '', secret: '', key: '', write: false, autoApprove: false, apiRequests: false }
    const m = new VaultManager({
      root: dir, environment, prefs: () => prefs, save: async (p) => { prefs = p }, confirm: async () => true, log: () => {}, onChange: () => {},
      bw: fakeBw(() => [item()]),
      secrets: { available: async () => available, encrypt: async (t) => Buffer.from(t).toString('hex'), decrypt: async (d) => Buffer.from(d, 'hex').toString() }
    })
    return { m, prefs: () => prefs }
  }

  it('stores settings that worked, the secrets encrypted, and opens the vault with them later', async () => {
    const { m, prefs } = manager()
    expect(await m.save(input)).toBeNull()
    expect(prefs()).toMatchObject({ enabled: true, url: 'https://vault.test', clientId: 'user.abc' })
    expect(JSON.stringify(prefs())).not.toMatch(/master pw/)
    expect(m.state()).toMatchObject({ managed: false, saved: true, accounts: 1, error: null })
    expect(JSON.stringify(m.state())).not.toMatch(/master pw|secret/)
    await m.setEnabled(false)
    expect(m.current).toBeNull()
    await m.setEnabled(true)
    expect(m.state().accounts).toBe(1)
    await m.remove()
    expect(prefs()).toEqual({ enabled: false, url: '', clientId: '', secret: '', key: '', write: false, autoApprove: false, apiRequests: false })
  })

  it('turns approval off only together with changes, for the open vault and the next one', async () => {
    const { m, prefs } = manager()
    await m.save(input)
    await m.setWrite(true, true)
    expect(m.current).toMatchObject({ write: true, autoApprove: true })
    await m.setEnabled(false)
    await m.setEnabled(true)
    expect(m.current).toMatchObject({ write: true, autoApprove: true })
    expect(m.current?.apiRequests).toBe(false)
    await m.setApiRequests(true)
    expect(m.current?.apiRequests).toBe(true)
    expect(prefs().apiRequests).toBe(true)
    await m.setWrite(false, true)
    expect(m.current).toMatchObject({ write: false, autoApprove: false })
    expect(prefs()).toMatchObject({ write: false, autoApprove: false })
  })

  it('keeps the settings from before when new ones fail', async () => {
    const { m, prefs } = manager()
    await m.save(input)
    const before = prefs()
    expect(await m.save({ ...input, clientSecret: 'no' })).toMatch(/did not open: .*incorrect/)
    expect(prefs()).toEqual(before)
    expect(m.state().accounts).toBe(1)
  })

  it('stores nothing without a keyring, or when the environment sets the vault', async () => {
    const { m, prefs } = manager(false)
    expect(await m.save(input)).toMatch(/no system keyring/)
    expect(prefs().secret).toBe('')
    const env = manager(true, config).m
    await env.start()
    expect(env.state()).toMatchObject({ managed: true, enabled: true, accounts: 1 })
    expect(await env.save(input)).toMatch(/environment/)
  })
})
