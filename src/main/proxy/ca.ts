import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { writeTextAtomic } from '../fsutil'

/**
 * The built-in proxy's certificates. Claude Code trusts the authority through NODE_EXTRA_CA_CERTS only; the system
 * trust store is never changed. A name constraint limits it to the hosts the proxy decrypts, so its key is of no use
 * for any other site. Certificates are written as DER here because Node can read but not create them.
 */

const DAY = 24 * 3600_000
const CA_NAME = 'AI Desktop Proxy CA'
const CA_DAYS = 3650
/** An authority this close to its end is replaced when the proxy starts. */
const CA_RENEW_DAYS = 30
export const LEAF_DAYS = 90

/** One DER field: tag, length, content. */
function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts)
  if (body.length < 128) return Buffer.concat([Buffer.from([tag, body.length]), body])
  const hex = body.length.toString(16)
  const size = Buffer.from(hex.padStart(hex.length + (hex.length % 2), '0'), 'hex')
  return Buffer.concat([Buffer.from([tag, 0x80 | size.length]), size, body])
}
const seq = (...parts: Buffer[]): Buffer => der(0x30, ...parts)
const oid = (hex: string): Buffer => der(0x06, Buffer.from(hex, 'hex'))
const octets = (b: Buffer): Buffer => der(0x04, b)
/** UTCTime, which X.509 asks for up to 2049. */
const time = (ms: number): Buffer => der(0x17, Buffer.from(new Date(ms).toISOString().slice(2, 19).replace(/[-:T]/g, '') + 'Z'))
const name = (cn: string): Buffer => seq(der(0x31, seq(oid('550403'), der(0x0c, Buffer.from(cn)))))
const extension = (id: string, critical: boolean, value: Buffer): Buffer =>
  seq(oid(id), ...(critical ? [der(0x01, Buffer.from([0xff]))] : []), octets(value))
const dnsName = (host: string): Buffer => der(0x82, Buffer.from(host))
const ECDSA_SHA256 = seq(oid('2a8648ce3d040302'))

/** Identifies a key inside certificates: the hash of its public point (the last 65 bytes of a P-256 key). */
const keyId = (key: KeyObject): Buffer =>
  createHash('sha1').update(key.export({ type: 'spki', format: 'der' }).subarray(-65)).digest()

function certificate(c: { subject: string; key: KeyObject; signWith: KeyObject; days: number; extensions: Buffer[] }): string {
  const serial = randomBytes(16)
  serial[0] = (serial[0] & 0x7f) | 0x40 // positive, and never a leading zero
  const now = Date.now()
  const body = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), // version 3
    der(0x02, serial),
    ECDSA_SHA256,
    name(CA_NAME),
    seq(time(now - DAY), time(now + c.days * DAY)),
    name(c.subject),
    c.key.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(...c.extensions))
  )
  const signed = seq(body, ECDSA_SHA256, der(0x03, Buffer.from([0]), sign('sha256', body, c.signWith)))
  return `-----BEGIN CERTIFICATE-----\n${signed.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`
}

const newKey = (): { publicKey: KeyObject; privateKey: KeyObject } => generateKeyPairSync('ec', { namedCurve: 'P-256' })
const pem = (key: KeyObject): string => key.export({ type: 'pkcs8', format: 'pem' }) as string

export interface Authority { cert: string; key: string }

/** A new authority that can only vouch for `hosts`. */
export function createAuthority(hosts: string[], days = CA_DAYS): Authority {
  const { publicKey, privateKey } = newKey()
  const cert = certificate({
    subject: CA_NAME, key: publicKey, signWith: privateKey, days,
    extensions: [
      extension('551d13', true, seq(der(0x01, Buffer.from([0xff])), der(0x02, Buffer.from([0])))), // an authority, for end certificates only
      extension('551d0f', true, der(0x03, Buffer.from([1, 0x06]))), // may sign certificates and revocation lists
      extension('551d0e', false, octets(keyId(publicKey))),
      extension('551d1e', true, seq(der(0xa0, ...hosts.map((h) => seq(dnsName(h)))))) // name constraints
    ]
  })
  return { cert, key: pem(privateKey) }
}

/** A server certificate for `hosts`, signed by `ca`. */
export function createServerCertificate(ca: Authority, hosts: string[]): Authority {
  const { publicKey, privateKey } = newKey()
  const cert = certificate({
    subject: hosts[0], key: publicKey, signWith: createPrivateKey(ca.key), days: LEAF_DAYS,
    extensions: [
      extension('551d11', false, seq(...hosts.map(dnsName))),
      extension('551d0f', true, der(0x03, Buffer.from([7, 0x80]))), // signatures only
      extension('551d25', false, seq(oid('2b06010505070301'))), // TLS server
      extension('551d23', false, seq(der(0x80, keyId(new X509Certificate(ca.cert).publicKey))))
    ]
  })
  return { cert, key: pem(privateKey) }
}

/** Where the authority's certificate lives under the app's data folder; clients get this path. */
export const caFileIn = (userData: string): string => join(userData, 'proxy-ca', 'ca.pem')

/** The stored authority, or a new one when it is missing, damaged or about to expire. */
export async function loadAuthority(dir: string, hosts: string[]): Promise<Authority> {
  const certFile = join(dir, 'ca.pem')
  const keyFile = join(dir, 'ca-key.pem')
  try {
    const [cert, key] = await Promise.all([fs.readFile(certFile, 'utf8'), fs.readFile(keyFile, 'utf8')])
    const x = new X509Certificate(cert)
    if (x.checkPrivateKey(createPrivateKey(key)) && Date.parse(x.validTo) - Date.now() > CA_RENEW_DAYS * DAY) return { cert, key }
  } catch {
    // missing or unreadable: made anew below
  }
  const ca = createAuthority(hosts)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  await writeTextAtomic(keyFile, ca.key, 0o600)
  await writeTextAtomic(certFile, ca.cert, 0o600)
  return ca
}
