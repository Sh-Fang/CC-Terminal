// Pi CLI 相关：会话记录查找与元信息读取
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SESSION_ID_RE = /^[0-9A-Za-z][0-9A-Za-z._-]*$/

// Pi 的配置目录；设了 PI_CODING_AGENT_DIR 时跟随它
export function piHome(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent')
}

export function piSessionsRoot(): string {
  return join(piHome(), 'sessions')
}

// Pi 把 cwd 编码成 --<去掉开头分隔符、把 / \ : 换成 ->-- 作为会话目录名
export function encodePiCwd(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
}

// 会话文件名是 <ISO 时间戳>_<sessionId>.jsonl；按 id 后缀匹配
function findInDir(dir: string, sessionId: string): string | null {
  try {
    const suffix = `_${sessionId}.jsonl`
    const hit = readdirSync(dir).find((f) => f.endsWith(suffix))
    return hit ? join(dir, hit) : null
  } catch {
    return null
  }
}

// sessionId → jsonl 绝对路径缓存；命中后前验存在性，文件被清理则失效重扫
const pathCache = new Map<string, string>()

export function piSessionPath(sessionId: string, cwd?: string): string | null {
  if (!SESSION_ID_RE.test(sessionId)) {
    return null
  }
  const cached = pathCache.get(sessionId)
  if (cached) {
    if (existsSync(cached)) {
      return cached
    }
    pathCache.delete(sessionId)
  }
  const root = piSessionsRoot()
  if (!existsSync(root)) {
    return null
  }
  if (cwd) {
    const hit = findInDir(join(root, encodePiCwd(cwd)), sessionId)
    if (hit) {
      pathCache.set(sessionId, hit)
      return hit
    }
  }
  try {
    for (const entry of readdirSync(root)) {
      const dir = join(root, entry)
      try {
        if (!statSync(dir).isDirectory()) continue
      } catch {
        continue
      }
      const hit = findInDir(dir, sessionId)
      if (hit) {
        pathCache.set(sessionId, hit)
        return hit
      }
    }
  } catch {}
  return null
}

export function piSessionExists(sessionId: string, cwd?: string): boolean {
  return piSessionPath(sessionId, cwd) !== null
}

export interface PiSessionMeta {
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

// 消息内容里的纯文字：字符串或内容块数组
function textOf(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        const o = b as Record<string, unknown>
        return o?.type === 'text' && typeof o.text === 'string' ? o.text : ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

// 第一条用户消息：跳过系统提示、分支摘要等内部条目
function readFirstPrompt(path: string): string | undefined {
  const raw = headRead(path, 64 * 1024)
  for (const line of raw.split(/\r?\n/)) {
    const obj = safeParse(line)
    if (!obj || obj.type !== 'message') {
      continue
    }
    const msg = (obj.message ?? {}) as Record<string, unknown>
    if (msg.role !== 'user') {
      continue
    }
    const text = textOf(msg.content).replace(/\s+/g, ' ').trim()
    if (!text) {
      continue
    }
    return text.slice(0, FIRST_PROMPT_MAX)
  }
  return undefined
}

export function readPiSessionMeta(sessionId: string, cwd?: string): PiSessionMeta {
  const path = piSessionPath(sessionId, cwd)
  if (!path) {
    return { exists: false }
  }
  let mtime: number | undefined
  try {
    mtime = statSync(path).mtimeMs
  } catch {}
  const firstPrompt = readFirstPrompt(path)
  const raw = tailRead(path, 256 * 1024)
  if (!raw) {
    return { exists: true, mtime, firstPrompt }
  }
  // 尾部可能从行中间开始，丢掉首段
  const lines = raw.split(/\r?\n/).slice(1).filter((l) => l.length > 0)
  let lastTs: string | undefined
  let customTitle: string | undefined
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lastTs && customTitle !== undefined) {
      break
    }
    const obj = safeParse(lines[i])
    if (!obj) {
      continue
    }
    if (customTitle === undefined && obj.type === 'session_info' && typeof obj.name === 'string') {
      customTitle = obj.name.trim()
      continue
    }
    if (!lastTs && obj.type === 'message' && typeof obj.timestamp === 'string') {
      const msg = (obj.message ?? {}) as Record<string, unknown>
      if (msg.role === 'user' || msg.role === 'assistant') {
        lastTs = obj.timestamp
      }
    }
  }
  return { exists: true, lastTs, mtime, customTitle: customTitle || undefined, firstPrompt }
}
