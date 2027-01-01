import { promises as fs } from 'node:fs'
import { exists } from '../fsutil'
import type { Runner } from './exec'
import { SystemdUser } from './systemd'

/**
 * Until 0.3 the proxy was mitmproxy, run as a systemd user service. These are the files the app wrote for it;
 * mitmproxy itself and ~/.mitmproxy stay, as the app may not be their only user.
 */
export interface OldProxy {
  /** Unit name → its file. */
  units: Record<string, string>
  /** The routing addon copied next to the settings. */
  addon: string
}

export async function oldProxyExists(old: OldProxy): Promise<boolean> {
  return (await Promise.all(Object.values(old.units).map(exists))).includes(true)
}

/** Stops and deletes the old service, so the proxy inside the app can take its ports. */
export async function retireOldProxy(old: OldProxy, runner: Runner): Promise<void> {
  for (const [name, file] of Object.entries(old.units)) {
    if (!(await exists(file))) continue
    const unit = new SystemdUser(name, runner)
    await unit.disableNow()
    // Its file stays while it runs: the next start tries again.
    if (await unit.isActive()) throw new Error(`the old proxy service ${name} could not be stopped`)
    await fs.rm(file, { force: true })
    await runner('systemctl', ['--user', 'daemon-reload'])
  }
  await fs.rm(old.addon, { force: true })
}
