import { readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { ClaudeCodeAdapter } from './clients/claude-code'
import { CodexAdapter } from './clients/codex'
import { ClientManager } from './clients/manager'
import { AppStore } from './store'

const RETRY_MS = 5_000

/**
 * Whether the user has started the app again. Electron's lock names the running copy as "host-pid"; after a crash it
 * stays as it was, so the pid of the app that died never counts, whether it is still going down or in use again.
 */
function startedAgain(userData: string, died: number): boolean {
  try {
    const pid = Number(readlinkSync(join(userData, 'SingletonLock')).split('-').pop())
    if (pid === died) return false
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * A small process next to the desktop app that outlives it. The app holds the other end of our stdin and kills us
 * when it quits properly; when it crashes or is killed, stdin ends. The proxy is gone then, so the clients come off
 * it here, tried again until it works: Codex would send its login to whoever takes the
 * port. They stay enabled, and a new start of the app puts them back, which also ends our part.
 */
async function appDied(): Promise<void> {
  const [userData, died] = process.argv.slice(2)
  while (!startedAgain(userData, Number(died))) {
    const store = new AppStore(join(userData, 'state.json'))
    await store.load()
    const stuck = await new ClientManager([new ClaudeCodeAdapter(), new CodexAdapter()], store).suspendAll().catch(() => null)
    if (stuck?.length === 0) return
    await new Promise((r) => setTimeout(r, RETRY_MS))
  }
}

// The end of a session signals every process; only the app's end counts.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => {})
process.stdin.resume()
process.stdin.on('error', () => {})
process.stdin.once('close', () => void appDied().finally(() => process.exit(0)))
