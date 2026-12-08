// Antigravity CLI (agy) 相关：会话记录查找与元信息读取
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { UUID_RE } from './claude-paths'

// Antigravity CLI 的数据目录；设了 ANTIGRAVITY_CLI_HOME 时跟随它
export function agyHome(): string {
  return process.env.ANTIGRAVITY_CLI_HOME || join(homedir(), '.gemini', 'antigravity-cli')
}

export function agyConversationDbPath(sessionId: string): string | null {
  if (!UUID_RE.test(sessionId)) {
    return null
  }
  const p = join(agyHome(), 'conversations', `${sessionId}.db`)
  return existsSync(p) ? p : null
}

// 会话对话记录：~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl
export function agySessionPath(sessionId: string): string | null {
  if (!UUID_RE.test(sessionId)) {
    return null
  }
  const p = join(agyHome(), 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl')
  return existsSync(p) ? p : null
}

export function agySessionExists(sessionId: string): boolean {
  return agyConversationDbPath(sessionId) !== null || agySessionPath(sessionId) !== null
}

export interface AgySessionMeta {
  exists: boolean
  lastTs?: string
  mtime?: number
  customTitle?: string
  firstPrompt?: string
}

const FIRST_PROMPT_MAX = 200

function headRead(path: string, maxBytes: number): string {
  let fd = -1
  try {
    fd = openSync(path, 'r')
    const len = Math.min(statSync(path).size, maxBytes)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, 0)
    return buf.toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd >= 0) try { closeSync(fd) } catch {}
  }
}

function tailRead(path: string, maxBytes: number): string {
  let fd = -1
  try {
    fd = openSync(path, 'r')
    const size = statSync(path).size
    const len = Math.min(size, maxBytes)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, size - len)
    return buf.toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd >= 0) try { closeSync(fd) } catch {}
  }
}

function safeParse(line: string): Record<string, unknown> | null {
  try {
    return JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
}

// 从 USER_INPUT 的 content 里剥离 <USER_REQUEST>...</USER_REQUEST> 包裹，没包裹时取全文
export function extractAgyUserText(content: string): string {
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content)
  return (m ? m[1] : content).trim()
}

// 标题落在 annotations/<id>.pbtxt 的 title:"..." 里
function readAnnotationTitle(sessionId: string): string | undefined {
  const p = join(agyHome(), 'annotations', `${sessionId}.pbtxt`)
  if (!existsSync(p)) {
    return undefined
  }
  try {
    const raw = readFileSync(p, 'utf8')
    const m = /\btitle\s*:\s*"((?:\\.|[^"\\])*)"/.exec(raw)
    if (!m) {
      return undefined
    }
    let title: string
    try {
      title = JSON.parse(`"${m[1]}"`) as string
    } catch {
      title = m[1]
    }
    return title.trim() || undefined
  } catch {
    return undefined
  }
}

function readFirstPrompt(path: string): string | undefined {
  const raw = headRead(path, 64 * 1024)
  for (const line of raw.split(/\r?\n/)) {
    const obj = safeParse(line)
    if (!obj || obj.type !== 'USER_INPUT' || typeof obj.content !== 'string') {
      continue
    }
    const text = extractAgyUserText(obj.content).replace(/\s+/g, ' ').trim()
    if (!text) {
      continue
    }
    return text.slice(0, FIRST_PROMPT_MAX)
  }
  return undefined
}

export function readAgySessionMeta(sessionId: string): AgySessionMeta {
  const path = agySessionPath(sessionId)
  const dbPath = path ? null : agyConversationDbPath(sessionId)
  if (!path && !dbPath) {
    return { exists: false }
  }
  const customTitle = readAnnotationTitle(sessionId)
  const statTarget = path ?? dbPath!
  let mtime: number | undefined
  try {
    mtime = statSync(statTarget).mtimeMs
  } catch {}
  if (!path) {
    return { exists: true, mtime, customTitle }
  }
  const firstPrompt = readFirstPrompt(path)
  const raw = tailRead(path, 256 * 1024)
  if (!raw) {
    return { exists: true, mtime, customTitle, firstPrompt }
  }
  // 尾部若从文件中间切入则丢掉可能残缺的首段
  const lines = raw.split(/\r?\n/)
  if (statSync(path).size > 256 * 1024) {
    lines.shift()
  }
  let lastTs: string | undefined
  for (let i = lines.length - 1; i >= 0; i--) {
    const obj = safeParse(lines[i])
    if (!obj) {
      continue
    }
    if ((obj.type === 'USER_INPUT' || obj.type === 'PLANNER_RESPONSE') && typeof obj.created_at === 'string') {
      lastTs = obj.created_at
      break
    }
  }
  return { exists: true, lastTs, mtime, customTitle, firstPrompt }
}
