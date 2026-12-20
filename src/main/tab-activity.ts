import type { TabStatus } from './session-constants'

/** 标准化标签活动信号：各智能体探针只负责把原生事件翻译为这几种信号 */
export type ActivitySignal =
  | {
      kind: 'main'
      state: TabStatus
      message?: string
      errorKind?: string
      // 可选的在途后台子任务精确快照（如 Claude Stop 的 background_tasks），用于自校准
      activeSubagentIds?: string[]
      ts?: string
    }
  | {
      kind: 'subagent_start'
      agentId: string
      ts?: string
    }
  | {
      kind: 'subagent_attention'
      agentId: string
      message?: string
      ts?: string
    }
  | {
      kind: 'subagent_stop'
      agentId: string
      activeSubagentIds?: string[]
      ts?: string
    }
  | {
      kind: 'snapshot'
      mainState: 'busy' | 'attention' | 'error' | 'idle'
      activeSubagents: number
      attention?: boolean
      message?: string
      errorKind?: string
      ts?: string
    }
  | {
      kind: 'interrupt'
      ts?: string
    }

export interface TabStateEmission {
  tabId: string
  state: TabStatus
  message?: string
  errorKind?: string
  ts?: string
}

interface TabEntry {
  mainState: TabStatus
  // 增量式追踪的活跃子任务集合（Claude Code / Codex）
  subagentIds: Set<string>
  // 正在等待审批的子任务集合
  attentionSubagentIds: Set<string>
  // 快照式追踪的活跃子任务数量（Antigravity）
  snapshotSubagents: number
  snapshotAttention: boolean
  emitted: TabStatus | null
  settleTimer: NodeJS.Timeout | null
  pendingDoneMessage?: string
  pendingDoneTs?: string
}

// 最后一个子 agent 结束且主回合早已空闲时，等待极短窗口再发 done；
// 若主会话立刻被回调唤醒转 busy，则取消该 done，避免状态绿/蓝闪烁。
const SUBAGENT_SETTLE_MS = 600

export class TabActivityTracker {
  private entries = new Map<string, TabEntry>()

  constructor(
    private emit: (ev: TabStateEmission) => void,
    private settleMs = SUBAGENT_SETTLE_MS
  ) {}

  /** 重置指定标签的活动状态（重建 PTY、退出、挂起、关闭标签时调用） */
  reset(tabId: string): void {
    const entry = this.entries.get(tabId)
    if (!entry) return
    this.clearSettle(entry)
    this.entries.delete(tabId)
  }

  /** 清空全部标签状态与定时器 */
  clearAll(): void {
    for (const entry of this.entries.values()) this.clearSettle(entry)
    this.entries.clear()
  }

  /** 消费一条标准化活动信号并按统一规则推导对外状态 */
  apply(tabId: string, sig: ActivitySignal): void {
    const entry = this.ensure(tabId)

    if (sig.kind === 'main') {
      this.applyMain(tabId, entry, sig)
    } else if (sig.kind === 'subagent_start') {
      this.applySubagentStart(tabId, entry, sig)
    } else if (sig.kind === 'subagent_attention') {
      this.applySubagentAttention(tabId, entry, sig)
    } else if (sig.kind === 'subagent_stop') {
      this.applySubagentStop(tabId, entry, sig)
    } else if (sig.kind === 'snapshot') {
      this.applySnapshot(tabId, entry, sig)
    } else if (sig.kind === 'interrupt') {
      this.applyInterrupt(tabId, entry, sig)
    } else {
      // 穷举分支兜底
    }
  }

  private ensure(tabId: string): TabEntry {
    let entry = this.entries.get(tabId)
    if (!entry) {
      entry = {
        mainState: 'idle',
        subagentIds: new Set(),
        attentionSubagentIds: new Set(),
        snapshotSubagents: 0,
        snapshotAttention: false,
        emitted: null,
        settleTimer: null
      }
      this.entries.set(tabId, entry)
    }
    return entry
  }

  private activeSubagentCount(entry: TabEntry): number {
    return entry.subagentIds.size + entry.snapshotSubagents
  }

