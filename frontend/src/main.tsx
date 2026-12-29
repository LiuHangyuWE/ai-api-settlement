import { createRoot } from 'react-dom/client'
import { useEffect, useState } from 'react'
import { Bell, Blocks, BookOpen, CheckCircle2, ChevronDown, ChevronRight, CircleAlert,
  CircleX, FlaskConical, History, LayoutDashboard, Menu, PanelLeft, PlugZap, RefreshCw,
  Settings2, SquareTerminal, Vault as VaultIcon, WalletCards, X, ReceiptText, CircleUserRound } from 'lucide-react'
import { useIdentity } from './useIdentity.ts'
import type { Identity } from './useIdentity.ts'
import { useArchive } from './useArchive.ts'
import { Account } from './Account.tsx'
import { History as BillHistory } from './History.tsx'
import type { Cloud, Statement } from './accountTypes.mts'
import { usePlatform } from './usePlatform.tsx'
import type { Platform } from './usePlatform.tsx'
import { Overview } from './Overview.tsx'
import { Invoke } from './Invoke.tsx'
import { Records } from './Records.tsx'
import { Settlements, Vault, WalletActions } from './Finance.tsx'
import { Guide, Settings } from './Settings.tsx'
import { Badge, Button, CopyButton, Details, Empty, gateNames, Info, Modal, Provider } from './ui.tsx'
import { dateTime, isPending, requestLink, short, status } from './model.mts'
import './style.css'

const pages = {
  overview: { title: '结算概览', icon: LayoutDashboard, view: Overview },
  invoke: { title: 'API 调用', icon: SquareTerminal, view: Invoke },
  records: { title: '调用记录', icon: History, view: Records },
  history: { title: '历史账单', icon: ReceiptText, view: BillHistory },
  settlements: { title: '结算中心', icon: WalletCards, view: Settlements },
  vault: { title: '金库管理', icon: VaultIcon, view: Vault },
  account: { title: '账户与同步', icon: CircleUserRound, view: Account },
  settings: { title: '接入设置', icon: Settings2, view: Settings },
  guide: { title: '使用指南', icon: BookOpen, view: Guide },
}
type Page = keyof typeof pages
const keys = Object.keys(pages) as Page[]
function route() {
  const fragment = location.hash.split('?')[0]
  return keys.find(key => '#' + key === fragment) ?? 'overview'
}

function Sidebar({ page, app, close }: { page: Page; app: Platform; close: () => void }) {
  const { ledger, live } = app
  return <aside className="sidebar" id="navigation" aria-label="控制台导航">
    <div className="brand"><a href="#overview" onClick={close}><img src="/mark.svg" alt=""/>ApiVault</a>
      <button className="mobile icon-btn" aria-label="关闭导航" onClick={close}><X/></button>
    </div>
    <nav>
      {['工作台', '系统'].map((label, i) => <div className="nav-section" key={label}>
        <div className="nav-label">{label}</div>
        {(i === 0 ? keys.slice(0, keys.indexOf('account')) : keys.slice(keys.indexOf('account'))).map(key => {
          const { title, icon: Icon } = pages[key]
          return <a href={'#' + key} key={key} onClick={close} aria-current={page === key ? 'page' : undefined}>
            <Icon size={19}/>{title}
            {key === 'records' && !!ledger?.calls.some(isPending) &&
              <span className="nav-count">{ledger.calls.filter(isPending).length}</span>}</a>
        })}
      </div>)}
    </nav>
    <a className="network" href="#settings" onClick={close}>
      <div className="row between"><span className="row"><Blocks size={16}/>{app.manifest?.runId === 'fixture-v1' ? '样例网关' : live ? '本地网关' : '本地演示'}</span>
        <i className={ledger ? 'online' : ''}/></div>
      <div className="network-sub">{ledger ? 'Chain ID ' + ledger.manifest.chainId + ' · 第 ' + ledger.account.epoch + ' 轮' : '账户未同步'}</div>
    </a>
  </aside>
}

