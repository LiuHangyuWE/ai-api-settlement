import { useEffect, useRef, useState } from 'react'
import type { Manifest } from '../../protocol/v1.ts'
import { runDemo, seedDemo } from './demo.mts'
import type { Action } from './demo.mts'
import { afterLookupError, api, checkReservation, failedReservation, loadAccount, message,
  parseManifest, reconcileClosed, sendCommand, upsert } from './gateway.mts'
import type { Command } from './gateway.mts'
import type { Ledger } from './model.mts'
import { isLedger, readEntries } from './browserState.mts'
import { prefix } from './archive.mts'

function savedManifest(key: string) {
  try { return parseManifest(localStorage.getItem(key) ?? '') }
  catch { return null }
}
function read<T>(key: string, fallback: () => T) {
  try {
    const text = localStorage.getItem(key)
    if (text) return JSON.parse(text) as T
  } catch { /* 本地缓存不可读时重新初始化 */ }
  return fallback()
}
export function usePlatform(userId: string | undefined, capture: (ledger: Ledger, reset?: boolean) => void) {
  const scope = prefix(userId)
  const DEMO = scope + 'demo.v1'
  const PUBLIC = scope + 'deployment'
  const historyKey = (m: Manifest, epoch: string) =>
    [scope + 'receipts', m.chainId, m.vault, m.runId, m.user, epoch].join('.')
  function readDemo() {
    const saved: unknown = read(DEMO, () => null)
    return isLedger(saved) ? saved : seedDemo()
  }
  const [manifest, setManifest] = useState(() => savedManifest(PUBLIC))
  const [demo, setDemo] = useState(readDemo)
  const [remote, setRemote] = useState<Ledger>()
  const [error, setError] = useState('')
  const [connectionError, setConnectionError] = useState('')
  const [syncedAt, setSyncedAt] = useState<number>()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState({ text: '', failed: false })
  const lock = useRef(false)
  const timer = useRef<number>(undefined)
  const live = !!manifest
  const ledger = live ? remote : demo

  function notify(text: string, failed = false) {
    clearTimeout(timer.current)
    setNotice({ text, failed })
    timer.current = window.setTimeout(() => setNotice({ text: '', failed: false }), failed ? 5500 : 2800)
  }
  function save(key: string, value: unknown) {
    try { localStorage.setItem(key, JSON.stringify(value)) }
    catch { notify('浏览器未能保存本地记录，刷新前请导出', true) }
  }
  async function sync(m: Manifest, previous?: Ledger, switching = false) {
    try {
      const account = await loadAccount(api, m, previous?.account)
      const same = previous?.account.epoch === account.epoch
      const calls = same ? previous.calls : readEntries(read(historyKey(m, account.epoch), () => []))
      let next: Ledger = { manifest: m, account, calls, transfers: [], offset: 0,
        preparation: same && account.gate === 'CLOSING' ? previous.preparation : undefined }
      if (account.phase === 'CLOSED' && (!same || previous.account.phase !== 'CLOSED')) {
        next = await reconcileClosed(api, next)
        if (next.calls.some((row, i) => row !== calls[i])) save(historyKey(m, account.epoch), next.calls)
      }
      setRemote(next)
      capture(next)
      setError('')
      setSyncedAt(Date.now())
      return true
    } catch (e) {
      if (switching) {
        setConnectionError(message(e))
        return false
      }
      setRemote(undefined)
      setError(message(e))
      return false
    }
  }
  async function exclusive(operation: () => Promise<boolean>) {
    if (lock.current) return false
    lock.current = true
    setBusy(true)
    try { return await operation() }
    catch (e) { notify(message(e), true); return false }
    finally { lock.current = false; setBusy(false) }
  }
  function refresh() {
    return exclusive(async () => {
      if (manifest) return sync(manifest, remote)
      setDemo(readDemo())
      return true
    })
  }
  useEffect(() => {
    if (manifest) void refresh()
    else {
      save(DEMO, demo)
      // 访客可以直接体验账单，登录后未操作的初始演示样本不上传。
      if (!userId) capture(demo)
    }
    return () => clearTimeout(timer.current)
  }, [])
  useEffect(() => {
    function changed(event: StorageEvent) {
      if (event.key === DEMO && event.newValue) setDemo(readDemo())
      if (remote && event.key === historyKey(remote.manifest, remote.account.epoch) && !lock.current) {
        const calls = readEntries(read(event.key, () => []))
        void exclusive(() => sync(remote.manifest, { ...remote, calls }))
      }
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [remote])
  useEffect(() => {
    if (!live) return
    const tick = () => { if (!document.hidden) void refresh() }
    const id = window.setInterval(tick, 15000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [live, manifest, remote])

  function connect(m: Manifest | null) {
    return exclusive(async () => {
      setConnectionError('')
      if (m) {
        // 新部署先核对账户。输错编号或连错服务时，原有连接仍可继续使用。
        const switching = JSON.stringify(m) !== JSON.stringify(manifest)
        if (!await sync(m, switching ? undefined : remote, switching)) return false
        setManifest(m)
        save(PUBLIC, m)
        return true
      }
      setManifest(null)
      setRemote(undefined)
      setError('')
      setSyncedAt(undefined)
      try { localStorage.removeItem(PUBLIC) } catch { notify('无法清除浏览器连接记录', true) }
      return true
    })
  }
  function act(action: Action | { type: 'reset' }, success: string) {
    if (live) return false
    try {
      const next = action.type === 'reset' ? seedDemo() : runDemo(demo, action)
      setDemo(next)
      save(DEMO, next)
      capture(next, action.type === 'reset')
      notify(success)
      return true
    } catch (e) { notify(message(e), true); return false }
  }
  function send(command: Command) {
    return exclusive(async () => {
      if (!remote || !manifest) return false
      const key = historyKey(manifest, remote.account.epoch)
      let next = remote
      // 先留编号。请求超时或页面关闭都可以按原编号查询，避免重新消费。
      if (command.type === 'reserve') {
        checkReservation(remote, command.row)
        next = { ...remote, calls: upsert(remote.calls, { ...command.row, retryAllowed: false }) }
        save(key, next.calls)
      }
      try {
        next = await sendCommand(api, remote, command)
        save(key, next.calls)
      } catch (e) {
        let hint = ''
        if (command.type === 'reserve') {
          const row = failedReservation(command.row, e)
          next = { ...remote, calls: upsert(remote.calls, row) }
          save(key, next.calls)
          if (row.state === 'UNKNOWN') hint = '，可在调用记录中按原编号核对'
        } else if (command.type === 'lookup' && command.row.state === 'UNKNOWN' && command.row.provider) {
          const row = afterLookupError(command.row, e)
          next = { ...remote, calls: upsert(remote.calls, row) }
          save(key, next.calls)
          if (row.retryAllowed) hint = '，可以按原参数重试'
        }
        notify(message(e) + hint, true)
        return false
      } finally {
        if (!await sync(manifest, next)) capture(next)
      }
      notify(command.type === 'prepare' ? '已获取关账结果' : '已更新网关回执')
      return true
    })
  }
  return { live, ledger, manifest, error, connectionError, syncedAt, busy, notice, notify, act, send, connect, refresh }
}
export type Platform = ReturnType<typeof usePlatform>
export type Connected = Platform & { ledger: Ledger }
