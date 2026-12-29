import { useCallback, useEffect, useRef, useState } from 'react'
import { AccountError, deviceName, request } from './accountApi.mts'
import type { Session } from './accountApi.mts'

const signInEvent = 'apivault.identity.changed'
const visitor: Session = { user: null, devices: [] }
const messages: Record<string, string> = {
  register: '已创建账户并登录', login: '登录成功', logout: '已退出登录', profile: '已更新显示名',
  password: '已修改密码，其他设备已退出', revoke: '已撤销该设备的登录',
}

export function useIdentity() {
  const [device] = useState(deviceName)
  const [session, setSession] = useState(visitor)
  const [loading, setLoading] = useState(true)
  const [unavailable, setUnavailable] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const working = useRef(false)
  const generation = useRef(0)

  const refresh = useCallback(async () => {
    if (working.current) return false
    const turn = ++generation.current
    try {
      const next = await request<Session>('me')
      if (turn !== generation.current) return false
      setSession(next)
      setUnavailable(false)
      return true
    } catch {
      if (turn === generation.current) setUnavailable(true)
      return false
    } finally { if (turn === generation.current) setLoading(false) }
  }, [])

  useEffect(() => {
    const check = () => { if (!document.hidden) void refresh() }
    const changed = (e: StorageEvent) => { if (e.key === signInEvent) void refresh() }
    void refresh()
    const timer = window.setInterval(check, 30000)
    window.addEventListener('storage', changed)
    window.addEventListener('online', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      clearInterval(timer)
      window.removeEventListener('storage', changed)
      window.removeEventListener('online', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [refresh])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 3000)
    return () => clearTimeout(timer)
  }, [notice])

  async function act(action: string, data: object) {
    if (working.current) return false
    working.current = true
    generation.current++
    setBusy(true)
    setError('')
    let recheck = false
    try {
      const next = await request<Session>(action, data, session.user?.id)
      setSession(next)
      setUnavailable(false)
      setNotice(messages[action])
      try { localStorage.setItem(signInEvent, crypto.randomUUID()) } catch { /* 定时刷新同样会核对 */ }
      return true
    } catch (e) {
      if (e instanceof AccountError) {
        setError(e.message)
        recheck = !e.status || e.status === 401 || e.status === 409
      }
      return false
    } finally {
      working.current = false
      setBusy(false)
      if (recheck) void refresh()
    }
  }

  return {
    ...session, device, loading, busy, error, notice, unavailable, refresh,
    register: (username: string, password: string, displayName: string) => act('register', { username, password, displayName, device }),
    login: (username: string, password: string) => act('login', { username, password, device }),
    rename: (displayName: string) => act('profile', { displayName }),
    changePassword: (oldPassword: string, password: string) => act('password', { oldPassword, password }),
    logout: () => act('logout', {}),
    revoke: (id: string) => act('revoke', { id }),
  }
}
export type Identity = ReturnType<typeof useIdentity>
