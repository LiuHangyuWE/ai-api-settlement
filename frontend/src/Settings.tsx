import { useRef, useState } from 'react'
import { BookOpen, FileText, FlaskConical, PlugZap, RefreshCw, RotateCcw, Upload, WalletCards } from 'lucide-react'
import fixture from '../../testing/v1.json' with { type: 'json' }
import type { Platform } from './usePlatform.tsx'
import { manifestFromFile, message, parseManifest, privateMaterial } from './gateway.mts'
import { dateTime, short } from './model.mts'
import { Badge, Button, CopyButton, Details, gateNames, Info, Modal } from './ui.tsx'

const fixtureCommand = 'npm --prefix frontend run fixture'

export function Settings({ app }: { app: Platform }) {
  const [input, setInput] = useState(app.manifest ? JSON.stringify(app.manifest, null, 2) : '')
  const [reset, setReset] = useState(false)
  const [issue, setIssue] = useState('')
  const [attempted, setAttempted] = useState(false)
  const [reading, setReading] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const { live, busy, connect, ledger, error, manifest, syncedAt } = app
  const disabled = reading || busy
  let draft: ReturnType<typeof parseManifest> | undefined
  let invalid = ''
  if (input.trim()) {
    try { draft = parseManifest(input) }
    catch (e) { invalid = message(e) }
  }
  const sample = draft?.runId === fixture.manifest.runId
  const same = draft && JSON.stringify(draft) === JSON.stringify(manifest)
  const problem = issue || invalid || (attempted && app.connectionError)
  function update(text: string) {
    setAttempted(false)
    const blocked = privateMaterial(text)
    setInput(blocked ? '' : text)
    setIssue(blocked ? '已清除疑似密钥内容。请只使用公开的 deployment.json。' : '')
  }
  async function choose(file?: File) {
    if (!file) return
    setReading(true)
    update('')
    try { update(JSON.stringify(await manifestFromFile(file), null, 2)) }
    catch (e) { setIssue(message(e)) }
    finally { setReading(false) }
  }
  async function submit() {
    if (!draft || disabled) return
    setAttempted(true)
    if (await connect(draft)) {
      app.notify('已连接网关 ' + draft.runId)
      location.hash = 'overview'
    }
  }
  return <>
    <h1>接入设置</h1>
    <div className="columns">
      <section className="card section stack">
        <h2 className="row"><PlugZap size={19}/>本机网关</h2>
        <p className="muted">选择公开的 deployment.json 或粘贴文件内容。核对部署并成功连接后才会切换环境。</p>
        <Info warn>请勿输入私钥、助记词或选择 keys.local.json。</Info>
        <div className="row actions">
          <input hidden type="file" accept=".json,application/json" ref={fileInput} onChange={e => {
            void choose(e.target.files?.[0])
            e.target.value = ''
          }}/>
          <Button disabled={disabled} onClick={() => fileInput.current?.click()}><Upload/>选择部署文件</Button>
          <Button disabled={disabled} onClick={() => update(JSON.stringify(fixture.manifest, null, 2))}><FileText/>填入样例部署</Button>
          {manifest && !same && <button className="link" disabled={disabled}
            onClick={() => update(JSON.stringify(manifest, null, 2))}>恢复当前配置</button>}
        </div>
        {sample && <Info>在仓库根目录另开终端执行下方命令。样例与本机网关都使用 3001 端口，请勿同时启动。
          <div className="command"><code>{fixtureCommand}</code><CopyButton value={fixtureCommand}/></div></Info>}
        <label>公开部署信息<textarea disabled={disabled} autoComplete="off" spellCheck={false} rows={6}
          value={input} onChange={e => update(e.target.value)}
          placeholder={'{"runId":"…","chainId":"31337","user":"0x…",…}'}/></label>
        {draft && <Details fields={[
          [same ? '当前部署' : '待连接部署', draft.runId + ' · Chain ID ' + draft.chainId],
          ['主钱包', <span title={draft.user}>{short(draft.user)}<CopyButton value={draft.user}/></span>],
          ['金库地址', <span title={draft.vault}>{short(draft.vault)}<CopyButton value={draft.vault}/></span>],
        ]}/>}
        {problem && <p className="error" role="alert">{problem}</p>}
        <Button kind="primary" disabled={disabled || !draft} onClick={submit}>{same ? '重新连接' : live ? '切换网关' : '连接网关'}</Button>
      </section>
      <div className="stack">
        <section className="card section stack">
          <div className="row between"><h2>当前环境</h2>
            {live && <Badge text={ledger ? gateNames[ledger.account.gate] : '不可用'}/>}</div>
          <Details fields={[
            ['数据来源', manifest?.runId === fixture.manifest.runId ? '样例网关' : live ? '本机网关 HTTP v1' : '浏览器演示数据'],
            ['运行编号', manifest?.runId ?? ledger?.account.runId ?? '—'], ['链 ID', manifest?.chainId ?? ledger?.manifest.chainId ?? '—'],
            ...(live ? [['最近同步成功', dateTime(syncedAt, true)]] as [string, string][] : []),
            ['同步方式', live ? '每 15 秒及手动刷新' : '本地保存'],
          ]}/>
          {error && <p className="error" role="alert">{error}</p>}
          {live && <Button disabled={disabled} onClick={async () => {
            if (await app.refresh()) app.notify('数据已刷新')
          }}><RefreshCw/>立即同步</Button>}
        </section>
        <section className="card section stack">
          <h2 className="row"><FlaskConical size={19}/>本地演示</h2>
          <p className="muted">模拟两家服务商共享 100.00 Token 的预算。进度保存在本机，登录后会同步账单。演示不发送交易。</p>
          {live ? <Button onClick={async () => { if (await connect(null)) location.hash = 'overview' }} disabled={busy}>返回演示模式</Button>
            : <Button onClick={() => setReset(true)}><RotateCcw/>重置演示数据</Button>}
        </section>
      </div>
    </div>
    {reset && <Modal title="重置演示数据" onClose={() => setReset(false)}>
      <p>将恢复初始的两周示例记录。已归档的历史账单会保留，网关数据不受影响。</p>
      <div className="row end"><Button onClick={() => setReset(false)}>取消</Button>
        <Button kind="primary" onClick={() => { app.act({ type: 'reset' }, '演示数据已重置'); setReset(false) }}>确认重置</Button></div>
    </Modal>}
  </>
}

