// 一个远程连接打开的对话视图：找到标签页当前会话的记录文件，解码后分页发送，
// 之后事件监听文件变更增量读取，把新增或改动的消息推过去。标签页换了会话（如 /clear）就整页重发。
import { closeSync, openSync, readFileSync, readSync, statSync, unwatchFile, watch, watchFile, type FSWatcher } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import type { RemoteTab, ServerMsg } from '../../shared/remote'
import { findSessionJsonl } from '../claude-paths'
import { codexSessionPath } from '../codex-helper'
import { piSessionPath } from '../pi-helper'
import { agySessionPath } from '../agy-helper'
import { TranscriptDecoder } from './transcript'

// 每页消息数
const PAGE = 50
// fs.watch 事件合并防抖
const WATCH_DEBOUNCE_MS = 50
// 兜底 stat 轮询间隔（防止个别平台上 fs.watch 漏事件）
const FALLBACK_POLL_MS = 2000
// 新会话记录文件尚未创建时的初始重试间隔与最大快速重试次数
const FAST_RETRY_MS = 400
const SLOW_RETRY_MS = 1500
const FAST_RETRY_LIMIT = 20

export class ChatFeed {
  private sessionId: string | null = null
  private path: string | null = null
  private decoder: TranscriptDecoder | null = null
  // 已读到的字节位置，以及末尾不完整的半行
  private offset = 0
  private rest = ''
  private utf8 = new StringDecoder('utf8')
  private watcher: FSWatcher | null = null
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private listener: (() => void) | null = null
  private retry: ReturnType<typeof setTimeout> | null = null
  private pokeTimer: ReturnType<typeof setTimeout> | null = null
  private retryCount = 0
  private closed = false

  constructor(
    readonly tabId: string,
    private readonly lookup: (tabId: string) => RemoteTab | null,
    private readonly send: (m: ServerMsg) => void
  ) {}

  /** 打开或翻页：before 为空时发最新一页 */
  open(before?: number): void {
    const tab = this.lookup(this.tabId)
    if (before !== undefined && this.decoder && tab?.sessionId === this.sessionId) {
      this.sendPage(before, true)
      return
    }
    this.retryCount = 0
    this.load()
  }

  /** 标签页列表变了：会话换了就重新加载 */
  onTabsChanged(): void {
    const tab = this.lookup(this.tabId)
    if (tab && tab.sessionId !== this.sessionId) {
      this.retryCount = 0
      this.load()
    }
  }

  /** 收到用户输入后主动触发一次快速增量检查 */
  poke(): void {
    if (this.closed) {
      return
    }
    if (this.pokeTimer) {
      clearTimeout(this.pokeTimer)
    }
    this.pokeTimer = setTimeout(() => {
      this.pokeTimer = null
      if (this.closed) {
        return
      }
      if (this.path) {
        this.readMore(this.path)
      } else {
        this.load()
      }
    }, 120)
  }

  close(): void {
    this.closed = true
    this.unwatch()
  }

  private unwatch(): void {
    if (this.retry) {
      clearTimeout(this.retry)
      this.retry = null
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.pokeTimer) {
      clearTimeout(this.pokeTimer)
      this.pokeTimer = null
    }
    if (this.watcher) {
      try {
        this.watcher.close()
      } catch {
        // 忽略关闭 watcher 时的系统句柄异常
      }
      this.watcher = null
    }
    if (this.path && this.listener) {
      unwatchFile(this.path, this.listener)
    }
    this.listener = null
  }

  private scheduleRead(path: string): void {
    if (this.closed || path !== this.path || this.debounceTimer) {
      return
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      this.readMore(path)
    }, WATCH_DEBOUNCE_MS)
  }

  private load(): void {
    this.unwatch()
    const tab = this.lookup(this.tabId)
    this.sessionId = tab?.sessionId ?? null
    this.path = null
    this.decoder = null
    this.offset = 0
    this.rest = ''
    this.utf8 = new StringDecoder('utf8')
    if (tab?.agent && this.sessionId) {
      this.path =
        tab.agent === 'codex'
          ? codexSessionPath(this.sessionId)
          : tab.agent === 'pi'
            ? piSessionPath(this.sessionId)
            : tab.agent === 'agy'
              ? agySessionPath(this.sessionId)
              : findSessionJsonl(this.sessionId)
    }
    if (!this.path) {
      this.send({ t: 'chat.page', tabId: this.tabId, sessionId: this.sessionId, messages: [], before: null, older: false })
      // 新会话的记录文件要等第一条消息才创建，前几次快速重试以便首条消息尽早出现
      if (tab?.agent && this.sessionId && !this.closed) {
        this.retryCount++
        const delay = this.retryCount <= FAST_RETRY_LIMIT ? FAST_RETRY_MS : SLOW_RETRY_MS
        this.retry = setTimeout(() => this.load(), delay)
      }
      return
    }
    this.decoder = new TranscriptDecoder(
      tab?.agent === 'codex'
        ? 'codex'
        : tab?.agent === 'pi'
          ? 'pi'
          : tab?.agent === 'agy'
            ? 'agy'
            : 'claude'
    )
    const buf = readFileSync(this.path)
    this.offset = buf.length
    this.decoder.feed(this.split(this.utf8.write(buf)))
    this.sendPage(this.decoder.messages.length, false)
    const path = this.path
    // 优先用系统事件监听，毫秒级感知新写入
    try {
      this.watcher = watch(path, () => this.scheduleRead(path))
      this.watcher.on('error', () => {
        if (this.watcher) {
          this.watcher.close()
          this.watcher = null
        }
      })
    } catch {
      this.watcher = null
    }
    // 保留低频 stat 轮询兜底
    this.listener = () => this.readMore(path)
    watchFile(path, { interval: FALLBACK_POLL_MS }, this.listener)
  }

  /** 把新读到的文字切成整行，末尾的半行留到下次 */
  private split(text: string): string[] {
    const lines = (this.rest + text).split('\n')
    this.rest = lines.pop() ?? ''
    return lines
  }

  private readMore(path: string): void {
    if (this.closed || path !== this.path || !this.decoder) {
      return
    }
    let size: number
    try {
      size = statSync(path).size
    } catch {
      return
    }
    // 文件被重写变短：整个重新加载
    if (size < this.offset) {
      this.load()
      return
    }
    if (size === this.offset) {
      return
    }
    const buf = Buffer.alloc(size - this.offset)
    const fd = openSync(path, 'r')
    try {
      readSync(fd, buf, 0, buf.length, this.offset)
    } finally {
      closeSync(fd)
    }
    this.offset = size
    const changed = this.decoder.feed(this.split(this.utf8.write(buf)))
    if (changed.length > 0) {
      this.send({ t: 'chat.append', tabId: this.tabId, messages: changed })
    }
  }

  /** 发 end 之前的一页 */
  private sendPage(end: number, older: boolean): void {
    const all = this.decoder?.messages ?? []
    const stop = Math.max(0, Math.min(end, all.length))
    const start = Math.max(0, stop - PAGE)
    this.send({
      t: 'chat.page',
      tabId: this.tabId,
      sessionId: this.sessionId,
      messages: all.slice(start, stop),
      before: start > 0 ? start : null,
      older
    })
  }
}
