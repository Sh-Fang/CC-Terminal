import { app } from 'electron'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { CODEX_PROFILE, codexHome } from './codex-helper'
import { whereOnCurrentPath } from './sys-env'

export interface HookPaths {
  ccHooksJson: string
  sessionProbeJs: string
  stateProbeJs: string
  eventsDir: string
  stateDir: string
  pwshProfilePs1: string  // Windows: pwsh shell-integration
  zshProfile: string      // 类 Unix: zsh shell-integration
  zshDotDir: string       // 类 Unix: zsh 启动时临时指向的 ZDOTDIR，读完用户的启动文件再接入 zshProfile
  bashProfile: string     // 类 Unix: bash shell-integration，兼作 --init-file
  piExtensionJs: string   // Pi 扩展：会话事件与运行状态上报
  agySettingsJson: string // Antigravity --settings 文件：用 title 命令接管探针，不改用户全局配置
  agyProbeJs: string      // Antigravity 探针：解析 title stdin JSON 上报会话与运行状态
}

// 解析 node 绝对路径（cc 跑 hook 的 shell 不一定有 PATH）；
// macOS GUI 进程 PATH 极简，需借登录+交互 shell 解析。
function detectNodePath(): string {
  if (process.platform === 'win32') {
    return whereOnCurrentPath('node.exe').find((p) => existsSync(p)) ?? 'node'
  }
  try {
    const shell = process.env.SHELL || '/bin/zsh'
    const lines = execFileSync(shell, ['-lic', 'command -v node'], { encoding: 'utf8' })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    // 交互 shell 可能先吐别的内容 → 从末尾找绝对路径行
    const line = lines.reverse().find((l) => l.startsWith('/'))
    if (line) return line
  } catch {}
  return 'node'
}

// SessionStart hook（node）。必须用 node 而非 pwsh：PS 冷启动慢 + 并发 IO 异常会导致
// 非零退出、jsonl 丢行。出错路径全部 swallow + 始终 exit 0，hook 失败不影响 cc 主流程。
// dirExpr：事件目录取值表达式；agent：写进事件行的智能体，cc 不写（默认 claude）
const sessionProbeSource = (dirExpr: string, agent?: string): string => `// CC Terminal · SessionStart hook
const fs = require('fs'); const path = require('path');
const dir = ${dirExpr};
const tab = process.env.TERMINAL_TAB_ID || '';
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('error', () => {});
process.stdin.on('end', () => {
  try {
    if (!dir || !tab) return;
    if (!raw) return;
    const j = JSON.parse(raw);
    const sid = (j && j.session_id) || '';
    if (!sid) return;
    const row = {
      sessionId: sid,
      cwd: (j && j.cwd) || '',
      source: (j && j.source) || 'startup',${agent ? `
      agent: '${agent}',` : ''}
      ts: new Date().toISOString()
    };
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
    fs.appendFileSync(path.join(dir, tab + '.jsonl'), JSON.stringify(row) + '\\n', 'utf8');
  } catch (e) {}
});
`