  private hasAttention(entry: TabEntry): boolean {
    return entry.mainState === 'attention' || entry.attentionSubagentIds.size > 0 || entry.snapshotAttention
  }

  private clearSettle(entry: TabEntry): void {
    if (entry.settleTimer) {
      clearTimeout(entry.settleTimer)
      entry.settleTimer = null
    }
    entry.pendingDoneMessage = undefined
    entry.pendingDoneTs = undefined
  }

  private send(tabId: string, entry: TabEntry, state: TabStatus, message?: string, errorKind?: string, ts?: string): void {
    this.clearSettle(entry)
    entry.emitted = state
    this.emit({ tabId, state, message, errorKind, ts })
  }

  private scheduleSubagentDone(tabId: string, entry: TabEntry, ts?: string): void {
    this.clearSettle(entry)
    entry.pendingDoneTs = ts
    if (this.settleMs <= 0) {
      this.send(tabId, entry, 'done', undefined, undefined, ts)
      return
    }
    entry.settleTimer = setTimeout(() => {
      entry.settleTimer = null
      if (this.hasAttention(entry)) return
      if (entry.mainState === 'busy' || this.activeSubagentCount(entry) > 0) return
      if (entry.emitted === 'busy' || entry.emitted === 'attention' || entry.emitted === 'sub-running') {
        this.send(tabId, entry, 'done', entry.pendingDoneMessage, undefined, entry.pendingDoneTs)
      }
    }, this.settleMs)
  }

  private applyMain(tabId: string, entry: TabEntry, sig: Extract<ActivitySignal, { kind: 'main' }>): void {
    if (sig.activeSubagentIds) {
      entry.subagentIds = new Set(sig.activeSubagentIds)
      for (const id of [...entry.attentionSubagentIds]) {
        if (!entry.subagentIds.has(id)) entry.attentionSubagentIds.delete(id)
      }
    }

    if (sig.state === 'error') {
      entry.mainState = 'error'
      this.send(tabId, entry, 'error', sig.message, sig.errorKind, sig.ts)
      return
    }

    if (sig.state === 'attention') {
      entry.mainState = 'attention'
      this.send(tabId, entry, 'attention', sig.message, undefined, sig.ts)
      return
    }

    if (sig.state === 'busy') {
      entry.mainState = 'busy'
      if (this.hasAttention(entry)) {
        this.clearSettle(entry)
        return
      }
      this.send(tabId, entry, 'busy', sig.message, undefined, sig.ts)
      return
    }

    if (sig.state === 'done') {
      entry.mainState = 'done'
      if (this.hasAttention(entry)) {
        this.clearSettle(entry)
        return
      }
      if (this.activeSubagentCount(entry) > 0) {
        this.clearSettle(entry)
        if (entry.emitted !== 'sub-running') {
          this.send(tabId, entry, 'sub-running', undefined, undefined, sig.ts)
        }
        return
      }
      this.send(tabId, entry, 'done', sig.message, undefined, sig.ts)
      return
    }

    // 显式 idle（如兼容旧 .json 写入）：清空增量计数并透出
    entry.mainState = 'idle'
    entry.subagentIds.clear()
    entry.attentionSubagentIds.clear()
    this.send(tabId, entry, 'idle', sig.message, undefined, sig.ts)
  }

  private applySubagentStart(
    tabId: string,
    entry: TabEntry,
    sig: Extract<ActivitySignal, { kind: 'subagent_start' }>
  ): void {
    const id = sig.agentId.trim()
    if (!id) return
    entry.subagentIds.add(id)
    const clearedAttention = entry.attentionSubagentIds.delete(id)
    this.clearSettle(entry)
    if (this.hasAttention(entry)) return
    const next: TabStatus = entry.mainState === 'busy' ? 'busy' : 'sub-running'
    if (clearedAttention || entry.emitted !== next) {
      this.send(tabId, entry, next, undefined, undefined, sig.ts)
    }
  }

  private applySubagentAttention(
    tabId: string,
    entry: TabEntry,
    sig: Extract<ActivitySignal, { kind: 'subagent_attention' }>
  ): void {
    const id = sig.agentId.trim()
    if (!id) return
    entry.subagentIds.add(id)
    entry.attentionSubagentIds.add(id)
    this.send(tabId, entry, 'attention', sig.message, undefined, sig.ts)
  }

