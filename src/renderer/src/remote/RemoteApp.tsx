// 远程网页：响应式双栏（电脑）/ 单栏（手机）、手动配对、分组与标签页完整管理
import { useEffect, useState } from 'react'
import type { AgentKind } from '../../../shared/store-types'
import type { RemoteDirEntry, RemoteGroup, RemoteTab, RemoteTabKind } from '../../../shared/remote'
import { setLanguage, t } from '../i18n'
import { icon } from '../svg-icons'
import { statusGradientId, statusIconHtml } from '../lib/status-icon'
import { conn, type ConnState } from './conn'
import { applyLook } from './look'
import { TabPage } from './TabPage'
import { fgIcon, previewLine, relTime, statusText } from './ui'

// 置顶的状态：需要关注、出错
const PINNED = new Set(['attention', 'error'])
// 这几种状态在摘要位置直接显示状态文字
const LOUD = new Set(['busy', 'sub-running', 'attention', 'error'])

const KIND_LABEL: Record<RemoteTabKind, string> = {
  terminal: '终端',
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  agy: 'Antigravity'
}

/** 路径最后一段作为默认分组名 */
function guessGroupName(path: string): string {
  const drive = /^([a-zA-Z]):[\\/]?$/.exec(path.trim())
  if (drive) {
    return `${drive[1].toUpperCase()} 盘`
  }
  const segs = path.split(/[\\/]+/).filter(Boolean)
  return segs[segs.length - 1] ?? path
}

/** 宽屏双栏判断（>= 840px） */
function useWide(): boolean {
  const [wide, setWide] = useState(() => window.matchMedia('(min-width: 840px)').matches)
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 840px)')
    const onChange = (): void => setWide(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return wide
}

/** 连不上时的整页提示，支持电脑/手机直接粘贴配对码或链接 */
function StatusScreen(props: { state: ConnState }) {
  const [code, setCode] = useState('')
  const needPair = props.state === 'unpaired' || props.state === 'denied' || props.state === 'pairfail'
  const text: Record<string, string> = {
    connecting: t('正在连接…'),
    offline: t('正在重新连接…'),
    unpaired: t('请扫码或粘贴配对码'),
    denied: t('设备已吊销，请重新配对'),
    pairfail: t('配对码已失效，请重新生成'),
    version: t('版本不一致，请刷新页面')
  }
  const submit = (): void => {
    if (conn.pairWithCode(code)) {
      setCode('')
    }
  }
  return (
    <div className="rm-status" data-testid="rm-status" data-state={props.state}>
      <span
        className="rm-status-ic"
        data-testid="rm-status-ic"
        dangerouslySetInnerHTML={{ __html: icon('smartphone', { size: 28, stroke: 1.5 }) }}
      />
      <p data-testid="rm-status-text">{text[props.state] ?? ''}</p>
      {needPair && (
        <form
          className="rm-pair-form"
          data-testid="rm-pair-form"
          onSubmit={(e) => {
            e.preventDefault()
            submit()
          }}
        >
          <input
            className="rm-input"
            value={code}
            placeholder={t('配对码或链接')}
            aria-label={t('配对码或链接')}
            data-testid="rm-pair-input"
            onChange={(e) => setCode(e.target.value)}
          />
          <button type="submit" className="rm-btn" disabled={!code.trim()} data-testid="rm-pair-submit">
            {t('连接')}
          </button>
        </form>
      )}
      {props.state === 'version' && (
        <button type="button" className="rm-btn" data-testid="rm-status-reload" onClick={() => location.reload()}>
          {t('刷新')}
        </button>
      )}
    </div>
  )
}

