import { request } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IPC } from '@shared/ipc'
import { passwordMatches, webHostAllowed, WebServer } from './web'

const PASSWORD = 'correct-horse-battery-staple'
let web: WebServer | null = null
let dir: string | null = null

afterEach(async () => {
  await web?.stop()
  web = null
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

async function start(password: string | null = PASSWORD): Promise<string> {
  dir = mkdtempSync(join(tmpdir(), 'adp-web-'))
  const renderer = join(dir, 'renderer')
  mkdirSync(join(renderer, 'assets'), { recursive: true })
  writeFileSync(join(renderer, 'index.html'), '<!doctype html><div id="root"></div>')
  writeFileSync(join(renderer, 'assets', 'app.js'), 'console.log(1)')
  writeFileSync(join(dir, 'secret.txt'), 'secret')
  web = new WebServer({
    rendererDir: renderer,
    password,
    handlers: {
      [IPC.getStatus]: () => ({ overall: 'ok' }),
      [IPC.proxyAction]: async (_ctx, ...args: never[]) => ((await web!.confirm('Install?', `args ${JSON.stringify(args)}`, 'Install')) ? 'yes' : 'no'),
      [IPC.proxyLogs]: () => { throw new Error('boom') }
    }
  })
  await web.start(0, '127.0.0.1')
  return `http://127.0.0.1:${web.port}`
}

async function login(base: string, password = PASSWORD): Promise<{ status: number; cookie: string }> {
  const res = await fetch(`${base}/login`, { method: 'POST', body: new URLSearchParams({ password }), redirect: 'manual' })
  return { status: res.status, cookie: (res.headers.get('set-cookie') ?? '').split(';')[0] }
}

const rpc = (base: string, channel: string, args: unknown[], cookie = ''): Promise<Response> =>
  fetch(`${base}/rpc/${channel}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(args) })

describe('WebServer', () => {
  it('answers only local names and the configured ones (DNS rebinding)', async () => {
    expect(webHostAllowed('127.0.0.1:8080')).toBe(true)
    expect(webHostAllowed('LOCALHOST')).toBe(true)
    expect(webHostAllowed('evil.example:8080')).toBe(false)
    expect(webHostAllowed('proxy.example.com', ['Proxy.Example.com'])).toBe(true)
    expect(webHostAllowed('proxy.example.com.evil.example', ['proxy.example.com'])).toBe(false)
    expect(webHostAllowed(undefined)).toBe(false)
    const base = await start(null)
    const get = (host: string, path: string): Promise<number> => new Promise((resolve, reject) => {
      request({ host: '127.0.0.1', port: web!.port!, path, headers: { host } }, (res) => { res.resume(); resolve(res.statusCode!) })
        .on('error', reject).end()
    })
    expect(await get('evil.example', '/')).toBe(421)
    expect(await get('evil.example', '/healthz')).toBe(200)
    expect((await fetch(`${base}/`)).status).toBe(200)
  })

  it('compares passwords in constant time', () => {
    expect(passwordMatches('a', 'a')).toBe(true)
    expect(passwordMatches('a', 'ab')).toBe(false)
  })

  it('needs a session for everything but the health check and the login page', async () => {
    const base = await start()
    expect((await fetch(`${base}/healthz`)).status).toBe(200)
    expect((await fetch(`${base}/`, { redirect: 'manual' })).headers.get('location')).toBe('/login')
    expect((await fetch(`${base}/login`)).headers.get('content-security-policy')).toContain("default-src 'none'")
    expect((await rpc(base, IPC.getStatus, [])).status).toBe(401)
    expect((await fetch(`${base}/events`)).status).toBe(401)
    expect((await login(base, 'wrong')).status).toBe(401)
    const { status, cookie } = await login(base)
    expect(status).toBe(303)
    expect(cookie).toMatch(/^adp_session=.{20,}/)
    expect(await (await rpc(base, IPC.getStatus, [], cookie)).json()).toEqual({ result: { overall: 'ok' } })
    expect(await (await rpc(base, IPC.proxyLogs, [], cookie)).json()).toEqual({ error: 'boom' })
    expect((await rpc(base, 'no:such', [], cookie)).status).toBe(404)
    expect((await rpc(base, 'constructor', [], cookie)).status).toBe(404)
    // The app itself for any path, built files as they are, nothing outside the renderer folder.
    expect(await (await fetch(`${base}/settings`, { headers: { cookie } })).text()).toContain('id="root"')
    expect(await (await fetch(`${base}/assets/app.js`, { headers: { cookie } })).text()).toBe('console.log(1)')
    expect(await (await fetch(`${base}/..%2fsecret.txt`, { headers: { cookie } })).text()).not.toContain('secret')
    // Signing out ends the session.
    await fetch(`${base}/logout`, { method: 'POST', headers: { cookie }, redirect: 'manual' })
    expect((await rpc(base, IPC.getStatus, [], cookie)).status).toBe(401)
  })

  it('refuses cross-site posts and non-JSON calls', async () => {
    const base = await start()
    const { cookie } = await login(base)
    const cross = await fetch(`${base}/rpc/${IPC.getStatus}`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: 'https://evil.example' }, body: '[]'
    })
    expect(cross.status).toBe(403)
    // With no-referrer a browser sends "Origin: null" from its own login form; same-origin keeps the real origin.
    expect((await fetch(`${base}/login`)).headers.get('referrer-policy')).toBe('same-origin')
    const form = await fetch(`${base}/rpc/${IPC.getStatus}`, { method: 'POST', headers: { 'content-type': 'text/plain', cookie }, body: '[]' })
    expect(form.status).toBe(415)
  })

  it('asks in the browser and waits for the answer; with nobody to ask the answer is no', async () => {
    const base = await start(null)
    expect(await (await rpc(base, IPC.proxyAction, ['install'])).json()).toEqual({ result: 'no' })

    const events = await fetch(`${base}/events`)
    const reader = events.body!.getReader()
    const pending = rpc(base, IPC.proxyAction, ['install'])
    let text = ''
    while (!text.includes(IPC.confirmRequest)) text += new TextDecoder().decode((await reader.read()).value)
    const frame = text.split('\n').find((l) => l.startsWith('data:') && l.includes(IPC.confirmRequest))!
    const { data } = JSON.parse(frame.slice(5)) as { data: { id: string; message: string; detail: string; ok: string } }
    expect(data).toMatchObject({ message: 'Install?', detail: 'args ["install"]', ok: 'Install' })
    await rpc(base, IPC.confirmAnswer, [data.id, true])
    expect(await (await pending).json()).toEqual({ result: 'yes' })
    await reader.cancel()
  })
})
