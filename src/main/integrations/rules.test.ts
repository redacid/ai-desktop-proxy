import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { RulesSettings } from '@shared/ipc'
import { RULES_MAX, SharedRules, withRules } from './rules'

async function fixture() {
  const root = await fs.mkdtemp(join(tmpdir(), 'rules-'))
  const claudeDir = join(root, '.claude')
  const codexHome = join(root, '.codex')
  await fs.mkdir(claudeDir)
  await fs.mkdir(codexHome)
  let prefs: RulesSettings = { text: '', claude: false, codex: false, api: false }
  const rules = new SharedRules({ claudeDir, codexHome, prefs: () => prefs, save: async (r) => { prefs = r } })
  const claude = join(claudeDir, 'CLAUDE.md')
  const codex = join(codexHome, 'AGENTS.md')
  return { rules, claude, codex, codexHome, prefs: () => prefs, read: (f: string) => fs.readFile(f, 'utf8') }
}

describe('shared rules', () => {
  it('changes only its own block and gives the file back as it was', async () => {
    const f = await fixture()
    await fs.writeFile(f.claude, '@RTK.md\n')
    expect(await f.rules.save({ text: ' - One\r\n- Two \n', claude: true, codex: true, api: false })).toMatchObject({ ok: true, state: { text: '- One\n- Two' } })
    expect(await f.read(f.claude)).toMatch(/^@RTK\.md\n\n<!-- .* -->\n- One\n- Two\n<!-- .* -->\n$/)
    expect(await f.read(f.codex)).toContain('- One\n- Two')
    await fs.appendFile(f.claude, 'mine\n')
    await f.rules.save({ text: '- Three', claude: true, codex: false, api: false })
    expect(await f.read(f.claude)).toMatch(/^@RTK\.md\n\n<!-- .* -->\n- Three\n<!-- .* -->\nmine\n$/)
    expect(await f.read(f.codex)).toBe('')
    await f.rules.save({ text: '- Three', claude: false, codex: false, api: false })
    expect(await f.read(f.claude)).toBe('@RTK.md\nmine\n')
    expect(f.prefs().text).toBe('- Three')
  })
  it('reports a block edited by hand and writes it again on save', async () => {
    const f = await fixture()
    await f.rules.save({ text: '- One', claude: true, codex: false, api: false })
    await fs.writeFile(f.claude, (await f.read(f.claude)).replace('- One', '- Other'))
    expect((await f.rules.state()).files.claude.note).toContain('differs')
    expect((await f.rules.save({ text: '- One', claude: true, codex: false, api: false })).state.files.claude.note).toBeNull()
  })
  it('writes neither file when one of them cannot be edited safely', async () => {
    const f = await fixture()
    await f.rules.save({ text: '- One', claude: false, codex: true, api: false })
    const broken = (await f.read(f.codex)).replace(/<!-- .*end of shared rules -->\n/, '')
    await fs.writeFile(f.codex, broken)
    expect(await f.rules.save({ text: '- Two', claude: true, codex: true, api: false })).toMatchObject({ ok: false, error: expect.stringContaining('edited by hand') })
    expect(await f.read(f.codex)).toBe(broken)
    await expect(fs.access(f.claude)).rejects.toThrow()
    expect(f.prefs().text).toBe('- One')
  })
  it('refuses rules that are too long or hold its markers, and clients that are not there', async () => {
    const f = await fixture()
    const save = (text: string) => f.rules.save({ text, claude: true, codex: false, api: false })
    expect((await save('x'.repeat(RULES_MAX + 1))).error).toContain('longer')
    expect((await save(withRules('', 'x', 'f'))).error).toContain('marker')
    await fs.rm(join(f.claude, '..'), { recursive: true })
    expect((await save('- One')).error).toContain('not installed')
  })
  it('sends them with API requests only when asked to, and not twice to Codex', async () => {
    const f = await fixture()
    await f.rules.save({ text: '- One', claude: true, codex: true, api: false })
    expect(f.rules.forApi('claude', undefined)).toBe('')
    await f.rules.save({ text: '- One', claude: true, codex: true, api: true })
    expect(f.rules.forApi('claude', undefined)).toBe('- One')
    expect(f.rules.forApi('codex', undefined)).toBe('')
    expect(f.rules.forApi('codex', '/other')).toBe('- One')
    await fs.writeFile(join(f.codexHome, 'AGENTS.override.md'), 'x')
    expect((await f.rules.state()).files.codex.note).toContain('AGENTS.override.md')
  })
})
