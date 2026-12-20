// Antigravity CLI (agy) 智能体：设置页、--settings 探针上报（会话 + 状态徽标）与真实 agy 恢复
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from './helpers/app'
import { freshDir, workDir } from './helpers/paths'
import { buildStore } from './helpers/store-fixture'
import { launchScreen, storeSnapshot, tabIcon } from './helpers/ui'

/** PATH 上有没有 agy */
function agyInstalled(): boolean {
  try {
    execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['agy'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** 找一个本机已存在且当前未活跃（无 -wal）的真实 agy 会话，避免干扰正在运行的对话 */
function findIdleRealAgySession(): string | null {
  const dir = join(homedir(), '.gemini', 'antigravity-cli', 'conversations')
  if (!existsSync(dir)) return null
  const uuidRe = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db$/i
  for (const name of readdirSync(dir)) {
    const m = uuidRe.exec(name)
    if (!m) continue
    if (existsSync(join(dir, `${name}-wal`))) continue
    return m[1]
  }
  return null
}

/** 写一份假的 agy 会话记录与标题注解 */
function writeFakeAgySession(agyHome: string, sessionId: string, title: string, prompt: string): void {
  const logsDir = join(agyHome, 'brain', sessionId, '.system_generated', 'logs')
  const annDir = join(agyHome, 'annotations')
  mkdirSync(logsDir, { recursive: true })
  mkdirSync(annDir, { recursive: true })
  writeFileSync(join(annDir, `${sessionId}.pbtxt`), `title:"${title}"\n`, 'utf8')
  const lines = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-08T01:00:00Z',
      content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-08T01:00:05Z',
      content: 'ok'
    }
  ]
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    lines.map((x) => JSON.stringify(x)).join('\n') + '\n',
    'utf8'
  )
}

/** 写一个模拟 agy 的可执行脚本：校验 --resume / --settings 并按 agy 的方式触发 title.command */
function writeMockAgyBin(dir: string, steps?: Array<{ delayMs: number; payload: Record<string, unknown> }>): string {
  const jsPath = join(dir, 'mock-agy.cjs')
  const timeline = steps ?? [
    { delayMs: 250, payload: { agent_state: 'working' } },
    { delayMs: 600, payload: { agent_state: 'working', tool_confirmation_pending: true } },
    { delayMs: 1000, payload: { agent_state: 'idle', tool_confirmation_pending: false } }
  ]
  const script = `
const fs = require('fs');
const { spawnSync } = require('child_process');
const args = process.argv.slice(2);
const sIdx = args.indexOf('--settings');
const rIdx = args.indexOf('--resume');
const settingsFile = sIdx >= 0 ? args[sIdx + 1] : '';
const resumeId = rIdx >= 0 ? args[rIdx + 1] : '';
const cfg = settingsFile ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : {};
const cmd = cfg && cfg.title && cfg.title.command;
function fire(payload) {
  if (!cmd) return;
  if (process.platform === 'win32') {
    spawnSync('cmd', ['/c', cmd], { input: JSON.stringify(payload), stdio: ['pipe', 'ignore', 'ignore'] });
  } else {
    spawnSync('sh', ['-c', cmd], { input: JSON.stringify(payload), stdio: ['pipe', 'ignore', 'ignore'] });
  }
}
const base = { cwd: process.cwd(), session_id: resumeId, conversation_id: resumeId };
fire({ ...base, session_id: '', conversation_id: '', agent_state: 'authenticating' });
fire({ ...base, agent_state: 'idle' });
const timeline = ${JSON.stringify(timeline)};
for (const step of timeline) {
  setTimeout(() => fire({ ...base, ...step.payload }), step.delayMs);
}
// 保持存活等待测试结束
setInterval(() => {}, 10000);
`
  writeFileSync(jsPath, script, 'utf8')
  if (process.platform === 'win32') {
    const cmdPath = join(dir, 'mock-agy.cmd')
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8')
    return cmdPath
  }
  const shPath = join(dir, 'mock-agy')
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, { mode: 0o755 })
  return shPath
}

