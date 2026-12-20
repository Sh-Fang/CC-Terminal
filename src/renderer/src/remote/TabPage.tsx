// 网页端单个标签页：智能体默认对话视图，可切终端镜像；普通终端只有终端镜像，支持桌面键盘操作与标签页管理
import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react'
import type { AgentKind } from '../../../shared/store-types'
import type { ChatBlock, ChatMessage, RemoteTab } from '../../../shared/remote'
import { t } from '../i18n'
import { icon } from '../svg-icons'
import { THEMES } from '../themes'
import { conn } from './conn'
import { useLook } from './look'
import { renderMarkdown } from './markdown'
import { cardKeys, KEY_ESC, parsePrompt, shortSummary, termKeys, toolLabel, type KeyDef } from './ui'

type ToolBlock = Extract<ChatBlock, { type: 'tool' }>

/** 本地乐观插入的待确认用户消息 */
interface OptimisticMsg {
  id: string
  text: string
  sentAt: number
}

// 等待卡片显示屏幕末尾多少行
const CARD_LINES = 14
// 离底部多近算「在底部」，新消息到来时才自动滚到底
const STICK_PX = 120
// 滚到离顶部多近时加载更早的消息
const OLDER_PX = 80
// 发送后若尚未收到 busy 或新消息，最多保留多久的本地处理中提示
const OPTIMISTIC_WAIT_MS = 15000

const AGENT_LABELS: Record<AgentKind, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  agy: 'Antigravity'
}

function sendKey(tabId: string, data: string): void {
  conn.send({ t: 'input', tabId, data })
}

/** 智能体是否正在这个标签页的终端里运行 */
function agentRunning(tab: RemoteTab): boolean {
  return tab.fg === 'claude' || tab.fg === 'codex' || tab.fg === 'pi' || tab.fg === 'agy'
}

/** 发一段文字再回车；智能体在跑时用括号粘贴，多行文字不会被拆成多次提交 */
function sendText(tab: RemoteTab, text: string): void {
  if (agentRunning(tab)) {
    sendKey(tab.id, `\x1b[200~${text}\x1b[201~`)
    window.setTimeout(() => sendKey(tab.id, '\r'), 60)
  } else {
    sendKey(tab.id, `${text}\r`)
  }
}

/** 将桌面终端键盘事件转成 PTY 字节序列 */
function keyEventToPty(e: KeyboardEvent<HTMLDivElement>): string | null {
  if (e.nativeEvent.isComposing || e.keyCode === 229) {
    return null
  }
  if (e.metaKey) {
    return null
  }
  if (e.ctrlKey && !e.altKey) {
    const k = e.key.toLowerCase()
    // 选中文本时 Ctrl+C 留给浏览器复制
    if (k === 'c' && window.getSelection()?.toString()) {
      return null
    }
    if (k === 'v') {
      return null
    }
    if (k.length === 1 && k >= 'a' && k <= 'z') {
      return String.fromCharCode(k.charCodeAt(0) - 96)
    }
    return null
  }
  if (e.key === 'Enter') {
    return '\r'
  } else if (e.key === 'Backspace') {
    return '\x7f'
  } else if (e.key === 'Tab') {
    return e.shiftKey ? '\x1b[Z' : '\t'
  } else if (e.key === 'Escape') {
    return '\x1b'
  } else if (e.key === 'ArrowUp') {
    return '\x1b[A'
  } else if (e.key === 'ArrowDown') {
    return '\x1b[B'
  } else if (e.key === 'ArrowRight') {
    return '\x1b[C'
  } else if (e.key === 'ArrowLeft') {
    return '\x1b[D'
  } else if (e.key === 'Home') {
    return '\x1b[H'
  } else if (e.key === 'End') {
    return '\x1b[F'
  } else if (e.key === 'Delete') {
    return '\x1b[3~'
  } else if (e.key.length === 1 && !e.altKey) {
    return e.key
  } else {
    return null
  }
}

