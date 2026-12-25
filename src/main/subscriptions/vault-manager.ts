import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { VaultState } from '@shared/ipc'
import { runStreaming } from '../proxy/exec'
import { which } from '../proxy/tools'
import type { ApiPrefs } from '../store'
import { newKey } from './server'
import type { VaultAgents } from './vault-agents'
import { bwRunner, Vault, type BwRunner, type VaultConfig } from './vault'

export const BW_PACKAGE = '@bitwarden/cli@2026.11.2'

/** Encrypts text for state.json with a key only the system keyring has. */
export interface SecretBox {
  available(): Promise<boolean>
  encrypt(text: string): Promise<string>
  decrypt(data: string): Promise<string>
}

export interface VaultManagerDeps {
  /** The app's data folder. */
  root: string
  /** Settings from a container's environment; they win over the API tab's. */
  environment: VaultConfig | null
  secrets?: SecretBox
  prefs: () => ApiPrefs['vault']
  save: (vault: ApiPrefs['vault']) => Promise<void>
  confirm: (message: string, detail: string, ok: string) => Promise<boolean>
  /** Install output. */
  log: (line: string) => void
  onChange: () => void
  /** The vault's entries in the agents' configs. */
  agents?: VaultAgents
  /** Tests replace the `bw` runner and thereby skip looking for it. */
  bw?: BwRunner
}

type Input = Pick<VaultConfig, 'url' | 'clientId' | 'clientSecret' | 'password'>

/** Where the agents' vault gets its settings, and its `bw` program. Settings are stored only after they worked. */
export class VaultManager {
  current: Vault | null = null
  /** Why the stored settings could not be used. */
  private error: string | null = null

  constructor(private readonly deps: VaultManagerDeps) {}

  get agents(): VaultAgents | undefined {
    return this.deps.agents
  }

  private get folder(): string {
    return join(this.deps.root, 'vault')
  }

  state(): Omit<VaultState, 'mcpUrl' | 'agents'> {
    const { environment } = this.deps
    const { enabled, url, clientId, secret, key, write, autoApprove, apiRequests } = this.deps.prefs()
    const read = this.current?.state() ?? { accounts: null, error: null }
    const settings = environment
      ? { managed: true, enabled: true, url: environment.url, clientId: environment.clientId, saved: true, key: environment.key, write: environment.write ?? false, autoApprove: environment.autoApprove ?? false, apiRequests: environment.apiRequests ?? false }
      : { managed: false, enabled, url, clientId, saved: !!secret, key, write, autoApprove, apiRequests }
    return { ...settings, accounts: read.accounts, error: this.error ?? read.error }
  }

  /** Opens the vault when it is set up and on. */
  async start(): Promise<void> {
    await this.current?.close()
    this.current = null
    this.error = null
    try {
      const config = this.deps.environment ?? (await this.stored())
      if (!config) return
      const bw = await this.runner()
      if (!bw) throw new Error('the Bitwarden CLI (bw) is not installed: save the vault settings again to install it')
      this.current = this.open(config, bw)
      await this.current.items().catch((err: Error) => console.error("The agents' vault:", err.message)) // shown by state()
    } catch (err) {
      this.error = (err as Error).message
    } finally {
      this.deps.onChange()
    }
  }

  private open(config: VaultConfig, bw: BwRunner): Vault {
    const vault = new Vault(config, this.folder, bw, undefined, undefined, this.deps.confirm)
    vault.onChange = this.deps.onChange
    return vault
  }

  private async stored(): Promise<VaultConfig | null> {
    const { enabled, url, clientId, secret, key, write, autoApprove, apiRequests } = this.deps.prefs()
    if (!enabled || !secret) return null
    if (!(await this.deps.secrets?.available())) throw new Error('the system keyring is not available, so the vault settings cannot be read')
    const { clientSecret, password } = JSON.parse(await this.deps.secrets!.decrypt(secret)) as Pick<VaultConfig, 'clientSecret' | 'password'>
    return { url, clientId, clientSecret, password, key, write, autoApprove, apiRequests }
  }

