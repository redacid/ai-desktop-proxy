import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { RulesResult, RulesSettings, RulesState } from '@shared/ipc'
import { backupOnce, exists, writeTextAtomic } from '../fsutil'

/**
 * The user's rules for every project, written once and kept in the files Claude Code (CLAUDE.md) and Codex (AGENTS.md)
 * read in each session. Only our marked block is ever changed there; API runs, which do not read Claude Code's file,
 * get the text with the request.
 */

const START = '<!-- AI Desktop Proxy: shared rules. Edit them in the app (Tools tab); changes here are lost. -->'
const END = '<!-- AI Desktop Proxy: end of shared rules -->'
const BACKUP_SUFFIX = '.ai-desktop-proxy.bak'
/** Every session carries the rules, and Codex reads at most 32 KiB of such files. */
export const RULES_MAX = 16_000

export type RulesClient = 'claude' | 'codex'
const CLIENTS: RulesClient[] = ['claude', 'codex']

export interface SharedRulesDeps {
  claudeDir: string
  codexHome: string
  prefs: () => RulesSettings
  save: (rules: RulesSettings) => Promise<void>
}

/** Our block's text in a client's file: null without one; throws when a marker was removed by hand. */
function split(text: string, file: string): { before: string; block: string | null; after: string } {
  const start = text.indexOf(START)
  const end = text.indexOf(END)
  if (start < 0 && end < 0) return { before: text, block: null, after: '' }
  if (start < 0 || end < start || text.indexOf(START, start + 1) >= 0 || text.indexOf(END, end + 1) >= 0) {
    throw new Error(`the shared rules in ${file} were edited by hand; remove their marker lines there`)
  }
  return { before: text.slice(0, start), block: text.slice(start + START.length, end).trim(), after: text.slice(end + END.length).replace(/^\n/, '') }
}

/** The file with our block set to `rules` where it stands (or at the end), or without it when `rules` is empty. */
export function withRules(text: string, rules: string, file: string): string {
  const { before, block, after } = split(text, file)
  const ours = rules ? `${START}\n${rules}\n${END}\n` : ''
  if (block !== null) return ours ? before + ours + after : before.replace(/\n\n$/, '\n') + after
  if (!ours) return text
  return before + (before && !before.endsWith('\n') ? '\n' : '') + (before ? '\n' : '') + ours
}

export class SharedRules {
  constructor(private readonly deps: SharedRulesDeps) {}

  private file(client: RulesClient): string {
    return client === 'claude' ? join(this.deps.claudeDir, 'CLAUDE.md') : join(this.deps.codexHome, 'AGENTS.md')
  }

  private read(file: string): Promise<string> {
    return fs.readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return ''; throw err })
  }

  private installed(client: RulesClient): Promise<boolean> {
    return exists(client === 'claude' ? this.deps.claudeDir : this.deps.codexHome)
  }

  async state(): Promise<RulesState> {
    const prefs = this.deps.prefs()
    const one = async (client: RulesClient): Promise<RulesState['files'][RulesClient]> => {
      const file = this.file(client)
      if (!(await this.installed(client))) return { file, note: 'not installed' }
      try {
        const { block } = split(await this.read(file), file)
        if ((block ?? '') !== (prefs[client] ? prefs.text : '')) return { file, note: 'the file differs from what is saved here; Save writes it again' }
        // Codex reads this file instead of AGENTS.md.
        if (client === 'codex' && prefs.codex && (await this.read(join(this.deps.codexHome, 'AGENTS.override.md'))).trim()) {
          return { file, note: 'Codex ignores this file while AGENTS.override.md exists next to it' }
        }
        return { file, note: null }
      } catch (err) {
        return { file, note: (err as Error).message }
      }
    }
    return { ...prefs, files: { claude: await one('claude'), codex: await one('codex') } }
  }

  async save(input: RulesSettings): Promise<RulesResult> {
    try {
      if (typeof input?.text !== 'string' || [input.claude, input.codex, input.api].some((v) => typeof v !== 'boolean')) throw new Error('invalid shared rules')
      const text = input.text.replace(/\r\n/g, '\n').trim()
      if (text.length > RULES_MAX) throw new Error(`the rules are longer than ${RULES_MAX} characters; every session carries them, so keep them short`)
      if (text.includes(START) || text.includes(END)) throw new Error('the rules must not contain the app\'s marker lines')
      // Both edits are worked out before either file is written.
      const edits: { file: string; before: string; after: string }[] = []
      for (const client of CLIENTS) {
        if (!(await this.installed(client))) {
          if (input[client]) throw new Error(`${client === 'claude' ? 'Claude Code' : 'Codex'} is not installed`)
          continue
        }
        const file = this.file(client)
        const before = await this.read(file)
        edits.push({ file, before, after: withRules(before, input[client] ? text : '', file) })
      }
      for (const { file, before, after } of edits) {
        if (after === before) continue
        await backupOnce(file, file + BACKUP_SUFFIX)
        await writeTextAtomic(file, after)
      }
      await this.deps.save({ text, claude: input.claude, codex: input.codex, api: input.api })
      return { ok: true, state: await this.state() }
    } catch (err) {
      return { ok: false, error: (err as Error).message, state: await this.state() }
    }
  }

  /** The rules to send with an API request; '' when off, or when this Codex reads them from its own file anyway. */
  forApi(id: string, codexHome: string | undefined): string {
    const { text, codex, api } = this.deps.prefs()
    return api && !(id === 'codex' && codex && (codexHome ?? this.deps.codexHome) === this.deps.codexHome) ? text : ''
  }
}
