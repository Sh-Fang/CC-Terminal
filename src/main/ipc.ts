import { app, BrowserWindow as BrowserWindowClass, dialog, ipcMain, shell, type BrowserWindow } from 'electron'
import { existsSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { request as httpsRequest } from 'node:https'
import { request as httpRequest } from 'node:http'
import { createPty, killPty, killPtyAndWait, resizePty, shellPids, writePty } from './pty-manager'
import { currentForeground, pokeForeground, startForegroundWatch } from './foreground'
import { sampleUsage } from './resource-usage'
import { applyOp, setStoreChangeListener, snapshot, type StoreOp } from './store'
import { agentPathSetting, isAgentAvailable, sessionExists } from './claude-helper'
import { codexSessionExists, codexSessionPath } from './codex-helper'
import { piSessionExists, piSessionPath } from './pi-helper'
import { agySessionExists, agySessionPath } from './agy-helper'
import { findSessionJsonl } from './claude-paths'
import {
  cancelInstall as verCancelInstall,
  install as verInstall,
  listInstalled as verListInstalled,
  listRemote as verListRemote,
  uninstall as verUninstall,
  versionFromPath as verFromPath
} from './cc-versions'
import { ensureHookAssets, type HookPaths } from './hook-assets'
import { resetTabState } from './state-events'
import { readSessionMeta } from './jsonl-reader'
import { loadSettings, saveSettings, type Settings } from './settings'
import { applyDisableAutoupdater, readUserEnv } from './sys-env'
import { readClipboardSelection, writeClipboardText } from './clipboard'
import type { AgentKind } from '../shared/store-types'
import { isSafeExternalUrl } from './url-safety'
import {
  checkForUpdate,
  quitAndInstallUpdate,
  setUpdateEventSink,
  startUpdateDownload
} from './update-check'
import type { UpdateActionResult } from '../shared/update'
import { t } from './i18n'
import { moveFloaterTo, pushCountsToFloater, setFloaterDragging, setFloaterEnabled, setFloaterFocusable } from './floater'
import { sendToMain } from './windows'
import {
  pushActionResult,
  pushScreen,
  regenPair,
  remoteBrief,
  remoteInfo,
  remotePtyData,
  remoteSettingsChanged,
  revokeDevice,
  setRemoteEnabled,
  setRemotePort,
  setRemoteTabs
} from './remote/server'
import type { RemoteActionResult, RemoteGroup } from '../shared/remote'

function shouldDisableAutoupdate(): boolean {
  try { return loadSettings().disableAutoupdater } catch { return true }
}

function npmRegistry(): string {
  return loadSettings().npmRegistry
}

// 渲染层传来的智能体名只认已知的几个
function agentOf(v: unknown): AgentKind {
  if (v === 'codex' || v === 'pi' || v === 'agy') {
    return v
  }
  return 'claude'
}

// npm 镜像测速：HEAD 请求测响应头到达耗时，任何状态码都算通；超时/连不上返回 -1
function pingRegistry(rawUrl: string): Promise<number> {
  return new Promise((resolve) => {
    let u: URL
    try { u = new URL(rawUrl) } catch { resolve(-1); return }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') { resolve(-1); return }
    const t0 = Date.now()
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(
      u,
      { method: 'HEAD', timeout: 5000 },
      (res) => {
        res.destroy()
        resolve(Date.now() - t0)
      }
    )
    req.on('timeout', () => { req.destroy(); resolve(-1) })
    req.on('error', () => resolve(-1))
    req.end()
  })
}

interface UpdateInstallLifecycle {
  prepare: () => void
  rollback: () => void
}

export function registerPtyIpc(
  getWindow: () => BrowserWindow | null,
  updateInstallLifecycle: UpdateInstallLifecycle
): void {
  let hookPaths: HookPaths | null = null
  const getHookPaths = (): HookPaths => {
    if (!hookPaths) hookPaths = ensureHookAssets()
    return hookPaths
  }
  // 启动即物化，方便首条命令直接引用
  try { getHookPaths() } catch (e) { console.error('[hooks] ensure failed', e) }

  ipcMain.handle('shell:openExternal', (_e, url: string) => {
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url)
      return true
    }
    return false
  })

  // 系统资源管理器打开本地路径；仅接受存在的路径
  ipcMain.handle('shell:openPath', async (_e, p: string) => {
    if (typeof p !== 'string' || !p) return { ok: false, error: '空路径' }
    try {
      if (!existsSync(p)) return { ok: false, error: '路径不存在' }
    } catch {
      return { ok: false, error: '路径不可访问' }
    }
    const err = await shell.openPath(p)
    return err ? { ok: false, error: err } : { ok: true }
  })

  // 唯一数据源：渲染层读快照、发写操作；任何变更（含主进程处理会话事件）都推 store:changed
  setStoreChangeListener((snap) => sendToMain('store:changed', snap))
  ipcMain.handle('store:load', () => snapshot())
  ipcMain.handle('store:op', (_e, o: StoreOp) => applyOp(o))

  ipcMain.handle('settings:load', () => loadSettings())
  ipcMain.handle('settings:save', (_e, s: unknown) => {
    const saved = saveSettings(s)
    remoteSettingsChanged()
    return saved
  })

  ipcMain.handle('clipboard:read', () => readClipboardSelection())
  ipcMain.handle('clipboard:write', (_e, text: unknown) =>
    typeof text === 'string' ? writeClipboardText(text) : false
  )

  ipcMain.handle('sysenv:applyDisableAutoupdater', (_e, enabled: boolean) =>
    applyDisableAutoupdater(!!enabled)
  )
  ipcMain.handle('sysenv:readDisableAutoupdater', () => readUserEnv('DISABLE_AUTOUPDATER'))

  // 开机自启：系统登录项（注册表 Run 键）即唯一事实源，不落 settings.json
  ipcMain.handle('app:getAutoLaunch', () => app.getLoginItemSettings().openAtLogin)
  ipcMain.handle('app:setAutoLaunch', (_e, enabled: boolean) => {
    // 开发模式下登录项会指向 electron.exe，写了也没意义
    if (!app.isPackaged) return { ok: false }
    app.setLoginItemSettings({ openAtLogin: !!enabled })
    return { ok: true }
  })

  // 更新流程只由一个窗口驱动，避免多个常驻 SettingsPanel 重复弹窗或重复发起操作。
  let updateOwner: Electron.WebContents | null = null
  const activeUpdateOwner = (): Electron.WebContents | null => {
    if (updateOwner?.isDestroyed()) updateOwner = null
    return updateOwner
  }
  const claimUpdateOwner = (sender: Electron.WebContents): boolean => {
    const owner = activeUpdateOwner()
    if (owner && owner !== sender) return false
    updateOwner = sender
    return true
  }
  const releaseUpdateOwner = (sender?: Electron.WebContents): void => {
    const owner = activeUpdateOwner()
    if (!sender || owner === sender) updateOwner = null
  }

  ipcMain.handle('update:check', async (e) => {
    if (!claimUpdateOwner(e.sender)) {
      return { status: 'busy', current: app.getVersion() } as const
    }
    const result = await checkForUpdate()
    if (result.status === 'latest' || result.status === 'error') releaseUpdateOwner(e.sender)
    return result
  })
  ipcMain.handle('update:download', (e): UpdateActionResult => {
    if (activeUpdateOwner() !== e.sender) return { ok: false, error: 'not-owner' }
    return startUpdateDownload()
  })
  ipcMain.handle('update:defer', (e) => {
    releaseUpdateOwner(e.sender)
    return true
  })
  ipcMain.handle('update:install', (e): UpdateActionResult => {
    if (!claimUpdateOwner(e.sender)) return { ok: false, error: 'not-owner' }
    let prepared = false
    const result = quitAndInstallUpdate(() => {
      updateInstallLifecycle.prepare()
      prepared = true
    })
    if (!result.ok) {
      if (prepared) updateInstallLifecycle.rollback()
      releaseUpdateOwner(e.sender)
    }
    return result
  })
  setUpdateEventSink((event) => {
    let owner = activeUpdateOwner()
    if (!owner) {
      const main = getWindow()?.webContents
      if (main && !main.isDestroyed()) {
        updateOwner = main
        owner = main
      }
    }
    if (owner) {
      try { owner.send('update:event', event) } catch {}
    }
    if (event.kind === 'error') releaseUpdateOwner()
  })

  const winFromEvent = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): BrowserWindow | null =>
    BrowserWindowClass.fromWebContents(e.sender) ?? getWindow()

  ipcMain.on('window:minimize', (e) => winFromEvent(e)?.minimize())
  ipcMain.on('window:close', (e) => winFromEvent(e)?.close())
  ipcMain.on('window:toggleMaximize', (e) => {
    const w = winFromEvent(e)
    if (!w) return
    if (w.isMaximized()) w.unmaximize()
    else w.maximize()
  })
  ipcMain.handle('window:isMaximized', (e) => winFromEvent(e)?.isMaximized() ?? false)

  ipcMain.handle('app:version', () => app.getVersion())
  ipcMain.handle('agent:available', (_e, agent: unknown) => isAgentAvailable(agentOf(agent)))
  ipcMain.handle('claude:sessionExists', (_e, sessionId: string) => sessionExists(sessionId))
  ipcMain.handle('codex:sessionExists', (_e, sessionId: string) => codexSessionExists(sessionId))
  ipcMain.handle('pi:sessionExists', (_e, sessionId: string, cwd?: string) => piSessionExists(sessionId, cwd))
  ipcMain.handle('agy:sessionExists', (_e, sessionId: string) => agySessionExists(sessionId))
  ipcMain.handle('session:path', (_e, sessionId: string, agent: unknown, cwd?: string) => {
    const a = agentOf(agent)
    if (a === 'codex') {
      return codexSessionPath(sessionId)
    }
    if (a === 'pi') {
      return piSessionPath(sessionId, cwd)
    }
    if (a === 'agy') {
      return agySessionPath(sessionId)
    }
    return findSessionJsonl(sessionId)
  })
  ipcMain.handle('claude:sessionMeta', (_e, sessionId: string) => readSessionMeta(sessionId))
  ipcMain.handle('ver:listInstalled', (_e, agent: unknown) => {
    const a = agentOf(agent)
    try { return verListInstalled(a, agentPathSetting(a)) } catch { return [] }
  })
  ipcMain.handle('ver:listRemote', async (_e, agent: unknown) => {
    try { return { ok: true, versions: await verListRemote(agentOf(agent), npmRegistry()) } }
    catch (e) { return { ok: false, error: (e as Error).message, versions: [] as string[] } }
  })
  ipcMain.handle('ver:install', async (e, agent: unknown, version: string) => {
    if (typeof version !== 'string' || !version.trim()) {
      return { ok: false, version, error: '版本号为空' }
    }
    const a = agentOf(agent)
    const wc = e.sender
    const ver = version.trim()
    const onPhase = (phase: string): void => {
      if (!wc || wc.isDestroyed()) return
      try { wc.send('ver:install:phase', { agent: a, version: ver, phase }) } catch {}
    }
    return verInstall(a, ver, npmRegistry(), onPhase)
  })
  ipcMain.handle('npm:ping', (_e, url: string) => pingRegistry(String(url ?? '')))
  ipcMain.handle('ver:uninstall', (_e, agent: unknown, version: string) =>
    typeof version === 'string' ? verUninstall(agentOf(agent), version) : { ok: false, error: '版本号非法' }
  )
  ipcMain.handle('ver:installCancel', (_e, agent: unknown, version: string) =>
    typeof version === 'string' ? verCancelInstall(agentOf(agent), version) : { ok: false, error: '版本号非法' }
  )
  ipcMain.handle('ver:current', (_e, agent: unknown) => {
    const a = agentOf(agent)
    try { return verFromPath(a, agentPathSetting(a)) } catch { return null }
  })

  ipcMain.handle('path:exists', (_e, p: string) => {
    if (typeof p !== 'string' || !p) return false
    try { return existsSync(p) } catch { return false }
  })

  const ptyTabMap = new Map<number, string>()

  ipcMain.handle(
    'pty:create',
    (_e, opts: { cols?: number; rows?: number; cwd?: string; tabId?: string; freshEnv?: boolean }) => {
      if (opts?.cwd) {
        try {
          if (!existsSync(opts.cwd)) throw new Error(`目录不存在: ${opts.cwd}`)
          if (!statSync(opts.cwd).isDirectory()) throw new Error(`不是目录: ${opts.cwd}`)
        } catch (e) {
          throw new Error((e as Error).message || '路径无效')
        }
      }
      const env: Record<string, string> = {}
      const hp = getHookPaths()
      const validTabId = opts?.tabId && /^[\w-]+$/.test(opts.tabId) ? opts.tabId : null
      if (opts?.tabId) {
        env.TERMINAL_TAB_ID = opts.tabId
        env.TERMINAL_EVENTS_DIR = hp.eventsDir
        env.TERMINAL_STATE_DIR = hp.stateDir
        env.TERMINAL_AGY_PROBE = hp.agyProbeJs
        // 新建 PTY 时清掉上次的探针缓存与活动事件流，确保本轮会话从干净状态起步
        if (validTabId) {
          try { rmSync(join(hp.stateDir, `${validTabId}.agy.state`), { force: true }) } catch {}
          try { rmSync(join(hp.stateDir, `${validTabId}.jsonl`), { force: true }) } catch {}
          resetTabState(validTabId)
        }
      }
      if (shouldDisableAutoupdate()) {
        env.DISABLE_AUTOUPDATER = '1'
      }
      const id = createPty(
        {
          cols: opts?.cols,
          rows: opts?.rows,
          cwd: opts?.cwd,
          env,
          freshEnv: opts?.freshEnv === true,
          profiles: { pwsh: hp.pwshProfilePs1, zsh: hp.zshDotDir, bash: hp.bashProfile }
        },
        (sid, data) => {
          sendToMain('pty:data', { id: sid, data })
          pokeForeground()
          remotePtyData(sid)
        },
        (sid, exitCode) => {
          const tid = ptyTabMap.get(sid)
          if (tid) {
            ptyTabMap.delete(sid)
            resetTabState(tid)
          }
          sendToMain('pty:exit', { id: sid, exitCode })
        }
      )
      if (validTabId) ptyTabMap.set(id, validTabId)
      return id
    }
  )

  startForegroundWatch(shellPids, (id, info) => sendToMain('pty:foreground', { id, ...info }))
  ipcMain.handle('pty:foreground', () => currentForeground())
  ipcMain.handle('usage:sample', () => sampleUsage(shellPids()))

  // 远程访问
  ipcMain.handle('remote:info', (_e, base: unknown) => remoteInfo(typeof base === 'string' ? base : undefined))
  ipcMain.handle('remote:brief', () => remoteBrief())
  ipcMain.handle('remote:setEnabled', (_e, on: unknown) => setRemoteEnabled(on === true))
  ipcMain.handle('remote:setPort', (_e, port: unknown) => setRemotePort(port))
  ipcMain.handle('remote:regen', () => regenPair())
  ipcMain.handle('remote:revoke', (_e, id: unknown) => {
    if (typeof id === 'string') {
      revokeDevice(id)
    }
  })
  ipcMain.on('remote:tabs', (_e, groups: unknown) => {
    if (Array.isArray(groups)) {
      setRemoteTabs(groups as RemoteGroup[])
    }
  })
  ipcMain.on('remote:screen', (_e, p: { tabId?: unknown; lines?: unknown }) => {
    if (typeof p?.tabId === 'string' && Array.isArray(p.lines)) {
      pushScreen(p.tabId, p.lines.filter((l): l is string => typeof l === 'string'))
    }
  })
  ipcMain.on('remote:action-res', (_e, p: unknown) => {
    if (p && typeof p === 'object') {
      pushActionResult(p as RemoteActionResult)
    }
  })

  ipcMain.handle('hooks:paths', () => getHookPaths())

  ipcMain.handle('dialog:pickDirectory', async (_e, defaultPath?: string) => {
    const w = getWindow()
    const res = await dialog.showOpenDialog(w ?? undefined as unknown as BrowserWindow, {
      title: t('选择路径'),
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: typeof defaultPath === 'string' && defaultPath ? defaultPath : undefined
    })
    if (res.canceled || res.filePaths.length === 0) return null
    return res.filePaths[0]
  })

  ipcMain.handle('dialog:pickFile', async (_e, defaultPath?: string) => {
    const w = getWindow()
    const raw = typeof defaultPath === 'string' ? defaultPath.trim() : ''
    let defPath: string | undefined
    if (raw) {
      if (existsSync(raw)) {
        defPath = raw
      } else {
        const parent = dirname(raw)
        if (parent && parent !== raw && existsSync(parent)) {
          defPath = parent
        }
      }
    }
    const isWin = process.platform === 'win32'
    const res = await dialog.showOpenDialog(w ?? (undefined as unknown as BrowserWindow), {
      title: t('选择可执行文件'),
      properties: ['openFile'],
      defaultPath: defPath,
      ...(isWin
        ? {
            filters: [
              { name: t('可执行文件'), extensions: ['exe', 'cmd', 'bat', 'ps1', 'com'] },
              { name: t('所有文件'), extensions: ['*'] }
            ]
          }
        : {})
    })
    if (res.canceled || res.filePaths.length === 0) return null
    return res.filePaths[0]
  })

  ipcMain.on('pty:input', (_e, p: { id: number; data: string }) => {
    writePty(p.id, p.data)
  })

  // TERM_DEBUG=1 打开主进程侧 pty 日志
  const ptyDbg = process.env.TERM_DEBUG === '1'
  const ptyDbgLog = (...args: unknown[]): void => {
    if (ptyDbg) console.log('[pty]', ...args)
  }

  ipcMain.on('pty:resize', (_e, p: { id: number; cols: number; rows: number }) => {
    ptyDbgLog(`resize id=${p.id} cols=${p.cols} rows=${p.rows}`)
    resizePty(p.id, p.cols, p.rows)
  })

  ipcMain.on('pty:kill', (_e, p: { id: number }) => {
    ptyDbgLog(`kill id=${p.id}`)
    killPty(p.id)
  })

  // 删掉标签页的状态文件并重置主进程活动状态机
  ipcMain.on('state:clear', (_e, p: { tabId: string }) => {
    if (!p || typeof p.tabId !== 'string' || !/^[\w-]+$/.test(p.tabId)) return
    const dir = getHookPaths().stateDir
    try { rmSync(join(dir, `${p.tabId}.json`), { force: true }) } catch {}
    try { rmSync(join(dir, `${p.tabId}.jsonl`), { force: true }) } catch {}
    try { rmSync(join(dir, `${p.tabId}.agy.state`), { force: true }) } catch {}
    resetTabState(p.tabId)
  })

  // 重新加载标签：等旧 PTY 真退出再建新的（避免两个 cc 同时 --resume 同一会话）
  ipcMain.handle('pty:killWait', async (_e, p: { id: number }) => {
    ptyDbgLog(`killWait id=${p?.id}`)
    if (!p || !Number.isInteger(p.id)) return false
    await killPtyAndWait(p.id)
    return true
  })

  ipcMain.on('floater:setEnabled', (_e, on: boolean) => setFloaterEnabled(!!on))
  // 悬浮窗计数聚合：按窗口记账求和；窗口销毁时清零其份额避免幽灵计数
  const floaterCountsByWc = new Map<Electron.WebContents, { done: number; attention: number; busy: number; total: number }>()
  const pushAggregated = (): void => {
    const sum = { done: 0, attention: 0, busy: 0, total: 0 }
    for (const c of floaterCountsByWc.values()) {
      sum.done += c.done; sum.attention += c.attention; sum.busy += c.busy; sum.total += c.total
    }
    pushCountsToFloater(sum)
  }
  ipcMain.on('floater:push', (e, counts: unknown) => {
    if (!counts || typeof counts !== 'object') return
    const c = counts as Record<string, unknown>
    const n = (v: unknown): number => {
      const x = typeof v === 'number' ? v : Number(v)
      return Number.isFinite(x) && x >= 0 ? Math.floor(x) : 0
    }
    if (!floaterCountsByWc.has(e.sender)) {
      e.sender.once('destroyed', () => {
        floaterCountsByWc.delete(e.sender)
        pushAggregated()
      })
    }
    floaterCountsByWc.set(e.sender, {
      done: n(c.done),
      attention: n(c.attention),
      busy: n(c.busy),
      total: n(c.total)
    })
    pushAggregated()
  })
  // 悬浮窗 focusable:false，切焦点需转手主进程把主窗口拉前台
  ipcMain.on('floater:focusMain', () => {
    const w = getWindow()
    if (!w || w.isDestroyed()) return
    if (w.isMinimized()) w.restore()
    w.show()
    w.focus()
  })
  ipcMain.on('floater:setFocusable', (_e, on: boolean) => setFloaterFocusable(!!on))
  ipcMain.on('floater:moveTo', (_e, p: { x: number; y: number }) => {
    if (!p || typeof p !== 'object') return
    moveFloaterTo(Number(p.x), Number(p.y))
  })
  ipcMain.on('floater:dragState', (_e, on: boolean) => setFloaterDragging(!!on))

  ipcMain.on('floater:hide', () => {
    setFloaterEnabled(false)
    // 落盘 showFloater=false，并通知主渲染层同步内存 settings
    try {
      const cur = loadSettings()
      saveSettings({ ...cur, showFloater: false } as Settings)
    } catch {}
    const mainWin = getWindow()
    if (!mainWin || mainWin.isDestroyed()) return
    const wc = mainWin.webContents
    if (!wc || wc.isDestroyed()) return
    try { wc.send('floater:hidden') } catch {}
  })
}
