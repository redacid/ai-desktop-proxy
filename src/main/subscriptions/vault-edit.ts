import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Runner } from '../proxy/exec'
import { LOGIN, origins, SSH_KEY, type VaultItem } from './vault-item'

/** What agents may change in the vault, when the user lets them: the arguments of the tools, checked, as `bw` items. */

export interface EditArgs {
  account?: unknown
  name?: unknown
  username?: unknown
  password?: unknown
  generate_password?: unknown
  addresses?: unknown
  notes?: unknown
  fields?: unknown
  private_key?: unknown
  fill_in?: unknown
}

const text = (args: EditArgs, key: keyof EditArgs): string | undefined => {
  const value = args[key]
  if (value !== undefined && typeof value !== 'string') throw new Error(`${key} must be a string`)
  return value as string | undefined
}

function name(args: EditArgs): string | undefined {
  const value = text(args, 'name')?.trim()
  if (value === '') throw new Error('name must not be empty')
  return value
}

function password(args: EditArgs): string | undefined {
  const given = text(args, 'password')
  if (args.generate_password !== true) return given
  if (given !== undefined) throw new Error('give password or generate_password, not both')
  return randomBytes(24).toString('base64url')
}

function addresses(args: EditArgs): string[] | undefined {
  if (args.addresses === undefined) return undefined
  if (!Array.isArray(args.addresses)) throw new Error('addresses must be a list')
  return args.addresses.map((a: unknown) => {
    const url = typeof a === 'string' && URL.canParse(a) ? new URL(a) : null
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('each address must be a full http(s) address without a login in it')
    return a as string
  })
}

/** Custom fields by name: a string sets one (hidden), null removes it. */
function mergeFields(args: EditArgs, before: VaultItem['fields']): VaultItem['fields'] {
  if (args.fields === undefined) return before
  if (!args.fields || typeof args.fields !== 'object' || Array.isArray(args.fields)) throw new Error('fields must be an object')
  const fields = [...(before ?? [])]
  for (const [key, value] of Object.entries(args.fields)) {
    if (!key || /[{}]/.test(key) || (value !== null && typeof value !== 'string')) throw new Error('fields need a name without { and }, and a string or null')
    const at = fields.findIndex((f) => f.name === key)
    if (value === null) { if (at >= 0) fields.splice(at, 1) }
    else if (at >= 0) fields[at] = { ...fields[at], value }
    else fields.push({ name: key, value, type: 1 })
  }
  return fields
}

const blank = { favorite: false, reprompt: 0, organizationId: null, collectionIds: null, folderId: null }

export function newLogin(args: EditArgs): Omit<VaultItem, 'id'> {
  const called = name(args)
  if (!called) throw new Error('name is required')
  return {
    ...blank, type: LOGIN, name: called, notes: text(args, 'notes') ?? null, fields: mergeFields(args, []),
    login: { username: text(args, 'username') ?? null, password: password(args) ?? null, totp: null, uris: (addresses(args) ?? []).map((uri) => ({ uri, match: null })) }
  }
}

/**
 * An entry for the user to finish in the vault: all but the secrets. `fill_in` names what they type there: username,
 * password, or a hidden custom field. Secrets given anyway are refused, as this is the way to keep them from the agent.
 */
export function newTemplate(args: EditArgs): Omit<VaultItem, 'id'> {
  const wanted = args.fill_in
  if (!Array.isArray(wanted) || !wanted.length || wanted.some((w) => typeof w !== 'string' || !w.trim())) throw new Error('fill_in must list what the user has to fill in, e.g. ["username", "password"] or ["api_key"]')
  if ([args.password, args.generate_password, args.fields].some((v) => v !== undefined)) throw new Error('a template has no secrets: name them in fill_in, or use add_account')
  if (!addresses(args)?.length) throw new Error('addresses is required: the secret may be sent only there')
  if (!text(args, 'notes')?.trim()) throw new Error('notes is required: say what to fill in and where to get it')
  const own = [...new Set(wanted as string[])].filter((w) => w !== 'username' && w !== 'password')
  if (own.some((w) => /[{}]/.test(w))) throw new Error('a field name must not have { or }')
  return { ...newLogin(args), fields: own.map((w) => ({ name: w, value: '', type: 1 })) }
}