function KeyRow(props: { tab: RemoteTab; keys: KeyDef[]; testId: string; grid?: boolean }) {
  return (
    <div className={'rm-keys' + (props.grid ? ' grid' : '')} data-testid={props.testId}>
      {props.keys.map((k) => (
        <button
          key={k.id}
          type="button"
          className="rm-key"
          data-testid={`${props.testId}-${k.id}`}
          onClick={() => sendKey(props.tab.id, k.data)}
        >
          {k.label}
        </button>
      ))}
    </div>
  )
}

/** 订阅屏幕快照；want 为 false 时退订 */
function useScreen(tabId: string, want: boolean): string[] {
  const [lines, setLines] = useState<string[]>([])
  useEffect(() => {
    if (!want) {
      return
    }
    const sub = (): void => conn.send({ t: 'screen.sub', tabId })
    sub()
    const off = conn.on((m) => {
      if (m.t === 'ready') {
        sub()
      } else if (m.t === 'screen' && m.tabId === tabId) {
        setLines(m.lines)
      } else {
      }
    })
    return () => {
      off()
      conn.send({ t: 'screen.sub', tabId: null })
    }
  }, [tabId, want])
  return lines
}

function Composer(props: { tab: RemoteTab; testId: string; onSent?: (text: string) => void }) {
  const [text, setText] = useState('')
  const ref = useRef<HTMLTextAreaElement | null>(null)

  // 输入框随内容长高，最多 6 行
  useLayoutEffect(() => {
    const el = ref.current
    if (el) {
      el.style.height = 'auto'
      el.style.height = `${Math.min(el.scrollHeight, 140)}px`
    }
  }, [text])

  const submit = (): void => {
    if (!text.trim()) {
      return
    }
    const payload = text
    sendText(props.tab, payload)
    props.onSent?.(payload)
    setText('')
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      return
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault()
      submit()
    }
  }

  return (
    <div className="rm-composer" data-testid={props.testId}>
      <textarea
        ref={ref}
        rows={1}
        value={text}
        aria-label={t('输入')}
        data-testid={`${props.testId}-input`}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
      />
      <button
        type="button"
        className="rm-send"
        aria-label={t('发送')}
        disabled={!text.trim()}
        data-testid={`${props.testId}-send`}
        onClick={submit}
        dangerouslySetInnerHTML={{ __html: icon('arrow-up', { size: 18, stroke: 2.2 }) }}
      />
    </div>
  )
}

/** 智能体没在运行：给一个恢复会话的按钮 */
function ResumeBar(props: { tab: RemoteTab }) {
  const { tab } = props
  const [sent, setSent] = useState(false)
  const name = tab.agent ? AGENT_LABELS[tab.agent] : 'Claude Code'
  return (
    <div className="rm-resume" data-testid="rm-resume">
      <span className="rm-resume-text" data-testid="rm-resume-text">{t('{0} 未运行', name)}</span>
      <button
        type="button"
        className="rm-btn"
        disabled={sent}
        data-testid="rm-resume-btn"
        onClick={() => {
          setSent(true)
          conn.send({ t: 'resume', tabId: tab.id })
        }}
      >
        {sent ? t('正在启动…') : tab.sessionId ? t('恢复会话') : t('启动 {0}', name)}
      </button>
    </div>
  )
}

function Diff(props: { lines: string[]; testId: string }) {
  return (
    <div className="rm-diff" data-testid={props.testId}>
      {props.lines.map((l, i) => {
        const kind = l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : l.startsWith('@') ? 'hunk' : 'ctx'
        const body = kind === 'hunk' ? l.replace(/^@+\s*/, '') : l.slice(1)
        return (
          <div className={`rm-diff-line ${kind}`} key={i} data-testid={`${props.testId}-${i}`}>
            {kind === 'hunk' ? body || '…' : body || ' '}
          </div>
        )
      })}
    </div>
  )
}