export function Guide() {
  return <>
    <h1>使用指南</h1>
    <section className="card section stack guide">
      <h2 className="row"><BookOpen size={19}/>演示模式下从调用到结算</h2>
      <p>演示账本保存在当前浏览器。你可以在这里体验完整流程，所有操作都不会发起链上交易。</p>
      <ol>
        <li><a href="#invoke">发起调用</a>。选择服务商、用量、单价和预留上限，两家共享可用额度。金额按测试代币计，最小单位为 0.01 Token。</li>
        <li><a href="#records">核对记录</a>。正常签认按实耗登记。如选择拒签，两家暂停新单，进入详情补签即可恢复。回执丢失时核对原请求，避免重复消费。</li>
        <li><a href="#settlements">结算差额</a>。服务商凭最新已收票领取累计额与已结水位的差额。账上余额减少，可用额度不重复扣减。</li>
        <li><a href="#vault">退出金库</a>。准备关账后由双方配合清退，或冻结金库，等待 24 小时挑战窗口结束后提款。演示模式可推进时间。</li>
      </ol>
      <h2>查找与核对请求</h2>
      <p>点击通知中的请求可直接打开详情。在<a href="#records">调用记录</a>按服务商、状态和日期筛选，或只看待处理项。筛选结果支持导出 CSV。预留超时后先查回执，只有网关明确表示未找到原请求时才按原号重试。</p>
      <h2>在另一台设备查看账单</h2>
      <p>在<a href="#account">账户与同步</a>创建 Web 账户。访客账单留在本机，确认导入后才会上传副本。登录后新产生的账单自动同步，其他设备在同一站点登录即可打开<a href="#history">历史账单</a>核对。不同设备的同轮数据可能重叠，请勿相加。</p>
      <p>同步范围只包括账户资料和账单。钱包连接、部署设置、演示进度和操作权限留在原设备。可在账户页撤销其他设备的登录。</p>
      <h2>如何核算可用额度</h2>
      <p>可用额度 = 金库余额 − 两家已登记未结金额 − 在途预留。账户停止接单或状态无法核实时显示为 “—”。概览的消费趋势按本地日期汇总已登记费用，卡片曲线显示近期账本变动。</p>
    </section>
    <section className="card section stack guide">
      <h2 className="row"><PlugZap size={19}/>连接本机网关</h2>
      <p>在<a href="#settings">接入设置</a>中选择本轮公开的 deployment.json，或先填入样例部署并按提示启动样例网关。请勿输入私钥。连接后可预留额度、查回执和准备关账。记录只包含本浏览器在本轮保存或查询过的请求。</p>
      <p>提交预留只会占用额度。服务商交付后，请在外部客户端签票，再到请求详情导入已签名的 Confirmation。如决定拒签，请在详情中报告拒签。</p>
      <h2 className="row"><WalletCards size={19}/>在本地测试链管理金库</h2>
      <p>连接本机真实部署后，在<a href="#vault">金库管理</a>连接浏览器钱包。选中部署用户和网络 31337，先授权测试代币，再确认入金开通。每笔交易都需要钱包确认。网关断线时仍可核对链上状态、冻结或在挑战期结束后提款。</p>
      <p>商家兑付和协同清退在页面外执行。演示模式和样例网关均不连接钱包。</p>
    </section>
  </>
}