function TabRow(props: {
  tab: RemoteTab
  group?: string
  active?: boolean
  now: number
  testId: string
  onOpen: () => void
}) {
  const { tab } = props
  const loud = LOUD.has(tab.status)
  const sub = loud ? (tab.status === 'error' && tab.note ? tab.note : statusText(tab.status)) : tab.preview ? previewLine(tab.preview) : ''
  return (
    <button
      type="button"
      className={'rm-row' + (tab.child ? ' child' : '') + (props.active ? ' active' : '')}
      data-testid={props.testId}
      onClick={props.onOpen}
    >
      <span
        className={`rm-fg st-${tab.status}`}
        data-testid={`${props.testId}-fg`}
        dangerouslySetInnerHTML={{
          __html: statusIconHtml(icon(fgIcon(tab.fg), { size: 18 }), tab.status, statusGradientId('rm-fg', tab.id))
        }}
      />
      <span className="rm-row-main" data-testid={`${props.testId}-main`}>
        <span className="rm-row-top" data-testid={`${props.testId}-top`}>
          <span className="rm-row-name" data-testid={`${props.testId}-name`}>
            {tab.name}
          </span>
          {props.group && (
            <span className="rm-row-group" data-testid={`${props.testId}-group`}>{props.group}</span>
          )}
          {tab.at != null && (
            <span className="rm-row-time" data-testid={`${props.testId}-time`}>{relTime(tab.at, props.now)}</span>
          )}
        </span>
        {sub && (
          <span className={'rm-row-sub' + (loud ? ` st-${tab.status}` : '')} data-testid={`${props.testId}-sub`}>
            {sub}
          </span>
        )}
      </span>
    </button>
  )
}

/** 每分钟刷新一次，让「n 分钟前」跟着走 */
function useNow(): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60000)
    return () => window.clearInterval(timer)
  }, [])
  return now
}

