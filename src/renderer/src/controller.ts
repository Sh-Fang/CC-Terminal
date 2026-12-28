// controller.ts —— 业务核心。分组 / 标签页 / 会话栈的持久数据由主进程 store 持有（见 docs/adr/0001），
// 这里只保留一份只读镜像：写操作一律发 storeOp，主进程推回快照后 applySnapshot 同步到运行中的标签。
// 进程态（PTY、状态点、cc 是否活跃）只在渲染层；改动后调 refreshUI() 触发订阅 rev 的组件重渲染。
import { TerminalTab, type SessionRecord } from './terminal-tab'
import { DEFAULT_SETTINGS, loadBundledFonts, type Settings } from './themes'
import { fuzzySearch, sessionRenameInitialTitle, sessionTitle, type Range } from './lib/format'
import {
  confirmDialog,
  isConfirmOpen,
  openMemoEditor,
  openModal,
  openSearchOverlay,
  closeSearchOverlay,
  closeSearchOverlayIfOpen,
  toggleQuickOpen,
  showCtxMenu,
  toast,
  type CtxItem,
  type NewTabKind
} from './state/overlays'
import { icon } from './svg-icons'
import { setLanguage, t } from './i18n'
import { bump } from './state/store'
import type { GroupView, HistoryEntry, QuickGroup, QuickItem } from './app-types'
import type { AgentKind, StoreOp, StoreSnapshot, TabRec } from '../../shared/store-types'
import { isSameCwd, normalizeCwd as normalizeCwdShared } from '../../shared/cwd'
import type { ForegroundInfo, ForegroundProgram } from '../../shared/foreground'
import type { RemoteAction, RemoteBrief, RemoteGroup, RemotePreview } from '../../shared/remote'

export type { GroupView, HistoryEntry, QuickGroup, QuickItem } from './app-types'

// hosts 元素：xterm 命令式挂载的宿主容器。initApp 开头 await hostsReady，保证恢复标签时 hostsEl 可用。
let hostsEl: HTMLDivElement | null = null
let hostsReadyResolve: (() => void) | null = null
const hostsReady = new Promise<void>((resolve) => {
  hostsReadyResolve = resolve
})

export function setHostsEl(el: HTMLDivElement | null): void {
  // 卸载（null）不清引用：已 mount 的 xterm DOM 还挂在旧元素上，清了反而拿不回
  if (!el) return
  hostsEl = el
  hostsReadyResolve?.()
  hostsReadyResolve = null
}

export interface Group {
  id: string
  name: string
  cwd: string
  collapsed: boolean
  tabs: TerminalTab[]
}

// 是否智能体标签页：由应用启动过智能体；终端里手动敲命令起的不算
export function isCcTab(t: TerminalTab): boolean {
  return t.autoLaunchCC
}

// 运行中的分组（未被手动关闭，可以没有标签页）；顺序与 store.groups 一致
const groups: Group[] = []
// 标签页下一层的临时会话终端：父标签页 id → 子终端（只在运行时存在，重启不恢复）
const children = new Map<string, TerminalTab[]>()
let childSeq = 0
const CHILD_SEP = '__c'

function isChildId(id: string): boolean {
  return id.includes(CHILD_SEP)
}

// 所有运行中的终端：标签页 + 其下一层临时会话
function allTabs(): TerminalTab[] {
  return groups.flatMap((g) => g.tabs.flatMap((t) => [t, ...(children.get(t.id) ?? [])]))
}

export function getChildren(tabId: string): TerminalTab[] {
  return children.get(tabId) ?? []
}

function ownerTab(tab: TerminalTab): TerminalTab {
  const parent = isChildId(tab.id) ? findTab(tab.id.slice(0, tab.id.indexOf(CHILD_SEP)))?.tab : undefined
  return parent ?? tab
}

// 会话标题按所属标签页计算：下一层的临时会话借用父标签页的会话栈与名字
export function sessionTitleIn(tab: TerminalTab, sess: SessionRecord): string {
  const owner = ownerTab(tab)
  return sessionTitle(sess, owner.sessions, owner.name)
}
let store: StoreSnapshot = { version: 1, groups: [], tabs: [], sessions: [], activeTabId: null, running: {} }
let activeTabId: string | null = null
let settings: Settings = DEFAULT_SETTINGS
let settingsSaveTimer: number | null = null

export function getSettings(): Settings {
  return settings
}

function pushFloaterCounts(): void {
  if (!settings.showFloater) return
  let done = 0, attention = 0, busy = 0, total = 0
  for (const g of groups) {
    for (const t of g.tabs.flatMap((x) => [x, ...(children.get(x.id) ?? [])])) {
      total++
      const st = t.status ?? 'idle'
      if (st === 'done') done++
      else if (st === 'attention') attention++
      else if (st === 'busy' || st === 'sub-running') busy++
    }
  }
  window.term.floaterPush({ done, attention, busy, total })
}

// 远程访问开着时，把标签页列表（含状态、pty、当前会话）推给主进程转发给手机；合并 150ms 内的多次刷新
let remoteEnabled = false
let remoteTimer: number | null = null
// 有手机在线时定期重推列表，普通终端的摘要（屏幕最后一行）跟着刷新
const REMOTE_POLL_MS = 3000
let remotePoll: number | null = null

function remoteAgentOf(tab: TerminalTab): AgentKind | null {
  if (!isCcTab(tab)) {
    return null
  }
  const sess = tab.sessions.find((x) => x.sessionId === tab.activeSessionId)
  return sess?.agent ?? tabRec(tab.id)?.agent ?? 'claude'
}

/** 普通终端的摘要：屏幕上最后一行非空文字 */
function remoteTermPreview(tab: TerminalTab): RemotePreview | null {
  const lines = tab.tailLines(60)
  for (let i = lines.length - 1; i >= 0; i--) {
    const text = lines[i].trim()
    if (text) {
      return { role: 'term', text: text.slice(0, 120) }
    }
  }
  return null
}

function buildRemoteGroups(): RemoteGroup[] {
  return groups.map((g) => ({
    id: g.id,
    name: g.name,
    cwd: g.cwd,
    tabs: g.tabs
      .flatMap((x) => [x, ...(children.get(x.id) ?? [])])
      .map((x) => ({
        id: x.id,
        name: x.name,
        status: x.status ?? 'idle',
        note: x.note,
        fg: foregroundOf(x).program,
        agent: remoteAgentOf(x),
        sessionId: x.activeSessionId ?? null,
        ptyId: x.ptyId,
        suspended: awaitingResume.has(x.id),
        child: isChildId(x.id),
        sessions: x.sessions.slice(0, 20).map((s) => ({
          id: s.sessionId,
          title: sessionTitleIn(x, s),
          agent: s.agent,
          at: s.lastTs ? Date.parse(s.lastTs) || null : null
        })),
        preview: remoteAgentOf(x) ? null : remoteTermPreview(x)
      }))
  }))
}

function pushRemoteTabs(immediate = false): void {
  if (!remoteEnabled) {
    return
  }
  if (immediate) {
    if (remoteTimer != null) {
      window.clearTimeout(remoteTimer)
      remoteTimer = null
    }
    window.term.remotePushTabs(buildRemoteGroups())
    return
  }
  if (remoteTimer != null) {
    return
  }
  remoteTimer = window.setTimeout(() => {
    remoteTimer = null
    window.term.remotePushTabs(buildRemoteGroups())
  }, 150)
}

/** 远程发起的管理动作：复用桌面端既有操作并回传结果 */
async function handleRemoteAction(action: RemoteAction): Promise<void> {
  const reply = (ok: boolean, extra: { groupId?: string; tabId?: string; error?: string } = {}): void => {
    pushRemoteTabs(true)
    if (action.reqId) {
      window.term.remotePushActionResult({ reqId: action.reqId, ok, ...extra })
    }
  }
  if (action.t === 'group.create') {
    const cwd = normalizeCwd(action.cwd || '')
    if (!cwd || !(await window.term.pathExists(cwd))) {
      reply(false, { error: t('路径不存在：{0}', cwd || action.cwd || '') })
      return
    }
    const name = action.name?.trim() || basenameOfPath(cwd) || cwd
    const gid = await createGroup(name, cwd)
    const kind: NewTabKind = action.kind ?? 'terminal'
    const tab = await createTab(gid, action.tabName?.trim() || 'A', kind)
    await openNewTab(tab)
    rememberCwd(cwd)
    reply(true, { groupId: gid, tabId: tab?.id })
  } else if (action.t === 'group.rename') {
    const g = findGroup(action.groupId)
    const name = action.name?.trim()
    if (!g || !name) {
      reply(false, { error: t('分组不存在') })
      return
    }
    await op({ op: 'renameGroup', id: g.id, name })
    reply(true, { groupId: g.id })
  } else if (action.t === 'group.close') {
    const g = findGroup(action.groupId)
    if (!g) {
      reply(false, { error: t('分组不存在') })
      return
    }
    const ids = g.tabs.map((x) => x.id)
    await closeTabsNow(ids)
    const idx = groups.indexOf(g)
    if (idx >= 0) {
      groups.splice(idx, 1)
    }
    await op({ op: 'closeGroup', id: g.id })
    reply(true, { groupId: g.id })
  } else if (action.t === 'tab.create') {
    const g = findGroup(action.groupId)
    if (!g) {
      reply(false, { error: t('分组不存在') })
      return
    }
    const nm = action.name?.trim() || String.fromCharCode(65 + g.tabs.length)
    const kind: NewTabKind = action.kind ?? 'terminal'
    const tab = await createTab(g.id, nm, kind)
    await openNewTab(tab)
    reply(true, { groupId: g.id, tabId: tab?.id })
  } else if (action.t === 'tab.rename') {
    const hit = findTab(action.tabId)
    if (!hit || !action.name?.trim()) {
      reply(false, { error: t('标签不存在') })
      return
    }
    renameTab(hit.tab.id, action.name)
    reply(true, { tabId: hit.tab.id })
  } else if (action.t === 'tab.close') {
    const hit = findTab(action.tabId)
    if (!hit) {
      reply(false, { error: t('标签不存在') })
      return
    }
    if (isChildId(action.tabId)) {
      closeChild(action.tabId)
    } else {
      await closeTabsNow([action.tabId])
    }
    reply(true, { tabId: action.tabId })
  } else if (action.t === 'tab.suspend') {
    await doSuspendTab(action.tabId)
    reply(true, { tabId: action.tabId })
  } else if (action.t === 'tab.reload') {
    await doReloadTab(action.tabId)
    reply(true, { tabId: action.tabId })
  } else if (action.t === 'tab.launch') {
    const hit = findTab(action.tabId)
    if (!hit) {
      reply(false, { error: t('标签不存在') })
      return
    }
    activateTab(hit.tab.id)
    for (let i = 0; i < 50 && hit.tab.ptyId == null; i++) {
      await new Promise((r) => setTimeout(r, 100))
    }
    await launchAgentInTab(hit.tab.id, action.agent)
    reply(true, { tabId: hit.tab.id })
  } else if (action.t === 'tab.switchSession') {
    const hit = findTab(action.tabId)
    if (!hit) {
      reply(false, { error: t('标签不存在') })
      return
    }
    activateTab(hit.tab.id)
    await switchSession(action.sessionId)
    reply(true, { tabId: hit.tab.id })
  } else {
    reply(false, { error: 'unknown action' })
  }
}

// 手机上或右键菜单点「恢复会话」：在电脑上切到这个标签页，等 PTY 起来后照启动画面的按钮拉起智能体；
// 智能体退回了 shell 提示符的，直接重新拉起
async function resumeTab(tabId: string): Promise<void> {
  const hit = findTab(tabId)
  if (!hit || !isCcTab(hit.tab)) {
    return
  }
  const tab = hit.tab
  activateTab(tabId)
  for (let i = 0; i < 50 && tab.ptyId == null; i++) {
    await new Promise((r) => setTimeout(r, 100))
  }
  if (tab.ptyId == null) {
    return
  }
  if (awaitingResume.has(tab.id)) {
    confirmResume(tab)
    return
  }
  const fg = foregroundOf(tab)
  if (fg.program !== 'claude' && fg.program !== 'codex' && fg.program !== 'pi' && fg.program !== 'agy' && fg.atPrompt) {
    void launchCC(tab)
  }
}

