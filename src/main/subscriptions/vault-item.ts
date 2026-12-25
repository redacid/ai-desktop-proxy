/** The parts of a `bw list items` entry that are used. */
export interface VaultItem {
  id: string
  name: string
  type: number
  notes?: string | null
  login?: { username?: string | null; password?: string | null; totp?: string | null; uris?: { uri?: string | null; match?: number | null }[] | null }
  sshKey?: { privateKey: string; publicKey: string; keyFingerprint: string }
  fields?: { name?: string | null; value?: string | null; type?: number }[] | null
}

export const LOGIN = 1
export const SSH_KEY = 5
/** URI match kinds that name no single address: regular expression, never. */
const UNUSABLE_MATCH = [4, 5]

/** The addresses an entry may be used with (scheme, host and port). */
export function origins(item: VaultItem): string[] {
  const found = (item.login?.uris ?? []).flatMap(({ uri, match }) => {
    if (!uri || UNUSABLE_MATCH.includes(match ?? 0)) return []
    const full = uri.includes('://') ? uri : `https://${uri}`
    if (!URL.canParse(full)) return []
    const url = new URL(full)
    return ['http:', 'https:'].includes(url.protocol) ? [url.origin] : []
  })
  return [...new Set(found)]
}
