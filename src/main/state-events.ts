import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFile,
  readFileSync,
  readSync,
  statSync,
  watch,
  type FSWatcher
} from 'node:fs'
import { join } from 'node:path'
import { isTabStatus } from './session-constants'
import { TabActivityTracker, type ActivitySignal } from './tab-activity'
import { sendToMain } from './windows'

interface JsonFileState {
  debounce: NodeJS.Timeout | null
  lastJson: string
}

interface JsonlFileState {
  debounce: NodeJS.Timeout | null
  offset: number
}

let activeWatcher: StateEventWatcher | null = null

/** 重置指定标签页在主进程中的活动状态与文件偏移（重建/退出/挂起/关闭时调用） */
export function resetTabState(tabId: string): void {
  activeWatcher?.resetTab(tabId)
}

function readByteRange(path: string, start: number, end: number): string {
  const len = end - start
  if (len <= 0) return ''
  let fd = -1
  try {
    fd = openSync(path, 'r')
    const buf = Buffer.alloc(len)
    const n = readSync(fd, buf, 0, len, start)
    return buf.toString('utf8', 0, n)
  } catch {
    return ''
  } finally {
    if (fd >= 0) try { closeSync(fd) } catch {}
  }
}

function stringList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined
  const out: string[] = []
  for (const item of v) {
    if (typeof item === 'string' && item.trim()) out.push(item.trim())
  }
  return out
}

function parseSignal(raw: Record<string, unknown>): ActivitySignal | null {
  const ts = typeof raw.ts === 'string' ? raw.ts : undefined
  const kind = raw.kind

  if (kind === 'main') {
    const state = isTabStatus(raw.state) ? raw.state : null
    if (!state) return null
    return {
      kind: 'main',
      state,
      message: typeof raw.message === 'string' ? raw.message : undefined,
      errorKind: typeof raw.errorKind === 'string' ? raw.errorKind : undefined,
      activeSubagentIds: stringList(raw.activeSubagentIds),
      ts
    }
  } else if (kind === 'subagent_start') {
    const agentId = typeof raw.agentId === 'string' ? raw.agentId.trim() : ''
    if (!agentId) return null
    return { kind: 'subagent_start', agentId, ts }
  } else if (kind === 'subagent_attention') {
    const agentId = typeof raw.agentId === 'string' ? raw.agentId.trim() : ''
    if (!agentId) return null
    return {
      kind: 'subagent_attention',
      agentId,
      message: typeof raw.message === 'string' ? raw.message : undefined,
      ts
    }
  } else if (kind === 'subagent_stop') {
    const agentId = typeof raw.agentId === 'string' ? raw.agentId.trim() : ''
    if (!agentId) return null
    return {
      kind: 'subagent_stop',
      agentId,
      activeSubagentIds: stringList(raw.activeSubagentIds),
      ts
    }
  } else if (kind === 'snapshot') {
    const ms = raw.mainState
    if (ms !== 'busy' && ms !== 'attention' && ms !== 'error' && ms !== 'idle') return null
    const activeSubagents =
      typeof raw.activeSubagents === 'number' && Number.isFinite(raw.activeSubagents) ? raw.activeSubagents : 0
    return {
      kind: 'snapshot',
      mainState: ms,
      activeSubagents,
      attention: raw.attention === true,
      message: typeof raw.message === 'string' ? raw.message : undefined,
      errorKind: typeof raw.errorKind === 'string' ? raw.errorKind : undefined,
      ts
    }
  } else if (kind === 'interrupt') {
    return { kind: 'interrupt', ts }
  } else {
    return null
  }
}

export class StateEventWatcher {
  private jsonFiles = new Map<string, JsonFileState>()
  private jsonlFiles = new Map<string, JsonlFileState>()
  private watcher: FSWatcher | null = null
  private tracker = new TabActivityTracker((payload) => sendToMain('state:event', payload))

  constructor(private dir: string) {}