function setRemoteEnabled(b: RemoteBrief): void {
  remoteEnabled = b.enabled
  if (remoteEnabled) {
    pushRemoteTabs()
  }
  const want = remoteEnabled && b.online > 0
  if (want && remotePoll == null) {
    remotePoll = window.setInterval(pushRemoteTabs, REMOTE_POLL_MS)
  } else if (!want && remotePoll != null) {
    window.clearInterval(remotePoll)
    remotePoll = null
  } else {
  }
}

// 统一刷新入口：bump 触发订阅 rev 的组件重渲染，悬浮窗计数、远程访问一并跟着刷。
function refreshUI(immediateRemote = false): void {
  bump()
  pushFloaterCounts()
  pushRemoteTabs(immediateRemote)
}

function applySettingsToAll(): void {
  for (const t of allTabs()) t.applySettings(settings)
}

export function updateSettings(s: Settings): void {
  const prevFloater = settings.showFloater
  const prevTabBar = settings.tabBarMode
  settings = s
  applySettingsToAll()
  refreshUI()
  // 垂直/水平布局切换改变终端可用宽度 —— 布局稳定后重排一次
  if (prevTabBar !== settings.tabBarMode) {
    setTimeout(() => activeContext()?.tab.refit(), 60)
  }
  if (prevFloater !== settings.showFloater) {
    window.term.floaterSetEnabled(settings.showFloater)
  }
  if (settings.showFloater) pushFloaterCounts()
  persistSettings()
}

// 就地合并（不落盘不刷新）：拖拽过程高频调用，拖完由调用方自己 persistSettings。
export function patchSettingsLive(p: Partial<Settings>): void {
  settings = { ...settings, ...p }
}

export function persistSettings(): void {
  if (settingsSaveTimer != null) window.clearTimeout(settingsSaveTimer)
  settingsSaveTimer = window.setTimeout(() => {
    settingsSaveTimer = null
    // 合并而非整体替换：旧构建主进程的归一化会把新字段悄悄抹掉
    void window.term.saveSettings(settings).then((normed) => { settings = { ...settings, ...normed } })
  }, 300)
}

function uid(prefix: string): string {
  return prefix + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4)
}

const IS_WIN_PLATFORM = window.term.platform === 'win32'

// shell = 'cmd' 时按 cmd 语法用双引号（cmd 不认单引号）
function quoteShell(s: string, shell?: ForegroundProgram): string {
  if (shell === 'cmd') return `"${s}"`
  return IS_WIN_PLATFORM
    ? `'${s.replace(/'/g, "''")}'`
    : `'${s.replace(/'/g, "'\\''")}'`
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// 判断命令行是否「启动智能体」（claude / codex / pi 或设置里的路径 basename）：命中则跳过 shell-busy，交给 hooks 驱动状态。
function commandLineIsCcInvocation(cmd: string | undefined): boolean {
  if (!cmd) return false
  const m = /^\s*(?:(?:Clear-Host|cls|clear)\s*[;&]\s*)?(?:&\s+)?(?:'([^']*)'|"([^"]*)"|(\S+))/i.exec(cmd)
  if (!m) return false
  const exe = (m[1] ?? m[2] ?? m[3] ?? '').toLowerCase()
  if (!exe) return false
  const base = exe.split(/[\\/]/).pop()!.replace(/\.(exe|cmd|ps1|bat)$/i, '')
  if (base === 'claude' || base === 'codex' || base === 'pi' || base === 'agy' || base === 'agx') return true
  for (const p of [settings.claudePath, settings.codexPath, settings.piPath, settings.agyPath]) {
    if (!p) continue
    const pBase = p.toLowerCase().split(/[\\/]/).pop()?.replace(/\.(exe|cmd|ps1|bat)$/i, '') || ''
    if (pBase && base === pBase) return true
  }
  return false
}

let cachedHookJson: string | null = null
let cachedPiExtension: string | null = null
let cachedAgySettings: string | null = null
async function hookSettingsArg(shell?: ForegroundProgram): Promise<string> {
  if (!cachedHookJson) cachedHookJson = (await window.term.hookPaths()).ccHooksJson
  return ` --settings ${quoteShell(cachedHookJson, shell)}`
}

// 前台程序：按 ptyId 记主进程推来的结果；还没推到时按平台默认 shell、视为不在提示符
const fgByPty = new Map<number, ForegroundInfo>()
const DEFAULT_SHELL: ForegroundProgram = IS_WIN_PLATFORM ? 'pwsh' : 'sh'

export function foregroundOf(tab: TerminalTab): ForegroundInfo {
  const info = tab.ptyId != null ? fgByPty.get(tab.ptyId) : undefined
  return info ?? { program: DEFAULT_SHELL, atPrompt: false }
}

function findTab(tabId: string): { group: Group; tab: TerminalTab } | null {
  for (const g of groups) {
    for (const t of g.tabs) {
      if (t.id === tabId) return { group: g, tab: t }
      const c = children.get(t.id)?.find((x) => x.id === tabId)
      if (c) return { group: g, tab: c }
    }
  }
  return null
}
export function activeContext(): { group: Group; tab: TerminalTab } | null {
  return activeTabId ? findTab(activeTabId) : null
}
function findGroup(groupId: string): Group | undefined {
  return groups.find((g) => g.id === groupId)
}

export function getActiveTabId(): string | null {
  return activeTabId
}

export function focusActiveTerm(): void {
  activeContext()?.tab.term.focus()
}

export function refitActive(): void {
  activeContext()?.tab.refit()
}

export function getToolbarCtx(): { tab: TerminalTab; groupName: string; groupCwd: string } | null {
  const ctx = activeContext()
  if (!ctx) return null
  return { tab: ctx.tab, groupName: ctx.group.name, groupCwd: ctx.group.cwd }
}

export function getSessionInfoCtx(): { sessionId: string | null; cwd: string; ptyId: number | null; tabId: string } | null {
  const ctx = activeContext()
  if (!ctx) return null
  return { sessionId: ctx.tab.activeSessionId ?? null, cwd: ctx.group.cwd, ptyId: ctx.tab.ptyId, tabId: ctx.tab.id }
}

// ── store 镜像 ────────────────────────────────────────────────────

// 会话栈（栈顶在前）→ 标签上沿用的 sessions 数组（末尾为栈顶）
function sessionsOfStack(stack: string[]): SessionRecord[] {
  const out: SessionRecord[] = []
  for (const id of [...stack].reverse()) {
    const s = store.sessions.find((x) => x.id === id)
    out.push({
      sessionId: id,
      source: s?.source ?? 'startup',
      agent: s?.agent,
      createdAt: s?.createdAt ?? new Date().toISOString(),
      userTitle: s?.userTitle,
      ccTitle: s?.ccTitle,
      firstPrompt: s?.firstPrompt,
      lastTs: s?.lastTs
    })
  }
  return out
}

function tabRec(id: string): TabRec | undefined {
  return store.tabs.find((t) => t.id === id)
}

// 主进程快照 → 运行中的分组/标签：归属、名称、折叠、顺序、备注、会话栈全部以快照为准
function applySnapshot(snap: StoreSnapshot): void {
  store = snap
  // 先按快照迁移发生跨分组移动的标签，再在各分组内按 tabIds 排序
  const groupById = new Map(groups.map((g) => [g.id, g]))
  for (const g of groups) {
    for (let i = g.tabs.length - 1; i >= 0; i--) {
      const tab = g.tabs[i]
      const tr = tabRec(tab.id)
      if (!tr || tr.groupId === g.id) {
        continue
      }
      const dst = groupById.get(tr.groupId)
      if (!dst) {
        continue
      }
      g.tabs.splice(i, 1)
      dst.tabs.push(tab)
      tab.cwd = dst.cwd
      for (const c of children.get(tab.id) ?? []) {
        c.cwd = dst.cwd
      }
    }
  }
  for (const g of groups) {
    const rec = snap.groups.find((x) => x.id === g.id)
    if (!rec) continue
    g.name = rec.name
    g.collapsed = rec.collapsed
    g.tabs.sort((a, b) => rec.tabIds.indexOf(a.id) - rec.tabIds.indexOf(b.id))
    for (const tab of g.tabs) {
      const tr = tabRec(tab.id)
      if (!tr) continue
      tab.name = tr.name
      tab.memo = tr.memo
      tab.autoLaunchCC = tr.autoLaunchCC
      tab.sessions = sessionsOfStack(tr.stack)
      tab.activeSessionId = tr.stack[0]
      for (const c of children.get(tab.id) ?? []) {
        const cs = tab.sessions.find((x) => x.sessionId === c.activeSessionId)
        if (cs) {
          c.sessions = [cs]
          c.name = sessionTitle(cs, tab.sessions, tab.name)
        }
      }
    }
  }
  const order = snap.groups.map((x) => x.id)
  groups.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
  refreshUI()
}

async function op(o: StoreOp): Promise<void> {
  applySnapshot(await window.term.storeOp(o))
}

// ── cc 启动并发闸门 ──────────────────────────────────────────────
// 恢复多个标签会在一瞬间为每个标签触发 launchCC，十几个 claude(node) 同时冷启动
// 会打满磁盘 IO + Defender 扫描，整机卡顿（CPU/内存都不高）。闸门限制同时启动数
//（每轮突发随机 2 或 3），其余排队；占位在该 tab 的 SessionStart hook 到达（cc 已
// 起来）或 500~1000ms 随机兜底超时后释放，先到先释放。
let ccGateActive = 0
let ccGateLimit = 3
const ccGateQueue: (() => void)[] = []
const ccGateHeld = new Set<string>()

function ccGateAcquire(tabId: string): Promise<void> {
  return new Promise((resolve) => {
    const grant = (): void => {
      ccGateActive++
      ccGateHeld.add(tabId)
      // 兜底释放：hook 丢失/cc 启动失败也不许永久占坑
      window.setTimeout(() => ccGateRelease(tabId), 500 + Math.floor(Math.random() * 500))
      resolve()
    }
    if (ccGateActive === 0 && ccGateQueue.length === 0) {
      ccGateLimit = 2 + (Math.random() < 0.5 ? 0 : 1)
    }
    if (ccGateActive < ccGateLimit) grant()
    else ccGateQueue.push(grant)
  })
}

function ccGateRelease(tabId: string): void {
  if (!ccGateHeld.delete(tabId)) return // 未占坑或已释放（超时与 hook 双触发）
  ccGateActive = Math.max(0, ccGateActive - 1)
  const next = ccGateQueue.shift()
  if (next) next()
}

// ─── 启动画面 ───────────────────────────────────────────────────
// 前台程序变成该智能体之后，输出停顿 LAUNCH_QUIET_MS 视为界面画完；
// 启动命令执行完、智能体退回提示符、Ctrl+C、超时都直接撤掉
interface LaunchWatch {
  tab: TerminalTab
  agent: AgentKind
  sent: boolean
  cmdStarted: boolean
  sawAgent: boolean
  quietTimer: number | null
  timeout: number
}
const launchWatch = new Map<string, LaunchWatch>()
// 启动命令发出前按了 Ctrl+C 的标签：这一轮不再发命令
const launchAborted = new Set<string>()
const LAUNCH_QUIET_MS = 300
const LAUNCH_TIMEOUT_MS = 20000
const SHELL_BOOT_TIMEOUT_MS = 5000
// 启动恢复的智能体标签页：首次起 PTY 时停在启动画面，点「恢复会话」才拉起智能体
const awaitingResume = new Set<string>()

/** 标签页是否挂起：停在启动画面等用户点恢复 */
export function isSuspended(tab: TerminalTab): boolean {
  return awaitingResume.has(tab.id)
}

/** 挂起的标签页恢复时要启动的智能体；没挂起返回 null */
export function suspendedAgentOf(tab: TerminalTab): AgentKind | null {
  return awaitingResume.has(tab.id) ? launchPlan(tab).agent : null
}

const AGENT_LABELS: Record<AgentKind, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  agy: 'Antigravity'
}

function agentLabel(agent: AgentKind): string {
  return AGENT_LABELS[agent]
}

