import { useCallback, useEffect, useRef, useState } from 'react'
import type { Cloud } from './accountTypes.mts'
import type { Identity } from './useIdentity.ts'
import { AccountError, request } from './accountApi.mts'
import type { SyncResult } from './accountApi.mts'
import { Archive, prefix } from './archive.mts'
import type { Ledger } from './model.mts'

export function useArchive(identity: Identity) {
  // 外层按账户 ID 重新挂载，切换时丢弃上个用户的远端只读副本。
  const id = identity.user?.id
  const refresh = identity.refresh
  const [archive] = useState(() => new Archive(identity.device, id))
  const [bills, setBills] = useState(() => archive.bills)
  const [copies, setCopies] = useState(() => archive.guestCopies())
  const [syncing, setSyncing] = useState(false)
  const [syncError, setSyncError] = useState('')
  const [lastSync, setLastSync] = useState<number>()
  const inFlight = useRef(false)
  const active = useRef(true)
  const timer = useRef<number>(undefined)
  const update = useCallback(() => {
    setBills(archive.bills)
    setCopies(archive.guestCopies())
  }, [archive])

  const sync = useCallback(async () => {
    if (!id || inFlight.current || !active.current) return false
    clearTimeout(timer.current)
    inFlight.current = true
    setSyncing(true)
    try {
      await archive.sync((since, bills) => {
        if (!active.current) throw new Error('账户已切换')
        return request<SyncResult>('sync', { since, bills }, id)
      })
      setLastSync(Date.now())
      setSyncError('')
      if (active.current && archive.pending.length) timer.current = window.setTimeout(sync, 500)
      return true
    } catch (e) {
      if (active.current && e instanceof AccountError && [401, 409].includes(e.status)) void refresh()
      setSyncError(e instanceof Error ? e.message : '同步失败，稍后将自动重试')
      return false
    } finally {
      inFlight.current = false
      setSyncing(false)
      update()
    }
  }, [id, archive, refresh, update])

  const capture = useCallback((ledger: Ledger, reset = false) => {
    if (!active.current) return
    const changed = archive.capture(ledger, reset)
    if (changed || archive.warning) update()
    if (id && changed) {
      clearTimeout(timer.current)
      timer.current = window.setTimeout(sync, 600)
    }
  }, [archive, id, sync, update])

  useEffect(() => {
    active.current = true
    function onStorage(event: StorageEvent) {
      if (event.key?.startsWith(archive.root) || event.key === prefix(id) + 'demo.series') {
        archive.read()
        update()
      } else if (id && event.key?.startsWith(prefix() + 'statements.')) setCopies(archive.guestCopies())
    }
    const check = () => { if (!document.hidden) void sync() }
    const interval = id ? window.setInterval(check, 30000) : undefined
    window.addEventListener('storage', onStorage)
    window.addEventListener('online', check)
    document.addEventListener('visibilitychange', check)
    if (id) void sync()
    return () => {
      active.current = false
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('online', check)
      document.removeEventListener('visibilitychange', check)
      clearInterval(interval)
      clearTimeout(timer.current)
    }
  }, [archive, id, sync, update])

  const cloud: Cloud = {
    ...identity, syncing, syncError: archive.warning || syncError, lastSync, pending: archive.pending.length,
    sync, guestCount: id ? copies.length : bills.length,
    importGuest: async () => {
      if (!id || inFlight.current) return false
      archive.importCopies(copies)
      update()
      return sync()
    },
  }
  return { cloud, bills, capture }
}
