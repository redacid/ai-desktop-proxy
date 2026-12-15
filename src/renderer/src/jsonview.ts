/**
 * Pretty-printing with token kinds for the request log's bodies: JSON, or server-sent events carrying JSON. It reads
 * the text token by token instead of parsing it, so a body the log cut at its size limit is formatted up to the cut.
 */

export type TokenKind = 'key' | 'str' | 'num' | 'lit' | 'punct' | 'plain'
export type Token = [TokenKind, string]

export interface ViewOptions {
  /** Strings as their text (real line breaks, indented; no escapes) instead of JSON string literals. */
  readable: boolean
}

/** Where the string literal starting at `start` ends (after its closing quote), and whether it has one (a cut body may not). */
function readString(text: string, start: number): { end: number; closed: boolean } {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '"') return { end: i + 1, closed: true }
  }
  return { end: text.length, closed: false }
}

/** The text of a string literal's inside (escapes resolved); a cut escape at its end is dropped. */
function unescape(inside: string): string {
  const inner = inside.replace(/\\(u[0-9a-fA-F]{0,3})?$/, '')
  try { return JSON.parse(`"${inner}"`) as string } catch {
    return inner.replace(/\\(["\\/bfnrt]|u[0-9a-fA-F]{4})/g, (_, e: string) =>
      e[0] === 'u' ? String.fromCharCode(parseInt(e.slice(1), 16)) : ({ b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' } as Record<string, string>)[e] ?? e)
  }
}

const nextSolid = (text: string, i: number): number => {
  while (i < text.length && /\s/.test(text[i])) i++
  return i
}

/** JSON text, complete or cut, pretty-printed as tokens with two-space indents. */
function formatJson(text: string, o: ViewOptions, out: Token[]): void {
  let indent = ''
  let i = nextSolid(text, 0)
  while (i < text.length) {
    const c = text[i]
    if (c === '"') {
      const { end, closed } = readString(text, i)
      const literal = text.slice(i, end)
      if (text[nextSolid(text, end)] === ':') out.push(['key', literal])
      else if (!o.readable) out.push(['str', literal])
      else out.push(['str', `"${unescape(literal.slice(1, closed ? -1 : undefined)).replace(/\n/g, `\n${indent}  `)}${closed ? '"' : ''}`])
      i = end
    } else if (c === '{' || c === '[') {
      const close = c === '{' ? '}' : ']'
      const after = nextSolid(text, i + 1)
      if (text[after] === close) {
        out.push(['punct', c + close])
        i = after + 1
      } else {
        indent += '  '
        out.push(['punct', `${c}\n${indent}`])
        i = after
      }
    } else if (c === '}' || c === ']') {
      indent = indent.slice(2)
      out.push(['punct', `\n${indent}${c}`])
      i++
    } else if (c === ',') {
      out.push(['punct', `,\n${indent}`])
      i = nextSolid(text, i + 1)
    } else if (c === ':') {
      out.push(['punct', ': '])
      i = nextSolid(text, i + 1)
    } else {
      const m = /^[^\s,:{}[\]"]+/.exec(text.slice(i, i + 64))
      const word = m ? m[0] : c
      out.push([/^(true|false|null)$/.test(word) ? 'lit' : /^-?\d/.test(word) ? 'num' : 'plain', word])
      i += word.length
    }
    i = nextSolid(text, i)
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

const isJson = (text: string): boolean => /^\s*[{[]/.test(text)

/**
 * A body as tokens: JSON pretty-printed, or server-sent events with each `data:` JSON pretty-printed; a cut body as
 * far as it goes. null when it is neither (plain text): show it as it came.
 */
export function bodyTokens(text: string, o: ViewOptions): Token[] | null {
  const out: Token[] = []
  if (isJson(text)) formatJson(text, o, out)
  else if (/^(event|data):/m.test(text)) {
    for (const line of text.split('\n')) {
      // An event's data is an object; `data: [DONE]` and other words stay as they are.
      if (line.startsWith('data: {')) {
        out.push(['plain', 'data: '])
        formatJson(line.slice(6), o, out)
        out.push(['plain', '\n'])
      } else out.push(['plain', `${line}\n`])
    }
  } else return null
  return merge(out)
}