// 状态 hook（node）：以追加式 jsonl 上报标准活动信号，避免并发子 agent 覆盖同一状态文件。
// cc 版 dir 走 argv[2]、action 走 argv[3]；Codex 版 dir 取 env、action 走 argv[2]
const stateProbeSource = (dirExpr: string, actionExpr: string): string => `// CC Terminal · 状态 hook
const fs = require('fs'); const path = require('path');
const dir = ${dirExpr};
const action = ${actionExpr} || 'idle';
const tab = process.env.TERMINAL_TAB_ID || '';
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('error', () => {});
process.stdin.on('end', () => {
  try {
    if (!dir || !tab) return;
    let msg = undefined; let errorKind = undefined; let agentId = ''; let activeSubagentIds = undefined;
    if (raw) {
      try {
        const j = JSON.parse(raw);
        if (j && typeof j === 'object') {
          if (typeof j.message === 'string') msg = j.message;
          // StopFailure 不带 message：错误文案在 last_assistant_message，错误分类在 error
          else if (typeof j.last_assistant_message === 'string') msg = j.last_assistant_message;
          if (typeof j.error === 'string') errorKind = j.error;
          if (typeof j.agent_id === 'string') agentId = j.agent_id.trim();
          if (Array.isArray(j.background_tasks)) {
            activeSubagentIds = j.background_tasks
              .filter((t) => t && t.type === 'subagent' && typeof t.id === 'string' && t.id && (t.status === 'running' || t.status === 'pending'))
              .map((t) => t.id);
          }
        }
      } catch (e) {}
    }
    const ts = new Date().toISOString();
    let row = null;
    if (action === 'subagent_start') {
      if (!agentId) return;
      row = { kind: 'subagent_start', agentId: agentId, ts: ts };
    } else if (action === 'subagent_stop') {
      if (!agentId) return;
      row = { kind: 'subagent_stop', agentId: agentId, ts: ts };
      if (activeSubagentIds) row.activeSubagentIds = activeSubagentIds;
    } else if (action === 'interrupt') {
      row = { kind: 'interrupt', ts: ts };
    } else if (action === 'busy' && agentId) {
      // 子 agent 内部工具调用不污染主回合状态，只保活该子 agent
      row = { kind: 'subagent_start', agentId: agentId, ts: ts };
    } else if (action === 'attention' && agentId) {
      row = { kind: 'subagent_attention', agentId: agentId, message: msg, ts: ts };
    } else {
      row = { kind: 'main', state: action, message: msg, errorKind: errorKind, ts: ts };
      if (action === 'done' && activeSubagentIds) row.activeSubagentIds = activeSubagentIds;
    }
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
    fs.appendFileSync(path.join(dir, tab + '.jsonl'), JSON.stringify(row) + '\\n', 'utf8');
  } catch (e) {}
});
`

// Pi 扩展：启动时用 -e 传入，不写入用户的 ~/.pi 配置。
// session_start 上报会话 id，agent_start / agent_settled 切换运行状态。
const piExtensionSource = `// CC Terminal · Pi 扩展
import { mkdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

const eventsDir = process.env.TERMINAL_EVENTS_DIR || '';
const stateDir = process.env.TERMINAL_STATE_DIR || '';
const tab = process.env.TERMINAL_TAB_ID || '';

function writeEvent(row) {
  if (!eventsDir || !tab) return;
  try {
    mkdirSync(eventsDir, { recursive: true });
    appendFileSync(join(eventsDir, tab + '.jsonl'), JSON.stringify(row) + '\\n', 'utf8');
  } catch (e) {}
}

function writeState(state) {
  if (!stateDir || !tab) return;
  try {
    mkdirSync(stateDir, { recursive: true });
    const row = { kind: 'main', state: state, ts: new Date().toISOString() };
    appendFileSync(join(stateDir, tab + '.jsonl'), JSON.stringify(row) + '\\n', 'utf8');
  } catch (e) {}
}

const SOURCE = { startup: 'startup', reload: 'startup', new: 'startup', resume: 'resume', fork: 'fork' };

export default function (pi) {
  pi.on('session_start', async (event, ctx) => {
    try {
      const id = ctx.sessionManager.getSessionId();
      if (!id) return;
      writeEvent({
        sessionId: id,
        cwd: ctx.cwd || '',
        source: SOURCE[event.reason] || 'startup',
        agent: 'pi',
        ts: new Date().toISOString()
      });
    } catch (e) {}
  });
  pi.on('agent_start', async () => writeState('busy'));
  pi.on('agent_settled', async () => writeState('done'));
}
`

