import { useEffect, useRef, useState } from 'react'
import type { ConfirmRequest } from '@shared/ipc'

/**
 * The server build's stand-in for the desktop's native confirmation dialogs: the main process waits for the answer
 * before it installs or removes anything. Never shown on the desktop, where onConfirm does not fire.
 */
export function ConfirmDialog(): React.JSX.Element | null {
  const [queue, setQueue] = useState<ConfirmRequest[]>([])
  const ref = useRef<HTMLDialogElement>(null)
  const current = queue[0] ?? null

  useEffect(() => window.api.onConfirm((request, id) =>
    setQueue((q) => (request ? [...q, request] : q.filter((r) => r.id !== id)))), [])
  useEffect(() => {
    if (current && !ref.current?.open) ref.current?.showModal()
  }, [current])

  if (!current) return null
  const answer = (ok: boolean): void => {
    ref.current?.close()
    setQueue((q) => q.filter((r) => r.id !== current.id))
    void window.api.answerConfirm(current.id, ok)
  }
  return (
    <dialog ref={ref} className="confirm" onCancel={(e) => { e.preventDefault(); answer(false) }}>
      <h2>{current.message}</h2>
      <p className="detail">{current.detail}</p>
      <div className="actions">
        <button className="primary" onClick={() => answer(true)}>{current.ok}</button>
        <button onClick={() => answer(false)} autoFocus>Cancel</button>
      </div>
    </dialog>
  )
}