function Header({ page, app, cloud, toggle }: { page: Page; app: Platform; cloud: Cloud; toggle: () => void }) {
  const { live, ledger, manifest, busy, error } = app
  const [popup, setPopup] = useState<'account' | 'bell'>()
  const pending = ledger?.calls.filter(isPending) || []
  const wallet = manifest?.user ?? ledger?.account.user ?? ''
  useEffect(() => { setPopup(undefined) }, [page])
  return <header>
    <div className="row">
      <button className="icon-btn" aria-label="切换导航" aria-controls="navigation" onClick={toggle}><PanelLeft className="desktop"/><Menu className="mobile"/></button>
      <a className="mobile compact-brand" href="#overview"><img src="/mark.svg" alt=""/>ApiVault</a>
      <span className="divider desktop"/>
      <div className="breadcrumb row desktop">控制台<ChevronRight size={14}/><span>{pages[page].title}</span></div>
    </div>
    <div className="row utilities">
      <a className="mode" href="#settings">{live ? <PlugZap size={15}/> : <FlaskConical size={15}/>}
        {manifest?.runId === 'fixture-v1' ? '样例网关' : live ? '网关模式' : '演示模式'}</a>
      <button className="icon-btn" aria-label="刷新数据" title="刷新数据" disabled={busy} onClick={async () => {
        if (await app.refresh()) app.notify('数据已刷新')
      }}><RefreshCw className={busy ? 'spin' : ''}/></button>
      <button className="icon-btn" aria-label="通知" onClick={() => setPopup('bell')}>
        <Bell/>{(pending.length > 0 || error) && <i/>}
      </button>
      <span className="divider"/>
      <button className="row wallet-btn" aria-label="账户信息" onClick={() => setPopup('account')}>
        <span className="avatar">{Array.from({ length: 25 }, (_, i) =>
          <i key={i} style={{ opacity: [.22, .6, 1][parseInt(wallet[2 + Math.floor(i / 5) * 3 + Math.abs(i % 5 - 2)], 16) % 3] }}/>)}</span>
        <span className="desktop profile-label">{cloud.user?.displayName ?? '访客'}</span><ChevronDown size={15}/>
      </button>
    </div>
    {popup === 'account' && <Modal title="账户信息" onClose={() => setPopup(undefined)}>
      <Details fields={[
        ['Web 账户', cloud.user ? cloud.user.displayName + ' · @' + cloud.user.username : '访客'],
        ['钱包地址', <>{wallet}<CopyButton value={wallet}/></>],
        ['运行编号', ledger?.account.runId ?? '—'], ['区块高度', ledger?.account.blockNumber ?? '—'],
        ...(live ? [['最近同步', dateTime(app.syncedAt, true)]] as [string, string][] : []),
        ['接单状态', ledger ? gateNames[ledger.account.gate] : '不可用'],
      ]}/>
      <a className="btn primary" href="#account" onClick={() => setPopup(undefined)}>{cloud.user ? '账户与同步' : '登录或创建账户'}<ChevronRight size={16}/></a>
      <a className="link" href="#settings" onClick={() => setPopup(undefined)}>接入设置<ChevronRight size={16}/></a>
    </Modal>}
    {popup === 'bell' && <Modal title="通知" onClose={() => setPopup(undefined)}>
      {error && <p className="error">{error}　<a className="link" href="#settings" onClick={() => setPopup(undefined)}>检查接入设置</a></p>}
      {!!pending.length && <div className="inbox">
        {pending.map(row => <a href={requestLink(row.id)} key={row.id} onClick={() => setPopup(undefined)} className="row">
          <div><Provider id={row.provider}/><div className="muted">{row.id}</div></div>
          <Badge text={status(row, ledger!.account)}/><ChevronRight size={16}/></a>)}
        <a href="#records?pending=1" onClick={() => setPopup(undefined)} className="link">查看全部待处理请求（{pending.length}）</a>
      </div>}
      {!error && !pending.length && <Empty>暂无待处理的请求</Empty>}
    </Modal>}
  </header>
}