// 会话记录是否还在：Pi 按 cwd 定位会话目录
async function agentSessionExists(agent: AgentKind, sessionId: string, cwd?: string): Promise<boolean> {
  if (agent === 'codex') {
    return window.term.codexSessionExists(sessionId)
  }
  if (agent === 'pi') {
    return window.term.piSessionExists(sessionId, cwd)
  }
  if (agent === 'agy') {
    return window.term.agySessionExists(sessionId)
  }
  return window.term.claudeSessionExists(sessionId)
}

// 要启动的智能体，以及是否打算续上主会话（对话记录是否还在由 launchCC 再判断）
function launchPlan(tab: TerminalTab, pick?: AgentKind): { agent: AgentKind; resume: boolean } {
  const top = tab.activeSessionId
  const rec = tabRec(tab.id)
  const topSess = top ? tab.sessions.find((x) => x.sessionId === top) : undefined
  // 会话记录没写 agent 的旧数据按标签页记录回退
  const topAgent = topSess ? (topSess.agent ?? rec?.agent ?? 'claude') : undefined
  const agent = pick ?? topAgent ?? rec?.agent ?? 'claude'
  return { agent, resume: !!top && topAgent === agent && UUID_RE.test(top) }
}

// 已显示时只更新图标和文字，计时不重置
function beginLaunchScreen(tab: TerminalTab, agent: AgentKind, resume: boolean): void {
  const label = resume ? t('正在恢复会话') : t('正在启动 {0}', agentLabel(agent))
  tab.showLaunchScreen(icon(agent, { size: 40 }), label)
  const w = launchWatch.get(tab.id)
  if (w) {
    w.agent = agent
    return
  }
  launchWatch.set(tab.id, {
    tab,
    agent,
    sent: false,
    cmdStarted: false,
    sawAgent: false,
    quietTimer: null,
    timeout: window.setTimeout(() => endLaunchScreen(tab.id), LAUNCH_TIMEOUT_MS)
  })
}

// Windows 终端标签页起 shell 时盖上启动画面，注入的启动命令跑完或超时后撤掉
const shellBooting = new Map<string, { tab: TerminalTab; timer: number }>()

function beginShellScreen(tab: TerminalTab): void {
  if (!IS_WIN_PLATFORM) return
  endShellScreen(tab.id)
  tab.showLaunchScreen(icon('square-terminal', { size: 40 }), '')
  shellBooting.set(tab.id, { tab, timer: window.setTimeout(() => endShellScreen(tab.id), SHELL_BOOT_TIMEOUT_MS) })
}

function endShellScreen(tabId: string): void {
  const b = shellBooting.get(tabId)
  if (!b) return
  shellBooting.delete(tabId)
  window.clearTimeout(b.timer)
  // 期间改成启动智能体时启动画面归智能体流程管
  if (!launchWatch.has(tabId) && !awaitingResume.has(tabId)) b.tab.hideLaunchScreen()
}

function endLaunchScreen(tabId: string): void {
  const w = launchWatch.get(tabId)
  if (!w) return
  launchWatch.delete(tabId)
  if (w.quietTimer != null) window.clearTimeout(w.quietTimer)
  window.clearTimeout(w.timeout)
  w.tab.hideLaunchScreen()
}

function abortLaunch(tab: TerminalTab): void {
  if (awaitingResume.delete(tab.id)) {
    tab.hideLaunchScreen()
    refreshUI()
    return
  }
  if (launchWatch.get(tab.id)?.sent === false) launchAborted.add(tab.id)
  endLaunchScreen(tab.id)
}

// 主会话的对话记录已不在时按钮改成新开
async function showResumePrompt(tab: TerminalTab): Promise<void> {
  const { agent, resume } = launchPlan(tab)
  const startText = t('启动 {0}', agentLabel(agent))
  tab.showLaunchScreen(icon(agent, { size: 40 }), '', resume ? t('恢复会话') : startText)
  if (!resume) return
  const top = tab.activeSessionId!
  const exists = await agentSessionExists(agent, top, tab.cwd)
  if (!exists && awaitingResume.has(tab.id)) tab.showLaunchScreen(icon(agent, { size: 40 }), '', startText)
}

function confirmResume(tab: TerminalTab): void {
  if (!awaitingResume.delete(tab.id)) return
  refreshUI()
  beginLaunchScreenIfAuto(tab)
  if (tab.ptyId != null) void launchCC(tab)
}

function armLaunchQuiet(w: LaunchWatch): void {
  if (w.quietTimer != null) window.clearTimeout(w.quietTimer)
  w.quietTimer = window.setTimeout(() => {
    w.quietTimer = null
    // 智能体还在加载、屏上没有字时继续等，后续输出会重新计时
    if (w.tab.hasVisibleText()) endLaunchScreen(w.tab.id)
  }, LAUNCH_QUIET_MS)
}

// 即将起 PTY / 重启 PTY 时先盖上启动画面：会自动拉起智能体的盖智能体的，其余盖 shell 的
function beginLaunchScreenIfAuto(tab: TerminalTab): void {
  if (awaitingResume.delete(tab.id)) refreshUI()
  launchAborted.delete(tab.id)
  if (!tab.autoLaunchCC) {
    beginShellScreen(tab)
    return
  }
  const plan = launchPlan(tab)
  beginLaunchScreen(tab, plan.agent, plan.resume)
}

// 启动命令前先清屏，撤掉启动画面后看不到回显的命令
function clearScreenPrefix(shell?: ForegroundProgram): string {
  if (shell === 'cmd') return 'cls & '
  return IS_WIN_PLATFORM ? 'Clear-Host; ' : 'clear; '
}

// shell：要把命令发进哪种 shell，决定引号与调用语法；不传则是标签页自己起的 shell
// pick：右键选的智能体；不传则跟随主会话所属的智能体（没有主会话按 Claude Code）
async function launchCC(tab: TerminalTab, shell?: ForegroundProgram, pick?: AgentKind): Promise<void> {
  if (awaitingResume.has(tab.id)) {
    if (pick == null) return
    awaitingResume.delete(tab.id)
    refreshUI()
  }
  if (!tab.autoLaunchCC || tab.ptyId == null || launchAborted.delete(tab.id)) {
    endLaunchScreen(tab.id)
    return
  }
  const top = tab.activeSessionId
  const { agent, resume } = launchPlan(tab, pick)
  beginLaunchScreen(tab, agent, resume)
  await ccGateAcquire(tab.id)
  // 排队期间 tab 可能已关闭 / pty 已退出
  if (tab.ptyId == null) {
    ccGateRelease(tab.id)
    endLaunchScreen(tab.id)
    return
  }

  // 主会话属于这个智能体：还在就续上；对话记录已不在则从栈里移除，新开会话（hook 上报后成为栈顶）。
  // 主会话属于另一个智能体：保留它，直接新开
  let resumeId: string | null = null
  if (resume && top) {
    const exists = await agentSessionExists(agent, top, tab.cwd)
    if (exists) {
      resumeId = top
    } else {
      await op({ op: 'removeSession', tabId: tab.id, sessionId: top })
      beginLaunchScreen(tab, agent, false)
    }
  }
  let cmd: string | null
  if (agent === 'codex') {
    cmd = await codexCommand(tab, shell, resumeId)
  } else if (agent === 'pi') {
    cmd = await piCommand(tab, shell, resumeId)
  } else if (agent === 'agy') {
    cmd = await agyCommand(tab, shell, resumeId)
  } else {
    cmd = await claudeCommand(tab, shell, resumeId)
  }
  if (cmd == null || tab.ptyId == null || launchAborted.delete(tab.id)) {
    ccGateRelease(tab.id)
    endLaunchScreen(tab.id)
    return
  }
  const w = launchWatch.get(tab.id)
  if (w) w.sent = true
  window.term.send(tab.ptyId, clearScreenPrefix(shell) + cmd + '\r')
}

// 智能体可执行文件的调用前缀：设置里选了路径就用它，否则直接调命令名；找不到时在终端里提示并返回 null
async function agentInvocation(tab: TerminalTab, agent: AgentKind, shell: ForegroundProgram | undefined): Promise<string | null> {
  const bin = (
    agent === 'codex'
      ? settings.codexPath
      : agent === 'pi'
        ? settings.piPath
        : agent === 'agy'
          ? settings.agyPath
          : settings.claudePath
  ).trim()
  if (bin) {
    // 裸命令名（不含路径分隔符，如 agx）直接走 PATH 调用
    if (!/[\\/]/.test(bin)) {
      if (!(await window.term.agentAvailable(agent))) {
        tab.term.writeln(`\x1b[90m${t('[{0} 未在 PATH 中，跳过自动启动]', bin)}\x1b[0m`)
        return null
      }
      return bin
    }
    if (!(await window.term.pathExists(bin))) {
      tab.term.writeln(`\x1b[33m${t('[{0} 路径不存在：{1}，跳过自动启动]', agent, bin)}\x1b[0m`)
      tab.term.writeln(`\x1b[90m${t('请到设置 → 智能体 中重新选择版本。')}\x1b[0m`)
      return null
    }
    // pwsh 里引号包住的绝对路径要加 & 调用操作符才执行；cmd 和 POSIX 不用
    const invoker = IS_WIN_PLATFORM && shell !== 'cmd' ? '& ' : ''
    return invoker + quoteShell(bin, shell)
  }
  if (!(await window.term.agentAvailable(agent))) {
    tab.term.writeln(`\x1b[90m${t('[{0} 未在 PATH 中，跳过自动启动]', agent)}\x1b[0m`)
    return null
  }
  return agent
}

// 拼 claude 启动命令；claude 不可用时在终端里提示并返回 null
async function claudeCommand(tab: TerminalTab, shell: ForegroundProgram | undefined, resumeId: string | null): Promise<string | null> {
  const claudeCmd = await agentInvocation(tab, 'claude', shell)
  if (claudeCmd == null) return null
  const settingsArg = await hookSettingsArg(shell)
  // 每次起 cc 都现读设置：改完开关再「重新加载标签」，新进程就按新模式起（不必重开 app）
  const dangerArg = settings.dangerousSkipPermissions ? ' --dangerously-skip-permissions' : ''
  if (resumeId) {
    return `${claudeCmd} --resume ${resumeId}${dangerArg}${settingsArg}`
  }
  return `${claudeCmd} --session-id ${crypto.randomUUID()}${dangerArg}${settingsArg}`
}

// 拼 codex 启动命令：-p 叠加 app 写好的 hooks profile；会话 id 由 codex 自己生成，经 SessionStart hook 上报
async function codexCommand(tab: TerminalTab, shell: ForegroundProgram | undefined, resumeId: string | null): Promise<string | null> {
  const codexCmd = await agentInvocation(tab, 'codex', shell)
  if (codexCmd == null) return null
  const dangerArg = settings.codexDangerousSkipPermissions ? ' --dangerously-bypass-approvals-and-sandbox' : ''
  const updateArg = settings.codexDisableAutoupdater ? ' -c check_for_update_on_startup=false' : ''
  const sub = resumeId ? ` resume ${resumeId}` : ''
  return `${codexCmd}${sub} -p cc-terminal --dangerously-bypass-hook-trust${updateArg}${dangerArg}`
}

// 拼 pi 启动命令：-e 传入 app 生成的扩展，会话 id 由 app 指定（恢复时复用原 id）
async function piCommand(tab: TerminalTab, shell: ForegroundProgram | undefined, resumeId: string | null): Promise<string | null> {
  const piCmd = await agentInvocation(tab, 'pi', shell)
  if (piCmd == null) return null
  if (!cachedPiExtension) cachedPiExtension = (await window.term.hookPaths()).piExtensionJs
  const extArg = ` -e ${quoteShell(cachedPiExtension, shell)}`
  const sessionId = resumeId ?? crypto.randomUUID()
  return `${piCmd} --session-id ${sessionId}${extArg}`
}

// 拼 agy 启动命令：--settings 传入 app 生成的会话级配置（仅本次生效、不写回全局配置）；
// 恢复会话走 --resume <id>，新建会话的 id 由 agy 生成后经 title 探针上报
async function agyCommand(tab: TerminalTab, shell: ForegroundProgram | undefined, resumeId: string | null): Promise<string | null> {
  const agyCmd = await agentInvocation(tab, 'agy', shell)
  if (agyCmd == null) return null
  if (!cachedAgySettings) cachedAgySettings = (await window.term.hookPaths()).agySettingsJson
  const settingsArg = ` --settings ${quoteShell(cachedAgySettings, shell)}`
  const dangerArg = settings.agyDangerousSkipPermissions ? ' --dangerously-skip-permissions' : ''
  const resumeArg = resumeId ? ` --resume ${resumeId}` : ''
  return `${agyCmd}${resumeArg}${dangerArg}${settingsArg}`
}

