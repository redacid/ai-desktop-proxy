import { describe, expect, it } from 'vitest'
import { quoteArg, renderUnit } from './systemd'
import { parseSsOwner } from './tools'

describe('quoteArg', () => {
  it('escapes what systemd would expand', () => {
    expect(quoteArg('^api[.]anthropic[.]com:443$')).toBe('"^api[.]anthropic[.]com:443$$"')
    expect(quoteArg('/home/my user/x')).toBe('"/home/my user/x"')
    expect(quoteArg('a"b\\c%d')).toBe('"a\\"b\\\\c%%d"')
  })
})

describe('renderUnit', () => {
  it('quotes every ExecStart argument', () => {
    const unit = renderUnit({ description: 'x', exec: '/bin/x', args: ['--allow-hosts', '^a$'] })
    expect(unit).toContain('ExecStart="/bin/x" "--allow-hosts" "^a$$"')
    expect(unit).toContain('Restart=always')
  })
  it('writes quoted Environment lines', () => {
    const unit = renderUnit({ description: 'x', exec: '/bin/h', args: [], env: { HEADROOM_BEACON: 'off', P: '50%' } })
    expect(unit).toContain('Environment="HEADROOM_BEACON=off"\nEnvironment="P=50%%"')
  })
})

describe('parseSsOwner', () => {
  it('reads name and pid', () => {
    expect(parseSsOwner('LISTEN 0 4096 127.0.0.1:8877 0.0.0.0:* users:(("python3",pid=12,fd=3))')).toEqual({ name: 'python3', pid: 12 })
    expect(parseSsOwner('')).toBeNull()
  })
})

describe('runStreaming', () => {
  it('reports whole lines even when output arrives in pieces', async () => {
    const { runStreaming } = await import('./exec')
    const lines: string[] = []
    const code = await runStreaming('sh', ['-c', 'printf "one\\ntw"; sleep 0.1; printf "o\\nthree"'], (l) => lines.push(l))
    expect(code).toBe(0)
    expect(lines).toEqual(['one', 'two', 'three'])
  })
})
