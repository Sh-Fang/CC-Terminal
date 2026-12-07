// Pi 智能体：预置会话后恢复启动，Pi 的扩展上报 SessionStart，标签页跟随为 Pi
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from './helpers/app'
import { freshDir, workDir } from './helpers/paths'
import { buildStore } from './helpers/store-fixture'
import { launchScreen, storeSnapshot, tabIcon } from './helpers/ui'

/** PATH 上有没有 pi */
function piInstalled(): boolean {
  try {
    execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['pi'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** 按 Pi 的目录编码规则写一个带一条用户消息的会话记录 */
function writePiSession(piHome: string, cwd: string, sessionId: string): void {
  const safe = `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
  const dir = join(piHome, 'sessions', safe)
  mkdirSync(dir, { recursive: true })
  const ts = '2026-01-01T00:00:00.000Z'
  const lines = [
    { type: 'session', version: 3, id: sessionId, timestamp: ts, cwd },
    {
      type: 'message',
      id: 'u0000001',
      parentId: null,
      timestamp: ts,
      message: { role: 'user', content: 'hello pi', timestamp: Date.parse(ts) }
    }
  ]
  writeFileSync(
    join(dir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`),
    lines.map((x) => JSON.stringify(x)).join('\n') + '\n',
    'utf8'
  )
}

test('Pi 标签页恢复会话后运行，并上报会话 id', async ({ launch }) => {
  test.skip(!piInstalled(), '本机没有安装 pi')
  const sessionId = '11111111-2222-4333-8444-555555555555'
  const piHome = freshDir('pi-home')
  // Pi 首次启动会下载 fd / ripgrep；从本机已安装的目录复制，避免测试等下载
  const srcBin = join(homedir(), '.pi', 'agent', 'bin')
  if (existsSync(srcBin)) {
    cpSync(srcBin, join(piHome, 'bin'), { recursive: true })
  }
  const cwd = workDir()
  writePiSession(piHome, cwd, sessionId)

  const h = await launch({
    env: { PI_CODING_AGENT_DIR: piHome },
    store: buildStore({
      groups: [
        {
          id: 'g_pi',
          name: 'Pi',
          cwd,
          tabs: [{ id: 't_pi', name: 'Pi', kind: 'pi', stack: [sessionId] }]
        }
      ],
      sessions: [{ id: sessionId }]
    })
  })
  const { page } = h

  // 启动画面认出 Pi，主会话记录在 → 按钮是「恢复会话」
  await expect(launchScreen(page, 't_pi').locator('.launch-action')).toHaveText('恢复会话')
  await launchScreen(page, 't_pi').locator('.launch-action').click()

  // Pi 启动后扩展上报 SessionStart，主进程把该会话记为正在运行
  await expect.poll(() => storeSnapshot(page).then((s) => s.running['t_pi'] ?? null), {
    timeout: 120_000
  }).toBe(sessionId)

  // 前台程序识别为 pi
  await expect.poll(() => tabIcon(page, 't_pi').getAttribute('data-fg'), {
    timeout: 15_000
  }).toBe('pi')
})