function ToolRow(props: { tool: ToolBlock; testId: string }) {
  const { tool } = props
  const [open, setOpen] = useState(false)
  const hasDetail = !!(tool.diff || tool.input || tool.output)
  return (
    <div className={'rm-tool' + (tool.isError ? ' err' : '')} data-testid={props.testId}>
      <button
        type="button"
        className="rm-tool-head"
        aria-expanded={open}
        disabled={!hasDetail}
        data-testid={`${props.testId}-head`}
        onClick={() => setOpen(!open)}
      >
        <span className="rm-tool-verb" data-testid={`${props.testId}-verb`}>{toolLabel(tool.name)}</span>
        <span className="rm-tool-sum" data-testid={`${props.testId}-sum`}>{shortSummary(tool.name, tool.summary)}</span>
        {tool.diff && (
          <span className="rm-tool-stat" data-testid={`${props.testId}-stat`}>
            <span className="add">+{tool.added ?? 0}</span> <span className="del">−{tool.removed ?? 0}</span>
          </span>
        )}
        {tool.output === undefined && <span className="rm-tool-wait" data-testid={`${props.testId}-wait`}>…</span>}
      </button>
      {open && (
        <div className="rm-tool-body" data-testid={`${props.testId}-body`}>
          {tool.diff ? (
            <Diff lines={tool.diff} testId={`${props.testId}-diff`} />
          ) : (
            <>
              {tool.input && <pre className="rm-pre" data-testid={`${props.testId}-input`}>{tool.input}</pre>}
              {tool.output && <pre className="rm-pre out" data-testid={`${props.testId}-output`}>{tool.output}</pre>}
            </>
          )}
        </div>
      )}
    </div>
  )
}

/** 别的 agent 发来的消息：一行灰字写明来源和首行，点开看全文 */
function Notice(props: { m: ChatMessage; testId: string }) {
  const { m } = props
  const [open, setOpen] = useState(false)
  const text = m.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
  const first = text.split('\n').find((l) => l.trim())?.trim() ?? ''
  return (
    <div className="rm-msg notice" data-testid={props.testId}>
      <button
        type="button"
        className="rm-tool-head"
        aria-expanded={open}
        data-testid={`${props.testId}-head`}
        onClick={() => setOpen(!open)}
      >
        <span className="rm-tool-verb" data-testid={`${props.testId}-from`}>
          {m.from ? t('来自 {0}', m.from) : t('来自其他 agent')}
        </span>
        {!open && <span className="rm-notice-sum" data-testid={`${props.testId}-sum`}>{first}</span>}
      </button>
      {open && (
        <div
          className="rm-tool-body rm-md rm-notice-body"
          data-testid={`${props.testId}-text`}
          dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }}
        />
      )}
    </div>
  )
}