// Antigravity 探针：由 agy --settings 的 title.command 触发，不修改用户的 ~/.gemini 配置。
// stdin 收到完整状态 JSON（conversation_id / agent_state / subagents / tool_confirmation_pending 等）；
// 用 stateDir/<tab>.agy.state 记录上一次的会话与快照签名，仅在变化时追加 session-events 或标准快照信号。
const agyProbeSource = `// CC Terminal · Antigravity 探针
const fs = require('fs'); const path = require('path');
const eventsDir = process.env.TERMINAL_EVENTS_DIR || '';
const stateDir = process.env.TERMINAL_STATE_DIR || '';
const tab = process.env.TERMINAL_TAB_ID || '';
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('error', () => {});
process.stdin.on('end', () => {
  try {
    if (!tab || !raw) return;
    const j = JSON.parse(raw);
    if (!j || typeof j !== 'object') return;
    const cacheFile = stateDir ? path.join(stateDir, tab + '.agy.state') : '';
    let prev = { sid: '', sig: '' };
    if (cacheFile) {
      try { prev = Object.assign(prev, JSON.parse(fs.readFileSync(cacheFile, 'utf8'))); } catch (e) {}
    }

    const sid = typeof j.conversation_id === 'string'
      ? j.conversation_id
      : (typeof j.session_id === 'string' ? j.session_id : '');
    const cwd = typeof j.cwd === 'string' ? j.cwd : '';
    const rawState = typeof j.agent_state === 'string' ? j.agent_state : '';
    const subs = Array.isArray(j.subagents) ? j.subagents : [];
    let activeSubagents = 0;
    let subWaiting = false;
    for (let i = 0; i < subs.length; i++) {
      const st = subs[i] && subs[i].status;
      if (st === 'running' || st === 'waiting') activeSubagents++;
      if (st === 'waiting') subWaiting = true;
    }
    const attention = j.tool_confirmation_pending === true || rawState === 'reviewing' || subWaiting;
    const now = new Date().toISOString();

    let nextSid = prev.sid;
    if (sid !== prev.sid) {
      nextSid = sid;
      if (sid && eventsDir) {
        const row = { sessionId: sid, cwd: cwd, source: 'startup', agent: 'agy', ts: now };
        try { fs.mkdirSync(eventsDir, { recursive: true }); } catch (e) {}
        fs.appendFileSync(path.join(eventsDir, tab + '.jsonl'), JSON.stringify(row) + '\\n', 'utf8');
      }
    }

    let mainState = '';
    if (rawState === 'reviewing') mainState = 'attention';
    else if (rawState === 'working' || rawState === 'tool_use') mainState = 'busy';
    else if (rawState === 'error') mainState = 'error';
    else if (rawState === 'idle') mainState = 'idle';

    let nextSig = prev.sig;
    if (mainState && stateDir) {
      const sig = mainState + '|' + activeSubagents + '|' + (attention ? 1 : 0);
      if (sig !== prev.sig) {
        nextSig = sig;
        const row = {
          kind: 'snapshot',
          mainState: mainState,
          activeSubagents: activeSubagents,
          attention: attention,
          ts: now
        };
        try { fs.mkdirSync(stateDir, { recursive: true }); } catch (e) {}
        fs.appendFileSync(path.join(stateDir, tab + '.jsonl'), JSON.stringify(row) + '\\n', 'utf8');
      }
    }

    if (cacheFile && (nextSid !== prev.sid || nextSig !== prev.sig)) {
      try { fs.mkdirSync(stateDir, { recursive: true }); } catch (e) {}
      const tmp = cacheFile + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ sid: nextSid, sig: nextSig }), 'utf8');
      fs.renameSync(tmp, cacheFile);
    }
  } catch (e) {}
});
`

// pwsh shell-integration：仿 VS Code 输出 OSC 133;A/B/C/D 与 633;E，渲染层据此做非 cc 命令的
// 运行态检测（cc 状态仍由 hooks 主导）。[Console]::Write 直写绕开 pwsh buffering；不改用户 profile。
const PWSH_PROFILE_PS1 = `# CC Terminal · pwsh shell integration
if ($env:__TERMINAL_SHELL_INTEG -ne '1') {
    $env:__TERMINAL_SHELL_INTEG = '1'
    $Global:__TerminalInFlight = $false

    # 保留原 prompt，包一层：命令结束(D) + 提示开始(A) + 提示结束(B)
    $Global:__TerminalOrigPrompt = $function:prompt
    function Global:prompt {
        $code = 0
        if ($null -ne $LASTEXITCODE) { $code = $LASTEXITCODE }
        elseif (-not $?) { $code = 1 }
        if ($Global:__TerminalInFlight) {
            [Console]::Write("\`e]133;D;$code\`a")
            $Global:__TerminalInFlight = $false
        }
        [Console]::Write("\`e]133;A\`a")
        $out = & $Global:__TerminalOrigPrompt
        [Console]::Write("\`e]133;B\`a")
        return $out
    }

    # 命令开始(C) + 命令行(E) 通过 PSReadLine 的 AddToHistoryHandler 触发。
    # 该 handler 在用户按 Enter、命令进入 history 时被调用，正好在命令实际执行之前。
    # \`n / \`r / ESC 都要清掉，避免破坏 OSC 序列或把控制符注入进 renderer 的 parser。
    # 用 $Global: 保存原 handler：ScriptBlock 默认按运行时 scope 查变量，脚本退出后
    # 局部 $prev 就没了；套 Global 保证 handler 每次调用都能取到。
    try {
        $Global:__TerminalPrevAddHistory = (Get-PSReadLineOption).AddToHistoryHandler
        Set-PSReadLineOption -AddToHistoryHandler {
            param([string]$line)
            if ($line) {
                $esc = $line -replace "\`e", '' -replace "\`n", ' ' -replace "\`r", ''
                [Console]::Write("\`e]633;E;$esc\`a")
                [Console]::Write("\`e]133;C\`a")
                $Global:__TerminalInFlight = $true
            }
            if ($null -ne $Global:__TerminalPrevAddHistory) {
                return & $Global:__TerminalPrevAddHistory $line
            }
            return $true
        }
    } catch {}
}
`