/** 新建分组弹窗（含本机目录浏览器） */
function NewGroupModal(props: {
  agents: AgentKind[]
  defaultCwd: string
  onClose: () => void
  onCreated: (tabId?: string) => void
}) {
  const [cwd, setCwd] = useState(props.defaultCwd)
  const [name, setName] = useState(() => guessGroupName(props.defaultCwd))
  const [nameEdited, setNameEdited] = useState(false)
  const [tabName, setTabName] = useState('A')
  const [kind, setKind] = useState<RemoteTabKind>(props.agents[0] ?? 'terminal')
  const [browsing, setBrowsing] = useState(false)
  const [dirs, setDirs] = useState<RemoteDirEntry[]>([])
  const [parentDir, setParentDir] = useState<string | null>(null)
  const [drives, setDrives] = useState<string[]>([])
  const [fsError, setFsError] = useState('')
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  const kinds: RemoteTabKind[] = ['terminal', ...props.agents]

  const loadDir = async (target?: string): Promise<void> => {
    setFsError('')
    const res = await conn.listDirs(target)
    if (res.path) {
      setCwd(res.path)
      if (!nameEdited) {
        setName(guessGroupName(res.path))
      }
    }
    setParentDir(res.parent)
    setDirs(res.dirs)
    setDrives(res.drives ?? [])
    if (res.error) {
      setFsError(res.error)
    }
  }

  const submit = async (): Promise<void> => {
    if (!cwd.trim()) {
      return
    }
    setSubmitting(true)
    setError('')
    const res = await conn.sendAction({
      t: 'group.create',
      cwd: cwd.trim(),
      name: name.trim() || guessGroupName(cwd),
      tabName: tabName.trim() || 'A',
      kind
    })
    setSubmitting(false)
    if (!res.ok) {
      setError(res.error || t('创建失败'))
      return
    }
    props.onCreated(res.tabId)
  }

  return (
    <div className="rm-modal-mask" data-testid="rm-newgroup-mask" onClick={props.onClose}>
      <div className="rm-modal rm-modal-lg" data-testid="rm-newgroup-modal" onClick={(e) => e.stopPropagation()}>
        <div className="rm-modal-title" data-testid="rm-newgroup-title">{t('新建分组')}</div>
        <label className="rm-field-label" data-testid="rm-newgroup-cwd-label">{t('工作目录')}</label>
        <div className="rm-cwd-row" data-testid="rm-newgroup-cwd-row">
          <input
            className="rm-input"
            value={cwd}
            data-testid="rm-newgroup-cwd"
            onChange={(e) => {
              const v = e.target.value
              setCwd(v)
              if (!nameEdited) {
                setName(guessGroupName(v))
              }
            }}
          />
          <button
            type="button"
            className="rm-btn-sec"
            data-testid="rm-newgroup-browse"
            onClick={() => {
              const next = !browsing
              setBrowsing(next)
              if (next) {
                void loadDir(cwd)
              }
            }}
          >
            {browsing ? t('收起') : t('浏览')}
          </button>
        </div>

        {browsing && (
          <div className="rm-fs" data-testid="rm-fs">
            {drives.length > 0 && (
              <div className="rm-fs-drives" data-testid="rm-fs-drives">
                {drives.map((d, i) => (
                  <button
                    key={d}
                    type="button"
                    className={'rm-chip' + (cwd.toUpperCase().startsWith(d.toUpperCase()) ? ' active' : '')}
                    data-testid={`rm-fs-drive-${i}`}
                    onClick={() => void loadDir(d)}
                  >
                    {d}
                  </button>
                ))}
              </div>
            )}
            <div className="rm-fs-list" data-testid="rm-fs-list">
              {parentDir && (
                <button
                  type="button"
                  className="rm-fs-item"
                  data-testid="rm-fs-up"
                  onClick={() => void loadDir(parentDir)}
                >
                  ..
                </button>
              )}
              {dirs.map((d, i) => (
                <button
                  key={d.path}
                  type="button"
                  className="rm-fs-item"
                  data-testid={`rm-fs-dir-${i}`}
                  onClick={() => void loadDir(d.path)}
                >
                  {d.name}
                </button>
              ))}
              {fsError && <div className="rm-err-text" data-testid="rm-fs-err">{fsError}</div>}
            </div>
          </div>
        )}

        <div className="rm-grid-2" data-testid="rm-newgroup-names">
          <div data-testid="rm-newgroup-name-wrap">
            <label className="rm-field-label" data-testid="rm-newgroup-name-label">{t('分组名')}</label>
            <input
              className="rm-input"
              value={name}
              data-testid="rm-newgroup-name"
              onChange={(e) => {
                setName(e.target.value)
                setNameEdited(true)
              }}
            />
          </div>
          <div data-testid="rm-newgroup-tab-wrap">
            <label className="rm-field-label" data-testid="rm-newgroup-tab-label">{t('标签名')}</label>
            <input
              className="rm-input"
              value={tabName}
              data-testid="rm-newgroup-tab"
              onChange={(e) => setTabName(e.target.value)}
            />
          </div>
        </div>

        <label className="rm-field-label" data-testid="rm-newgroup-kind-label">{t('类型')}</label>
        <div className="rm-kinds" data-testid="rm-newgroup-kinds">
          {kinds.map((k, i) => (
            <button
              key={k}
              type="button"
              className={'rm-chip' + (kind === k ? ' active' : '')}
              data-testid={`rm-newgroup-kind-${i}`}
              onClick={() => setKind(k)}
            >
              {t(KIND_LABEL[k])}
            </button>
          ))}
        </div>

        {error && <div className="rm-err-text" data-testid="rm-newgroup-err">{error}</div>}

        <div className="rm-modal-actions" data-testid="rm-newgroup-actions">
          <button type="button" className="rm-btn-sec" data-testid="rm-newgroup-cancel" onClick={props.onClose}>
            {t('取消')}
          </button>
          <button
            type="button"
            className="rm-btn"
            disabled={submitting || !cwd.trim()}
            data-testid="rm-newgroup-ok"
            onClick={() => void submit()}
          >
            {t('创建')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** 分组内新建标签页弹窗 */
function NewTabModal(props: {
  group: RemoteGroup
  agents: AgentKind[]
  onClose: () => void
  onCreated: (tabId?: string) => void
}) {
  const defaultName = String.fromCharCode(65 + props.group.tabs.filter((x) => !x.child).length)
  const [name, setName] = useState(defaultName)
  const [kind, setKind] = useState<RemoteTabKind>(props.agents[0] ?? 'terminal')
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const kinds: RemoteTabKind[] = ['terminal', ...props.agents]

  const submit = async (): Promise<void> => {
    setSubmitting(true)
    setError('')
    const res = await conn.sendAction({
      t: 'tab.create',
      groupId: props.group.id,
      name: name.trim() || defaultName,
      kind
    })
    setSubmitting(false)
    if (!res.ok) {
      setError(res.error || t('创建失败'))
      return
    }
    props.onCreated(res.tabId)
  }

  return (
    <div className="rm-modal-mask" data-testid="rm-newtab-mask" onClick={props.onClose}>
      <div className="rm-modal" data-testid="rm-newtab-modal" onClick={(e) => e.stopPropagation()}>
        <div className="rm-modal-title" data-testid="rm-newtab-title">{t('新建标签')} · {props.group.name}</div>
        <label className="rm-field-label" data-testid="rm-newtab-name-label">{t('标签名')}</label>
        <input
          className="rm-input"
          autoFocus
          value={name}
          data-testid="rm-newtab-name"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              void submit()
            }
          }}
        />
        <label className="rm-field-label" data-testid="rm-newtab-kind-label">{t('类型')}</label>
        <div className="rm-kinds" data-testid="rm-newtab-kinds">
          {kinds.map((k, i) => (
            <button
              key={k}
              type="button"
              className={'rm-chip' + (kind === k ? ' active' : '')}
              data-testid={`rm-newtab-kind-${i}`}
              onClick={() => setKind(k)}
            >
              {t(KIND_LABEL[k])}
            </button>
          ))}
        </div>
        {error && <div className="rm-err-text" data-testid="rm-newtab-err">{error}</div>}
        <div className="rm-modal-actions" data-testid="rm-newtab-actions">
          <button type="button" className="rm-btn-sec" data-testid="rm-newtab-cancel" onClick={props.onClose}>
            {t('取消')}
          </button>
          <button
            type="button"
            className="rm-btn"
            disabled={submitting}
            data-testid="rm-newtab-ok"
            onClick={() => void submit()}
          >
            {t('创建')}
          </button>
        </div>
      </div>
    </div>
  )
}