function Message(props: { m: ChatMessage; testId: string; pending?: boolean }) {
  const { m } = props
  if (m.role === 'notice') {
    return <Notice m={m} testId={props.testId} />
  }
  if (m.role === 'system') {
    return (
      <div className="rm-msg sys" data-testid={props.testId}>
        {t('已中断')}
      </div>
    )
  }
  if (m.role === 'user') {
    return (
      <div className={'rm-msg user' + (props.pending ? ' pending' : '')} data-testid={props.testId}>
        <div className="rm-bubble" data-testid={`${props.testId}-text`}>
          {m.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')}
        </div>
      </div>
    )
  }
  return (
    <div className="rm-msg agent" data-testid={props.testId}>
      {m.blocks.map((b, i) =>
        b.type === 'text' ? (
          <div
            key={i}
            className="rm-md"
            data-testid={`${props.testId}-b${i}`}
            dangerouslySetInnerHTML={{ __html: renderMarkdown(b.text) }}
          />
        ) : (
          <ToolRow key={b.id || i} tool={b} testId={`${props.testId}-b${i}`} />
        )
      )}
    </div>
  )
}

/** 提取用户消息的纯文本用于乐观消息去重 */
function userMsgText(m: ChatMessage): string {
  return m.blocks
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join('\n')
    .trim()
}

function ChatView(props: {
  tab: RemoteTab
  optimistic: OptimisticMsg[]
  thinking: boolean
  onServerMessages: (msgs: ChatMessage[]) => void
}) {
  const { tab, optimistic, thinking, onServerMessages } = props
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [before, setBefore] = useState<number | null>(null)
  const [loaded, setLoaded] = useState(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const loadingOlder = useRef(false)
  const pendingScroll = useRef<{ kind: 'bottom' } | { kind: 'keep'; height: number; top: number } | null>(null)
  const onServerRef = useRef(onServerMessages)
  onServerRef.current = onServerMessages

  useEffect(() => {
    const open = (): void => conn.send({ t: 'chat.open', tabId: tab.id })
    open()
    const off = conn.on((m) => {
      const el = scrollRef.current
      if (m.t === 'ready') {
        open()
      } else if (m.t === 'chat.page' && m.tabId === tab.id) {
        if (m.older) {
          pendingScroll.current = el ? { kind: 'keep', height: el.scrollHeight, top: el.scrollTop } : null
          setMessages((prev) => [...m.messages, ...prev])
          loadingOlder.current = false
        } else {
          pendingScroll.current = { kind: 'bottom' }
          setMessages(m.messages)
          onServerRef.current(m.messages)
        }
        setBefore(m.before)
        setLoaded(true)
      } else if (m.t === 'chat.append' && m.tabId === tab.id) {
        const atBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX
        if (atBottom) {
          pendingScroll.current = { kind: 'bottom' }
        }
        setMessages((prev) => {
          const next = [...prev]
          for (const msg of m.messages) {
            const i = next.findIndex((x) => x.id === msg.id)
            if (i >= 0) {
              next[i] = msg
            } else {
              next.push(msg)
            }
          }
          return next
        })
        onServerRef.current(m.messages)
      } else {
      }
    })
    return () => {
      off()
      conn.send({ t: 'chat.close' })
    }
  }, [tab.id])

  // 新增乐观消息或开始处理时自动滚到底部
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    const p = pendingScroll.current
    pendingScroll.current = null
    if (p) {
      if (p.kind === 'bottom') {
        el.scrollTop = el.scrollHeight
      } else {
        el.scrollTop = p.top + (el.scrollHeight - p.height)
      }
      return
    }
    if (optimistic.length > 0 || thinking) {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX + 80
      if (atBottom) {
        el.scrollTop = el.scrollHeight
      }
    }
  }, [messages, optimistic, thinking])

  const onScroll = (): void => {
    const el = scrollRef.current
    if (el && el.scrollTop < OLDER_PX && before != null && !loadingOlder.current) {
      loadingOlder.current = true
      conn.send({ t: 'chat.open', tabId: tab.id, before })
    }
  }

  return (
    <div className="rm-chat" ref={scrollRef} onScroll={onScroll} data-testid="rm-chat">
      {before != null && <div className="rm-more" data-testid="rm-chat-more">…</div>}
      {loaded && messages.length === 0 && optimistic.length === 0 && (
        <div className="rm-empty" data-testid="rm-chat-empty">{t('还没有对话')}</div>
      )}
      {messages.map((m, i) => (
        <Message key={m.id} m={m} testId={`rm-msg-${i}`} />
      ))}
      {optimistic.map((o, i) => (
        <Message
          key={o.id}
          m={{ id: o.id, role: 'user', ts: '', blocks: [{ type: 'text', text: o.text }] }}
          testId={`rm-opt-msg-${i}`}
          pending
        />
      ))}
      {thinking && (
        <div className="rm-thinking" role="status" data-testid="rm-thinking">
          <span className="rm-thinking-dot" data-testid="rm-thinking-dot-0" />
          <span className="rm-thinking-dot" data-testid="rm-thinking-dot-1" />
          <span className="rm-thinking-dot" data-testid="rm-thinking-dot-2" />
          <span className="rm-thinking-label" data-testid="rm-thinking-label">{t('正在处理…')}</span>
        </div>
      )}
    </div>
  )
}

// 整行都是横线、框线的分隔线：手机上换行后会变成好几行，缩成一小段
const RULE_RE = /^[\s─━╌╍┄┅┈┉═\-_=~]{12,}$/