test('Antigravity 设置页与 --settings 探针上报会话和状态流转', async ({ launch }) => {
  const sessionId = '22222222-3333-4444-8555-666666666666'
  const agyHome = freshDir('agy-home')
  const binDir = freshDir('agy-bin')
  const mockBin = writeMockAgyBin(binDir)
  const cwd = workDir()
  writeFakeAgySession(agyHome, sessionId, 'Agy Mock Title', 'hello antigravity')

  const h = await launch({
    env: { ANTIGRAVITY_CLI_HOME: agyHome },
    settings: { agyPath: mockBin, agyDangerousSkipPermissions: true },
    store: buildStore({
      groups: [
        {
          id: 'g_agy',
          name: 'Agy',
          cwd,
          tabs: [{ id: 't_agy', name: 'Agy', kind: 'agy', stack: [sessionId] }]
        }
      ],
      sessions: [{ id: sessionId, agent: 'agy' }]
    })
  })
  const { page } = h

  // 设置页包含 Antigravity 分页，展示可执行文件、危险模式开关与已找到状态
  await page.locator('#settingsBtn').click()
  await page.getByTestId('set-nav-agent').click()
  await page.getByTestId('set-agent-tab-agy').click()
  await expect(page.getByTestId('set-agy-path')).toHaveValue(mockBin)
  await expect(page.getByTestId('set-agy-danger-mode')).toBeChecked()
  await expect(page.getByTestId('set-agy-avail')).toHaveText('已找到')
  await page.locator('#set-close').click()

  // 启动画面认出主会话存在 → 显示「恢复会话」
  await expect(launchScreen(page, 't_agy').locator('.launch-action')).toHaveText('恢复会话')
  await launchScreen(page, 't_agy').locator('.launch-action').click()

  // 探针上报会话 id 与完整状态流转，最终落到 done（绿点）
  await expect
    .poll(() => storeSnapshot(page).then((s) => s.running['t_agy'] ?? null), { timeout: 15_000 })
    .toBe(sessionId)

  await expect
    .poll(() => tabIcon(page, 't_agy').getAttribute('class'), { timeout: 15_000 })
    .toContain('st-done')

  // 元信息从 annotations/*.pbtxt 与 transcript.jsonl 补齐
  await expect
    .poll(() =>
      storeSnapshot(page).then((s) => {
        const rec = s.sessions.find((x) => x.id === sessionId)
        return rec ? `${rec.ccTitle ?? ''}|${rec.firstPrompt ?? ''}` : ''
      }),
      { timeout: 10_000 }
    )
    .toBe('Agy Mock Title|hello antigravity')
})

test('Antigravity 主会话空闲但子 agent 仍在运行时显示 sub 运行中，全部完成后才转 done', async ({ launch }) => {
  const sessionId = '33333333-4444-4555-8666-777777777777'
  const agyHome = freshDir('agy-sub-home')
  const binDir = freshDir('agy-sub-bin')
  const mockBin = writeMockAgyBin(binDir, [
    { delayMs: 250, payload: { agent_state: 'working', subagents: [{ name: 'worker-1', status: 'running' }] } },
    // 主会话派完子 agent 后切回 idle，但子 agent 仍在 running -> 进入 sub 运行中中间态
    { delayMs: 3000, payload: { agent_state: 'idle', subagents: [{ name: 'worker-1', status: 'running' }] } },
    // 7s 后子 agent 完成 -> 进入收敛窗口，随后落到 done
    { delayMs: 7000, payload: { agent_state: 'idle', subagents: [{ name: 'worker-1', status: 'completed' }] } }
  ])
  const cwd = workDir()
  writeFakeAgySession(agyHome, sessionId, 'Agy Subagent Title', 'spawn worker')

  const h = await launch({
    env: { ANTIGRAVITY_CLI_HOME: agyHome },
    settings: { agyPath: mockBin, agyDangerousSkipPermissions: true },
    store: buildStore({
      groups: [
        {
          id: 'g_agy_sub',
          name: 'AgySub',
          cwd,
          tabs: [{ id: 't_agy_sub', name: 'AgySub', kind: 'agy', stack: [sessionId] }]
        }
      ],
      sessions: [{ id: sessionId, agent: 'agy' }]
    })
  })
  const { page } = h

  await launchScreen(page, 't_agy_sub').locator('.launch-action').click()
  await expect
    .poll(() => tabIcon(page, 't_agy_sub').getAttribute('class'), { timeout: 15_000 })
    .toContain('st-busy')

  // 主会话在 3s 已发 idle，但子 agent 要到 7s 才完成；中间阶段应显示 sub 运行中
  await expect
    .poll(() => tabIcon(page, 't_agy_sub').getAttribute('class'), { timeout: 15_000 })
    .toContain('st-sub-running')
  const row = page.locator('.tab-row[data-t="t_agy_sub"]')
  await expect(row.locator('.trow-badge')).toHaveText('sub运行中')
  await expect(row.locator('.trow-badge')).toHaveClass(/\bbs-sub-running\b/)

  // 子 agent 完成后收敛到 done
  await expect
    .poll(() => tabIcon(page, 't_agy_sub').getAttribute('class'), { timeout: 15_000 })
    .toContain('st-done')
})

test('真实 Antigravity CLI 恢复会话后上报会话 id 并识别前台程序', async ({ launch }) => {
  const realSid = agyInstalled() ? findIdleRealAgySession() : null
  test.skip(!realSid, '本机未安装 agy 或没有空闲的历史会话')

  const cwd = workDir()
  const h = await launch({
    store: buildStore({
      groups: [
        {
          id: 'g_agy_real',
          name: 'AgyReal',
          cwd,
          tabs: [{ id: 't_agy_real', name: 'AgyReal', kind: 'agy', stack: [realSid!] }]
        }
      ],
      sessions: [{ id: realSid!, agent: 'agy' }]
    })
  })
  const { page } = h

  await expect(launchScreen(page, 't_agy_real').locator('.launch-action')).toHaveText('恢复会话')
  await launchScreen(page, 't_agy_real').locator('.launch-action').click()

  await expect
    .poll(() => storeSnapshot(page).then((s) => s.running['t_agy_real'] ?? null), { timeout: 30_000 })
    .toBe(realSid)

  await expect
    .poll(() => tabIcon(page, 't_agy_real').getAttribute('data-fg'), { timeout: 15_000 })
    .toBe('agy')
})
