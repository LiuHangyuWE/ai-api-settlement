import type { Device, Profile, Statement } from './accountTypes.mts'

export type Session = { user: Profile | null; devices: Device[] }
export type SyncResult = { changes: Statement[]; accepted: Statement[]; cursor: number; more: boolean }
export class AccountError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export async function request<T>(route: string, body?: object, id?: string): Promise<T> {
  try {
    const headers: Record<string, string> = { 'x-apivault': '1' }
    if (id) headers['x-account-id'] = id
    if (body) headers['content-type'] = 'application/json'
    const response = await fetch('/api/' + route, {
      method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(route === 'me' ? 3000 : 15000), credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    })
    const data = await response.json()
    if (!response.ok) throw new AccountError(response.status, data?.message || '请求未完成，请重试')
    return data as T
  } catch (e) {
    if (e instanceof AccountError) throw e
    throw new AccountError(0, '无法连接账户服务，请检查网络后重试')
  }
}

export function deviceName() {
  const ua = navigator.userAgent
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac'
    : /Windows/.test(ua) ? 'Windows' : '电脑'
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '浏览器'
  let code = crypto.randomUUID().slice(0, 4)
  try {
    const saved = localStorage.getItem('apivault.device')
    if (saved && /^[a-f0-9]{4}$/.test(saved)) code = saved
    else localStorage.setItem('apivault.device', code)
  } catch { /* 无存储权限时本次打开有效 */ }
  return os + ' · ' + browser + ' · ' + code.toUpperCase()
}