/** 等待你操作时的卡片：认出选择题就每个选项一个按钮，认不出退回屏幕原文 + 按键 */
function WaitCard(props: { tab: RemoteTab; lines: string[] }) {
  const prompt = parsePrompt(props.lines)
  if (prompt) {
    return (
      <div className="rm-card" role="region" aria-label={t('等待你操作')} data-testid="rm-card">
        {prompt.question && (
          <div className="rm-card-q" data-testid="rm-card-q">{prompt.question}</div>
        )}
        <div className="rm-opts" data-testid="rm-card-opts">
          {prompt.options.map((o, i) => (
            <button
              key={o.n}
              type="button"
              className={'rm-opt' + (o.selected ? ' sel' : '')}
              data-testid={`rm-card-opt-${i}`}
              onClick={() => sendKey(props.tab.id, String(o.n))}
            >
              <span className="rm-opt-n" data-testid={`rm-card-opt-${i}-n`}>{o.n}</span>
              <span className="rm-opt-label" data-testid={`rm-card-opt-${i}-label`}>{o.label}</span>
            </button>
          ))}
        </div>
        <button
          type="button"
          className="rm-opt-esc"
          data-testid="rm-card-esc"
          onClick={() => sendKey(props.tab.id, KEY_ESC.data)}
        >
          {t('取消')}
        </button>
      </div>
    )
  }
  return <RawCard tab={props.tab} lines={props.lines} />
}

/** 认不出选项时：屏幕末尾原文 + 按键 */
function RawCard(props: { tab: RemoteTab; lines: string[] }) {
  const tail = props.lines.slice(-CARD_LINES).map((l) => (RULE_RE.test(l) ? '────────' : l.trimEnd()))
  const ref = useRef<HTMLPreElement | null>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (el) {
      el.scrollTop = el.scrollHeight
    }
  }, [props.lines])
  return (
    <div className="rm-card" role="region" aria-label={t('等待你操作')} data-testid="rm-card">
      <div className="rm-card-title" data-testid="rm-card-title">{t('等待你操作')}</div>
      <pre className="rm-card-screen" ref={ref} data-testid="rm-card-screen">{tail.join('\n')}</pre>
      <KeyRow tab={props.tab} keys={cardKeys()} testId="rm-card-keys" />
    </div>
  )
}

/** 终端镜像：配色跟桌面终端主题，桌面端聚焦后支持键盘直接输入与粘贴 */
function TermView(props: { tab: RemoteTab; lines: string[] }) {
  const ref = useRef<HTMLPreElement | null>(null)
  const look = useLook()
  const theme = THEMES[look.term] ?? THEMES['vscode-dark']

  useLayoutEffect(() => {
    const el = ref.current
    if (el) {
      el.scrollTop = el.scrollHeight
    }
  }, [props.lines])

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const seq = keyEventToPty(e)
    if (seq !== null) {
      e.preventDefault()
      sendKey(props.tab.id, seq)
    }
  }

  const onPaste = (e: ClipboardEvent<HTMLDivElement>): void => {
    const text = e.clipboardData.getData('text')
    if (text) {
      e.preventDefault()
      sendKey(props.tab.id, agentRunning(props.tab) ? `\x1b[200~${text}\x1b[201~` : text)
    }
  }

  return (
    <div
      className="rm-term-wrap"
      tabIndex={0}
      aria-label={t('终端输入区')}
      style={{ background: theme.backgroundCss }}
      data-testid="rm-term-wrap"
      onKeyDown={onKeyDown}
      onPaste={onPaste}
    >
      <pre className="rm-term" ref={ref} style={{ color: theme.foreground }} data-testid="rm-term">
        {props.lines.join('\n')}
      </pre>
    </div>
  )
}

