import { describe, expect, it } from 'vitest'
import { bodyTokens, type Token } from './jsonview'

const text = (tokens: Token[] | null): string => (tokens ?? []).map(([, t]) => t).join('')

describe('bodyTokens', () => {
  it('pretty-prints JSON with token kinds, the same text as JSON.stringify', () => {
    const value = { model: 'claude/opus', stream: false, max_tokens: 10, stop: null, messages: [{ role: 'user', content: 'a\nb' }], tools: [], meta: {} }
    const tokens = bodyTokens(JSON.stringify(value), { readable: false })
    expect(text(tokens)).toBe(JSON.stringify(value, null, 2))
    expect(tokens).toContainEqual(['key', '"model"'])
    expect(tokens).toContainEqual(['str', '"claude/opus"'])
    expect(tokens).toContainEqual(['num', '10'])
    expect(tokens).toContainEqual(['lit', 'false'])
  })

  it('shows strings with real line breaks when readable', () => {
    const tokens = bodyTokens(JSON.stringify({ content: 'line 1\nline "2"' }), { readable: true })
    expect(tokens).toContainEqual(['str', '"line 1\n    line "2""'])
  })

  it('formats the JSON of server-sent events and keeps the other lines', () => {
    const sse = 'event: message_start\ndata: {"type":"message_start"}\n\ndata: [DONE]\n'
    expect(text(bodyTokens(sse, { readable: false }))).toBe('event: message_start\ndata: {\n  "type": "message_start"\n}\n\ndata: [DONE]\n\n')
  })

  it('formats a body cut at the limit up to the cut, even inside a string', () => {
    const cut = '{"model":"gpt-6","input":[{"role":"user","content":"line 1\\nline 2 and mo'
    expect(text(bodyTokens(cut, { readable: false }))).toBe('{\n  "model": "gpt-6",\n  "input": [\n    {\n      "role": "user",\n      "content": "line 1\\nline 2 and mo')
    expect(bodyTokens(cut, { readable: true })).toContainEqual(['str', '"line 1\n        line 2 and mo'])
    expect(text(bodyTokens('{"a":"x\\', { readable: true }))).toBe('{\n  "a": "x')
  })

  it('leaves plain text to be shown as it came', () => {
    expect(bodyTokens('plain text', { readable: true })).toBeNull()
  })
})