// 找得到的智能体，按固定顺序
export async function availableAgents(): Promise<AgentKind[]> {
  const all: AgentKind[] = ['claude', 'codex', 'pi', 'agy']
  const ok = await Promise.all(all.map((a) => window.term.agentAvailable(a)))
  return all.filter((_, i) => ok[i])
}

// 右键「启动智能体」：标签页转为智能体标签页，在当前 shell 里起选中的智能体（主会话属于它就续上）
export async function launchAgentInTab(tabId: string, agent: AgentKind): Promise<void> {
  const ctx = findTab(tabId)
  if (!ctx || ctx.tab.ptyId == null) return
  const { tab } = ctx
  const fg = foregroundOf(tab)
  if (!fg.atPrompt) return
  if (!tab.autoLaunchCC) {
    tab.autoLaunchCC = true
    await op({ op: 'setAutoLaunch', id: tabId, autoLaunchCC: true, agent })
  }
  await launchCC(tab, fg.program, agent)
  tab.term.focus()
}

// 为一条已在 store 里的标签页记录建运行中的标签（xterm + 回调），不起 PTY
function mountTab(group: Group, rec: TabRec): TerminalTab {
  const tab = buildTab(group, {
    id: rec.id,
    name: rec.name,
    sessions: sessionsOfStack(rec.stack),
    activeSessionId: rec.stack[0],
    autoLaunchCC: rec.autoLaunchCC,
    memo: rec.memo
  })
  group.tabs.push(tab)
  return tab
}

// 标签页下一层打开一个临时会话：独立终端，挂在父标签页下，--resume 该会话
function mountChild(group: Group, parent: TerminalTab, sessionId: string): TerminalTab {
  const sess = parent.sessions.find((x) => x.sessionId === sessionId)
  const child = buildTab(group, {
    id: `${parent.id}${CHILD_SEP}${++childSeq}`,
    name: sess ? sessionTitle(sess, parent.sessions, parent.name) : sessionId.slice(0, 8),
    sessions: sess ? [sess] : [],
    activeSessionId: sessionId,
    autoLaunchCC: true
  })
  children.set(parent.id, [...(children.get(parent.id) ?? []), child])
  return child
}

function buildTab(group: Group, opts: {
  id: string
  name: string
  sessions: SessionRecord[]
  activeSessionId?: string
  autoLaunchCC: boolean
  memo?: string
}): TerminalTab {
  const id = opts.id
  let tabRef!: TerminalTab
  tabRef = new TerminalTab(
    {
      ...opts,
      cwd: group.cwd,
      settings
    },
    {
      copySelectionAsAnswer: () => false,
      openSearch: openSearchOverlay,
      // Esc 优先收搜索浮层（清高亮/选区，与 SearchBar 显式关闭一致），消费掉则不透传给 cc
      onEscapeCloseSearch: () => {
        if (!closeSearchOverlayIfOpen()) return false
        tabRef.search.clearDecorations()
        tabRef.term.clearSelection()
        return true
      },
      onRequestNewTab: () => {
        const curGroupId = findTab(id)?.group.id ?? group.id
        promptNewTabInGroup(curGroupId)
      },
      onRequestCloseSelf: () => closeTab(id),
      onPtyStarted: () => void launchCC(tabRef),
      onLaunchAbort: () => abortLaunch(tabRef),
      onLaunchConfirm: () => confirmResume(tabRef),
      onUserAbort: () => {
        if (tabRef.status !== 'busy') return
        tabRef.status = 'idle'
        tabRef.note = undefined
        refreshUI()
      },
      // 扫文本命中的 API Error（老版本 cc 兜底路径；新版走 StopFailure hook → onStateEvent）：
      // terminal-tab 已置 status=error，这里补 note 并刷新。红点不自动降级，需手动清除。
      onErrorDetected: (note) => {
        tabRef.note = note
        refreshUI()
      },
      onShellReady: () => endShellScreen(id),
      onShellCommand: (kind, cmd) => {
        const lw = launchWatch.get(id)
        if (lw?.sent) {
          if (kind === 'start') lw.cmdStarted = true
          else if (lw.cmdStarted) endLaunchScreen(id)
        }
        // shell integration OSC 触发 → pwsh 一定在前台（cc 全屏 TUI 会屏蔽这些序列），据此翻回 ccActive
        if (tabRef.ccActive) {
          tabRef.ccActive = false
          // cc 刚退回 pwsh：无条件复位鼠标/焦点追踪，防 cc 异常退出漏关模式后鼠标移动狂刷乱码
          tabRef.resetInputTrackingModes()
          // 不再有会话在跑，免得之后误报「同一会话重复打开」
          void op({ op: 'clearRunning', tabId: id })
          refreshUI()
        }
        // cc tab 状态完全交给 cc hooks，shell 事件不参与
        if (tabRef.autoLaunchCC) return
        if (kind === 'start' && commandLineIsCcInvocation(cmd)) return
        if (kind === 'start') {
          if (tabRef.status === 'busy') return
          tabRef.status = 'busy'
          tabRef.note = undefined
        } else {
          // 只把「自己刚起的 busy」降回 idle，不覆盖 error 之类
          if (tabRef.status !== 'busy') return
          tabRef.status = 'idle'
          tabRef.note = undefined
        }
        refreshUI()
      }
    }
  )
  tabRef.mount(hostsEl!)
  return tabRef
}

// 运行中的分组：没有就按 store 记录建一个并按 store 顺序插入
function liveGroup(groupId: string): Group | null {
  const existing = findGroup(groupId)
  if (existing) return existing
  const rec = store.groups.find((g) => g.id === groupId)
  if (!rec) return null
  const g: Group = { id: rec.id, name: rec.name, cwd: rec.cwd, collapsed: rec.collapsed, tabs: [] }
  groups.push(g)
  const order = store.groups.map((x) => x.id)
  groups.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
  return g
}

// 新建标签页：先写 store，再按记录建运行中的标签
async function createTab(groupId: string, name: string, kind: NewTabKind): Promise<TerminalTab | null> {
  const id = uid('t_')
  const agent = kind === 'terminal' ? undefined : kind
  await op({ op: 'createTab', id, groupId, name, autoLaunchCC: !!agent, agent })
  const g = liveGroup(groupId)
  const rec = tabRec(id)
  if (!g || !rec) return null
  return mountTab(g, rec)
}

async function createGroup(name: string, cwd: string): Promise<string> {
  const id = uid('g_')
  await op({ op: 'createGroup', id, name, cwd })
  return id
}

async function spawnTabPty(tab: TerminalTab): Promise<void> {
  if (awaitingResume.has(tab.id)) void showResumePrompt(tab)
  else beginLaunchScreenIfAuto(tab)
  // 等 setActive 的 rAF 跑完（fit 已算出真实 cols/rows）再 startPty；
  // 否则 PTY 以 display:none 时的 80×24 启动，cc splash 画到一半收 SIGWINCH 会整屏错位。
  if (window.__termDebug) console.log(`[term] +${performance.now().toFixed(1)}ms`, tab.id, 'spawnTabPty: awaiting rAF before startPty')
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  if (window.__termDebug) console.log(`[term] +${performance.now().toFixed(1)}ms`, tab.id, 'spawnTabPty: rAF done, calling startPty')
  await tab.startPty()
  void refreshSessionMeta(tab)
}

// 启动恢复时未激活的标签：PTY 推迟到首次激活再起
const lazyTabs = new Set<string>()

// 从 cc 对话记录补会话的最后活跃时间与标题来源（主进程读文件）
async function refreshSessionMeta(tab: TerminalTab): Promise<void> {
  const owner = isChildId(tab.id) ? findTab(tab.id.slice(0, tab.id.indexOf(CHILD_SEP)))?.tab ?? tab : tab
  const ids = owner.sessions.map((s) => s.sessionId)
  if (ids.length > 0) {
    await op({ op: 'refreshMeta', ids })
  }
}

function rememberCwd(cwd: string): void {
  if (cwd && cwd !== settings.lastUsedCwd) {
    settings = { ...settings, lastUsedCwd: cwd }
    void window.term.saveSettings(settings)
  }
}

// 新建标签页可选的类型：终端加上找得到的智能体
async function newTabKinds(): Promise<NewTabKind[]> {
  return ['terminal', ...(await availableAgents())]
}

async function openNewTab(tab: TerminalTab | null): Promise<void> {
  if (!tab) return
  activeTabId = tab.id
  activateUI(tab.id)
  void op({ op: 'setActiveTab', id: tab.id })
  await spawnTabPty(tab)
}

export async function newGroup(): Promise<void> {
  const prefilledCwd = settings.lastUsedCwd || settings.defaults.cwd
  openModal({
    kind: 'new-group',
    title: t('新建分组'),
    sub: '',
    name: t('新分组'),
    cwd: prefilledCwd,
    kinds: await newTabKinds(),
    showTabName: true,
    tabName: 'A',
    okLabel: t('创建'),
    autoNameFromCwd: true,
    onPickCwd: (cur) => window.term.pickDirectory(cur || prefilledCwd),
    onOk: async (v) => {
      const cwd = normalizeCwd(v.cwd || '')
      const gid = await createGroup(v.name, cwd)
      const tab = await createTab(gid, v.tabName?.trim() || 'A', v.kind ?? 'terminal')
      await openNewTab(tab)
      rememberCwd(cwd)
    }
  })
}

// 路径统一成本机分隔符并去掉末尾分隔符；Windows 盘符大写，盘符根保留成 D:\
function normalizeCwd(raw: string): string {
  return normalizeCwdShared(raw, IS_WIN_PLATFORM)
}

// 磁盘根（D:\ 等）没有"最后一段"，美化成「D 盘」
function basenameOfPath(p: string): string {
  const drive = /^([a-zA-Z]):[\\/]?$/.exec(p.trim())
  if (drive) return t('{0} 盘', drive[1].toUpperCase())
  const segs = p.split(/[\\/]+/).filter(Boolean)
  return segs[segs.length - 1] ?? p
}

// 右键"在此处打开"：同 cwd 的运行中分组直接加标签，否则新建分组
async function openHereWithPath(rawPath: string): Promise<void> {
  const p = normalizeCwd(rawPath || '')
  if (!p) return
  const exists = await window.term.pathExists(p)
  if (!exists) {
    toast(t('路径不存在：{0}', p))
    return
  }
  const live = groups.find((x) => normalizeCwd(x.cwd) === p)
  const gid = live ? live.id : await createGroup(basenameOfPath(p) || p, p)
  const count = live ? live.tabs.length : 0
  const tab = await createTab(gid, String.fromCharCode(65 + count), 'terminal')
  await openNewTab(tab)
  rememberCwd(p)
}

export async function promptNewTabInGroup(groupId: string): Promise<void> {
  const g = findGroup(groupId)
  if (!g) return
  const nm = String.fromCharCode(65 + g.tabs.length)
  openModal({
    kind: 'new-tab',
    title: t('在「{0}」新建标签', g.name),
    sub: '',
    name: nm,
    cwd: undefined,
    kinds: await newTabKinds(),
    okLabel: t('创建'),
    onOk: async (v) => {
      await openNewTab(await createTab(groupId, v.name, v.kind ?? 'terminal'))
    }
  })
}

function activateUI(tabId: string): void {
  for (const t of allTabs()) t.setActive(t.id === tabId)
  refreshUI()
}

// 查看降级：切到 done 标签且主窗口有焦点，停留 N 秒后降回 idle；失焦暂停、回焦重新计满 N 秒；N = 0 不自动降级。
// attention 不参与降级：只能由 cc 发新状态或手动"标记为已查看"清除。
let downgradeTimer: number | null = null
let downgradeTabId: string | null = null
let downgradeFromStatus: TerminalTab['status'] | null = null
// StopFailure 的 error 分类 → 中文短句。cc 原文是英文长句（"API Error: Connection refused — a
// firewall or proxy may be blocking it (ConnectionRefused)"），标签上放不下，能归类的一律出短句。
const CC_ERROR_KIND_NOTE: Record<string, string> = {
  rate_limit: '触发限流',
  overloaded: '服务端过载',
  authentication_failed: '认证失败',
  oauth_org_not_allowed: '组织未授权',
  account_on_hold: '账号被冻结',
  billing_error: '计费异常',
  invalid_request: '请求不合法',
  model_not_found: '模型不存在',
  server_error: '服务端异常',
  max_output_tokens: '输出长度超限',
  cloud_credential_error: '云凭据加载失败',
  unknown: '接口异常'
}
const ERROR_NOTE_MAX = 60

