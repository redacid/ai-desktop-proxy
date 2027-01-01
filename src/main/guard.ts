import { join } from 'node:path'
import { ClaudeCodeAdapter } from './clients/claude-code'
import { CodexAdapter } from './clients/codex'
import { ClientManager } from './clients/manager'
import { AppStore } from './store'

/**
 * A small process next to the desktop app that outlives it. The app holds the other end of our stdin and kills us
 * when it quits properly; when it crashes or is killed, stdin ends. The proxy is gone then, so the clients come off
 * it here. They stay enabled: the next start of the app puts them back.
 */
async function appDied(): Promise<void> {
  const store = new AppStore(join(process.argv[2], 'state.json'))
  await store.load()
  await new ClientManager([new ClaudeCodeAdapter(), new CodexAdapter()], store).suspendAll()
}

// The end of a session signals every process; only the app's end counts.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => {})
process.stdin.resume()
process.stdin.on('error', () => {})
process.stdin.once('close', () => void appDied().finally(() => process.exit(0)))
