import { useEffect, useRef, useState } from 'react'
import type { Manifest } from '../../protocol/v1.ts'
import { runDemo, seedDemo } from './demo.mts'
import type { Action } from './demo.mts'
import { api, failedReservation, loadAccount, message, parseManifest, sendCommand, upsert } from './gateway.mts'
import type { Command } from './gateway.mts'
import type { Entry, Ledger } from './model.mts'

const DEMO = 'apivault.demo.v1'
const PUBLIC = 'apivault.deployment'
function savedManifest() {
  try { return parseManifest(localStorage.getItem(PUBLIC) ?? '') }
  catch { return null }
}
function historyKey(m: Manifest, epoch: string) {
  return ['apivault.receipts', m.chainId, m.vault, m.runId, m.user, epoch].join('.')
}
function read<T>(key: string, fallback: () => T) {
  try {
    const text = localStorage.getItem(key)
    if (text) return JSON.parse(text) as T
  } catch { /* 本地缓存不可读时重新初始化 */ }
  return fallback()
}

export function usePlatform() {
  const [manifest, setManifest] = useState(savedManifest)
  const [demo, setDemo] = useState(() => read(DEMO, seedDemo))
  const [remote, setRemote] = useState<Ledger>()
  const [error, setError] = useState('')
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
  async function sync(m: Manifest, previous?: Ledger) {
    try {
      const account = await loadAccount(api, m, previous?.account)
      const same = previous?.account.epoch === account.epoch
      const calls = same ? previous.calls : read<Entry[]>(historyKey(m, account.epoch), () => [])
      setRemote({ manifest: m, account, calls, transfers: [], offset: 0,
        preparation: same && account.gate === 'CLOSING' ? previous.preparation : undefined })
      setError('')
      return true
    } catch (e) {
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
      setDemo(read(DEMO, seedDemo))
      return true
    })
  }
  useEffect(() => {
    if (manifest) void refresh()
    else save(DEMO, demo)
  }, [])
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
      setManifest(m)
      setRemote(undefined)
      setError('')
      if (m) {
        save(PUBLIC, m)
        return sync(m)
      }
      localStorage.removeItem(PUBLIC)
      return true
    })
  }
  function act(action: Action | { type: 'reset' }, success: string) {
    if (live) return false
    try {
      const next = action.type === 'reset' ? seedDemo() : runDemo(demo, action)
      setDemo(next)
      save(DEMO, next)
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
        next = { ...remote, calls: upsert(remote.calls, command.row) }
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
        }
        notify(message(e) + hint, true)
        return false
      } finally {
        await sync(manifest, next)
      }
      notify(command.type === 'prepare' ? '已获取关账结果' : '已更新网关回执')
      return true
    })
  }
  return { live, ledger, manifest, error, busy, notice, notify, act, send, connect, refresh }
}
export type Platform = ReturnType<typeof usePlatform>
export type Connected = Platform & { ledger: Ledger }