function errorNote(kind: string | undefined, message: string | undefined): string {
  const mapped = kind ? CC_ERROR_KIND_NOTE[kind] : undefined
  if (mapped) return t(mapped)
  const raw = (message ?? '').trim()
  if (!raw) return t('接口异常')
  return raw.length > ERROR_NOTE_MAX ? raw.slice(0, ERROR_NOTE_MAX - 1) + '…' : raw
}

function clearDowngradeTimer(): void {
  if (downgradeTimer != null) { window.clearTimeout(downgradeTimer); downgradeTimer = null }
  downgradeTabId = null
  downgradeFromStatus = null
}
function maybeStartDowngrade(tabId: string, st: TerminalTab['status']): void {
  if (activeTabId !== tabId) return
  if (st !== 'done') return
  if (settings.statusDowngradeSec <= 0) return
  // 主窗口失焦时不启动倒计时；focus 事件回来时 resumeDowngradeIfNeeded 会再调一次
  if (!document.hasFocus()) return
  clearDowngradeTimer()
  downgradeTabId = tabId
  downgradeFromStatus = st
  downgradeTimer = window.setTimeout(() => {
    downgradeTimer = null
    const c = findTab(tabId)
    const from = downgradeFromStatus
    downgradeTabId = null
    downgradeFromStatus = null
    if (!c) return
    if (activeTabId !== tabId) return
    if (c.tab.status !== from) return
    c.tab.status = 'idle'
    c.tab.note = undefined
    refreshUI()
  }, settings.statusDowngradeSec * 1000)
}

function resumeDowngradeIfNeeded(): void {
  if (!activeTabId) return
  const ctx = findTab(activeTabId)
  if (!ctx) return
  maybeStartDowngrade(activeTabId, ctx.tab.status)
}

export function activateTab(tabId: string): void {
  if (activeTabId === tabId) return
  const ctx = findTab(tabId)
  if (!ctx) return
  if (window.__termDebug) console.log(`[term] +${performance.now().toFixed(1)}ms`, `activateTab ${activeTabId} -> ${tabId}`)
  activeTabId = tabId
  clearDowngradeTimer()
  maybeStartDowngrade(tabId, ctx.tab.status)
  activateUI(tabId)
  if (lazyTabs.delete(tabId)) void spawnTabPty(ctx.tab)
  if (!isChildId(tabId)) {
    void op({ op: 'setActiveTab', id: tabId })
  }
}

// 从运行中摘除一批标签（销毁 xterm/PTY），空分组一并移除，并挑下一个激活
function unmountTabs(ids: string[]): void {
  let nextActive: TerminalTab | null = null
  for (const g of [...groups]) {
    const idx = g.tabs.findIndex((x) => ids.includes(x.id))
    for (const tab of g.tabs.filter((x) => ids.includes(x.id))) {
      for (const c of children.get(tab.id) ?? []) {
        c.dispose()
        window.term.clearTabState(c.id)
      }
      children.delete(tab.id)
      lazyTabs.delete(tab.id)
      awaitingResume.delete(tab.id)
      endLaunchScreen(tab.id)
      tab.dispose()
      window.term.clearTabState(tab.id)
      if (downgradeTabId === tab.id) clearDowngradeTimer()
    }
    if (activeTabId && isChildId(activeTabId) && ids.some((x) => activeTabId!.startsWith(x + CHILD_SEP))) {
      activeTabId = activeTabId.slice(0, activeTabId.indexOf(CHILD_SEP))
    }
    g.tabs = g.tabs.filter((x) => !ids.includes(x.id))
    if (activeTabId && ids.includes(activeTabId) && idx >= 0) {
      nextActive = g.tabs[idx] || g.tabs[idx - 1] || null
    }
  }
  if (activeTabId && ids.includes(activeTabId)) {
    const next = nextActive ?? groups.flatMap((x) => x.tabs)[0] ?? null
    activeTabId = next?.id ?? null
    if (next) {
      activateUI(next.id)
      if (lazyTabs.delete(next.id)) void spawnTabPty(next)
      void op({ op: 'setActiveTab', id: next.id })
    }
  }
  refreshUI()
}

async function closeTabsNow(ids: string[]): Promise<void> {
  unmountTabs(ids)
  await op({ op: 'closeTabs', ids })
}

function busyCountOf(tabs: TerminalTab[]): number {
  return tabs.filter((x) => x.status === 'busy' || x.status === 'sub-running' || x.status === 'attention').length
}

// 关闭下一层临时会话：只销毁终端，会话仍在父标签页的会话栈里
function closeChild(childId: string): void {
  const parentId = childId.slice(0, childId.indexOf(CHILD_SEP))
  const list = children.get(parentId) ?? []
  const child = list.find((x) => x.id === childId)
  if (!child) return
  child.dispose()
  window.term.clearTabState(childId)
  children.set(parentId, list.filter((x) => x !== child))
  void op({ op: 'clearRunning', tabId: childId })
  if (activeTabId === childId) {
    activeTabId = parentId
    activateUI(parentId)
  }
  refreshUI()
}

export function closeTab(tabId: string): void {
  const ctx = findTab(tabId)
  if (!ctx) return
  const { tab } = ctx
  const busy = busyCountOf([tab]) > 0
  if (isChildId(tabId)) {
    confirmDialog({
      title: t('关闭「{0}」？', tab.name),
      message: busy ? t('该会话正在运行或待决策，关闭会立即中断。') : '',
      okLabel: t('关闭'),
      onOk: () => closeChild(tabId)
    })
    return
  }
  confirmDialog({
    title: t('关闭标签「{0}」？', tab.name),
    message: busy ? t('该标签正在运行或待决策，关闭会立即中断。') : '',
    okLabel: t('关闭标签'),
    onOk: () => void closeTabsNow([tabId])
  })
}

function closeGroup(groupId: string): void {
  const g = findGroup(groupId)
  if (!g) return
  const ids = g.tabs.map((x) => x.id)
  const busyCount = busyCountOf(g.tabs)
  confirmDialog({
    title: t('关闭分组「{0}」？', g.name),
    message: busyCount > 0 ? t('其中 <b>{0}</b> 个标签正在运行或待决策，关闭会立即中断。', busyCount) : '',
    okLabel: t('关闭分组'),
    onOk: async () => {
      await closeTabsNow(ids)
      groups.splice(groups.indexOf(g), 1)
      await op({ op: 'closeGroup', id: groupId })
    }
  })
}

// ── 重新加载标签 ────────────────────────────────────────────────
// 等价于「就地关掉再原样恢复」：标签本身、分组、顺序、会话栈、备注全部保留，
// 只把 PTY 连同其中的前台进程换成新的 —— 于是新 shell 重新继承系统环境变量，
// 新起的 cc 也重新读 ~/.claude 配置（改完配置不必手动 Ctrl+C 再敲 --resume）。
const reloadingTabs = new Set<string>()

async function doReloadTab(tabId: string): Promise<void> {
  const ctx = findTab(tabId)
  if (!ctx || reloadingTabs.has(tabId)) return
  const { tab } = ctx
  lazyTabs.delete(tabId)
  reloadingTabs.add(tabId)
  beginLaunchScreenIfAuto(tab)
  // 进程态全部归零：旧 PTY 的 busy/报错说明和 cc 活跃标记都不该带到新进程
  tab.status = 'idle'
  tab.note = undefined
  tab.ccActive = false
  refreshUI()
  try {
    await tab.reloadPty()
  } catch (e) {
    console.error('[reload] failed', e)
  } finally {
    reloadingTabs.delete(tabId)
    refreshUI()
  }
}

// 挂起：结束 shell 与智能体、清空画面，停在启动画面等用户点恢复；下一层的临时会话不受影响
async function doSuspendTab(tabId: string): Promise<void> {
  const ctx = findTab(tabId)
  if (!ctx || isChildId(tabId) || reloadingTabs.has(tabId) || awaitingResume.has(tabId)) return
  const { tab } = ctx
  endLaunchScreen(tabId)
  launchAborted.delete(tabId)
  awaitingResume.add(tabId)
  tab.status = 'idle'
  tab.note = undefined
  tab.ccActive = false
  if (downgradeTabId === tabId) clearDowngradeTimer()
  window.term.clearTabState(tabId)
  void op({ op: 'clearRunning', tabId })
  refreshUI()
  await tab.stopPty()
  if (!awaitingResume.has(tabId)) return
  if (activeTabId === tabId) {
    await spawnTabPty(tab)
  } else {
    lazyTabs.add(tabId)
  }
}

export function suspendTab(tabId: string): void {
  const ctx = findTab(tabId)
  if (!ctx) return
  const { tab } = ctx
  if (tab.status !== 'busy' && tab.status !== 'sub-running' && tab.status !== 'attention') {
    void doSuspendTab(tabId)
    return
  }
  confirmDialog({
    title: t('挂起标签「{0}」？', tab.name),
    message: t('挂起会中断正在进行的回合。'),
    okLabel: t('挂起'),
    onOk: () => void doSuspendTab(tabId)
  })
}

/** 返回分组内当前可挂起的智能体标签 */
function suspendableTabsOf(group: Pick<Group, 'tabs'>): TerminalTab[] {
  return group.tabs.filter(
    (tab) => tab.autoLaunchCC && !awaitingResume.has(tab.id) && !reloadingTabs.has(tab.id)
  )
}

/** 分组内是否存在活动中的智能体会话 */
export function hasActiveSessions(group: GroupView): boolean {
  return suspendableTabsOf(group).length > 0
}

/** 挂起分组内所有未挂起的智能体会话 */
export function suspendGroup(groupId: string): void {
  const g = findGroup(groupId)
  if (!g) return
  const targets = suspendableTabsOf(g)
  if (targets.length === 0) return
  const busyCount = busyCountOf(targets)
  const run = (): void => {
    const latest = findGroup(groupId)
    if (!latest) return
    void Promise.all(suspendableTabsOf(latest).map((tab) => doSuspendTab(tab.id)))
  }
  if (busyCount === 0) {
    run()
    return
  }
  confirmDialog({
    title: t('挂起分组「{0}」的所有会话？', g.name),
    message: t('其中 <b>{0}</b> 个标签正在运行或待决策，挂起会中断正在进行的回合。', busyCount),
    okLabel: t('挂起'),
    onOk: run
  })
}

export function reloadTab(tabId: string): void {
  const ctx = findTab(tabId)
  if (!ctx) return
  if (reloadingTabs.has(tabId)) {
    toast(t('标签「{0}」正在重新加载', ctx.tab.name))
    return
  }
  const { tab } = ctx
  // 空闲的纯 shell 直接重来；正在跑东西（cc 回合中/待决策，或前台命令）先确认，重载会打断它
  const busyish = tab.status === 'busy' || tab.status === 'sub-running' || tab.status === 'attention'
  if (!busyish) {
    void doReloadTab(tabId)
    return
  }
  confirmDialog({
    title: t('重新加载标签「{0}」？', tab.name),
    message: isCcTab(tab)
      ? t('重新加载会中断正在进行的回合。')
      : t('重新加载会中断正在运行的命令。'),
    okLabel: t('重新加载'),
    onOk: () => void doReloadTab(tabId)
  })
}

export function renameTab(tabId: string, newName: string): void {
  if (!newName.trim()) return
  void op({ op: 'renameTab', id: tabId, name: newName.trim() })
}

export function toggleGroupCollapse(groupId: string): void {
  const g = findGroup(groupId)
  if (!g) return
  void op({ op: 'setCollapsed', ids: [groupId], collapsed: !g.collapsed })
}

export function setAllGroupsCollapsed(collapsed: boolean): void {
  const ids = groups.filter((g) => g.collapsed !== collapsed).map((g) => g.id)
  if (ids.length === 0) return
  void op({ op: 'setCollapsed', ids, collapsed })
}