  private applySubagentStop(
    tabId: string,
    entry: TabEntry,
    sig: Extract<ActivitySignal, { kind: 'subagent_stop' }>
  ): void {
    const id = sig.agentId.trim()
    if (id) {
      entry.subagentIds.delete(id)
      entry.attentionSubagentIds.delete(id)
    }
    // 主回合已结束时才用后台快照校准，避免把尚未结束的同步子 agent 误删
    if (sig.activeSubagentIds && entry.mainState !== 'busy') {
      entry.subagentIds = new Set(sig.activeSubagentIds.filter((x) => x !== id))
      for (const att of [...entry.attentionSubagentIds]) {
        if (!entry.subagentIds.has(att)) entry.attentionSubagentIds.delete(att)
      }
    }

    if (this.hasAttention(entry)) return
    if (entry.mainState === 'busy') {
      if (entry.emitted !== 'busy') {
        this.send(tabId, entry, 'busy', undefined, undefined, sig.ts)
      }
      return
    }
    if (this.activeSubagentCount(entry) > 0) {
      if (entry.emitted !== 'sub-running') {
        this.send(tabId, entry, 'sub-running', undefined, undefined, sig.ts)
      }
      return
    }
    if (entry.emitted === 'busy' || entry.emitted === 'attention' || entry.emitted === 'sub-running') {
      this.scheduleSubagentDone(tabId, entry, sig.ts)
    }
  }

  private applySnapshot(tabId: string, entry: TabEntry, sig: Extract<ActivitySignal, { kind: 'snapshot' }>): void {
    const prevMain = entry.mainState
    const prevSubs = entry.snapshotSubagents
    const nextSubs = Math.max(0, Math.floor(sig.activeSubagents))
    const nextAttention = sig.attention === true || sig.mainState === 'attention'

    entry.mainState = sig.mainState
    entry.snapshotSubagents = nextSubs
    entry.snapshotAttention = nextAttention

    if (nextAttention) {
      if (entry.emitted !== 'attention') {
        this.send(tabId, entry, 'attention', sig.message, undefined, sig.ts)
      }
      return
    }

    if (sig.mainState === 'error') {
      if (entry.emitted !== 'error') {
        this.send(tabId, entry, 'error', sig.message, sig.errorKind, sig.ts)
      }
      return
    }

    if (sig.mainState === 'busy') {
      this.clearSettle(entry)
      if (entry.emitted !== 'busy') {
        this.send(tabId, entry, 'busy', sig.message, undefined, sig.ts)
      }
      return
    }

    if (nextSubs > 0) {
      this.clearSettle(entry)
      if (entry.emitted !== 'sub-running') {
        this.send(tabId, entry, 'sub-running', undefined, undefined, sig.ts)
      }
      return
    }

    // mainState === 'idle' && nextSubs === 0
    if (entry.emitted === 'busy' || entry.emitted === 'attention' || entry.emitted === 'sub-running') {
      // 主回合早已空闲、刚才是最后一个子 agent 结束 → 短暂合并窗口避免交接闪烁
      if (prevMain === 'idle' && prevSubs > 0) {
        this.scheduleSubagentDone(tabId, entry, sig.ts)
      } else {
        this.send(tabId, entry, 'done', sig.message, undefined, sig.ts)
      }
    } else if (entry.emitted === null) {
      entry.emitted = 'idle'
    } else {
      // 已经处于 done / idle / error，保持原状
    }
  }

  private applyInterrupt(tabId: string, entry: TabEntry, sig: Extract<ActivitySignal, { kind: 'interrupt' }>): void {
    this.clearSettle(entry)
    entry.mainState = 'idle'
    entry.subagentIds.clear()
    entry.attentionSubagentIds.clear()
    entry.snapshotSubagents = 0
    entry.snapshotAttention = false
    if (entry.emitted === 'busy' || entry.emitted === 'attention' || entry.emitted === 'sub-running') {
      this.send(tabId, entry, 'idle', undefined, undefined, sig.ts)
    }
  }
}
