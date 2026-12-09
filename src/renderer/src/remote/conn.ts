// 网页端到电脑的连接：配对或令牌鉴权，断线自动重连，消息分发与异步动作请求
import {
  REMOTE_PROTOCOL,
  type ClientMsg,
  type RemoteAction,
  type RemoteActionResult,
  type RemoteDirEntry,
  type ServerMsg
} from '../../../shared/remote'

const TOKEN_KEY = 'cc-remote-token'

/** 连接状态：unpaired 没有令牌；denied 令牌失效或被吊销；version 协议不兼容 */
export type ConnState = 'connecting' | 'ready' | 'offline' | 'unpaired' | 'denied' | 'version' | 'pairfail'

type Listener = (m: ServerMsg) => void

export interface FsListRes {
  path: string
  parent: string | null
  dirs: RemoteDirEntry[]
  drives?: string[]
  error?: string
}

/** 根据当前页面路径推导相对 WebSocket 地址，兼容根路径与反向代理子路径 */
function resolveWsUrl(): string {
  const path = location.pathname
  const base = path.endsWith('/') || path.endsWith('.html') ? location.href : `${location.origin}${path}/`
  const u = new URL('ws', base)
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
  return u.toString()
}

/** 从用户输入里提取配对码（支持整条带 #pair= 的链接或裸配对码） */
function extractPairCode(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) {
    return ''
  }
  const match = /[#&?]pair=([^&#\s]+)/.exec(trimmed)
  if (match) {
    return decodeURIComponent(match[1])
  }
  return trimmed
}

/** 设备名：从 UA 里取「机型 · 浏览器」 */
function deviceName(): string {
  const ua = navigator.userAgent
  const dev = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Mac OS X/.test(ua)
            ? 'Mac'
            : /Linux/.test(ua)
              ? 'Linux'
              : 'Browser'
  const browser = /EdgA?\//.test(ua)
    ? 'Edge'
    : /CriOS|Chrome\//.test(ua)
      ? 'Chrome'
      : /FxiOS|Firefox\//.test(ua)
        ? 'Firefox'
        : /Safari\//.test(ua)
          ? 'Safari'
          : ''
  return browser ? `${dev} · ${browser}` : dev
}

let reqSeq = 0

export class Conn {
  state: ConnState = 'connecting'
  private ws: WebSocket | null = null
  private listeners = new Set<Listener>()
  private stateListeners = new Set<(s: ConnState) => void>()
  private pendingActions = new Map<string, (res: RemoteActionResult) => void>()
  private pendingFs = new Map<string, (res: FsListRes) => void>()
  private retryMs = 1000
  private retryTimer: number | null = null
  // 只在本次打开页面时有效的配对码
  private pairCode: string | null = null

