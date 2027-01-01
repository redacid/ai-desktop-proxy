import { IPC, type Api, type ConfirmRequest } from '@shared/ipc'

/**
 * `window.api` for the web interface of the server build, where there is no preload: requests go to
 * `POST /rpc/<channel>` and pushed channels arrive on one `/events` stream. In the desktop window the preload has
 * already defined `window.api`, and this does nothing.
 */

type Listener = (data: never) => void
const listeners = new Map<string, Set<Listener>>()
let events: EventSource | null = null

function stream(): void {
  if (events) return
  events = new EventSource('/events')
  events.onmessage = (e: MessageEvent<string>) => {
    const { channel, data } = JSON.parse(e.data) as { channel: string; data: never }
    for (const l of listeners.get(channel) ?? []) l(data)
  }
  // A lost session (pod restart) needs a new login; the stream itself reconnects on its own.
  events.onerror = () => void fetch('/healthz').then(() => rpc(IPC.getStatus)).catch(() => {})
}

function on(channel: string, listener: Listener): () => void {
  stream()
  if (!listeners.has(channel)) listeners.set(channel, new Set())
  listeners.get(channel)!.add(listener)
  return () => listeners.get(channel)!.delete(listener)
}

async function rpc<T>(channel: string, ...args: unknown[]): Promise<T> {
  const res = await fetch(`/rpc/${encodeURIComponent(channel)}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args)
  })
  if (res.status === 401) {
    window.location.href = '/login'
    throw new Error('not signed in')
  }
  const body = (await res.json()) as { result?: T; error?: string }
  if (body.error !== undefined) throw new Error(body.error)
  return body.result as T
}

const call = <T>(channel: string) => (...args: unknown[]): Promise<T> => rpc<T>(channel, ...args)

export const webApi: Api = {
  platform: 'server',
  onConfirm: (listener) => on(IPC.confirmRequest, ((r: ConfirmRequest & { closed?: boolean }) =>
    r.closed ? listener(null, r.id) : listener(r, r.id)) as Listener),
  answerConfirm: (id, ok) => rpc(IPC.confirmAnswer, id, ok),
  getUpdate: call(IPC.getUpdate),
  updateAction: call(IPC.updateAction),
  updatePreferences: call(IPC.updatePreferences),
  onUpdate: (l) => on(IPC.updateChanged, l as Listener),
  getStatus: call(IPC.getStatus),
  refreshStatus: call(IPC.refreshStatus),
  setClientEnabled: call(IPC.setClientEnabled),
  proxyAction: call(IPC.proxyAction),
  proxyLogs: call(IPC.proxyLogs),
  compressorAction: call(IPC.compressorAction),
  compressorLogs: call(IPC.compressorLogs),
  requestDetail: call(IPC.requestDetail),
  getSettings: call(IPC.getSettings),
  saveSettings: call(IPC.saveSettings),
  getTools: call(IPC.getTools),
  getRules: call(IPC.getRules),
  saveRules: call(IPC.saveRules),
  checkTools: call(IPC.checkTools),
  toolAction: call(IPC.toolAction),
  onTools: (l) => on(IPC.toolsChanged, l as Listener),
  onInstallLog: (l) => on(IPC.installLog, l as Listener),
  onStatus: (l) => on(IPC.statusChanged, l as Listener),
  getApi: call(IPC.getApi),
  saveApi: call(IPC.saveApi),
  apiAction: call(IPC.apiAction),
  apiRequests: call(IPC.apiRequests),
  requestBodies: call(IPC.requestBodies),
  agentLog: call(IPC.agentLog),
  onApi: (l) => on(IPC.apiChanged, l as Listener),
  onCheckProgress: (l) => on(IPC.checkProgress, l as Listener)
}

if (!window.api) window.api = webApi