function TabList(props: {
  groups: RemoteGroup[]
  host: string
  activeTabId: string | null
  onOpen: (id: string) => void
  onNewGroup: () => void
  onNewTab: (g: RemoteGroup) => void
  onRenameGroup: (g: RemoteGroup) => void
  onCloseGroup: (g: RemoteGroup) => void
}) {
  const [menuGroupId, setMenuGroupId] = useState<string | null>(null)
  const pinned: Array<{ tab: RemoteTab; group: string }> = []
  for (const g of props.groups) {
    for (const tab of g.tabs) {
      if (PINNED.has(tab.status)) {
        pinned.push({ tab, group: g.name })
      }
    }
  }
  const now = useNow()

  useEffect(() => {
    if (!menuGroupId) {
      return
    }
    const close = (): void => setMenuGroupId(null)
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [menuGroupId])

  return (
    <div className="rm-page rm-list-pane" data-testid="rm-list">
      <header className="rm-head" data-testid="rm-list-head">
        <span className="rm-head-title" data-testid="rm-list-host">{props.host}</span>
        <button
          type="button"
          className="rm-icon-btn rm-head-right"
          aria-label={t('新建分组')}
          title={t('新建分组')}
          data-testid="rm-new-group-btn"
          onClick={props.onNewGroup}
          dangerouslySetInnerHTML={{ __html: icon('plus', { size: 18 }) }}
        />
      </header>
      <div className="rm-scroll" data-testid="rm-list-scroll">
        {pinned.length > 0 && (
          <section className="rm-group rm-pinned" data-testid="rm-pinned">
            <div className="rm-group-head" data-testid="rm-pinned-head">
              <div className="rm-group-name" data-testid="rm-pinned-title">{t('需要处理')}</div>
            </div>
            {pinned.map((p, i) => (
              <TabRow
                key={p.tab.id}
                tab={p.tab}
                group={p.group}
                active={p.tab.id === props.activeTabId}
                now={now}
                testId={`rm-pinned-${i}`}
                onOpen={() => props.onOpen(p.tab.id)}
              />
            ))}
          </section>
        )}
        {props.groups.map((g, gi) => {
          const tabs = g.tabs.filter((x) => !PINNED.has(x.status))
          return (
            <section className="rm-group" key={g.id} data-testid={`rm-group-${gi}`}>
              <div className="rm-group-head" data-testid={`rm-group-${gi}-head`}>
                <div className="rm-group-name" title={g.cwd} data-testid={`rm-group-${gi}-name`}>{g.name}</div>
                <div className="rm-group-acts" data-testid={`rm-group-${gi}-acts`} onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className="rm-mini-btn"
                    aria-label={t('新建标签')}
                    title={t('新建标签')}
                    data-testid={`rm-group-${gi}-add`}
                    onClick={() => props.onNewTab(g)}
                    dangerouslySetInnerHTML={{ __html: icon('plus', { size: 14 }) }}
                  />
                  <button
                    type="button"
                    className="rm-mini-btn"
                    aria-label={t('分组操作')}
                    data-testid={`rm-group-${gi}-more`}
                    onClick={() => setMenuGroupId(menuGroupId === g.id ? null : g.id)}
                    dangerouslySetInnerHTML={{ __html: icon('more-horizontal', { size: 14 }) }}
                  />
                  {menuGroupId === g.id && (
                    <div className="rm-menu" role="menu" data-testid={`rm-group-${gi}-menu`}>
                      <button
                        type="button"
                        className="rm-menu-item"
                        role="menuitem"
                        data-testid={`rm-group-${gi}-rename`}
                        onClick={() => {
                          setMenuGroupId(null)
                          props.onRenameGroup(g)
                        }}
                      >
                        {t('重命名分组')}
                      </button>
                      <button
                        type="button"
                        className="rm-menu-item danger"
                        role="menuitem"
                        data-testid={`rm-group-${gi}-close`}
                        onClick={() => {
                          setMenuGroupId(null)
                          props.onCloseGroup(g)
                        }}
                      >
                        {t('关闭分组')}
                      </button>
                    </div>
                  )}
                </div>
              </div>
              {tabs.map((tab, ti) => (
                <TabRow
                  key={tab.id}
                  tab={tab}
                  active={tab.id === props.activeTabId}
                  now={now}
                  testId={`rm-group-${gi}-tab-${ti}`}
                  onOpen={() => props.onOpen(tab.id)}
                />
              ))}
            </section>
          )
        })}
        {props.groups.length === 0 && (
          <div className="rm-empty" data-testid="rm-list-empty">
            <button type="button" className="rm-btn" data-testid="rm-empty-new-group" onClick={props.onNewGroup}>
              {t('新建分组')}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

export function RemoteApp() {
  const wide = useWide()
  const [state, setState] = useState<ConnState>(conn.state)
  const [groups, setGroups] = useState<RemoteGroup[]>([])
  const [host, setHost] = useState('')
  const [agents, setAgents] = useState<AgentKind[]>([])
  const [defaultCwd, setDefaultCwd] = useState('')
  const [, setLangTick] = useState(0)
  const [tabId, setTabId] = useState<string | null>(null)
  const [newGroupOpen, setNewGroupOpen] = useState(false)
  const [newTabGroup, setNewTabGroup] = useState<RemoteGroup | null>(null)
  const [renameGroup, setRenameGroup] = useState<RemoteGroup | null>(null)
  const [renameGroupVal, setRenameGroupVal] = useState('')
  const [closeGroup, setCloseGroup] = useState<RemoteGroup | null>(null)
  const [busyGroupAct, setBusyGroupAct] = useState(false)

  useEffect(() => {
    const offState = conn.onState(setState)
    const offMsg = conn.on((m) => {
      if (m.t === 'ready') {
        setLanguage(m.lang)
        document.documentElement.lang = m.lang === 'en' ? 'en' : 'zh-CN'
        setHost(m.host)
        setAgents(m.agents ?? [])
        setDefaultCwd(m.defaultCwd ?? '')
        applyLook(m.look)
        setLangTick((n) => n + 1)
      } else if (m.t === 'look') {
        applyLook(m.look)
      } else if (m.t === 'tabs') {
        setGroups(m.groups)
      } else {
      }
    })
    conn.connect()
    // 手机返回键回到列表
    const onPop = (): void => setTabId(null)
    window.addEventListener('popstate', onPop)
    return () => {
      offState()
      offMsg()
      window.removeEventListener('popstate', onPop)
    }
  }, [])

  let tab: RemoteTab | null = null
  for (const g of groups) {
    const hit = g.tabs.find((x) => x.id === tabId)
    if (hit) {
      tab = hit
    }
  }

  // 宽屏且当前无选中标签时，自动选中第一个可用标签
  useEffect(() => {
    if (wide && !tab) {
      const first = groups.flatMap((g) => g.tabs)[0]
      if (first) {
        setTabId(first.id)
      }
    }
  }, [wide, tab, groups])

  const open = (id: string): void => {
    if (!wide) {
      history.pushState({ tab: id }, '')
    }
    setTabId(id)
  }

  const everReady = host !== ''
  if (!everReady) {
    return <StatusScreen state={state} />
  }
  if (state === 'denied' || state === 'version' || state === 'unpaired') {
    return <StatusScreen state={state} />
  }

  const listEl = (
    <TabList
      groups={groups}
      host={host}
      activeTabId={tab?.id ?? null}
      onOpen={open}
      onNewGroup={() => setNewGroupOpen(true)}
      onNewTab={(g) => setNewTabGroup(g)}
      onRenameGroup={(g) => {
        setRenameGroup(g)
        setRenameGroupVal(g.name)
      }}
      onCloseGroup={(g) => setCloseGroup(g)}
    />
  )

  return (
    <div className={'rm-shell' + (wide ? ' wide' : '')} data-testid="rm-shell">
      {state !== 'ready' && (
        <div className="rm-offline" role="status" data-testid="rm-offline">{t('正在重新连接…')}</div>
      )}
      {wide ? (
        <>
          <aside className="rm-sidebar" data-testid="rm-sidebar">{listEl}</aside>
          <main className="rm-main" data-testid="rm-main">
            {tab ? (
              <TabPage
                key={tab.id}
                tab={tab}
                agents={agents}
                showBack={false}
                onBack={() => setTabId(null)}
                onClosed={() => setTabId(null)}
              />
            ) : (
              <div className="rm-empty rm-main-empty" data-testid="rm-main-empty">
                <button type="button" className="rm-btn" data-testid="rm-main-new-group" onClick={() => setNewGroupOpen(true)}>
                  {t('新建分组')}
                </button>
              </div>
            )}
          </main>
        </>
      ) : tab ? (
        <TabPage
          key={tab.id}
          tab={tab}
          agents={agents}
          showBack
          onBack={() => history.back()}
          onClosed={() => setTabId(null)}
        />
      ) : (
        listEl
      )}

      {newGroupOpen && (
        <NewGroupModal
          agents={agents}
          defaultCwd={defaultCwd}
          onClose={() => setNewGroupOpen(false)}
          onCreated={(id) => {
            setNewGroupOpen(false)
            if (id) {
              open(id)
            }
          }}
        />
      )}

      {newTabGroup && (
        <NewTabModal
          group={newTabGroup}
          agents={agents}
          onClose={() => setNewTabGroup(null)}
          onCreated={(id) => {
            setNewTabGroup(null)
            if (id) {
              open(id)
            }
          }}
        />
      )}

      {renameGroup && (
        <div className="rm-modal-mask" data-testid="rm-rgrp-mask" onClick={() => setRenameGroup(null)}>
          <div className="rm-modal" data-testid="rm-rgrp-modal" onClick={(e) => e.stopPropagation()}>
            <div className="rm-modal-title" data-testid="rm-rgrp-title">{t('重命名分组')}</div>
            <input
              className="rm-input"
              autoFocus
              value={renameGroupVal}
              data-testid="rm-rgrp-input"
              onChange={(e) => setRenameGroupVal(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && renameGroupVal.trim()) {
                  setBusyGroupAct(true)
                  void conn.sendAction({ t: 'group.rename', groupId: renameGroup.id, name: renameGroupVal.trim() }).finally(() => {
                    setBusyGroupAct(false)
                    setRenameGroup(null)
                  })
                }
              }}
            />
            <div className="rm-modal-actions" data-testid="rm-rgrp-actions">
              <button type="button" className="rm-btn-sec" data-testid="rm-rgrp-cancel" onClick={() => setRenameGroup(null)}>
                {t('取消')}
              </button>
              <button
                type="button"
                className="rm-btn"
                disabled={busyGroupAct || !renameGroupVal.trim()}
                data-testid="rm-rgrp-ok"
                onClick={() => {
                  setBusyGroupAct(true)
                  void conn.sendAction({ t: 'group.rename', groupId: renameGroup.id, name: renameGroupVal.trim() }).finally(() => {
                    setBusyGroupAct(false)
                    setRenameGroup(null)
                  })
                }}
              >
                {t('确定')}
              </button>
            </div>
          </div>
        </div>
      )}

      {closeGroup && (
        <div className="rm-modal-mask" data-testid="rm-cgrp-mask" onClick={() => setCloseGroup(null)}>
          <div className="rm-modal" data-testid="rm-cgrp-modal" onClick={(e) => e.stopPropagation()}>
            <div className="rm-modal-title" data-testid="rm-cgrp-title">{t('关闭分组「{0}」？', closeGroup.name)}</div>
            <div className="rm-modal-msg" data-testid="rm-cgrp-msg">{t('分组内的全部标签页将同时关闭。')}</div>
            <div className="rm-modal-actions" data-testid="rm-cgrp-actions">
              <button type="button" className="rm-btn-sec" data-testid="rm-cgrp-cancel" onClick={() => setCloseGroup(null)}>
                {t('取消')}
              </button>
              <button
                type="button"
                className="rm-btn danger"
                disabled={busyGroupAct}
                data-testid="rm-cgrp-ok"
                onClick={() => {
                  setBusyGroupAct(true)
                  void conn.sendAction({ t: 'group.close', groupId: closeGroup.id }).finally(() => {
                    setBusyGroupAct(false)
                    setCloseGroup(null)
                  })
                }}
              >
                {t('关闭分组')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
