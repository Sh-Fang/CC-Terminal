// 会话来源 / 标签状态的合法取值。主进程多处校验共用，避免各文件各写一份导致漂移。

import type { SessionSource } from '../shared/store-types'

export type { SessionSource }
export type TabStatus = 'busy' | 'attention' | 'done' | 'idle' | 'error' | 'sub-running'

export const SESSION_SOURCES: readonly SessionSource[] = ['startup', 'clear', 'compact', 'resume', 'fork']
// 外部信号允许注入的主会话状态；sub-running 只由状态机在「主已完成、子仍在跑」时对外发出
export const TAB_STATES: readonly TabStatus[] = ['busy', 'attention', 'done', 'idle', 'error']

const SOURCE_SET = new Set<string>(SESSION_SOURCES)
const STATE_SET = new Set<string>(TAB_STATES)

export function isSessionSource(v: unknown): v is SessionSource {
  return typeof v === 'string' && SOURCE_SET.has(v)
}

export function isTabStatus(v: unknown): v is TabStatus {
  return typeof v === 'string' && STATE_SET.has(v)
}