export function TabPage(props: {
  tab: RemoteTab
  agents: AgentKind[]
  showBack: boolean
  onBack: () => void
  onClosed: () => void
}) {
  const { tab, agents } = props
  const isAgent = tab.agent != null
  const [view, setView] = useState<'chat' | 'term'>(isAgent ? 'chat' : 'term')
  const [menuOpen, setMenuOpen] = useState(false)
  const [dialog, setDialog] = useState<null | 'rename' | 'sessions' | 'close' | 'suspend' | 'reload'>(null)
  const [renameVal, setRenameVal] = useState(tab.name)
  const [busyAct, setBusyAct] = useState(false)
  const [optimistic, setOptimistic] = useState<OptimisticMsg[]>([])
  const [waitUntil, setWaitUntil] = useState(0)
  const waiting = isAgent && view === 'chat' && tab.status === 'attention'
  const lines = useScreen(tab.id, view === 'term' || waiting)

  // 普通终端在里面启动智能体后自动允许切到对话视图
  useEffect(() => {
    if (!isAgent && view === 'chat') {
      setView('term')
    }
  }, [isAgent, view])

  // 到期清理本地等待态
  useEffect(() => {
    if (waitUntil <= Date.now()) {
      return
    }
    const timer = window.setTimeout(() => {
      setWaitUntil(0)
    }, waitUntil - Date.now())
    return () => window.clearTimeout(timer)
  }, [waitUntil])

  // 状态变成等待审批/完成/出错时关闭本地发送等待态
  useEffect(() => {
    if (tab.status === 'attention' || tab.status === 'done' || tab.status === 'error') {
      setWaitUntil(0)
    }
  }, [tab.status])

  // 菜单打开时点击外部或按 Esc 收起
  useEffect(() => {
    if (!menuOpen) {
      return
    }
    const close = (): void => setMenuOpen(false)
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [menuOpen])

  const onSent = (text: string): void => {
    if (isAgent && view === 'chat') {
      setOptimistic((prev) => [...prev, { id: `opt_${Date.now()}_${prev.length}`, text, sentAt: Date.now() }])
      setWaitUntil(Date.now() + OPTIMISTIC_WAIT_MS)
    }
  }

  const onServerMessages = (incoming: ChatMessage[]): void => {
    if (incoming.length === 0) {
      return
    }
    const hasAssistant = incoming.some((m) => m.role === 'assistant')
    const userTexts = new Set(incoming.filter((m) => m.role === 'user').map(userMsgText))
    setOptimistic((prev) => {
      if (prev.length === 0) {
        return prev
      }
      if (hasAssistant) {
        return []
      }
      return prev.filter((o) => !userTexts.has(o.text.trim()))
    })
  }

  const thinking = isAgent && view === 'chat' && (tab.status === 'busy' || waitUntil > Date.now())
  const busyish = tab.status === 'busy' || tab.status === 'sub-running' || tab.status === 'attention'
  const sessions = tab.sessions ?? []

  const runAction = async (fn: () => Promise<void>): Promise<void> => {
    setBusyAct(true)
    try {
      await fn()
    } finally {
      setBusyAct(false)
      setDialog(null)
    }
  }

  return (
    <div className="rm-page" data-testid="rm-tab">
      <header className="rm-head" data-testid="rm-tab-head">
        {props.showBack && (
          <button
            type="button"
            className="rm-icon-btn"
            aria-label={t('返回')}
            data-testid="rm-back"
            onClick={props.onBack}
            dangerouslySetInnerHTML={{ __html: icon('arrow-left', { size: 18 }) }}
          />
        )}
        <span className="rm-head-main" data-testid="rm-tab-title">
          <span className="rm-head-name" data-testid="rm-tab-name">{tab.name}</span>
          <span className={`rm-dot st-${tab.status}`} data-testid="rm-tab-dot" />
        </span>
        {isAgent && tab.status === 'busy' && (
          <button
            type="button"
            className="rm-stop"
            data-testid="rm-stop"
            onClick={() => sendKey(tab.id, KEY_ESC.data)}
          >
            <span
              className="rm-stop-ic"
              data-testid="rm-stop-ic"
              dangerouslySetInnerHTML={{ __html: icon('circle-stop', { size: 15 }) }}
            />
            {t('停止')}
          </button>
        )}
        {isAgent && (
          <button
            type="button"
            className="rm-icon-btn"
            aria-label={view === 'chat' ? t('切到终端') : t('切到对话')}
            title={view === 'chat' ? t('切到终端') : t('切到对话')}
            data-testid="rm-view-toggle"
            onClick={() => setView(view === 'chat' ? 'term' : 'chat')}
            dangerouslySetInnerHTML={{ __html: icon(view === 'chat' ? 'square-terminal' : 'message-square', { size: 18 }) }}
          />
        )}
        <div className="rm-menu-wrap" data-testid="rm-tab-menu-wrap" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="rm-icon-btn"
            aria-label={t('更多操作')}
            aria-expanded={menuOpen}
            data-testid="rm-tab-menu-btn"
            onClick={() => setMenuOpen((v) => !v)}
            dangerouslySetInnerHTML={{ __html: icon('more-horizontal', { size: 18 }) }}
          />
          {menuOpen && (
            <div className="rm-menu" role="menu" data-testid="rm-tab-menu">
              <button
                type="button"
                className="rm-menu-item"
                role="menuitem"
                data-testid="rm-tab-act-rename"
                onClick={() => {
                  setMenuOpen(false)
                  setRenameVal(tab.name)
                  setDialog('rename')
                }}
              >
                {t('重命名')}
              </button>
              {isAgent && sessions.length > 1 && (
                <button
                  type="button"
                  className="rm-menu-item"
                  role="menuitem"
                  data-testid="rm-tab-act-sessions"
                  onClick={() => {
                    setMenuOpen(false)
                    setDialog('sessions')
                  }}
                >
                  {t('切换会话')}
                </button>
              )}
              {!isAgent && !tab.child && agents.length > 0 && (
                <>
                  <div className="rm-menu-sep" data-testid="rm-tab-act-sep-agent" />
                  {agents.map((a, i) => (
                    <button
                      key={a}
                      type="button"
                      className="rm-menu-item"
                      role="menuitem"
                      data-testid={`rm-tab-act-launch-${i}`}
                      onClick={() => {
                        setMenuOpen(false)
                        void conn.sendAction({ t: 'tab.launch', tabId: tab.id, agent: a })
                      }}
                    >
                      {t('启动 {0}', AGENT_LABELS[a])}
                    </button>
                  ))}
                </>
              )}
              <div className="rm-menu-sep" data-testid="rm-tab-act-sep-life" />
              {isAgent && !tab.child && !tab.suspended && (
                <button
                  type="button"
                  className="rm-menu-item"
                  role="menuitem"
                  data-testid="rm-tab-act-suspend"
                  onClick={() => {
                    setMenuOpen(false)
                    if (busyish) {
                      setDialog('suspend')
                    } else {
                      void conn.sendAction({ t: 'tab.suspend', tabId: tab.id })
                    }
                  }}
                >
                  {t('挂起')}
                </button>
              )}
              <button
                type="button"
                className="rm-menu-item"
                role="menuitem"
                data-testid="rm-tab-act-reload"
                onClick={() => {
                  setMenuOpen(false)
                  if (busyish) {
                    setDialog('reload')
                  } else {
                    void conn.sendAction({ t: 'tab.reload', tabId: tab.id })
                  }
                }}
              >
                {t('重新加载')}
              </button>
              <button
                type="button"
                className="rm-menu-item danger"
                role="menuitem"
                data-testid="rm-tab-act-close"
                onClick={() => {
                  setMenuOpen(false)
                  setDialog('close')
                }}
              >
                {t('关闭标签')}
              </button>
            </div>
          )}
        </div>
      </header>
      {view === 'chat' ? (
        <ChatView tab={tab} optimistic={optimistic} thinking={thinking} onServerMessages={onServerMessages} />
      ) : (
        <TermView tab={tab} lines={lines} />
      )}
      <footer className="rm-foot" data-testid="rm-foot">
        {waiting && <WaitCard tab={tab} lines={lines} />}
        {view === 'term' && <KeyRow tab={tab} keys={termKeys()} testId="rm-term-keys" grid />}
        {isAgent && view === 'chat' && !agentRunning(tab) ? (
          <ResumeBar key={tab.fg} tab={tab} />
        ) : (
          <Composer tab={tab} testId="rm-composer" onSent={onSent} />
        )}
      </footer>

      {dialog === 'rename' && (
        <div className="rm-modal-mask" data-testid="rm-rename-mask" onClick={() => setDialog(null)}>
          <div className="rm-modal" data-testid="rm-rename-modal" onClick={(e) => e.stopPropagation()}>
            <div className="rm-modal-title" data-testid="rm-rename-title">{t('重命名标签')}</div>
            <input
              className="rm-input"
              autoFocus
              value={renameVal}
              data-testid="rm-rename-input"
              onChange={(e) => setRenameVal(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && renameVal.trim()) {
                  void runAction(async () => {
                    await conn.sendAction({ t: 'tab.rename', tabId: tab.id, name: renameVal.trim() })
                  })
                }
              }}
            />
            <div className="rm-modal-actions" data-testid="rm-rename-actions">
              <button type="button" className="rm-btn-sec" data-testid="rm-rename-cancel" onClick={() => setDialog(null)}>
                {t('取消')}
              </button>
              <button
                type="button"
                className="rm-btn"
                disabled={busyAct || !renameVal.trim()}
                data-testid="rm-rename-ok"
                onClick={() =>
                  void runAction(async () => {
                    await conn.sendAction({ t: 'tab.rename', tabId: tab.id, name: renameVal.trim() })
                  })
                }
              >
                {t('确定')}
              </button>
            </div>
          </div>
        </div>
      )}

      {dialog === 'sessions' && (
        <div className="rm-modal-mask" data-testid="rm-sess-mask" onClick={() => setDialog(null)}>
          <div className="rm-modal" data-testid="rm-sess-modal" onClick={(e) => e.stopPropagation()}>
            <div className="rm-modal-title" data-testid="rm-sess-title">{t('切换会话')}</div>
            <div className="rm-sess-list" data-testid="rm-sess-list">
              {sessions.map((s, i) => (
                <button
                  key={s.id}
                  type="button"
                  className={'rm-sess-item' + (s.id === tab.sessionId ? ' active' : '')}
                  disabled={busyAct || s.id === tab.sessionId}
                  data-testid={`rm-sess-item-${i}`}
                  onClick={() =>
                    void runAction(async () => {
                      await conn.sendAction({ t: 'tab.switchSession', tabId: tab.id, sessionId: s.id })
                    })
                  }
                >
                  <span className="rm-sess-name" data-testid={`rm-sess-item-${i}-name`}>{s.title || s.id}</span>
                  {s.agent && <span className="rm-sess-agent" data-testid={`rm-sess-item-${i}-agent`}>{s.agent}</span>}
                </button>
              ))}
            </div>
            <div className="rm-modal-actions" data-testid="rm-sess-actions">
              <button type="button" className="rm-btn-sec" data-testid="rm-sess-close" onClick={() => setDialog(null)}>
                {t('取消')}
              </button>
            </div>
          </div>
        </div>
      )}

      {(dialog === 'close' || dialog === 'suspend' || dialog === 'reload') && (
        <div className="rm-modal-mask" data-testid="rm-confirm-mask" onClick={() => setDialog(null)}>
          <div className="rm-modal" data-testid="rm-confirm-modal" onClick={(e) => e.stopPropagation()}>
            <div className="rm-modal-title" data-testid="rm-confirm-title">
              {dialog === 'close'
                ? t('关闭标签「{0}」？', tab.name)
                : dialog === 'suspend'
                  ? t('挂起标签「{0}」？', tab.name)
                  : t('重新加载标签「{0}」？', tab.name)}
            </div>
            {(busyish || dialog === 'close') && (
              <div className="rm-modal-msg" data-testid="rm-confirm-msg">
                {dialog === 'close'
                  ? busyish
                    ? t('该标签正在运行或待决策，关闭会立即中断。')
                    : t('关闭后当前终端进程会结束。')
                  : t('将中断正在进行的任务。')}
              </div>
            )}
            <div className="rm-modal-actions" data-testid="rm-confirm-actions">
              <button type="button" className="rm-btn-sec" data-testid="rm-confirm-cancel" onClick={() => setDialog(null)}>
                {t('取消')}
              </button>
              <button
                type="button"
                className={'rm-btn' + (dialog === 'close' ? ' danger' : '')}
                disabled={busyAct}
                data-testid="rm-confirm-ok"
                onClick={() =>
                  void runAction(async () => {
                    if (dialog === 'close') {
                      const res = await conn.sendAction({ t: 'tab.close', tabId: tab.id })
                      if (res.ok) {
                        props.onClosed()
                      }
                    } else if (dialog === 'suspend') {
                      await conn.sendAction({ t: 'tab.suspend', tabId: tab.id })
                    } else {
                      await conn.sendAction({ t: 'tab.reload', tabId: tab.id })
                    }
                  })
                }
              >
                {dialog === 'close' ? t('关闭') : dialog === 'suspend' ? t('挂起') : t('重新加载')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