/** The entry with the changes; everything not named stays, also what this app does not know. */
export function changed(item: VaultItem, args: EditArgs): VaultItem {
  const next: VaultItem = { ...item, name: name(args) ?? item.name, notes: text(args, 'notes') ?? item.notes }
  const pass = password(args)
  const user = text(args, 'username')
  const uris = addresses(args)
  if (item.type === SSH_KEY) {
    if ([pass, user, uris, args.fields].some((v) => v !== undefined)) throw new Error('only the name and notes of an SSH key can be changed')
    return next
  }
  next.fields = mergeFields(args, item.fields)
  next.login = {
    ...item.login,
    ...(user !== undefined ? { username: user } : {}),
    ...(pass !== undefined ? { password: pass } : {}),
    // Addresses that stay keep their match setting.
    ...(uris ? { uris: uris.map((uri) => item.login?.uris?.find((u) => u.uri === uri) ?? { uri, match: null }) } : {})
  }
  return next
}

/**
 * What the user must approve in a change to an entry that has a secret, as lines for the question; empty when nothing.
 * Whoever may add an address can have the secrets sent to themselves with http_request. The name and the addresses
 * are how the user recognizes the entry, so changing or removing them first must not go unseen either.
 */
export function needsApproval(before: VaultItem, after: VaultItem): string[] {
  const secret = before.type === SSH_KEY || [before.login?.password, before.login?.totp, ...(before.fields ?? []).map((f) => f.value)].some(Boolean)
  if (!secret) return []
  const [was, will] = [origins(before), origins(after)]
  return [
    ...(after.name !== before.name ? [`New name: ${JSON.stringify(after.name)}`] : []),
    ...will.filter((o) => !was.includes(o)).map((o) => `Send its secrets also to: ${o}`),
    ...was.filter((o) => !will.includes(o)).map((o) => `No longer use with: ${o}`)
  ]
}

/** An SSH key entry: a new Ed25519 pair, or the given private key. The public key and fingerprint come from ssh-keygen. */
export async function newSshKey(args: EditArgs, run: Runner): Promise<Omit<VaultItem, 'id'>> {
  const called = name(args)
  if (!called) throw new Error('name is required')
  const given = text(args, 'private_key')
  const dir = await fs.mkdtemp(join(tmpdir(), 'adp-ssh-')) // readable by this user only
  const file = join(dir, 'key')
  const keygen = async (...options: string[]): Promise<string> => {
    const { code, stdout, stderr } = await run('ssh-keygen', options)
    if (code === 127) throw new Error('ssh-keygen (OpenSSH client) is not installed')
    if (code !== 0) throw new Error(given === undefined ? `ssh-keygen: ${stderr.trim()}` : 'private_key is not a private key ssh-keygen can read, or it has a passphrase')
    return stdout.trim()
  }
  try {
    if (given === undefined) await keygen('-q', '-t', 'ed25519', '-N', '', '-C', called.replace(/[^\w.@-]+/g, '-'), '-f', file)
    else await fs.writeFile(file, given.trim() + '\n', { mode: 0o600 })
    const publicKey = await keygen('-y', '-P', '', '-f', file)
    await fs.writeFile(`${file}.pub`, publicKey + '\n')
    const keyFingerprint = (await keygen('-l', '-E', 'sha256', '-f', `${file}.pub`)).split(' ')[1]
    return { ...blank, type: SSH_KEY, name: called, notes: text(args, 'notes') ?? null, fields: [], sshKey: { privateKey: await fs.readFile(file, 'utf8'), publicKey, keyFingerprint } }
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}
