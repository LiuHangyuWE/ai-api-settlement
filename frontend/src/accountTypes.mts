import type { Entry, Transfer } from './model.mts'
export type Profile = { id: string; username: string; displayName: string; createdAt: number }
export type Device = { id: string; name: string; createdAt: number; expiresAt: number; current: boolean }
export type Statement = {
  id: string; source: 'demo' | 'fixture' | 'gateway'; runId: string; chainId: string; vault: string; user: string; epoch: string
  updatedAt: number; phase: 'ACTIVE' | 'FROZEN' | 'CLOSED' | 'EMPTY' | null; device: string
  registeredA?: string; registeredB?: string; settledA?: string; settledB?: string; refund?: string
  calls: Entry[]; transfers: Transfer[]; imported?: true
}
export type Cloud = {
  user: Profile | null; devices: Device[]; busy: boolean; loading: boolean; unavailable: boolean; error: string
  syncing: boolean; syncError: string; lastSync?: number; pending: number
  register: (username: string, password: string, name: string) => Promise<boolean>
  login: (username: string, password: string) => Promise<boolean>
  rename: (name: string) => Promise<boolean>
  changePassword: (oldPassword: string, password: string) => Promise<boolean>
  logout: () => Promise<boolean>
  revoke: (id: string) => Promise<boolean>
  refresh: () => Promise<boolean>
  sync: () => Promise<boolean>
  guestCount: number
  importGuest: () => Promise<boolean>
}