function Content({ page, app, cloud, bills }: { page: Page; app: Platform; cloud: Cloud; bills: Statement[] }) {
  if (page === 'account') return <Account cloud={cloud}/>
  if (page === 'history') return <BillHistory bills={bills} cloud={cloud}/>
  if (page === 'settings') return <Settings app={app}/>
  if (page === 'guide') return <Guide/>
  const View = pages[page].view
  if (app.ledger) return <View app={{ ...app, ledger: app.ledger }}/>
  if (page === 'vault' && app.error && app.manifest?.runId !== 'fixture-v1') return <>
    <h1>金库管理</h1>
    <Info warn>网关暂不可用，无法核实可用额度。可以通过主钱包核对链上金库、冻结或到期提款。</Info>
    <div className="columns"><WalletActions app={app}/>
      <section className="card stack section">
        <h2>网关连接中断</h2><p>{app.error}</p>
        <Button disabled={app.busy} onClick={() => app.refresh()}>重新同步</Button>
        <a href="#settings" className="link">接入设置</a>
      </section>
    </div>
  </>
  return <section className="card stack section offline">
    {app.error ? <><CircleAlert size={38}/><h2>无法核实账户状态</h2><p>{app.error}</p>
      <div className="row actions"><Button disabled={app.busy} onClick={() => app.refresh()}>重新同步</Button>
        <Button kind="primary" onClick={() => location.hash = 'settings'}>接入设置</Button></div>
      {app.manifest?.runId !== 'fixture-v1' && <a href="#vault" className="link">通过钱包查看链上金库</a>}</>
      : <><RefreshCw className="spin"/>正在同步账户</>}
  </section>
}

function App() {
  const identity = useIdentity()
  if (identity.loading) return <main className="startup"><RefreshCw className="spin"/>正在打开 ApiVault</main>
  return <Workspace key={identity.user?.id ?? 'guest'} identity={identity}/>
}

function Workspace({ identity }: { identity: Identity }) {
  const { cloud, bills, capture } = useArchive(identity)
  const app = usePlatform(identity.user?.id, capture)
  const [page, setPage] = useState(route)
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem('apivault.sidebar') === 'collapsed' } catch { return false }
  })
  const [drawer, setDrawer] = useState(false)
  const notice = app.notice.text ? app.notice : { text: identity.notice, failed: false }
  useEffect(() => {
    const change = () => { setPage(route()); setDrawer(false); window.scrollTo(0, 0) }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setDrawer(false) }
    window.addEventListener('hashchange', change)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('hashchange', change)
      window.removeEventListener('keydown', escape)
    }
  }, [])
  useEffect(() => { document.title = pages[page].title + ' · ApiVault' }, [page])
  useEffect(() => {
    if (!drawer) return
    const focus = document.activeElement
    const media = matchMedia('(max-width: 900px)')
    const close = () => setDrawer(false)
    media.addEventListener('change', close)
    document.querySelector<HTMLButtonElement>('.sidebar button')?.focus()
    document.body.classList.add('drawer-open')
    return () => {
      media.removeEventListener('change', close)
      document.body.classList.remove('drawer-open')
      if (focus instanceof HTMLElement) focus.focus({ preventScroll: true })
    }
  }, [drawer])
  function toggle() {
    if (matchMedia('(max-width: 900px)').matches) setDrawer(!drawer)
    else {
      setCollapsed(!collapsed)
      try { localStorage.setItem('apivault.sidebar', collapsed ? 'open' : 'collapsed') } catch { /* 可在当前页面继续使用 */ }
    }
  }
  return <div className={'app' + (drawer ? ' drawer' : '') + (collapsed ? ' collapsed' : '')}>
    {drawer && <button aria-label="收起菜单" className="scrim mobile" onClick={toggle}/>}
    <Sidebar page={page} app={app} close={() => setDrawer(false)}/>
    <div className="workspace" inert={drawer}>
      <Header page={page} app={app} cloud={cloud} toggle={toggle}/>
      <main><Content app={app} page={page} cloud={cloud} bills={bills}/></main>
    </div>
    {notice.text && <div className={'toast' + (notice.failed ? ' failure' : '')} role="status" popover="manual"
      ref={el => { if (el && !el.matches(':popover-open')) el.showPopover() }}>
      {notice.failed ? <CircleX size={17}/> : <CheckCircle2 size={17}/>}{notice.text}
    </div>}
  </div>
}
createRoot(document.getElementById('root')!).render(<App/>)