// zsh shell-integration：preexec/precmd hook 发同一套 OSC 序列；__TERMINAL_SHELL_INTEG 防重复注入。
const ZSH_PROFILE = `# CC Terminal · zsh shell integration
if [ -z "$__TERMINAL_SHELL_INTEG" ]; then
  export __TERMINAL_SHELL_INTEG=1
  typeset -g __terminal_in_flight=0
  __terminal_osc() { printf '\\033]%s\\007' "$1"; }
  __terminal_preexec() {
    local cmd=\${1//[$'\\n\\r']/ }
    __terminal_osc "633;E;$cmd"
    __terminal_osc "133;C"
    __terminal_in_flight=1
  }
  __terminal_precmd() {
    local code=$?
    if (( __terminal_in_flight )); then
      __terminal_osc "133;D;$code"
      __terminal_in_flight=0
    fi
    __terminal_osc "133;A"
  }
  autoload -Uz add-zsh-hook 2>/dev/null
  if (( $+functions[add-zsh-hook] )); then
    add-zsh-hook preexec __terminal_preexec
    add-zsh-hook precmd __terminal_precmd
  else
    preexec_functions+=(__terminal_preexec)
    precmd_functions+=(__terminal_precmd)
  fi
fi
`

// bash shell-integration：无内建 preexec/precmd，用 DEBUG trap + PROMPT_COMMAND 近似（best-effort）。
// 作为 --init-file 启动时 bash 不是登录 shell，开头按登录 shell 的顺序补读系统与用户的启动文件。
const BASH_PROFILE = `# CC Terminal · bash shell integration (best-effort)
if [ -n "$__CCT_BASH_LOGIN" ]; then
  unset __CCT_BASH_LOGIN
  if [ -r /etc/profile ]; then . /etc/profile; fi
  if [ -r ~/.bash_profile ]; then . ~/.bash_profile
  elif [ -r ~/.bash_login ]; then . ~/.bash_login
  elif [ -r ~/.profile ]; then . ~/.profile
  fi
fi
if [ -z "$__TERMINAL_SHELL_INTEG" ] && [[ "$-" == *i* ]]; then
  export __TERMINAL_SHELL_INTEG=1
  __terminal_in_flight=0
  __terminal_preexec_done=0
  __terminal_osc() { printf '\\033]%s\\007' "$1"; }
  __terminal_preexec() {
    __terminal_osc "633;E;$1"
    __terminal_osc "133;C"
    __terminal_in_flight=1
  }
  __terminal_precmd() {
    local code=$1
    if (( __terminal_in_flight )); then
      __terminal_osc "133;D;$code"
      __terminal_in_flight=0
    fi
    __terminal_osc "133;A"
    __terminal_preexec_done=0
  }
  __terminal_debug() {
    [[ "$BASH_COMMAND" == "__terminal_prompt_cmd" ]] && return
    (( __terminal_preexec_done )) && return
    __terminal_preexec_done=1
    __terminal_preexec "$BASH_COMMAND"
  }
  __terminal_orig_pc="$PROMPT_COMMAND"
  __terminal_prompt_cmd() {
    local ec=$?
    if [ -n "$__terminal_orig_pc" ]; then eval "$__terminal_orig_pc"; fi
    __terminal_precmd "$ec"
  }
  PROMPT_COMMAND=__terminal_prompt_cmd
  trap '__terminal_debug' DEBUG
fi
`