export async function locateActiveTab(): Promise<void> {
  const ctx = activeContext()
  if (!ctx) {
    toast(t('当前没有活动标签'))
    return
  }
  if (ctx.group.collapsed) {
    await op({ op: 'setCollapsed', ids: [ctx.group.id], collapsed: false })
  }
  // React 渲染异步：刚展开分组的行元素要等下次 commit 才存在，DOM 查询延迟到 rAF
  requestAnimationFrame(() => {
    const row = document.querySelector<HTMLElement>(
      `#groupList .tab-row[data-t="${CSS.escape(ctx.tab.id)}"]`
    )
    if (!row) return
    row.scrollIntoView({ block: 'center', behavior: 'smooth' })
    // 先移除再强制 reflow：连续点击时也能重新触发闪烁动画
    row.classList.remove('locate-flash')
    void row.offsetWidth
    row.classList.add('locate-flash')
    row.addEventListener('animationend', () => row.classList.remove('locate-flash'), { once: true })
  })
}

function renameGroup(groupId: string): void {
  const g = findGroup(groupId)
  if (!g) return
  openModal({
    kind: 'rename',
    title: t('重命名分组'),
    sub: '',
    name: g.name,
    okLabel: t('保存'),
    onOk: async (v) => {
      await op({ op: 'renameGroup', id: groupId, name: v.name })
    }
  })
}

// 该会话此刻在哪个终端里运行（排除 exceptId）
function runningTabOf(sessionId: string, exceptId?: string): TerminalTab | null {
  for (const [tabId, sid] of Object.entries(store.running)) {
    if (sid !== sessionId || tabId === exceptId) continue
    const c = findTab(tabId)
    if (c) return c.tab
  }
  return null
}

// 已在别处运行就切过去，不开第二份；返回是否已处理
function focusIfRunning(sessionId: string): boolean {
  const other = runningTabOf(sessionId)
  if (!other) return false
  activateTab(other.id)
  toast(t('该会话已在「{0}」中运行', other.name))
  return true
}

// 在标签页下一层打开会话：父标签页不受影响；已有同会话的子终端就直接切过去
export async function openSessionNested(parentId: string, sessionId: string): Promise<void> {
  if (focusIfRunning(sessionId)) return
  const ctx = findTab(parentId)
  if (!ctx || isChildId(parentId)) return
  const existing = (children.get(parentId) ?? []).find((x) => x.activeSessionId === sessionId)
  if (existing) {
    activateTab(existing.id)
    return
  }
  const child = mountChild(ctx.group, ctx.tab, sessionId)
  activeTabId = child.id
  activateUI(child.id)
  await spawnTabPty(child)
}

// ─── 栈内会话右键菜单（重命名 / 删除） ──────
export function openSessionCtx(sessionId: string, x: number, y: number): void {
  const ctx = activeContext()
  if (!ctx) return
  const sess = ctx.tab.sessions.find((s) => s.sessionId === sessionId)
  if (!sess) return
  const onlyOne = ctx.tab.sessions.length <= 1
  const items: CtxItem[] = []
  // 栈顶会话就是标签页本身，不提供下一层打开
  if (sessionId !== ctx.tab.activeSessionId) {
    items.push(
      { label: t('在标签页下一层打开'), icon: icon('external-link'), act: () => void openSessionNested(ctx.tab.id, sessionId) },
      { sep: true }
    )
  }
  items.push({ label: t('重命名会话'), icon: icon('edit'), act: () => renameSession(sessionId) })
  if (sess.userTitle) {
    items.push({ label: t('清除自定义标题'), icon: icon('rotate-ccw'), act: () => renameSession(sessionId, '') })
  }
  // 只剩一条会话时不能删，菜单里不出现
  if (!onlyOne) {
    items.push({ sep: true })
    items.push({ label: t('删除会话'), icon: icon('trash'), danger: true, act: () => void deleteSession(sessionId) })
  }
  showCtxMenu(items, x, y)
}

function renameSession(sessionId: string, forceText?: string): void {
  const ctx = activeContext()
  if (!ctx) return
  const owner = ownerTab(ctx.tab)
  const sess = ctx.tab.sessions.find((s) => s.sessionId === sessionId) ?? owner.sessions.find((s) => s.sessionId === sessionId)
  if (!sess) return
  // 显式清除分支：右键「清除自定义标题」时跳过 modal
  if (forceText === '') {
    void op({ op: 'renameSession', id: sessionId, title: null })
    return
  }
  const initialName = sessionRenameInitialTitle(sess, owner.name)
  openModal({
    kind: 'rename',
    title: t('重命名会话'),
    sub: '',
    name: initialName,
    okLabel: t('保存'),
    onOk: (v) => {
      // 未改动直接保存时不写入 userTitle，保持原有自动命名状态
      if (v.name === initialName) return
      void op({ op: 'renameSession', id: sessionId, title: v.name })
    }
  })
}

async function deleteSession(sessionId: string): Promise<void> {
  const ctx = activeContext()
  if (!ctx) return
  const { tab } = ctx
  if (tab.sessions.length <= 1) return
  const sess = tab.sessions.find((s) => s.sessionId === sessionId)
  if (!sess) return
  const wasTop = tab.activeSessionId === sessionId
  const title = sessionTitle(sess, tab.sessions, tab.name)
  confirmDialog({
    title: t('删除会话「{0}」？', title),
    message: t('会话记录仍保留在磁盘。'),
    okLabel: t('删除'),
    onOk: async () => {
      await op({ op: 'removeSession', tabId: tab.id, sessionId })
      if (wasTop) {
        beginLaunchScreenIfAuto(tab)
        await tab.restartPty()
      }
    }
  })
}

// 切换会话：设为栈顶后重启 PTY，launchCC 按新栈顶 --resume
export async function switchSession(sessionId: string): Promise<void> {
  const ctx = activeContext()
  if (!ctx) return
  const { tab } = ctx
  if (!tab.sessions.some((s) => s.sessionId === sessionId)) return
  if (runningTabOf(sessionId, tab.id)) {
    focusIfRunning(sessionId)
    return
  }
  await op({ op: 'setTop', tabId: tab.id, sessionId })
  beginLaunchScreenIfAuto(tab)
  await tab.restartPty()
  refreshUI()
}

export function openGroupCtx(groupId: string, x: number, y: number): void {
  const g = findGroup(groupId)
  if (!g) return
  const canSuspend = suspendableTabsOf(g).length > 0
  showCtxMenu(
    [
      { label: t('新建标签'), icon: icon('plus'), act: () => promptNewTabInGroup(g.id) },
      { label: t('重命名分组'), icon: icon('edit'), act: () => renameGroup(g.id) },
      ...(canSuspend
        ? [{ label: t('挂起分组所有会话'), icon: icon('memory-stick'), act: () => suspendGroup(g.id) }]
        : []),
      { sep: true },
      { label: t('关闭分组'), icon: icon('close'), danger: true, act: () => closeGroup(g.id) }
    ],
    x,
    y
  )
}

// 手动标成 done（绿点）：不启动倒计时，下次切回该 tab 才开始降级计时。
export function markTabPending(tabId: string): void {
  const ctx = findTab(tabId)
  if (!ctx) return
  ctx.tab.status = 'done'
  ctx.tab.note = undefined
  if (downgradeTabId === tabId) clearDowngradeTimer()
  refreshUI()
}

// "标记为已查看"：手动清点（done/attention/error → idle）；busy 不清——cc 真在跑。
export function markTabViewed(tabId: string): void {
  const ctx = findTab(tabId)
  if (!ctx) return
  const s = ctx.tab.status
  if (s === 'idle' || s === 'busy' || s === 'sub-running') return
  ctx.tab.status = 'idle'
  ctx.tab.note = undefined
  if (downgradeTabId === tabId) clearDowngradeTimer()
  refreshUI()
}

export async function openTabCtx(tabId: string, x: number, y: number): Promise<void> {
  const found = findTab(tabId)
  if (!found) return
  const suspended = isSuspended(found.tab)
  // 前台程序是 shell 本身（底下没有子程序）才能启动智能体；只列找得到的
  const agents = !suspended && !isChildId(tabId) && foregroundOf(found.tab).atPrompt ? await availableAgents() : []
  const ctx = findTab(tabId)
  if (!ctx) return
  // idle → 可标"待查看"；done/attention/error → 可标"已查看"；busy 都不给
  const s = ctx.tab.status ?? 'idle'
  const items: CtxItem[] = []
  if (suspended) {
    items.push({ label: t('恢复会话'), icon: icon('rotate-cw'), act: () => void resumeTab(tabId) })
  } else if (s === 'idle') {
    items.push({ label: t('标记为待查看'), icon: icon('check-square'), act: () => markTabPending(tabId) })
  } else if (s === 'done' || s === 'attention' || s === 'error') {
    items.push({ label: t('标记为已查看'), icon: icon('square'), act: () => markTabViewed(tabId) })
  } else {
  }
  if (items.length > 0) {
    items.push({ sep: true })
  }
  if (agents.length > 0) {
    items.push(
      {
        label: t('启动智能体'),
        icon: icon('bot'),
        children: agents.map((a) => ({
          label: agentLabel(a),
          icon: icon(a),
          act: () => void launchAgentInTab(tabId, a)
        }))
      },
      { sep: true }
    )
  }
  showCtxMenu(
    [
      ...items,
      {
        label: t('重命名标签'),
        icon: icon('edit'),
        act: () => {
          openModal({
            kind: 'rename',
            title: t('重命名标签'),
            sub: '',
            name: ctx.tab.name,
            okLabel: t('保存'),
            onOk: (v) => renameTab(tabId, v.name)
          })
        }
      },
      // 添加/删除备注互斥：没备注给「添加」，有备注给「删除」（备注只能在这里删）
      ctx.tab.memo == null
        ? { label: t('添加备注'), icon: icon('sticky-note'), act: () => openTabMemoEditor(tabId, x, y) }
        : { label: t('删除备注'), icon: icon('sticky-note'), danger: true, act: () => void op({ op: 'setMemo', id: tabId, memo: null }) },
      { label: t('在本组新建标签'), icon: icon('plus'), act: () => promptNewTabInGroup(ctx.group.id) },
      // 环境变量/cc 配置改完后就地换个新 PTY 生效，标签与会话都不动
      ...(suspended ? [] : [{ label: t('重新加载标签页'), icon: icon('rotate-ccw'), act: () => reloadTab(tabId) }]),
      ...(!suspended && ctx.tab.autoLaunchCC && !isChildId(tabId)
        ? [{ label: t('挂起会话'), icon: icon('memory-stick'), act: () => suspendTab(tabId) }]
        : []),
      { label: t('复制标签页信息'), icon: icon('copy'), act: () => void copyTabInfo(tabId) },
      { sep: true },
      { label: t('关闭标签'), icon: icon('close'), danger: true, act: () => closeTab(tabId) }
    ],
    x,
    y
  )
}

/** 把标签页的分组、目录、会话等信息拼成多行文字写进剪贴板 */
async function copyTabInfo(tabId: string): Promise<void> {
  const ctx = findTab(tabId)
  if (!ctx) {
    return
  }
  const { group, tab } = ctx
  const lines = [t('分组 / 标签：{0} / {1}', group.name, tab.name)]
  if (group.cwd) {
    lines.push(t('目录：{0}', group.cwd))
  }
  const agent = remoteAgentOf(tab)
  const sessionId = tab.activeSessionId
  if (agent) {
    lines.push(t('智能体：{0}', agentLabel(agent)))
  }
  if (agent && sessionId) {
    lines.push(t('会话 ID：{0}', sessionId))
    const resume =
      agent === 'codex'
        ? `codex resume ${sessionId}`
        : agent === 'pi'
          ? `pi --session-id ${sessionId}`
          : agent === 'agy'
            ? `agy --resume ${sessionId}`
            : `claude --resume ${sessionId}`
    lines.push(t('恢复命令：{0}', group.cwd ? `cd "${group.cwd}" && ${resume}` : resume))
    const file = await window.term.sessionPath(sessionId, agent, group.cwd)
    if (file) {
      lines.push(t('会话记录：{0}', file))
    }
  }
  if (tab.memo) {
    lines.push(t('备注：{0}', tab.memo))
  }
  const text = lines.join('\n')
  let ok = false
  try {
    ok = await window.term.writeClipboard(text)
  } catch {}
  if (!ok) {
    try {
      await navigator.clipboard.writeText(text)
      ok = true
    } catch {}
  }
  toast(ok ? t('已复制标签页信息') : t('复制失败'))
}

