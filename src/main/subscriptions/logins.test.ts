import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { clean, parseCodexModels, Subscriptions, type EnvRunner } from './logins'

const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 20))
  }
}

async function setup(run: EnvRunner, installed = ['claude', 'codex', 'gemini']): Promise<{ subs: Subscriptions; root: string; home: string }> {
  const base = await mkdtemp(join(tmpdir(), 'adp-logins-'))
  const root = join(base, 'subscriptions')
  const home = join(base, 'home')
  await mkdir(home)
  const subs = new Subscriptions({
    root, home, env: { PATH: '/bin', OPENAI_API_KEY: 'secret' },
    find: async (p) => (installed.includes(p) ? `/bin/${p}` : null), run
  })
  return { subs, root, home }
}

describe('helpers', () => {
  it('cleans terminal output', () => {
    expect(clean('\x1b[1mBold\x1b[0m\r\nnext\x07')).toBe('Bold\nnext')
  })
  it('keeps only listed Codex models, in priority order', () => {
    const out = JSON.stringify({ models: [
      { slug: 'b', visibility: 'list', priority: 2 }, { slug: 'hidden', visibility: 'hide' }, { slug: 'a', display_name: 'A', visibility: 'list', priority: 1,
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'max' }] }
    ] })
    expect(parseCodexModels(out)).toEqual([{ id: 'a', name: 'A', efforts: ['low', 'max'] }, { id: 'b', name: 'b' }])
    expect(parseCodexModels('not json')).toEqual([])
  })
})

describe('Subscriptions', () => {
  it('reports install, login and models per tool and login choice', async () => {
    const calls: { program: string; args: string[]; env: NodeJS.ProcessEnv }[] = []
    const { subs, root, home } = await setup(async (program, args, env) => {
      calls.push({ program, args, env })
      if (args[0] === '--version') return { code: 0, stdout: '1.0.0\n', stderr: '' }
      if (program.endsWith('claude')) {
        const status = env.CLAUDE_CONFIG_DIR ? { loggedIn: true, authMethod: 'claude.ai', email: 'me@example.com' } : { loggedIn: true, authMethod: 'none', apiKeySource: 'apiKeyHelper' }
        return { code: 0, stdout: JSON.stringify(status), stderr: '' }
      }
      if (args[0] === 'login') return { code: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' }
      return { code: 0, stdout: JSON.stringify({ models: [{ slug: 'gpt-x', visibility: 'list' }] }), stderr: '' }
    })
    const claude = await subs.info('claude', 'app')
    expect(claude).toMatchObject({ version: '1.0.0', loggedIn: true, account: 'me@example.com' })
    expect(claude.models.map((m) => m.id)).toEqual(['claude/sonnet', 'claude/opus', 'claude/haiku'])
    expect(calls[0].env).toEqual({ PATH: '/bin', CLAUDE_CONFIG_DIR: join(root, 'claude') })
    // An API key is not a subscription.
    expect(await subs.info('claude', 'existing')).toMatchObject({ loggedIn: false, account: 'API key (apiKeyHelper), not a subscription' })

    const codex = await subs.info('codex', 'existing')
    expect(codex).toMatchObject({ loggedIn: true, account: 'Logged in using ChatGPT', models: [{ id: 'codex/gpt-x', name: 'gpt-x' }] })
    expect(calls.find((c) => c.program.endsWith('codex'))!.env).toEqual({ PATH: '/bin' })

    expect((await subs.info('gemini', 'existing')).loggedIn).toBe(false)
    await mkdir(join(home, '.gemini'))
    await writeFile(join(home, '.gemini', 'oauth_creds.json'), '{}')
    await writeFile(join(home, '.gemini', 'google_accounts.json'), JSON.stringify({ active: 'me@gmail.com' }))
    expect(await subs.info('gemini', 'existing')).toMatchObject({ loggedIn: true, account: 'me@gmail.com' })
  })

  it('offers an install command for a missing tool', async () => {
    const { subs, home } = await setup(async () => ({ code: 0, stdout: '', stderr: '' }), [])
    expect((await subs.info('gemini', 'app')).install).toBe(`npm install --global --prefix ${join(home, '.local')} @google/gemini-cli`)
  })

  it('follows a login: link, pasted code, done', async () => {
    const base = await mkdtemp(join(tmpdir(), 'adp-login-'))
    const script = `
      console.log('Visit https://claude.ai/oauth/authorize?x=1 to log in')
      process.stdout.write('Paste code here if prompted > ')
      process.stdin.once('data', (d) => { console.log('Got ' + String(d).trim()); process.exit(0) })`
    const seen: { args: string[]; env: NodeJS.ProcessEnv }[] = []
    const subs = new Subscriptions({
      root: join(base, 'subscriptions'), home: base, env: { PATH: process.env.PATH },
      find: async (p) => `/bin/${p}`, run: async () => ({ code: 0, stdout: '', stderr: '' }),
      spawn: (_program, args, env, cwd) => {
        seen.push({ args, env })
        return spawn(process.execPath, ['-e', script], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
      }
    })
    let finished = false
    subs.onChange = (done) => { if (done) finished = true }
    await subs.login('claude')
    expect(seen[0].args).toEqual(['auth', 'login', '--claudeai'])
    expect(seen[0].env).toMatchObject({ CLAUDE_CONFIG_DIR: join(base, 'subscriptions', 'claude'), BROWSER: 'true' })
    await until(() => subs.flow('claude')?.wantsCode === true)
    expect(subs.flow('claude')!.url).toBe('https://claude.ai/oauth/authorize?x=1')
    subs.sendCode('claude', ' abc ')
    await until(() => finished)
    expect(subs.flow('claude')).toMatchObject({ state: 'done', wantsCode: false })
    expect(subs.flow('claude')!.output).toContain('Got abc')
  })

  it('logs Gemini CLI in through a pseudo-terminal, choosing a Google login only in the app folder', async () => {
    const base = await mkdtemp(join(tmpdir(), 'adp-gemini-'))
    const seen: { program: string; args: string[] }[] = []
    const subs = new Subscriptions({
      root: join(base, 'subscriptions'), home: base, python: '/usr/bin/python3',
      find: async (p) => `/bin/${p}`, run: async () => ({ code: 0, stdout: '', stderr: '' }),
      spawn: (program, args, env, cwd) => {
        seen.push({ program, args })
        return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
      }
    })
    await subs.login('gemini')
    expect(seen[0].program).toBe('/usr/bin/python3')
    expect(seen[0].args.slice(2)).toEqual(['/bin/gemini', '--skip-trust'])
    const settings = JSON.parse(await readFile(join(base, 'subscriptions', 'gemini', '.gemini', 'settings.json'), 'utf8')) as unknown
    expect(settings).toEqual({ security: { auth: { selectedType: 'oauth-personal' } } })
    subs.cancel('gemini')
    expect(subs.flow('gemini')!.state).toBe('cancelled')
  })
})
