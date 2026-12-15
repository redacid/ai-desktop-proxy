/** Pretty-printing with token kinds for the request log's bodies: JSON, or server-sent events carrying JSON. */

export type TokenKind = 'key' | 'str' | 'num' | 'lit' | 'punct' | 'plain'
export type Token = [TokenKind, string]

export interface ViewOptions {
  /** Strings as their text (real line breaks, indented; no escapes) instead of JSON string literals. */
  readable: boolean
}

function emit(v: unknown, indent: string, out: Token[], o: ViewOptions): void {
  if (v === null || typeof v === 'boolean') out.push(['lit', String(v)])
  else if (typeof v === 'number') out.push(['num', String(v)])
  // Readable: the text's own line breaks, its next lines indented under the line it starts on.
  else if (typeof v === 'string') out.push(['str', o.readable ? `"${v.replace(/\n/g, `\n${indent}  `)}"` : JSON.stringify(v)])
  else if (Array.isArray(v)) {
    if (!v.length) return void out.push(['punct', '[]'])
    const inner = `${indent}  `
    out.push(['punct', `[\n${inner}`])
    v.forEach((item, i) => {
      if (i) out.push(['punct', `,\n${inner}`])
      emit(item, inner, out, o)
    })
    out.push(['punct', `\n${indent}]`])
  } else if (typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>)
    if (!entries.length) return void out.push(['punct', '{}'])
    const inner = `${indent}  `
    out.push(['punct', `{\n${inner}`])
    entries.forEach(([k, item], i) => {
      if (i) out.push(['punct', `,\n${inner}`])
      out.push(['key', JSON.stringify(k)], ['punct', ': '])
      emit(item, inner, out, o)
    })
    out.push(['punct', `\n${indent}}`])
  }
}

/** Joins neighbours of the same kind, so the view needs fewer elements. */
function merge(tokens: Token[]): Token[] {
  const out: Token[] = []
  for (const t of tokens) {
    const last = out.at(-1)
    if (last && last[0] === t[0]) last[1] += t[1]
    else out.push([t[0], t[1]])
  }
  return out
}

function parse(text: string): { ok: true; value: unknown } | { ok: false } {
  try { return { ok: true, value: JSON.parse(text) } } catch { return { ok: false } }
}

/**
 * A body as tokens: a JSON document pretty-printed, or server-sent events with each `data:` JSON pretty-printed.
 * null when it is neither (a body cut at the log's limit, plain text): show it as it came.
 */
export function bodyTokens(text: string, o: ViewOptions): Token[] | null {
  const whole = parse(text)
  if (whole.ok) {
    const out: Token[] = []
    emit(whole.value, '', out, o)
    return merge(out)
  }
  if (!/^(event|data):/m.test(text)) return null
  const out: Token[] = []
  let any = false
  for (const line of text.split('\n')) {
    const data = line.startsWith('data: ') ? parse(line.slice(6)) : { ok: false as const }
    if (data.ok) {
      any = true
      out.push(['plain', 'data: '])
      emit(data.value, '', out, o)
      out.push(['plain', '\n'])
    } else out.push(['plain', `${line}\n`])
  }
  return any ? merge(out) : null
}