// zsh 的 ZDOTDIR 接管：每个启动文件先切回用户的 ZDOTDIR 读用户自己的，再切回来；
// .zshrc 读完后接入 shell-integration 并还原 ZDOTDIR，之后的 .zlogin / .zlogout 由 zsh 直接读用户的。
function posixQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`
}

const zshStage = (file: string): string => `ZDOTDIR=$__cct_user_zdotdir
if [[ -f "$ZDOTDIR/${file}" ]]; then . "$ZDOTDIR/${file}"; fi
__cct_user_zdotdir=$ZDOTDIR`

function writeZshDotDir(dir: string, integration: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.zshenv'), `# CC Terminal 生成
__cct_zdotdir=$ZDOTDIR
__cct_user_zdotdir=\${__CCT_USER_ZDOTDIR:-$HOME}
unset __CCT_USER_ZDOTDIR
${zshStage('.zshenv')}
ZDOTDIR=$__cct_zdotdir
`, 'utf8')
  writeFileSync(join(dir, '.zprofile'), `# CC Terminal 生成
${zshStage('.zprofile')}
ZDOTDIR=$__cct_zdotdir
`, 'utf8')
  writeFileSync(join(dir, '.zshrc'), `# CC Terminal 生成
${zshStage('.zshrc')}
. ${posixQuote(integration)}
if [[ "$ZDOTDIR" == "$HOME" ]]; then unset ZDOTDIR; fi
unset __cct_zdotdir __cct_user_zdotdir
`, 'utf8')
}

export function ensureHookAssets(): HookPaths {
  const userData = app.getPath('userData')
  if (!existsSync(userData)) mkdirSync(userData, { recursive: true })

  const eventsDir = join(userData, 'session-events')
  const stateDir = join(userData, 'session-state')
  if (!existsSync(eventsDir)) mkdirSync(eventsDir, { recursive: true })
  if (!existsSync(stateDir)) mkdirSync(stateDir, { recursive: true })

  const sessionProbeJs = join(userData, 'session-probe.cjs')
  const stateProbeJs = join(userData, 'state-probe.cjs')
  const pwshProfilePs1 = join(userData, 'shell-integration.ps1')
  const zshProfile = join(userData, 'shell-integration.zsh')
  const bashProfile = join(userData, 'shell-integration.bash')
  const zshDotDir = join(userData, 'zsh')
  const piExtensionJs = join(userData, 'pi-extension.js')
  const agyProbeJs = join(userData, 'agy-probe.cjs')
  writeFileSync(sessionProbeJs, sessionProbeSource('process.argv[2]'), 'utf8')
  writeFileSync(stateProbeJs, stateProbeSource('process.argv[2]', 'process.argv[3]'), 'utf8')
  writeFileSync(pwshProfilePs1, PWSH_PROFILE_PS1, 'utf8')
  writeFileSync(zshProfile, ZSH_PROFILE, 'utf8')
  writeFileSync(bashProfile, BASH_PROFILE, 'utf8')
  writeFileSync(piExtensionJs, piExtensionSource, 'utf8')
  writeFileSync(agyProbeJs, agyProbeSource, 'utf8')
  writeZshDotDir(zshDotDir, zshProfile)

  const nodePath = detectNodePath()
  // Windows 上 cc 可能用 Git Bash 或 PowerShell 跑 shell 形式的命令，引号开头的命令在 PowerShell 里不会执行；
  // 改用 args 形式直接起 node，不经过任何 shell
  const hookCmd = (args: string[]): Record<string, unknown> =>
    process.platform === 'win32'
      ? { type: 'command', command: nodePath, args }
      : { type: 'command', command: [nodePath, ...args].map((a) => `"${a}"`).join(' ') }
  const sessionCmd = hookCmd([sessionProbeJs, eventsDir])
  const stateCmd = (st: string): Record<string, unknown> => hookCmd([stateProbeJs, stateDir, st])

  const settings = {
    // app 自己管理标签页与会话；cc 的 Agent view 会把会话转到后台进程，丢掉 TERMINAL_TAB_ID 导致状态失联
    disableAgentView: true,
    hooks: {
      SessionStart: [
        { matcher: '', hooks: [sessionCmd] }
      ],
      UserPromptSubmit: [
        { matcher: '', hooks: [stateCmd('busy')] }
      ],
      Stop: [
        { matcher: '', hooks: [stateCmd('done')] }
      ],
      // 本轮因 API 错误结束 → 红点。这是判定 API 出错的唯一可靠信号：cc 内部重试
      // （实测最多 10 次、可长达 3 分钟）全程不发任何 hook，重试成功也不会发本事件，
      // 所以挂上它之后，重试中间态不再被误判成错误（那是 terminal-tab 扫文本的老毛病）。
      // stdin 带 error（错误分类）与 last_assistant_message（错误文案），state-probe 都取走。
      StopFailure: [
        { matcher: '', hooks: [stateCmd('error')] }
      ],
      PostToolUse: [
        { matcher: '', hooks: [stateCmd('busy')] }
      ],
      SubagentStart: [
        { matcher: '', hooks: [stateCmd('subagent_start')] }
      ],
      SubagentStop: [
        { matcher: '', hooks: [stateCmd('subagent_stop')] }
      ],
      Notification: [
        { matcher: 'permission_prompt', hooks: [stateCmd('attention')] },
        { matcher: 'elicitation_dialog', hooks: [stateCmd('attention')] }
        // 不挂 idle_prompt：它会把绿点（done）静默盖回灰点；idle 只由 renderer 降级倒计时产生
      ]
    }
  }
  const ccHooksJson = join(userData, 'cc-hooks.json')
  writeFileSync(ccHooksJson, JSON.stringify(settings, null, 2), 'utf8')

  // Antigravity --settings：Windows 上 agy 用 Go exec.Command("cmd", "/c", command) 执行，
  // command 内含双引号会被转义为 \" 导致 cmd 语法错；因此 Windows 用无引号的
  // `node -e require(process.env.TERMINAL_AGY_PROBE)`（路径含空格也安全）；类 Unix 走 sh -c 正常加引号。
  const agyNodeBin = process.platform === 'win32'
    ? (!/\s/.test(nodePath) ? nodePath : 'node')
    : nodePath
  const agyTitleCmd = process.platform === 'win32'
    ? `${agyNodeBin} -e require(process.env.TERMINAL_AGY_PROBE)`
    : `"${agyNodeBin}" "${agyProbeJs}"`
  const agySettingsJson = join(userData, 'agy-settings.json')
  writeFileSync(
    agySettingsJson,
    JSON.stringify({ title: { type: 'command', enabled: true, command: agyTitleCmd } }, null, 2),
    'utf8'
  )

  try { writeCodexProfile(nodePath) } catch {}

  return {
    ccHooksJson,
    sessionProbeJs,
    stateProbeJs,
    eventsDir,
    stateDir,
    pwshProfilePs1,
    zshProfile,
    zshDotDir,
    bashProfile,
    piExtensionJs,
    agySettingsJson,
    agyProbeJs
  }
}

// Codex 的 hooks 写成一份独立 profile（$CODEX_HOME/cc-terminal.config.toml），只在 codex -p 时叠加，
// 不碰用户自己的 config.toml / hooks.json。探针放在 Codex 目录下、事件目录走 env，
// 这样正式实例和隔离实例写出的文件一致，hook 事件各自落回启动它的实例。
// Windows 上 Codex 用 PowerShell 跑 hook，命令要 & 调用；其余平台走 sh。
function writeCodexProfile(nodePath: string): void {
  const home = codexHome()
  if (!existsSync(home)) {
    return
  }
  const dir = join(home, 'cc-terminal')
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  const sessionJs = join(dir, 'session-probe.cjs')
  const stateJs = join(dir, 'state-probe.cjs')
  writeFileSync(sessionJs, sessionProbeSource('process.env.TERMINAL_EVENTS_DIR', 'codex'), 'utf8')
  writeFileSync(stateJs, stateProbeSource('process.env.TERMINAL_STATE_DIR', 'process.argv[2]'), 'utf8')

  const entry = (event: string, script: string, arg = ''): string => {
    const tail = `"${nodePath}" "${script}"${arg ? ` ${arg}` : ''}`
    return [
      `[[hooks.${event}]]`,
      `[[hooks.${event}.hooks]]`,
      'type = "command"',
      `command = '${tail}'`,
      `commandWindows = '& ${tail}'`,
      ''
    ].join('\n')
  }
  const toml = [
    '# CC Terminal 生成，供 codex -p cc-terminal 使用；手动修改会被覆盖',
    entry('SessionStart', sessionJs),
    entry('UserPromptSubmit', stateJs, 'busy'),
    entry('PostToolUse', stateJs, 'busy'),
    entry('PermissionRequest', stateJs, 'attention'),
    entry('SubagentStart', stateJs, 'subagent_start'),
    entry('SubagentStop', stateJs, 'subagent_stop'),
    entry('Stop', stateJs, 'done'),
    entry('Interrupt', stateJs, 'interrupt')
  ].join('\n')
  writeFileSync(join(home, `${CODEX_PROFILE}.config.toml`), toml, 'utf8')
}