// 备注编辑弹窗：关闭即保存（含首次添加的空文本——空备注也算"有备注"，图标照常显示，删除只走右键）
export function openTabMemoEditor(tabId: string, x: number, y: number): void {
  const ctx = findTab(tabId)
  if (!ctx) return
  openMemoEditor({
    x,
    y,
    text: ctx.tab.memo ?? '',
    onSave: (text) => {
      const c = findTab(tabId)
      // 没改动不动状态；首次添加时 memo 还是 undefined，空文本也会落成空备注（右键项随之切到「删除备注」）
      if (!c || c.tab.memo === text) return
      void op({ op: 'setMemo', id: tabId, memo: text })
    }
  })
}

export function getGroupViews(): GroupView[] {
  return groups.map((g) => ({
    id: g.id,
    name: g.name,
    cwd: g.cwd,
    collapsed: g.collapsed,
    tabs: g.tabs
  }))
}

export function reorderGroups(ids: string[]): void {
  void op({ op: 'reorderGroups', ids })
}

// 历史标签页：近 7 天关闭的标签，按关闭时间倒序
const HISTORY_DAYS = 7

function historyEntryOf(x: TabRec): HistoryEntry {
  const g = store.groups.find((y) => y.id === x.groupId)
  return {
    tabId: x.id,
    tabName: x.name,
    groupName: g?.name ?? '',
    cwd: g?.cwd ?? '',
    autoLaunchCC: x.autoLaunchCC,
    sessions: sessionsOfStack(x.stack),
    activeSessionId: x.stack[0],
    memo: x.memo,
    openedAt: x.openedAt,
    lastSeenAt: x.closedAt ?? x.lastSeenAt
  }
}


// 重新打开历史标签页：沿用原 id、原分组与会话栈
// 正在重新打开的标签页：Ctrl+P 不关窗时连按两次不重复打开
const reopening = new Set<string>()

export async function restoreFromHistory(entry: HistoryEntry): Promise<void> {
  if (findTab(entry.tabId)) {
    activateTab(entry.tabId)
    return
  }
  if (reopening.has(entry.tabId)) return
  reopening.add(entry.tabId)
  try {
    await op({ op: 'reopenTab', id: entry.tabId })
    const rec = tabRec(entry.tabId)
    const g = rec ? liveGroup(rec.groupId) : null
    if (!rec || !g) return
    await openNewTab(mountTab(g, rec))
  } finally {
    reopening.delete(entry.tabId)
  }
}

// ── Ctrl+P 全局搜索 ────────────────────────────────────────────────

const QUICK_LIMIT = 50

function groupLabelOf(rec: TabRec): string {
  return store.groups.find((g) => g.id === rec.groupId)?.name ?? ''
}

// 智能体标签页属于哪个智能体：跟主会话走，还没有会话时按新建时选的
function agentOfTab(rec: TabRec): AgentKind {
  const top = rec.stack[0] ? store.sessions.find((x) => x.id === rec.stack[0]) : undefined
  return top ? (top.agent ?? 'claude') : (rec.agent ?? 'claude')
}

function tabItem(rec: TabRec, hl?: Range[], sub?: string): QuickItem {
  return {
    key: 'tab:' + rec.id,
    kind: rec.autoLaunchCC ? 'agent' : 'terminal',
    icon: rec.autoLaunchCC ? agentOfTab(rec) : 'square-terminal',
    title: rec.name,
    titleHl: hl,
    sub: sub ?? groupLabelOf(rec),
    closedAt: rec.closedAt,
    act: () => {
      if (rec.closedAt) {
        void restoreFromHistory(historyEntryOf(rec))
      } else {
        activateTab(rec.id)
      }
    }
  }
}

/** 未输入关键字时：今天 / 昨天 / 近 7 天关闭的标签页，按「智能体」「终端」开关筛选 */
export function getQuickHistory(scopes: Settings['searchScopes']): QuickGroup[] {
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const yesterday = today - 86_400_000
  const since = Date.now() - HISTORY_DAYS * 86_400_000
  const buckets: QuickGroup[] = [
    { label: t('今天'), items: [] },
    { label: t('昨天'), items: [] },
    { label: t('近 7 天'), items: [] }
  ]
  const closed = store.tabs
    .filter((x) => x.closedAt && Date.parse(x.closedAt) >= since)
    .filter((x) => (x.autoLaunchCC ? scopes.agent : scopes.terminal))
    .sort((a, b) => (b.closedAt ?? '').localeCompare(a.closedAt ?? ''))
  for (const rec of closed) {
    const ts = Date.parse(rec.closedAt!)
    const b = ts >= today ? 0 : ts >= yesterday ? 1 : 2
    buckets[b].items.push(tabItem(rec))
  }
  return buckets.filter((b) => b.items.length > 0)
}

// 从搜索结果打开会话：在跑就切过去；在打开的标签页里且是栈顶就切到该标签页，否则在下一层打开；
// 属于历史标签页就重开该标签页并设为主会话
async function openSessionFromSearch(sessionId: string, rec: TabRec): Promise<void> {
  if (focusIfRunning(sessionId)) return
  if (!rec.closedAt) {
    if (rec.stack[0] === sessionId) {
      activateTab(rec.id)
    } else {
      await openSessionNested(rec.id, sessionId)
    }
    return
  }
  if (findTab(rec.id) || reopening.has(rec.id)) return
  reopening.add(rec.id)
  try {
    await op({ op: 'reopenTab', id: rec.id, top: sessionId })
    const fresh = tabRec(rec.id)
    const g = fresh ? liveGroup(fresh.groupId) : null
    if (!fresh || !g) return
    await openNewTab(mountTab(g, fresh))
  } finally {
    reopening.delete(rec.id)
  }
}

// 从搜索结果打开分组：有打开的标签页就切过去并在侧栏定位，没有就新建一个标签页
async function openGroupFromSearch(groupId: string): Promise<void> {
  const g = findGroup(groupId)
  if (g && g.tabs.length > 0) {
    if (activeContext()?.group !== g) activateTab(g.tabs[0].id)
    await locateActiveTab()
    return
  }
  if (!store.groups.some((x) => x.id === groupId)) return
  await openNewTab(await createTab(groupId, 'A', 'terminal'))
}

/** 输入关键字后：按搜索类别分组列出结果 */
export function quickSearch(query: string, scopes: Settings['searchScopes']): QuickGroup[] {
  const q = query.trim()
  if (!q) return []
  const out: QuickGroup[] = []
  const rank = <T,>(list: { v: T; score: number }[]): T[] =>
    list.sort((a, b) => b.score - a.score).slice(0, QUICK_LIMIT).map((x) => x.v)

  // 打开的标签页排在历史标签页前面，同一档内按匹配度
  const rankOpenFirst = (list: { v: QuickItem; score: number }[]): QuickItem[] =>
    list
      .sort((a, b) => Number(!!a.v.closedAt) - Number(!!b.v.closedAt) || b.score - a.score)
      .slice(0, QUICK_LIMIT)
      .map((x) => x.v)

  if (scopes.group) {
    const hits: { v: QuickItem; score: number }[] = []
    for (const g of store.groups) {
      const r = fuzzySearch(q, [g.name])
      if (!r) continue
      hits.push({
        v: {
          key: 'group:' + g.id,
          kind: 'group',
          icon: 'folder',
          title: g.name,
          titleHl: r.highlights[0],
          sub: g.cwd,
          enterGroup: store.tabs.some((x) => x.groupId === g.id) ? { id: g.id, name: g.name } : undefined,
          act: () => void openGroupFromSearch(g.id)
        },
        score: r.score
      })
    }
    if (hits.length > 0) out.push({ label: t('分组'), items: rank(hits) })
  }

  // 智能体：标签页名字或主会话标题命中列标签页本身；栈里其余会话各列一行，同一会话只列一次
  if (scopes.agent) {
    const hits: { v: QuickItem; score: number }[] = []
    const seen = new Set<string>()
    const ordered = store.tabs
      .filter((x) => x.autoLaunchCC)
      .sort((a, b) => Number(!!a.closedAt) - Number(!!b.closedAt))
    for (const rec of ordered) {
      // sessionsOfStack 按从旧到新排，主会话是 stack[0]
      const sessions = sessionsOfStack(rec.stack)
      const top = sessions.find((x) => x.sessionId === rec.stack[0])
      const rest = sessions.filter((x) => x !== top)
      const topTitle = top ? sessionTitle(top, sessions, rec.name) : ''
      if (top) seen.add(top.sessionId)
      const r = fuzzySearch(q, [rec.name, topTitle])
      if (r) {
        const sub = topTitle && topTitle !== rec.name ? `${groupLabelOf(rec)} · ${topTitle}` : groupLabelOf(rec)
        hits.push({ v: tabItem(rec, r.highlights[0], sub), score: r.score })
      }
      for (const sess of rest) {
        if (seen.has(sess.sessionId)) continue
        seen.add(sess.sessionId)
        const title = sessionTitle(sess, sessions, rec.name)
        const rs = fuzzySearch(q, [title])
        if (!rs) continue
        hits.push({
          v: {
            key: 'sess:' + sess.sessionId,
            kind: 'session',
            icon: sess.agent ?? 'claude',
            title,
            titleHl: rs.highlights[0],
            sub: `${groupLabelOf(rec)} · ${rec.name}`,
            closedAt: rec.closedAt,
            act: () => void openSessionFromSearch(sess.sessionId, rec)
          },
          score: rs.score
        })
      }
    }
    if (hits.length > 0) out.push({ label: t('智能体'), items: rankOpenFirst(hits) })
  }

  if (scopes.terminal) {
    const hits: { v: QuickItem; score: number }[] = []
    for (const rec of store.tabs) {
      if (rec.autoLaunchCC) continue
      const r = fuzzySearch(q, [rec.name])
      if (r) hits.push({ v: tabItem(rec, r.highlights[0]), score: r.score })
    }
    if (hits.length > 0) out.push({ label: t('终端'), items: rankOpenFirst(hits) })
  }

  if (scopes.path) {
    const hits: { v: QuickItem; score: number }[] = []
    const seen = new Set<string>()
    for (const g of store.groups) {
      // 同一目录的正反斜杠、大小写写法只列一次
      const key = g.cwd.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
      if (!g.cwd || seen.has(key)) continue
      seen.add(key)
      const r = fuzzySearch(q, [g.cwd])
      if (!r) continue
      hits.push({
        v: {
          key: 'path:' + g.cwd,
          kind: 'path',
          icon: 'map-pin',
          title: g.cwd,
          titleHl: r.highlights[0],
          sub: g.name,
          act: () => void openHereWithPath(g.cwd)
        },
        score: r.score
      })
    }
    if (hits.length > 0) out.push({ label: t('路径'), items: rank(hits) })
  }
  return out
}

/** 进入分组后：列出该分组的标签页，有关键字时按标签页名字与主会话标题筛选 */
export function quickGroupTabs(groupId: string, query: string): QuickGroup[] {
  const q = query.trim()
  const recs = store.tabs.filter((x) => x.groupId === groupId)
  // 打开的按侧栏顺序，已关闭的按关闭时间倒序
  const order = findGroup(groupId)?.tabs.map((x) => x.id) ?? []
  const opened = recs.filter((x) => !x.closedAt).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
  const closed = recs
    .filter((x) => x.closedAt)
    .sort((a, b) => Date.parse(b.closedAt!) - Date.parse(a.closedAt!))
  const pick = (list: TabRec[]): QuickItem[] => {
    const items: QuickItem[] = []
    for (const rec of list) {
      const sessions = sessionsOfStack(rec.stack)
      const top = sessions.find((x) => x.sessionId === rec.stack[0])
      const topTitle = top ? sessionTitle(top, sessions, rec.name) : ''
      const sub = topTitle && topTitle !== rec.name ? topTitle : ''
      if (!q) {
        items.push(tabItem(rec, undefined, sub))
        continue
      }
      const r = fuzzySearch(q, [rec.name, topTitle])
      if (r) {
        items.push(tabItem(rec, r.highlights[0], sub))
      }
    }
    return items
  }
  return [
    { label: t('已打开'), items: pick(opened) },
    { label: t('已关闭'), items: pick(closed) }
  ].filter((g) => g.items.length > 0)
}