  /** Tries the settings and, when the vault opens, stores them and turns it on. Null when done, '' when declined, otherwise the error. */
  async save(input: Input): Promise<string | null> {
    const { secrets, prefs, environment } = this.deps
    if (environment) return 'the vault is set by the environment'
    const url = input.url.trim().replace(/\/+$/, '')
    const clientId = input.clientId.trim()
    const clientSecret = input.clientSecret.trim()
    if (!URL.canParse(url) || !/^https?:\/\/[^/@]+/.test(url)) return 'the server address must be an http(s) URL such as https://vault.example.com'
    if (!/^user\.[\w-]+$/.test(clientId)) return 'the client ID looks like user.xxxxxxxx-…: see Settings → Security → Keys in the web vault'
    if (!clientSecret || !input.password) return 'the client secret and the master password are needed'
    if (!(await secrets?.available())) return 'no system keyring (GNOME Keyring or KWallet) was found; the master password is not stored without one'
    const bw = await this.runner(true)
    if (typeof bw === 'string') return bw
    if (!bw) return ''
    const config = { url, clientId, clientSecret, password: input.password, key: prefs().key || newKey(), write: prefs().write, autoApprove: prefs().autoApprove, apiRequests: prefs().apiRequests }
    await this.current?.close()
    const vault = this.open(config, bw)
    try {
      await vault.check()
    } catch (err) {
      await vault.close()
      await this.start() // the settings from before, if any
      return `the vault did not open: ${(err as Error).message}`
    }
    await this.deps.save({ enabled: true, url, clientId, secret: await secrets!.encrypt(JSON.stringify({ clientSecret, password: input.password })), key: config.key, write: config.write, autoApprove: config.autoApprove, apiRequests: config.apiRequests })
    this.current = vault
    this.error = null
    this.deps.onChange()
    return null
  }

  async setEnabled(enabled: boolean): Promise<void> {
    if (this.deps.environment) return
    await this.deps.save({ ...this.deps.prefs(), enabled })
    await this.start()
  }

  async setApiRequests(apiRequests: boolean): Promise<void> {
    if (this.deps.environment) return
    await this.deps.save({ ...this.deps.prefs(), apiRequests })
    if (this.current) this.current.apiRequests = apiRequests
    this.deps.onChange()
  }

  /** What agents may change, and whether without approval; the latter goes off with the former. */
  async setWrite(write: boolean, autoApprove = false): Promise<void> {
    if (this.deps.environment) return
    await this.deps.save({ ...this.deps.prefs(), write, autoApprove: write && autoApprove })
    if (this.current) Object.assign(this.current, { write, autoApprove: write && autoApprove })
    this.deps.onChange()
  }

  /** Deletes the stored secrets, the key and the local copy of the vault. */
  async remove(): Promise<void> {
    if (this.deps.environment) return
    if (!(await this.deps.confirm("Remove the agents' vault?",
      'The stored client secret, master password and MCP key, the local copy of the vault, and the entries the app added to Claude Code and Codex are deleted from this computer. The account on the server stays.', 'Remove'))) return
    // First: their entries hold the key.
    for (const agent of ['claude', 'codex'] as const) await this.deps.agents?.disconnect(agent)
    await this.deps.save({ enabled: false, url: '', clientId: '', secret: '', key: '', write: false, autoApprove: false, apiRequests: false })
    await this.start()
    await fs.rm(this.folder, { recursive: true, force: true })
  }

  /**
   * The `bw` to run: the one installed here, or the user's (its login is not touched: the vault has its own data
   * folder). A snap's cannot write to that folder. With `install`, offers to install it: null when declined, a
   * string when that failed.
   */
  private async runner(): Promise<BwRunner | null>
  private async runner(install: true): Promise<BwRunner | string | null>
  private async runner(install = false): Promise<BwRunner | string | null> {
    if (this.deps.bw) return this.deps.bw
    const prefix = join(this.deps.root, 'bitwarden-cli')
    const own = join(prefix, 'node_modules', '.bin', 'bw')
    const found = await fs.access(own).then(() => own, async () => {
      const theirs = await which('bw')
      return theirs?.startsWith('/snap/') ? null : theirs
    })
    if (found) return bwRunner(found)
    if (!install) return null
    const npm = await which('npm')
    if (!npm) return 'npm is needed to install the Bitwarden CLI: install Node.js 22 or newer first'
    const args = ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', prefix, BW_PACKAGE]
    if (!(await this.deps.confirm('Install the Bitwarden CLI?', `The agents' vault reads the account with it. This runs:\nnpm ${args.join(' ')}`, 'Install'))) return null
    await fs.mkdir(prefix, { recursive: true })
    this.deps.log(`$ ${npm} ${args.join(' ')}`)
    const code = await runStreaming(npm, args, this.deps.log)
    return code === 0 ? bwRunner(own) : `npm exited with code ${code}; see the install log`
  }
}
