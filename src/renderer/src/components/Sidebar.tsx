// 侧边栏：工作区分组列表 + 拉条与收起把手。
// 数据全部来自 controller 的 getter，靠 useAppStore 的 rev 驱动重渲染。
import { useRef, useState } from 'react'
import type {
  DragEvent as RDragEvent,
  KeyboardEvent as RKeyboardEvent,
  MouseEvent as RMouseEvent
} from 'react'
import { useAppStore } from '../state/store'
import { openQuickOpen, showMemoTip, hideMemoTip } from '../state/overlays'
import { statusLabel, statusShort } from '../lib/format'
import { icon } from '../svg-icons'
import { t } from '../i18n'
import type { GroupView } from '../controller'
import type { TerminalTab } from '../terminal-tab'
import type { TabStatus } from '../ui-helpers-types'
import { FgIcon } from './FgIcon'
import {
  getGroupViews,
  getActiveTabId,
  getSettings,
  updateSettings,
  patchSettingsLive,
  persistSettings,
  refitActive,
  activateTab,
  closeTab,
  renameTab,
  toggleGroupCollapse,
  setAllGroupsCollapsed,
  openGroupCtx,
  openTabCtx,
  openTabMemoEditor,
  promptNewTabInGroup,
  newGroup,
  reorderGroups,
  locateActiveTab,
  canMoveTabToGroup,
  moveTabToGroup,
  setTabDragData,
  getChildren,
  hasActiveSessions
} from '../controller'

const ORDER: Record<TabStatus, number> = { error: 5, attention: 4, 'sub-running': 3, busy: 2, done: 1, idle: 0 }

// 分组头状态点取组内"最严重"的 tab 状态
function groupStatus(g: GroupView): TabStatus {
  let best: TabStatus = 'idle'
  for (const tab of g.tabs) {
    const s = (tab.status ?? 'idle') as TabStatus
    if (ORDER[s] > ORDER[best]) best = s
  }
  return best
}