// 标签拖拽（Sidebar/Toolbar 共用）：自定义 MIME 传 tabId，只用于同分组内排序
export const TAB_DND_MIME = 'application/x-claude-tab'

export function setTabDragData(e: { dataTransfer: DataTransfer | null }, tabId: string): void {
  if (!e.dataTransfer) {
    return
  }
  e.dataTransfer.effectAllowed = 'move'
  e.dataTransfer.setData(TAB_DND_MIME, tabId)
}

// 同分组内标签拖动排序（顶部水平标签栏使用）
export function moveTabWithinGroup(tabId: string, targetTabId: string, before: boolean): void {
  if (tabId === targetTabId) return
  const src = findTab(tabId)
  const dst = findTab(targetTabId)
  if (!src || !dst || src.group !== dst.group) return
  const ids = src.group.tabs.map((x) => x.id).filter((x) => x !== tabId)
  const toIdx = ids.indexOf(targetTabId) + (before ? 0 : 1)
  ids.splice(toIdx, 0, tabId)
  void op({ op: 'reorderTabs', groupId: src.group.id, ids })
}

/** 判断源分组的标签是否允许拖入目标分组（同组排序或同工作目录跨组） */
export function canMoveTabToGroup(srcGroupId: string, targetGroupId: string): boolean {
  if (srcGroupId === targetGroupId) {
    return true
  }
  const src = groups.find((g) => g.id === srcGroupId)
  const dst = groups.find((g) => g.id === targetGroupId)
  if (!src || !dst) {
    return false
  }
  return isSameCwd(src.cwd, dst.cwd, IS_WIN_PLATFORM)
}

/** 将标签移动到指定分组（同组内走排序，不同组要求同工作目录且自动展开目标分组） */
export function moveTabToGroup(tabId: string, targetGroupId: string, targetTabId?: string, before?: boolean): void {
  const src = findTab(tabId)
  const dst = groups.find((g) => g.id === targetGroupId)
  if (!src || !dst) {
    return
  }
  if (src.group.id === dst.id) {
    if (targetTabId) {
      moveTabWithinGroup(tabId, targetTabId, before === true)
    }
    return
  }
  if (!isSameCwd(src.group.cwd, dst.cwd, IS_WIN_PLATFORM)) {
    return
  }
  void op({ op: 'moveTab', tabId, targetGroupId, targetTabId, before })
}

export async function preBoot(): Promise<void> {
  settings = await window.term.loadSettings()
  // 语言尽早定死：后续动态渲染的 t() 都依赖它
  setLanguage(settings.language)
  // macOS 红绿灯 / 自绘窗口按钮的显隐由 body.platform-* 的 CSS 适配
  document.body.classList.add(window.term.platform === 'darwin' ? 'platform-mac' : 'platform-win')
  await loadBundledFonts()
}

// 启动恢复：按 store 重建上次打开的分组与标签页，并起 PTY（cc 标签按主会话 --resume）
async function restoreOpenTabs(): Promise<void> {
  const tabs: TerminalTab[] = []
  for (const gr of store.groups) {
    if (gr.closed) continue
    liveGroup(gr.id)
    for (const id of gr.tabIds) {
      const rec = tabRec(id)
      if (!rec || rec.closedAt) continue
      const g = liveGroup(gr.id)
      if (g) tabs.push(mountTab(g, rec))
    }
  }
  if (tabs.length === 0) return
  const want = store.activeTabId && tabs.some((x) => x.id === store.activeTabId) ? store.activeTabId : tabs[0].id
  activeTabId = want
  activateUI(want)
  // 只起当前标签，其余等首次激活
  for (const x of tabs) {
    if (x.id !== want) lazyTabs.add(x.id)
    if (x.autoLaunchCC) {
      awaitingResume.add(x.id)
      window.term.clearTabState(x.id)
    }
  }
  await spawnTabPty(tabs.find((x) => x.id === want)!)
}

// initApp：组件树挂载后跑一次。
export async function initApp(): Promise<void> {
  await hostsReady

  // ─── PTY 全局路由 ───────────────────────────────────────────────
  const offData = window.term.onData((id, data) => {
    for (const t of allTabs()) {
      if (t.ptyId !== id) continue
      const lw = launchWatch.get(t.id)
      if (lw?.sawAgent) armLaunchQuiet(lw)
      return t.writeFromPty(data)
    }
  })
  const offExit = window.term.onExit((id, exitCode) => {
    fgByPty.delete(id)
    for (const t of allTabs()) if (t.ptyId === id) return t.handlePtyExit(exitCode)
  })
  // 远程访问：开关状态决定是否推标签页；手机要屏幕快照时取缓冲区末尾的文字
  window.term.onRemoteBrief(setRemoteEnabled)
  void window.term.remoteBrief().then(setRemoteEnabled)
  window.term.onRemoteResume((tabId) => void resumeTab(tabId))
  window.term.onRemoteAction((action) => void handleRemoteAction(action))
  // 手机打开了启动后还没点开过的标签页：在电脑上切过去，终端照常拉起
  window.term.onRemoteWake((tabId) => {
    if (lazyTabs.has(tabId)) {
      activateTab(tabId)
    }
  })
  window.term.onRemoteScreenReq((tabId) => {
    const hit = findTab(tabId)
    if (hit) {
      window.term.remotePushScreen(tabId, hit.tab.tailLines(200))
    }
  })
  const offForeground = window.term.onForeground((id, info) => {
    const prev = fgByPty.get(id)
    fgByPty.set(id, info)
    const lt = allTabs().find((t) => t.ptyId === id)
    const lw = lt ? launchWatch.get(lt.id) : undefined
    if (lt && lw?.sent) {
      if (info.program === lw.agent) {
        if (!lw.sawAgent) armLaunchQuiet(lw)
        lw.sawAgent = true
      } else if (lw.sawAgent && info.atPrompt) {
        endLaunchScreen(lt.id)
      }
    }
    // 智能体退回提示符时还挂着「运行中」（如 Codex 请求出错不发 Stop）→ 降回空闲
    if (info.atPrompt && (prev?.program === 'claude' || prev?.program === 'codex' || prev?.program === 'pi' || prev?.program === 'agy')) {
      const tab = allTabs().find((t) => t.ptyId === id)
      if (tab && (tab.status === 'busy' || tab.status === 'sub-running')) {
        tab.status = 'idle'
        tab.note = undefined
        window.term.clearTabState(tab.id)
      }
    }
    refreshUI()
  })
  // 渲染层重新加载后，主进程只推变化，先拉一次全量
  for (const [id, info] of Object.entries(await window.term.foregroundAll())) fgByPty.set(Number(id), info)

  // ─── store 快照（会话栈由主进程按会话事件维护后推过来） ───────────
  const offStore = window.term.onStoreChanged((snap) => applySnapshot(snap))

  // ─── 会话事件：只做渲染层收尾 ─────────────────────────────────────
  const offSession = window.term.onSessionEvent((ev) => {
    // cc 已起来 → 提前释放启动闸门坑位（晚于兜底超时到达则为 no-op）
    ccGateRelease(ev.tabId)
    const ctx = findTab(ev.tabId)
    if (!ctx) return
    // SessionStart 到达即 cc 刚起了会话 → 标记活跃。cc 退出后由 onShellCommand 翻回 false。
    ctx.tab.ccActive = true
    refreshUI()
    void refreshSessionMeta(ctx.tab)
    // cc 里 /resume 了一个正在别处运行的会话：事后提醒，不强制关闭
    const other = runningTabOf(ev.sessionId, ev.tabId)
    if (other && !isConfirmOpen()) {
      confirmDialog({
        title: t('该会话已在「{0}」中运行', other.name),
        message: t('两处同时运行同一会话会交替写入同一份对话记录。'),
        okLabel: t('切过去'),
        onOk: () => activateTab(other.id)
      })
    }
  })

  // ─── 状态徽标事件 ───────────────────────────────────────────────
  const offState = window.term.onStateEvent((ev) => {
    const ctx = findTab(ev.tabId)
    if (!ctx || isSuspended(ctx.tab)) return
    // StopFailure 的错误分类优先出中文短句；分类缺失/不认识时退回 cc 原文（英文长句，截断显示）
    if (ev.state === 'error') {
      ctx.tab.status = 'error'
      ctx.tab.note = errorNote(ev.errorKind, ev.message)
      if (ev.tabId === downgradeTabId) clearDowngradeTimer()
      refreshUI(true)
      return
    }
    // 外部 hook 不许把 done/attention 盖成 idle——降级是渲染层倒计时的独占权；
    // 否则 cc 的 idle_prompt 会把绿点静默盖成灰点（历史翻过车，此闸防回归）
    if (ev.state === 'idle' && (ctx.tab.status === 'done' || ctx.tab.status === 'attention')) {
      return
    }
    ctx.tab.status = ev.state
    ctx.tab.note = ev.message
    // 一轮结束：首条消息、/rename 标题可能刚写进对话记录
    if (ev.state === 'done') {
      void refreshSessionMeta(ctx.tab)
    }
    // 状态变了 → 重置该 tab 之前未触发的降级；若仍是当前 tab 且新态需降级，重启倒计时
    if (ev.tabId === downgradeTabId) clearDowngradeTimer()
    if (activeTabId === ev.tabId) maybeStartDowngrade(ev.tabId, ev.state)
    refreshUI(true)
  })

  // 查看降级的焦点门（见 maybeStartDowngrade 注释）
  window.addEventListener('blur', clearDowngradeTimer)
  window.addEventListener('focus', resumeDowngradeIfNeeded)

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeSearchOverlay()
    }
    // Ctrl+P：全局搜索；终端里 xterm 已放行该键，事件照常冒泡到这里
    if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === 'p' || e.key === 'P')) {
      e.preventDefault()
      toggleQuickOpen()
    }
    // Ctrl+F 兜底：终端聚焦时由 TerminalTab 键处理器开搜索，这里补焦点在侧栏等处的情况
    if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === 'f' || e.key === 'F')) {
      const t = e.target as HTMLElement
      if (!(t instanceof HTMLInputElement) && !t.closest?.('[contenteditable="true"]')) {
        e.preventDefault()
        openSearchOverlay()
      }
    }
    if (e.ctrlKey && e.key === 'Tab') {
      e.preventDefault()
      const all = allTabs()
      if (all.length < 2) return
      const idx = all.findIndex((t) => t.id === activeTabId)
      const next = e.shiftKey ? all[(idx - 1 + all.length) % all.length] : all[(idx + 1) % all.length]
      activateTab(next.id)
    }
  })

  window.addEventListener('beforeunload', () => {
    offData()
    offExit()
    offForeground()
    offStore()
    offSession()
    offState()
    for (const t of allTabs()) t.dispose()
  })

  window.term.onWindowCloseRequest(() => {
    if (isConfirmOpen()) return // 已有确认弹窗在显示，忽略重复触发
    const busy = busyCountOf(allTabs())
    confirmDialog({
      title: t('确认关闭 CC Terminal？'),
      message: busy > 0
        ? t('其中 <b>{0}</b> 个标签正在运行或待决策，关闭会立即中断。', busy)
        : '',
      okLabel: t('关闭'),
      onOk: () => window.term.winConfirmClose()
    })
  })

  // ─── 启动恢复 ───────────────────────────────────────────────────
  applySnapshot(await window.term.storeLoad())
  await restoreOpenTabs()
  refreshUI()
  window.term.floaterSetEnabled(settings.showFloater)
  if (settings.showFloater) pushFloaterCounts()
  // 悬浮窗右键"隐藏"后主进程已落盘 showFloater=false，这里同步内存副本
  window.term.onFloaterHidden(() => {
    if (!settings.showFloater) return
    settings = { ...settings, showFloater: false }
  })
  // second-instance 的 open-here：主进程解析 argv 后推 path 过来
  window.term.onOpenHere((p) => {
    void openHereWithPath(p)
  })
  // 首次启动的 --open-here 用 invoke 主动拉：send 推送会在监听器注册前送达被丢
  try {
    const pending = await window.term.consumePendingOpenHere()
    for (const p of pending) void openHereWithPath(p)
  } catch {}
}