  constructor() {
    const m = /[#&]pair=([^&]+)/.exec(location.hash)
    if (m) {
      this.pairCode = decodeURIComponent(m[1])
      history.replaceState(null, '', location.pathname + location.search)
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.state === 'offline') {
        this.connect()
      }
    })
  }

  on(fn: Listener): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  onState(fn: (s: ConnState) => void): () => void {
    this.stateListeners.add(fn)
    return () => {
      this.stateListeners.delete(fn)
    }
  }

  private setState(s: ConnState): void {
    this.state = s
    for (const fn of this.stateListeners) {
      fn(s)
    }
  }

  /** 手动输入配对码或配对链接发起配对 */
  pairWithCode(raw: string): boolean {
    const code = extractPairCode(raw)
    if (!code) {
      return false
    }
    localStorage.removeItem(TOKEN_KEY)
    this.pairCode = code
    this.connect()
    return true
  }

  send(msg: ClientMsg): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.state === 'ready') {
      this.ws.send(JSON.stringify(msg))
    }
  }

  /** 发送远程管理动作并等待桌面端回执 */
  sendAction(action: RemoteAction): Promise<RemoteActionResult> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || this.state !== 'ready') {
      return Promise.resolve({ ok: false, error: 'offline' })
    }
    const reqId = `act_${++reqSeq}_${Date.now()}`
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        if (this.pendingActions.delete(reqId)) {
          resolve({ reqId, ok: false, error: 'timeout' })
        }
      }, 15000)
      this.pendingActions.set(reqId, (res) => {
        window.clearTimeout(timer)
        resolve(res)
      })
      this.send({ ...action, reqId })
    })
  }

  /** 请求列出本机目录 */
  listDirs(path?: string): Promise<FsListRes> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || this.state !== 'ready') {
      return Promise.resolve({ path: path ?? '', parent: null, dirs: [], error: 'offline' })
    }
    const reqId = `fs_${++reqSeq}_${Date.now()}`
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        if (this.pendingFs.delete(reqId)) {
          resolve({ path: path ?? '', parent: null, dirs: [], error: 'timeout' })
        }
      }, 10000)
      this.pendingFs.set(reqId, (res) => {
        window.clearTimeout(timer)
        resolve(res)
      })
      this.send({ t: 'fs.list', reqId, path })
    })
  }

  connect(): void {
    if (this.retryTimer != null) {
      window.clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    const token = localStorage.getItem(TOKEN_KEY)
    if (!this.pairCode && !token) {
      this.setState('unpaired')
      return
    }
    this.ws?.close()
    this.setState('connecting')
    const ws = new WebSocket(resolveWsUrl())
    this.ws = ws
    ws.onopen = () => {
      // 已有令牌时先用令牌，令牌失效才用配对码，避免同一浏览器重复扫码变成多台设备
      const hello: ClientMsg = token
        ? { t: 'hello', v: REMOTE_PROTOCOL, token }
        : { t: 'pair', v: REMOTE_PROTOCOL, code: this.pairCode ?? '', name: deviceName() }
      ws.send(JSON.stringify(hello))
    }
    ws.onmessage = (e) => {
      let msg: ServerMsg
      try {
        msg = JSON.parse(String(e.data)) as ServerMsg
      } catch {
        return
      }
      this.onMessage(msg)
    }
    ws.onclose = () => {
      if (this.ws !== ws) {
        return
      }
      this.ws = null
      this.failPending('offline')
      if (this.state === 'ready' || this.state === 'connecting') {
        this.setState('offline')
        this.scheduleRetry()
      }
    }
  }

  private failPending(error: string): void {
    for (const [id, fn] of this.pendingActions) {
      this.pendingActions.delete(id)
      fn({ reqId: id, ok: false, error })
    }
    for (const [id, fn] of this.pendingFs) {
      this.pendingFs.delete(id)
      fn({ path: '', parent: null, dirs: [], error })
    }
  }

  private scheduleRetry(): void {
    this.retryTimer = window.setTimeout(() => this.connect(), this.retryMs)
    this.retryMs = Math.min(this.retryMs * 2, 8000)
  }

  private onMessage(msg: ServerMsg): void {
    if (msg.t === 'paired') {
      localStorage.setItem(TOKEN_KEY, msg.token)
      this.pairCode = null
      return
    }
    if (msg.t === 'action.res' && msg.reqId) {
      const fn = this.pendingActions.get(msg.reqId)
      if (fn) {
        this.pendingActions.delete(msg.reqId)
        fn(msg)
      }
    } else if (msg.t === 'fs.list') {
      const fn = this.pendingFs.get(msg.reqId)
      if (fn) {
        this.pendingFs.delete(msg.reqId)
        fn({
          path: msg.path,
          parent: msg.parent,
          dirs: msg.dirs,
          drives: msg.drives,
          error: msg.error
        })
      }
    } else if (msg.t === 'ready') {
      this.retryMs = 1000
      this.setState('ready')
    } else if (msg.t === 'err' && (msg.code === 'auth' || msg.code === 'revoked')) {
      localStorage.removeItem(TOKEN_KEY)
      if (msg.code === 'auth' && this.pairCode) {
        // 令牌失效但带着配对码：断开后用配对码重连
        this.setState('connecting')
      } else {
        this.setState('denied')
      }
    } else if (msg.t === 'err' && msg.code === 'pair') {
      this.pairCode = null
      // 已经配对过的设备扫了过期的码：断开后照常用旧令牌重连
      this.setState(localStorage.getItem(TOKEN_KEY) ? 'connecting' : 'pairfail')
    } else if (msg.t === 'err' && msg.code === 'version') {
      this.setState('version')
    } else {
    }
    for (const fn of this.listeners) {
      fn(msg)
    }
  }
}

export const conn = new Conn()
