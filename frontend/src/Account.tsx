import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { ChevronRight, Cloud as CloudIcon, CloudOff, History, KeyRound, Laptop,
  LogIn, LogOut, RefreshCw, ShieldCheck, Upload, User, UserPlus } from 'lucide-react'
import type { Cloud, Device } from './accountTypes.mts'
import { dateTime } from './model.mts'
import { Button, Details, Empty, Info, Modal } from './ui.tsx'
import './account.css'

const USER_RE = /^[A-Za-z0-9_-]{3,32}$/
const okName = (v: string) => v.length >= 1 && v.length <= 32
const okPwd = (v: string) => v.length >= 10 && v.length <= 128
const SCOPE_NOTES = [
  '在另一台设备打开同一个站点，登录后即可查阅历史账单。',
  'Web 账户只用于资料和账单同步。请使用独立密码，切勿输入钱包密钥。',
  '钱包连接、部署设置和演示进度保留在各自设备上。',
]

type Mode = 'login' | 'register'
type Confirm = { kind: 'password' | 'logout' | 'import' } | { kind: 'revoke'; device: Device }

export function Account({ cloud }: { cloud: Cloud }) {
  const { user, devices, busy, loading, unavailable, error, syncing, syncError, lastSync, pending, guestCount } = cloud
  const [mode, setMode] = useState<Mode>('login')
  const [username, setUsername] = useState('')
  const [regName, setRegName] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPwd, setConfirmPwd] = useState('')
  const [authErr, setAuthErr] = useState('')
  const [displayName, setDisplayName] = useState(user?.displayName ?? '')
  const [nameErr, setNameErr] = useState('')
  const [oldPwd, setOldPwd] = useState('')
  const [newPwd, setNewPwd] = useState('')
  const [newPwd2, setNewPwd2] = useState('')
  const [pwdErr, setPwdErr] = useState('')
  const [confirm, setConfirm] = useState<Confirm | null>(null)

  useEffect(() => { setDisplayName(user?.displayName ?? '') }, [user?.displayName])
  useEffect(() => {
    setAuthErr(''); setNameErr(''); setPwdErr(''); setConfirm(null)
    setPassword(''); setConfirmPwd(''); setOldPwd(''); setNewPwd(''); setNewPwd2('')
  }, [user?.id])

  const blocked = busy || unavailable
  const sorted = [...devices].sort((a, b) => Number(b.current) - Number(a.current) || b.createdAt - a.createdAt)
  const syncState = unavailable ? { tone: 'off', label: '服务离线' } : syncing ? { tone: 'busy', label: '正在同步' }
    : syncError ? { tone: 'err', label: '同步异常' } : pending > 0 ? { tone: 'wait', label: '待同步' } : { tone: 'ok', label: lastSync ? '已同步' : '等待同步' }

  function switchMode(next: Mode) { setMode(next); setAuthErr(''); setPassword(''); setConfirmPwd('') }

  async function submitAuth(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (blocked) return
    const handle = username.trim()
    if (mode === 'login') {
      if (!handle || !password) return setAuthErr('请输入用户名和密码')
      setAuthErr('')
      if (await cloud.login(handle, password)) setPassword('')
      return
    }
    const label = regName.trim()
    if (!USER_RE.test(handle)) return setAuthErr('用户名需为 3 至 32 位英文字母、数字、下划线或连字符')
    if (!okName(label)) return setAuthErr('显示名需为 1 至 32 个字符')
    if (!okPwd(password)) return setAuthErr('密码需为 10 至 128 个字符')
    if (confirmPwd !== password) return setAuthErr('两次输入的密码不一致')
    setAuthErr('')
    if (await cloud.register(handle, password, label)) { setPassword(''); setConfirmPwd('') }
  }

  async function submitName(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!user || blocked) return
    const next = displayName.trim()
    if (!okName(next)) return setNameErr('显示名需为 1 至 32 个字符')
    setNameErr('')
    if (next !== user.displayName) await cloud.rename(next)
  }

  function askPassword(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (blocked) return
    if (!oldPwd) return setPwdErr('请输入当前密码')
    if (!okPwd(newPwd)) return setPwdErr('新密码需为 10 至 128 个字符')
    if (newPwd2 !== newPwd) return setPwdErr('两次输入的新密码不一致')
    setPwdErr('')
    setConfirm({ kind: 'password' })
  }

  async function runConfirm() {
    if (!confirm || busy) return
    const target = confirm
    const ok = target.kind === 'password' ? await cloud.changePassword(oldPwd, newPwd)
      : target.kind === 'revoke' ? await cloud.revoke(target.device.id)
        : target.kind === 'logout' ? await cloud.logout() : await cloud.importGuest()
    setConfirm(null)
    if (ok && target.kind === 'password') { setOldPwd(''); setNewPwd(''); setNewPwd2(''); setPwdErr('') }
  }

  if (loading && !user) return <div className="stack acct-page">
    <h1>账户与同步</h1>
    <section className="card section offline"><RefreshCw className="spin"/>正在读取账户状态</section>
  </div>

  const dialog = confirm && (confirm.kind === 'password'
    ? { title: '确认修改密码', body: '修改密码后其他已登录设备会自动退出，确认继续吗？', ok: '确认修改', kind: 'primary' }
    : confirm.kind === 'revoke'
      ? { title: '确认撤销设备', body: `撤销「${confirm.device.name}」后该设备需要重新登录，确认继续吗？`, ok: '确认撤销', kind: 'acct-danger' }
      : confirm.kind === 'logout'
        ? { title: '确认退出登录', body: pending ? '本机有待同步账单。退出后需在此浏览器重新登录才能继续同步。仍要退出吗？' : '退出后将返回访客状态，已同步的历史账单仍会保留。', ok: '确认退出', kind: 'acct-danger' }
        : { title: '确认导入访客历史', body: `将当前浏览器的 ${guestCount} 份访客账单复制到此账户，包括公开地址、请求编号和费用。本地账单将保留。`, ok: '确认导入', kind: 'primary' })

  return <div className="stack acct-page">
    <div className="row between acct-head">
      <h1>账户与同步</h1>
      {user && <div className="row actions">
        <Button disabled={busy} onClick={() => void cloud.refresh()}><RefreshCw className={loading ? 'spin' : ''}/>刷新状态</Button>
        <Button kind="acct-danger" disabled={busy} onClick={() => setConfirm({ kind: 'logout' })}><LogOut/>退出登录</Button>
      </div>}
    </div>
    {unavailable && <Info warn><div className="acct-banner">
      <span>账户服务暂不可用。本机操作仍可继续，恢复连接后再同步。</span>
      <Button kind="acct-sm" disabled={busy} onClick={() => void cloud.refresh()}><CloudOff/>重新检查</Button>
    </div></Info>}
    {!user ? <div className="columns">
      <section className="card section stack">
        <div className="acct-tabs" role="tablist" aria-label="登录或创建账户">
          {([['login', '登录', LogIn], ['register', '创建账户', UserPlus]] as const).map(([key, label, Icon]) =>
            <button type="button" key={key} role="tab" aria-selected={mode === key}
              className={'acct-tab' + (mode === key ? ' active' : '')} onClick={() => switchMode(key)}><Icon size={16}/>{label}</button>)}
        </div>
        <form className="stack acct-form" onSubmit={e => void submitAuth(e)} noValidate>
          <label>用户名<input value={username} maxLength={32} autoComplete="username" disabled={blocked}
            placeholder="3 至 32 位英文字母、数字、_ 或 -" onChange={e => { setUsername(e.target.value); setAuthErr('') }}/></label>
          {mode === 'register' && <label>显示名<input value={regName} maxLength={32} autoComplete="nickname" disabled={blocked}
            placeholder="1 至 32 个字符" onChange={e => { setRegName(e.target.value); setAuthErr('') }}/></label>}
          <label>密码<input type="password" value={password} maxLength={128} disabled={blocked}
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            placeholder={mode === 'register' ? '10 至 128 个字符' : '输入账户密码'}
            onChange={e => { setPassword(e.target.value); setAuthErr('') }}/></label>
          {mode === 'register' && <label>确认密码<input type="password" value={confirmPwd} maxLength={128} disabled={blocked}
            autoComplete="new-password" placeholder="再次输入密码" onChange={e => { setConfirmPwd(e.target.value); setAuthErr('') }}/></label>}
          {authErr && <p className="error" role="alert">{authErr}</p>}
          {error && <p className="error" role="alert">{error}</p>}
          <Button kind="primary" type="submit" disabled={blocked}>{mode === 'login' ? <><LogIn/>登录账户</> : <><UserPlus/>创建并登录</>}</Button>
        </form>
      </section>
      <section className="card section stack">
        <h2 className="row"><CloudIcon size={19}/>跨设备查看账单</h2>
        <ul className="acct-points">
          {SCOPE_NOTES.map(text => <li key={text}>{text}</li>)}
          <li>登录后的新账单会自动同步，包括公开地址、请求编号和费用。访客账单只有确认导入后才会上传。</li>
        </ul>
        {guestCount > 0 && <Info>当前浏览器存有 {guestCount} 份访客记录，登录后可决定是否导入副本。</Info>}
        {syncError && <p className="error" role="alert">{syncError}</p>}
      </section>
    </div> : <>
      {error && <div className="acct-alert" role="alert">{error}</div>}
      <div className="columns">
        <div className="stack">
          <section className="card section stack">
            <div className="row between acct-wrap"><h2 className="row"><User size={19}/>个人资料</h2><span className="acct-handle">@{user.username}</span></div>
            <Details fields={[['用户名', user.username], ['创建时间', dateTime(user.createdAt, true)]]}/>
            <form className="acct-inline" onSubmit={e => void submitName(e)} noValidate>
              <label>显示名<input value={displayName} maxLength={32} disabled={blocked} placeholder="1 至 32 个字符"
                onChange={e => { setDisplayName(e.target.value); setNameErr('') }}/></label>
              <Button type="submit" disabled={blocked || !displayName.trim() || displayName.trim() === user.displayName}>保存名称</Button>
            </form>
            {nameErr && <p className="error" role="alert">{nameErr}</p>}
          </section>
          <section className="card section stack">
            <h2 className="row"><KeyRound size={19}/>修改密码</h2>
            <p className="muted">新密码需为 10 至 128 个字符，修改成功后其他已登录设备会自动退出。</p>
            <form className="stack acct-form" onSubmit={askPassword} noValidate>
              <label>当前密码<input type="password" value={oldPwd} maxLength={128} autoComplete="current-password"
                disabled={blocked} onChange={e => { setOldPwd(e.target.value); setPwdErr('') }}/></label>
              <div className="pair">
                <label>新密码<input type="password" value={newPwd} maxLength={128} autoComplete="new-password"
                  disabled={blocked} placeholder="10 至 128 个字符" onChange={e => { setNewPwd(e.target.value); setPwdErr('') }}/></label>
                <label>确认新密码<input type="password" value={newPwd2} maxLength={128} autoComplete="new-password"
                  disabled={blocked} placeholder="再次输入新密码" onChange={e => { setNewPwd2(e.target.value); setPwdErr('') }}/></label>
              </div>
              {pwdErr && <p className="error" role="alert">{pwdErr}</p>}
              <div className="row end"><Button type="submit" disabled={blocked}>更新密码</Button></div>
            </form>
          </section>
          <section className="card section stack">
            <div className="row between acct-wrap"><h2 className="row"><Laptop size={19}/>登录设备</h2><span className="muted">共 {sorted.length} 台</span></div>
            {sorted.length ? <div className="acct-devices">
              {sorted.map(d => <div className="acct-device" key={d.id}>
                <div className="acct-device-main">
                  <div className="row acct-wrap"><strong>{d.name}</strong>{d.current && <span className="acct-tag">当前设备</span>}</div>
                  <div className="muted acct-meta"><span>登录于 {dateTime(d.createdAt, true)}</span><span>有效至 {dateTime(d.expiresAt, true)}</span></div>
                </div>
                {!d.current && <Button kind="acct-sm acct-danger" disabled={blocked} onClick={() => setConfirm({ kind: 'revoke', device: d })}>撤销</Button>}
              </div>)}
            </div> : <Empty>暂无已记录的登录设备</Empty>}
          </section>
        </div>
        <div className="stack">
          <section className="card section stack">
            <div className="row between acct-wrap"><h2 className="row"><CloudIcon size={19}/>同步状态</h2><span className={'acct-status ' + syncState.tone}>{syncState.label}</span></div>
            <Details fields={[
              ['最近成功时间', lastSync != null ? dateTime(lastSync, true) : '尚未同步'],
              ['待传数量', `${pending} 份`],
              ['本地访客记录', `${guestCount} 份`],
            ]}/>
            {syncError && <p className="error" role="alert">{syncError}</p>}
            <div className="row between acct-wrap">
              <Button kind="primary" disabled={blocked || syncing} onClick={() => void cloud.sync()}>
                <RefreshCw className={syncing ? 'spin' : ''}/>立即同步
              </Button>
              <a className="link" href="#history"><History size={15}/>查看历史账单<ChevronRight size={15}/></a>
            </div>
          </section>
          <section className="card section stack">
            <h2 className="row"><Upload size={19}/>导入访客历史</h2>
            <p className="muted">访客账单默认不上传，可确认将当前浏览器的访客历史副本导入到此账户。</p>
            {guestCount > 0 ? <>
              <Info>当前浏览器有 {guestCount} 份访客记录，确认后将上传副本至该账户。</Info>
              <Button disabled={blocked || syncing} onClick={() => setConfirm({ kind: 'import' })}><Upload/>导入 {guestCount} 份访客副本</Button>
            </> : <Button disabled><Upload/>暂无可导入的访客历史</Button>}
          </section>
          <section className="card section stack">
            <h2 className="row"><ShieldCheck size={19}/>同步与权限范围</h2>
            <ul className="acct-points">{SCOPE_NOTES.map(text => <li key={text}>{text}</li>)}</ul>
          </section>
        </div>
      </div>
    </>}
    {dialog && <Modal title={dialog.title} onClose={() => { if (!busy) setConfirm(null) }}>
      <p>{dialog.body}</p>
      <div className="row end">
        <Button disabled={busy} onClick={() => setConfirm(null)}>取消</Button>
        <Button kind={dialog.kind} disabled={busy} onClick={() => void runConfirm()}>{dialog.ok}</Button>
      </div>
    </Modal>}
  </div>
}
