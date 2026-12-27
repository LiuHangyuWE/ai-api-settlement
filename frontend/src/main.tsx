import { createRoot } from 'react-dom/client'
import { useEffect, useState } from 'react'
import { Bell, Blocks, BookOpen, CheckCircle2, ChevronDown, ChevronRight, CircleAlert,
  CircleX, FlaskConical, History, LayoutDashboard, Menu, PanelLeft, PlugZap, RefreshCw,
  Settings2, SquareTerminal, Vault as VaultIcon, WalletCards, X } from 'lucide-react'
import { usePlatform } from './usePlatform.tsx'
import type { Platform } from './usePlatform.tsx'
import { Overview } from './Overview.tsx'
import { Invoke } from './Invoke.tsx'
import { Records } from './Records.tsx'
import { Settlements, Vault } from './Finance.tsx'
import { Guide, Settings } from './Settings.tsx'
import { Button, CopyButton, Details, Empty, gateNames, Modal } from './ui.tsx'
import { isPending, short, status } from './model.mts'
import './style.css'

const pages = {
  overview: { title: '结算概览', icon: LayoutDashboard, view: Overview },
  invoke: { title: 'API 调用', icon: SquareTerminal, view: Invoke },
  records: { title: '调用记录', icon: History, view: Records },
  settlements: { title: '结算中心', icon: WalletCards, view: Settlements },
  vault: { title: '金库管理', icon: VaultIcon, view: Vault },
  settings: { title: '接入设置', icon: Settings2, view: Settings },
  guide: { title: '使用指南', icon: BookOpen, view: Guide },
}
type Page = keyof typeof pages
const keys = Object.keys(pages) as Page[]
function route() {
  return keys.find(key => '#' + key === location.hash) ?? 'overview'
}

function Sidebar({ page, app, close }: { page: Page; app: Platform; close: () => void }) {
  const { ledger, live } = app
  return <aside className="sidebar">
    <div className="brand"><a href="#overview" onClick={close}><img src="/mark.svg" alt=""/>ApiVault</a>
      <button className="mobile icon-btn" aria-label="关闭导航" onClick={close}><X/></button>
    </div>
    <nav>
      {['工作台', '系统'].map((label, i) => <div className="nav-section" key={label}>
        <div className="nav-label">{label}</div>
        {(i === 0 ? keys.slice(0, 5) : keys.slice(5)).map(key => {
          const { title, icon: Icon } = pages[key]
          return <a href={'#' + key} key={key} onClick={close} aria-current={page === key ? 'page' : undefined}>
            <Icon size={19}/>{title}</a>
        })}
      </div>)}
    </nav>
    <a className="network" href="#settings" onClick={close}>
      <div className="row between"><span className="row"><Blocks size={16}/>{live ? '本地网关' : '本地演示'}</span>
        <i className={ledger ? 'online' : ''}/></div>
      <div className="network-sub">{ledger ? 'Chain ID ' + ledger.manifest.chainId + ' · 第 ' + ledger.account.epoch + ' 轮' : '账户未同步'}</div>
    </a>
  </aside>
}

function Header({ page, app, toggle }: { page: Page; app: Platform; toggle: () => void }) {
  const { live, ledger, manifest, busy, error } = app
  const [popup, setPopup] = useState<'account' | 'bell'>()
  const pending = ledger?.calls.filter(isPending) || []
  const wallet = manifest?.user ?? ledger?.account.user ?? ''
  useEffect(() => { setPopup(undefined) }, [page])
  return <header>
    <div className="row">
      <button className="icon-btn" aria-label="切换导航" onClick={toggle}><PanelLeft className="desktop"/><Menu className="mobile"/></button>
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
        <span className="desktop">{short(wallet)}</span><ChevronDown size={15}/>
      </button>
    </div>
    {popup === 'account' && <Modal title="账户信息" onClose={() => setPopup(undefined)}>
      <Details fields={[
        ['用户地址', <>{wallet}<CopyButton value={wallet}/></>],
        ['运行编号', ledger?.account.runId ?? '—'], ['区块高度', ledger?.account.blockNumber ?? '—'],
        ['接单状态', ledger ? gateNames[ledger.account.gate] : '不可用'],
      ]}/>
      <a className="link" href="#settings" onClick={() => setPopup(undefined)}>接入设置<ChevronRight size={16}/></a>
    </Modal>}
    {popup === 'bell' && <Modal title="通知" onClose={() => setPopup(undefined)}>
      {error && <p className="error">{error}</p>}
      {pending.map(row => <a href="#records" key={row.id} onClick={() => setPopup(undefined)} className="row between">
        {row.id}<span>{status(row, ledger!.account)}</span></a>)}
      {!error && !pending.length && <Empty>暂无待处理的请求</Empty>}
    </Modal>}
  </header>
}

function Content({ page, app }: { page: Page; app: Platform }) {
  if (page === 'settings') return <Settings app={app}/>
  if (page === 'guide') return <Guide/>
  const View = pages[page].view
  if (app.ledger) return <View app={{ ...app, ledger: app.ledger }}/>
  return <section className="card stack section offline">
    {app.error ? <><CircleAlert size={38}/><h2>无法核实账户状态</h2><p>{app.error}</p>
      <div className="row actions"><Button disabled={app.busy} onClick={() => app.refresh()}>重新同步</Button>
        <Button kind="primary" onClick={() => location.hash = 'settings'}>接入设置</Button></div></>
      : <><RefreshCw className="spin"/>正在同步账户</>}
  </section>
}

function App() {
  const app = usePlatform()
  const [page, setPage] = useState(route)
  const [collapsed, setCollapsed] = useState(false)
  const [drawer, setDrawer] = useState(false)
  const { notice } = app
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
  function toggle() {
    if (matchMedia('(max-width: 900px)').matches) setDrawer(!drawer)
    else setCollapsed(!collapsed)
  }
  return <div className={'app' + (drawer ? ' drawer' : '') + (collapsed ? ' collapsed' : '')}>
    {drawer && <button aria-label="收起菜单" className="scrim mobile" onClick={toggle}/>}
    <Sidebar page={page} app={app} close={() => setDrawer(false)}/>
    <div className="workspace">
      <Header page={page} app={app} toggle={toggle}/>
      <main><Content app={app} page={page}/></main>
    </div>
    {notice.text && <div className={'toast' + (notice.failed ? ' failure' : '')} role="status" popover="manual"
      ref={el => { if (el && !el.matches(':popover-open')) el.showPopover() }}>
      {notice.failed ? <CircleX size={17}/> : <CheckCircle2 size={17}/>}{notice.text}
    </div>}
  </div>
}
createRoot(document.getElementById('root')!).render(<App/>)
