import { X509Certificate, createPrivateKey } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAuthority, createServerCertificate, loadAuthority } from './ca'

const HOSTS = ['api.anthropic.com']
let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'adp-ca-')) })
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('proxy certificates', () => {
  it('signs a server certificate for the decrypted host only', () => {
    const ca = createAuthority(HOSTS)
    const authority = new X509Certificate(ca.cert)
    const leaf = createServerCertificate(ca, HOSTS)
    const server = new X509Certificate(leaf.cert)
    expect(authority.ca).toBe(true)
    expect(authority.verify(authority.publicKey)).toBe(true)
    expect(server.ca).toBe(false)
    expect(server.checkIssued(authority)).toBe(true)
    expect(server.verify(authority.publicKey)).toBe(true)
    expect(server.checkPrivateKey(createPrivateKey(leaf.key))).toBe(true)
    expect(server.checkHost('api.anthropic.com')).toBe('api.anthropic.com')
    expect(server.checkHost('example.com')).toBeUndefined()
    expect(Date.parse(server.validFrom)).toBeLessThan(Date.now())
  })

  it('keeps the stored authority, with a private key', async () => {
    const first = await loadAuthority(join(dir, 'ca'), HOSTS)
    expect(await loadAuthority(join(dir, 'ca'), HOSTS)).toEqual(first)
    expect((await stat(join(dir, 'ca', 'ca-key.pem'))).mode & 0o777).toBe(0o600)
    expect((await stat(join(dir, 'ca'))).mode & 0o777).toBe(0o700)
  })

  it('replaces an authority that is damaged, mismatched or about to expire', async () => {
    const first = await loadAuthority(dir, HOSTS)
    await writeFile(join(dir, 'ca-key.pem'), createAuthority(HOSTS).key)
    const second = await loadAuthority(dir, HOSTS)
    expect(second.cert).not.toBe(first.cert)
    await writeFile(join(dir, 'ca.pem'), 'broken')
    await loadAuthority(dir, HOSTS)
    expect(new X509Certificate(await readFile(join(dir, 'ca.pem'))).ca).toBe(true)
    const old = createAuthority(HOSTS, 10)
    await writeFile(join(dir, 'ca.pem'), old.cert)
    await writeFile(join(dir, 'ca-key.pem'), old.key)
    expect((await loadAuthority(dir, HOSTS)).cert).not.toBe(old.cert)
  })
})