  start(): void {
    activeWatcher = this
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true })
    // 已有文件按当前内容/末尾记为已读：上次运行留下的状态不再发给同 id 的标签页
    for (const name of readdirSync(this.dir)) {
      if (name.endsWith('.json')) {
        let raw = ''
        try { raw = readFileSync(join(this.dir, name), { encoding: 'utf8' }) } catch {}
        this.jsonFiles.set(name, { debounce: null, lastJson: raw })
      } else if (name.endsWith('.jsonl')) {
        try {
          const sz = statSync(join(this.dir, name)).size
          this.jsonlFiles.set(name, { debounce: null, offset: sz })
        } catch {}
      } else {
        // 忽略 .agy.state / .tmp 等辅助文件
      }
    }
    this.watcher = watch(this.dir, { persistent: false }, (_evt, filename) => {
      if (!filename) return
      const name = String(filename)
      if (name.endsWith('.json')) {
        this.scheduleJson(name)
      } else if (name.endsWith('.jsonl')) {
        this.scheduleJsonl(name)
      } else {
        // 忽略其他文件
      }
    })
  }

  stop(): void {
    if (activeWatcher === this) activeWatcher = null
    try { this.watcher?.close() } catch {}
    this.watcher = null
    for (const s of this.jsonFiles.values()) if (s.debounce) clearTimeout(s.debounce)
    for (const s of this.jsonlFiles.values()) if (s.debounce) clearTimeout(s.debounce)
    this.jsonFiles.clear()
    this.jsonlFiles.clear()
    this.tracker.clearAll()
  }

  /** 清空指定标签页的活动状态与文件读位 */
  resetTab(tabId: string): void {
    this.tracker.reset(tabId)
    const jsonName = `${tabId}.json`
    const js = this.jsonFiles.get(jsonName)
    if (js) {
      if (js.debounce) clearTimeout(js.debounce)
      js.debounce = null
      js.lastJson = ''
    }
    const jsonlName = `${tabId}.jsonl`
    const jls = this.jsonlFiles.get(jsonlName)
    if (jls) {
      if (jls.debounce) clearTimeout(jls.debounce)
      jls.debounce = null
      jls.offset = 0
    }
  }

  private scheduleJson(name: string): void {
    let st = this.jsonFiles.get(name)
    if (!st) {
      st = { debounce: null, lastJson: '' }
      this.jsonFiles.set(name, st)
    }
    if (st.debounce) clearTimeout(st.debounce)
    st.debounce = setTimeout(() => this.readJson(name), 50)
  }

  private readJson(name: string): void {
    const st = this.jsonFiles.get(name)
    if (!st) return
    st.debounce = null
    const full = join(this.dir, name)
    readFile(full, { encoding: 'utf8' }, (err, raw) => {
      if (err) {
        st.lastJson = ''
        return
      }
      if (raw === st.lastJson) return
      st.lastJson = raw
      let obj: Record<string, unknown>
      try {
        obj = JSON.parse(raw) as Record<string, unknown>
      } catch { return }
      const state = isTabStatus(obj.state) ? obj.state : null
      if (!state) return
      const tabId = name.slice(0, -'.json'.length)
      this.tracker.apply(tabId, {
        kind: 'main',
        state,
        message: typeof obj.message === 'string' ? obj.message : undefined,
        // StopFailure 的错误分类（rate_limit / overloaded / server_error…），渲染层据此出中文文案
        errorKind: typeof obj.errorKind === 'string' ? obj.errorKind : undefined,
        ts: typeof obj.ts === 'string' ? obj.ts : undefined
      })
    })
  }

  private scheduleJsonl(name: string): void {
    let st = this.jsonlFiles.get(name)
    if (!st) {
      st = { debounce: null, offset: 0 }
      this.jsonlFiles.set(name, st)
    }
    if (st.debounce) clearTimeout(st.debounce)
    st.debounce = setTimeout(() => this.drainJsonl(name), 50)
  }

  private drainJsonl(name: string): void {
    const st = this.jsonlFiles.get(name)
    if (!st) return
    st.debounce = null
    const full = join(this.dir, name)
    let size: number
    try { size = statSync(full).size } catch {
      st.offset = 0
      return
    }
    if (size <= st.offset) {
      if (size < st.offset) st.offset = 0
      else return
    }
    const start = st.offset
    st.offset = size
    const chunk = readByteRange(full, start, size)
    if (!chunk) return
    const tabId = name.slice(0, -'.jsonl'.length)
    const lines = chunk.split(/\r?\n/).filter((l) => l.length > 0)
    for (const line of lines) {
      let obj: Record<string, unknown>
      try {
        obj = JSON.parse(line) as Record<string, unknown>
      } catch { continue }
      const sig = parseSignal(obj)
      if (sig) this.tracker.apply(tabId, sig)
    }
  }
}