export function Sidebar() {
  const rev = useAppStore((s) => s.rev)
  void rev

  const settings = getSettings()
  const groups = getGroupViews()
  const activeTabId = getActiveTabId()

  // 行内重命名中的 tabId
  const [renamingTab, setRenamingTab] = useState<string | null>(null)
  // 分组拖动排序：正在拖的分组 id + 落点标记
  const [dragGroupId, setDragGroupId] = useState<string | null>(null)
  const [dropMark, setDropMark] = useState<{ id: string; before: boolean } | null>(null)
  const dragIdRef = useRef<string | null>(null)
  // 标签拖动：同分组排序 + 同工作目录跨分组移动
  const dragTabRef = useRef<{ tabId: string; groupId: string } | null>(null)
  const [dragTabId, setDragTabId] = useState<string | null>(null)
  const [tabDropMark, setTabDropMark] = useState<{ id: string; before: boolean } | null>(null)
  const [groupTabDropId, setGroupTabDropId] = useState<string | null>(null)

  const sidebarRef = useRef<HTMLElement | null>(null)
  const sidebarResizerRef = useRef<HTMLDivElement | null>(null)

  // 重命名会话期临时值：旧名 / 是否已提交（防 Enter 后 blur 二次提交）
  const renameOldRef = useRef('')
  const renameDoneRef = useRef(true)
  const renameElRef = useRef<HTMLSpanElement | null>(null)

  const startRename = (tabId: string, name: string): void => {
    renameOldRef.current = name
    renameDoneRef.current = false
    renameElRef.current = null
    setRenamingTab(tabId)
  }

  const commitRename = (tabId: string, el: HTMLSpanElement, cancel: boolean): void => {
    if (renameDoneRef.current) return
    renameDoneRef.current = true
    const v = (el.textContent || '').trim()
    setRenamingTab(null)
    // 取消/空值/没改动直接丢弃：编辑 span 靠 key 整体重挂，旧文本自然还原
    if (!cancel && v && v !== renameOldRef.current) renameTab(tabId, v)
  }

  const onGroupDragStart = (e: RDragEvent<HTMLDivElement>, g: GroupView): void => {
    // 编辑中的标签名不抢拖动
    if ((e.target as HTMLElement).closest('[contenteditable="true"]')) {
      e.preventDefault()
      return
    }
    dragIdRef.current = g.id
    setDragGroupId(g.id)
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('text/plain', g.id)
      const head = e.currentTarget.querySelector('.group-head') as HTMLElement | null
      if (head) e.dataTransfer.setDragImage(head, 8, 8)
    }
  }

  const onGroupDragOver = (e: RDragEvent<HTMLDivElement>, g: GroupView): void => {
    if (dragIdRef.current) {
      if (g.id === dragIdRef.current) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
      const rect = e.currentTarget.getBoundingClientRect()
      const before = e.clientY < rect.top + rect.height / 2
      setDropMark((prev) => (prev && prev.id === g.id && prev.before === before ? prev : { id: g.id, before }))
      return
    }
    // 跨分组拖动标签：仅允许放进同工作目录的其它分组
    const d = dragTabRef.current
    if (!d || d.groupId === g.id || !canMoveTabToGroup(d.groupId, g.id)) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
    setTabDropMark(null)
    setGroupTabDropId((prev) => (prev === g.id ? prev : g.id))
  }

  const onGroupDragLeave = (e: RDragEvent<HTMLDivElement>, g: GroupView): void => {
    if (e.relatedTarget && e.currentTarget.contains(e.relatedTarget as Node)) return
    setDropMark((prev) => (prev && prev.id === g.id ? null : prev))
    setGroupTabDropId((prev) => (prev === g.id ? null : prev))
  }

  const onGroupDrop = (e: RDragEvent<HTMLDivElement>, g: GroupView): void => {
    const dragId = dragIdRef.current
    if (dragId) {
      e.preventDefault()
      const before = dropMark != null && dropMark.id === g.id && dropMark.before
      setDropMark(null)
      if (g.id === dragId) return

      const order = groups.map((x) => x.id)
      const fromIdx = order.indexOf(dragId)
      if (fromIdx < 0) return
      order.splice(fromIdx, 1)
      let toIdx = order.indexOf(g.id)
      if (toIdx < 0) return
      if (!before) toIdx += 1
      order.splice(toIdx, 0, dragId)
      reorderGroups(order)
      return
    }
    const d = dragTabRef.current
    if (!d || d.groupId === g.id || !canMoveTabToGroup(d.groupId, g.id)) return
    e.preventDefault()
    dragTabRef.current = null
    setDragTabId(null)
    setTabDropMark(null)
    setGroupTabDropId(null)
    moveTabToGroup(d.tabId, g.id)
  }

  const onGroupDragEnd = (): void => {
    dragIdRef.current = null
    setDragGroupId(null)
    setDropMark(null)
  }

  // Sidebar 宽度拉条
  const onSidebarResizerDown = (e: RMouseEvent<HTMLDivElement>): void => {
    const s = getSettings()
    if (s.sidebarCollapsed) return
    e.preventDefault()
    document.body.classList.add('col-resizing')
    const resizer = sidebarResizerRef.current
    resizer?.classList.add('dragging')
    const startX = e.clientX
    const startW = s.sidebarWidth
    const onMove = (ev: MouseEvent): void => {
      const w = Math.max(180, Math.min(520, startW + (ev.clientX - startX)))
      patchSettingsLive({ sidebarWidth: w })
      // 拖动中直接写 CSS 变量即时反馈，拖完再落盘
      document.documentElement.style.setProperty('--sidebar-w', `${w}px`)
    }
    const onUp = (): void => {
      document.body.classList.remove('col-resizing')
      resizer?.classList.remove('dragging')
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      persistSettings()
      refitActive()
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  // 展开/收起全部共用一个按钮
  const allCollapsed = groups.length > 0 && groups.every((g) => g.collapsed)
  const toggleAllLabel = allCollapsed ? t('展开全部分组') : t('收起全部分组')

  const renderTabRow = (tab: TerminalTab, active: boolean, groupId: string) => {
    const st = (tab.status ?? 'idle') as TabStatus
    const isIdle = st === 'idle'
    const badgeCls = ` bs-${st}`
    const dotTitle = tab.note ? t('{0}：{1}', statusLabel(st), tab.note) : statusLabel(st)
    const renaming = renamingTab === tab.id
    return (
      <div
        key={tab.id}
        className={
          'tab-row' +
          (active ? ' active' : '') +
          (dragTabId === tab.id ? ' dragging' : '') +
          (tabDropMark?.id === tab.id ? (tabDropMark.before ? ' drop-before' : ' drop-after') : '')
        }
        data-t={tab.id}
        // stopPropagation 挡住冒泡到 .group 的分组重排
        draggable={!renaming}
        onDragStart={(e) => {
          e.stopPropagation()
          setTabDragData(e, tab.id)
          dragTabRef.current = { tabId: tab.id, groupId }
          setDragTabId(tab.id)
        }}
        onDragEnd={(e) => {
          e.stopPropagation()
          dragTabRef.current = null
          setDragTabId(null)
          setTabDropMark(null)
          setGroupTabDropId(null)
        }}
        // 同组或同工作目录跨组才接住画插位线
        onDragOver={(e) => {
          const d = dragTabRef.current
          if (!d || d.tabId === tab.id || !canMoveTabToGroup(d.groupId, groupId)) return
          e.preventDefault()
          e.stopPropagation()
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
          const rect = e.currentTarget.getBoundingClientRect()
          const before = e.clientY < rect.top + rect.height / 2
          setGroupTabDropId(null)
          setTabDropMark((prev) =>
            prev && prev.id === tab.id && prev.before === before ? prev : { id: tab.id, before }
          )
        }}
        onDragLeave={(e) => {
          if (e.relatedTarget && e.currentTarget.contains(e.relatedTarget as Node)) return
          setTabDropMark((prev) => (prev && prev.id === tab.id ? null : prev))
        }}
        onDrop={(e) => {
          const d = dragTabRef.current
          if (!d || d.tabId === tab.id || !canMoveTabToGroup(d.groupId, groupId)) return
          e.preventDefault()
          e.stopPropagation()
          const rect = e.currentTarget.getBoundingClientRect()
          const before =
            tabDropMark != null && tabDropMark.id === tab.id
              ? tabDropMark.before
              : e.clientY < rect.top + rect.height / 2
          dragTabRef.current = null
          setDragTabId(null)
          setTabDropMark(null)
          setGroupTabDropId(null)
          moveTabToGroup(d.tabId, groupId, tab.id, before)
        }}
        onClick={(e) => {
          // 编辑中点击自身不切换激活
          if ((e.target as HTMLElement).closest('[contenteditable="true"]')) return
          activateTab(tab.id)
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          void openTabCtx(tab.id, e.clientX, e.clientY)
        }}
        onDoubleClick={() => {
          if (renamingTab !== tab.id) startRename(tab.id, tab.name)
        }}
      >
        <FgIcon tab={tab} status={st} title={dotTitle} testId={`tab-fg-${tab.id}`} />
        {tab.memo != null && (
          // 便签图标：点开编辑弹窗，hover 圆角气泡预览备注开头；stopPropagation 挡住行激活/改名
          <span
            className="memo-ic"
            data-memo={tab.id}
            onClick={(e) => {
              e.stopPropagation()
              const r = e.currentTarget.getBoundingClientRect()
              openTabMemoEditor(tab.id, r.left, r.bottom + 6)
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            onMouseEnter={(e) => {
              if (!tab.memo?.trim()) return
              const r = e.currentTarget.getBoundingClientRect()
              showMemoTip(tab.memo, r.left, r.bottom + 6)
            }}
            onMouseLeave={() => hideMemoTip()}
            dangerouslySetInnerHTML={{ __html: icon('sticky-note', { size: 12 }) }}
          />
        )}
        {renaming ? (
          // 编辑态用独立 key 强制重挂，手输文本节点随元素丢弃，不污染 React 静态节点
          <span
            key="rename"
            className="trow-name"
            contentEditable
            suppressContentEditableWarning
            ref={(el) => {
              if (!el || renameElRef.current === el) return
              renameElRef.current = el
              el.textContent = renameOldRef.current
              el.focus()
              // 光标 collapse 到末尾（不全选）
              const range = document.createRange()
              range.selectNodeContents(el)
              range.collapse(false)
              const sel = window.getSelection()
              sel?.removeAllRanges()
              sel?.addRange(range)
            }}
            onBlur={(e) => commitRename(tab.id, e.currentTarget, false)}
            onKeyDown={(e: RKeyboardEvent<HTMLSpanElement>) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitRename(tab.id, e.currentTarget, false)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                commitRename(tab.id, e.currentTarget, true)
              }
            }}
          />
        ) : (
          <span key="name" className="trow-name">
            {tab.name}
          </span>
        )}
        {!isIdle && <span className={'trow-badge' + badgeCls}>{statusShort(st)}</span>}
        <span className="trow-actions">
          <span
            className="trow-close"
            data-close={tab.id}
            title={t('关闭标签')}
            onClick={(e) => {
              e.stopPropagation()
              closeTab(tab.id)
            }}
            dangerouslySetInnerHTML={{ __html: icon('close', { size: 12, stroke: 2 }) }}
          />
        </span>
      </div>
    )
  }

  // 标签页下一层的临时会话：缩进一层，点击切过去，关闭只销毁这个终端
  const renderChildRow = (c: TerminalTab, active: boolean) => {
    const st = (c.status ?? 'idle') as TabStatus
    const dotTitle = c.note ? t('{0}：{1}', statusLabel(st), c.note) : statusLabel(st)
    return (
      <div
        key={c.id}
        className={'tab-row child-row' + (active ? ' active' : '')}
        data-t={c.id}
        data-testid={`child-row-${c.id}`}
        onClick={() => activateTab(c.id)}
      >
        <FgIcon tab={c} status={st} title={dotTitle} testId={`child-fg-${c.id}`} />
        <span className="trow-name" title={c.name}>
          {c.name}
        </span>
        <span className="trow-actions">
          <span
            className="trow-close"
            data-testid={`child-close-${c.id}`}
            title={t('关闭')}
            onClick={(e) => {
              e.stopPropagation()
              closeTab(c.id)
            }}
            dangerouslySetInnerHTML={{ __html: icon('close', { size: 12, stroke: 2 }) }}
          />
        </span>
      </div>
    )
  }

  const renderGroup = (g: GroupView) => {
    const gs = groupStatus(g)
    const active = hasActiveSessions(g)
    const cwdTitle = g.cwd ? g.cwd : t('使用用户主目录')
    const markCls =
      dropMark && dropMark.id === g.id ? (dropMark.before ? ' drop-before' : ' drop-after') : ''
    return (
      <div
        key={g.id}
        className={
          'group' +
          (g.collapsed ? ' collapsed' : '') +
          (dragGroupId === g.id ? ' dragging' : '') +
          (groupTabDropId === g.id ? ' tab-drop-target' : '') +
          markCls
        }
        draggable
        data-drag-id={g.id}
        onDragStart={(e) => onGroupDragStart(e, g)}
        onDragOver={(e) => onGroupDragOver(e, g)}
        onDragLeave={(e) => onGroupDragLeave(e, g)}
        onDrop={(e) => onGroupDrop(e, g)}
        onDragEnd={onGroupDragEnd}
      >
        <div
          className="group-head"
          data-g={g.id}
          onClick={() => toggleGroupCollapse(g.id)}
          onContextMenu={(e) => {
            e.preventDefault()
            openGroupCtx(g.id, e.clientX, e.clientY)
          }}
        >
          <span
            className="group-caret"
            dangerouslySetInnerHTML={{ __html: icon('chevron-down', { size: 12, stroke: 2.4 }) }}
          />
          <span
            className="group-folder"
            data-active={active ? 'true' : 'false'}
            dangerouslySetInnerHTML={{ __html: icon('folder') }}
          />
          <div className="group-meta">
            <div className="group-name" title={cwdTitle}>{g.name}</div>
          </div>
          {gs !== 'idle' && (
            <span
              className={`st-dot st-${gs} grp-st`}
              title={t('组内有「{0}」的会话', statusLabel(gs))}
            ></span>
          )}
          <span className="group-count">{g.tabs.length}</span>
          <span className="group-actions">
            <span
              className="group-add"
              data-addtab={g.id}
              title={t('新建标签')}
              onClick={(e) => {
                e.stopPropagation()
                promptNewTabInGroup(g.id)
              }}
              dangerouslySetInnerHTML={{ __html: icon('plus', { size: 13, stroke: 2.2 }) }}
            />
            <span
              className="group-more"
              data-more={g.id}
              title={t('更多')}
              onClick={(e) => {
                e.stopPropagation()
                const rect = e.currentTarget.getBoundingClientRect()
                openGroupCtx(g.id, rect.right, rect.bottom)
              }}
              dangerouslySetInnerHTML={{ __html: icon('more-horizontal') }}
            />
          </span>
        </div>
        <div className="group-tabs">
          {g.tabs.flatMap((tab) => [
            renderTabRow(tab, activeTabId === tab.id, g.id),
            ...getChildren(tab.id).map((c) => renderChildRow(c, activeTabId === c.id))
          ])}
        </div>
      </div>
    )
  }

  return (
    <>
      <aside className={'sidebar' + (settings.sidebarCollapsed ? ' collapsed' : '')} id="sidebar" ref={sidebarRef}>
        <section className="side-section side-open">
          <div className="side-section-label">
            {t('工作区')}
            <span className="line"></span>
            <button
              id="newGroupBtn"
              className="side-head-btn"
              type="button"
              title={t('新建分组')}
              aria-label={t('新建分组')}
              onClick={() => void newGroup()}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 5v14M5 12h14" />
              </svg>
            </button>
            <button
              id="locateActiveBtn"
              className="side-head-btn"
              type="button"
              title={t('定位当前标签')}
              aria-label={t('定位当前标签')}
              onClick={() => locateActiveTab()}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
                <circle cx="12" cy="12" r="7" />
                <circle cx="12" cy="12" r="2" />
              </svg>
            </button>
            <button
              id="toggleAllBtn"
              className="side-head-btn"
              type="button"
              title={toggleAllLabel}
              aria-label={toggleAllLabel}
              disabled={groups.length === 0}
              onClick={() => {
                if (groups.length === 0) return
                setAllGroupsCollapsed(!allCollapsed)
              }}
              dangerouslySetInnerHTML={{
                __html: icon(allCollapsed ? 'expand-all' : 'collapse-all', { size: 13 })
              }}
            />
            <button
              id="quickOpenBtn"
              data-testid="sidebar-quick-open"
              className="side-head-btn"
              type="button"
              title={t('搜索（Ctrl+P）')}
              aria-label={t('搜索（Ctrl+P）')}
              onClick={() => openQuickOpen()}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.5-3.5" />
              </svg>
            </button>
            <button
              id="sidebarCollapseBtn"
              className="side-head-btn"
              type="button"
              title={t('收起侧边栏')}
              aria-label={t('收起侧边栏')}
              onClick={() => {
                updateSettings({ ...getSettings(), sidebarCollapsed: true })
                // 等收起动画走完再 refit 终端尺寸
                setTimeout(() => refitActive(), 180)
              }}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="m15 6-6 6 6 6" />
              </svg>
            </button>
          </div>
          <div className="side-open-scroll">
            <div id="groupList">
              {groups.map((g) => renderGroup(g))}
            </div>
          </div>
        </section>

        <div
          id="sidebarResizer"
          ref={sidebarResizerRef}
          className="sidebar-resizer"
          title={t('拖动调整宽度')}
          aria-hidden="true"
          onMouseDown={onSidebarResizerDown}
        ></div>
      </aside>

      {/* 收起后的悬浮把手：点击展开侧边栏 */}
      <div
        id="sidebarHandle"
        className="sidebar-handle"
        hidden={!settings.sidebarCollapsed}
        title={t('展开侧边栏')}
        onClick={() => {
          updateSettings({ ...getSettings(), sidebarCollapsed: false })
          setTimeout(() => refitActive(), 180)
        }}
      >
        <span className="sh-ic">
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <line x1="9" y1="4" x2="9" y2="20" />
          </svg>
        </span>
        <span className="sh-chevron">
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m9 6 6 6-6 6" />
          </svg>
        </span>
      </div>
    </>
  )
}
