// 系统控制 · 插件入口
//
// 判定链：工具调用 → 目标路径 → 层级 R1–R4 → 查权限表 → 读/写/建/删 四开关 → 允/拒
//
// 三个维度各管各的：
//   层级  = 走到第几步才轮到它（路径结构推，见 levels.js）
//   开关  = 读/写/建/删，逐个独立
//   性质  = 工作/玩闹，只影响态度，不影响判定
//
// 权限只有一个来源：权限表（路径与标题见 paths.js）。
// 改权限 = 改那张表，插件下次调用自动跟着变。
//
// 已知缺口：bash 的相对路径按工作区根解析；规则表解析不到时按最严兜底。

import { readFileSync, writeFileSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { levelOfPath, LEVEL_TEXT, toRelative, expandHome, tierAllows, tierLabel, checkTierShape } from './levels.js'
import { matchGrant, consumeGrant, addGrant, revokeGrants, describe, loadGrants, currentTier, describeTier, revokeTiers, writeTierEntry } from './grants.js'
import { checkQuota, countUse, loadLimits, usageReport } from './quota.js'
import { lockCheck, getMode, recordShadow, listTokens, lockKind, absOf, scanLockPaths, looksLikeWrite } from './seal.js'
import { addRequest, pendingCount } from './apply.js'
import { audit } from './grants.js'
import { isReady, keyState, dataDir } from './keys.js'
import { parsePolicy } from './parse.js'

export const name = 'dsh-ai-permission-gate-core'
export const inject = ['tools']

// 路径统一从 paths.js 取，每次调用现取，测试可改环境变量。
import { workspace as workspacePath, policyFile as policyPath, sealedPaths } from './paths.js'

/** 全局兜底：没在任何表里出现的路径。 */
const DEFAULT_POLICY = { nature: '工作', read: false, write: false, create: false, delete: false }

/** 读类工具。 */
const READ_TOOLS = new Set(['read', 'read_image', 'glob', 'grep'])

/** 写类工具（改已有内容；目标不存在时按「建」算）。 */
const WRITE_TOOLS = new Set(['write', 'edit', 'str_replace_editor'])

/** 一次带一堆路径的工具。 */
const LIST_TOOLS = { present: 'files' }

const NO_FILE_TOOLS = new Set([
  'ask_user_question',
  'todo_write',
  'create_goal',
  'update_goal',
  'get_goal',
  'web_search',
  'web_fetch',
  'skill',
  'list_agents',
  'send_message',
  'wait_agent',
  'interrupt_agent',
  'spawn_teammate',
  'subagent',
  'subagent_fork',
  'workflow',
  'list_subagent_models',
  'team_task_list',
  'team_task_get',
  'team_task_create',
  'team_task_update',
  'job_list',
  'job_output',
  'job_kill',
  'session_search',
  'session_trace',
  'session_event_search',
  'session_event_read',
  'session_event_trace',
  'schedule_list',
  'schedule_view',
  'schedule_create',
  'schedule_edit',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
  'plugin_manager',
  'purge_status',
  'purge_apply',
  'purge_revert',
  'terminal_list',
  'terminal_open',
  'terminal_read',
  'terminal_close',
  'terminal_signal',
  'working_directory',
])

/** 命令形态 → 动作。顺序有意义：先认删，再认写，最后当读。
 *  这些正则只负责「这段命令像不像在删/建/写」，路径另算；
 *  漏判的后果是把删/写降级成读，而多数区读是开的 = 直接放行，所以宁可宽一点。
 *  边界字符里带上 `/ \ ' " $`：`/bin/rm`、`\rm`、`$'\x72\x6d'` 都算删。 */
const CMD_DELETE =
  /(^|[\s;&|(`"'\\/$])(?:[^\s;&|]*\/)?(rm|rmdir|unlink|shred)\b|\bgit\b[^\n]*\b(rm|clean)\b|(^|\s)-delete\b|\bfind\b[^\n]*-exec\s+(?:[^\s]*\/)?(rm|unlink|shred)\b|\bos\.(remove|unlink|rmtree|removedirs)\b|\bshutil\.rmtree\b|\bfs(?:\.promises)?\.(rm|rmdir|unlink)\w*\s*\(|\bDeno\.remove\b/
const CMD_CREATE = /(^|[\s;&|(`"'\\/$])(?:[^\s;&|]*\/)?(mkdir|touch)\s|\bgit\s+init\b|\bopen\s*\([^)]*['"][wa]['"]/
//   「写动词」部分 → RE_WRITE_VERB（在下面 redirectTargets 那一片里）
//   「重定向」部分 → RE_REDIRECT_MARK + redirectTargets()
// 拆开的理由：混在一个正则里，`node x.mjs 2>/dev/null`、`grep 'a>b' file` 都会整段被判成写。
// 别再合回去。

/** 文件名候选。 */
const RE_PATHISH = /^[^\s"'|;&<>()[\]{},]+$/
const RE_EXT = /\.(md|json|txt|conf|yaml|yml|csv|zip|tar|gz|tgz|log|js|mjs|py|sh|png|jpg|jpeg|webp)$/i

/**
 * **默认按读处理，只有抓到写证据才升级成写**。写证据只有三种：
 *   1. 删/建命令（rm、mkdir…）
 *   2. 写动词（cp、mv、tee、sed -i、awk -i inplace、python open(…,'w')…）
 *   3. 引号外的重定向 `>` / `>>`（`>&`、`=>`、`a->b` 都不算）
 * 这样 `wc`、`sed -n`、`awk '{print}'` 这类不用一个个往白名单里塞也不会误判。
 */
// git add / git commit 不改工作区文件（只写 .git/index 和对象库），按读处理；
// checkout / restore / reset / mv 会覆盖或移动工作区文件，仍是写。
const RE_WRITE_VERB =
  /(^|[\s;&|(`"'\\/$])(?:[^\s;&|]*\/)?(tee|cp|mv|chmod|chown|ln|install|truncate|rsync|dd)\b|\bsed\s+-[a-zA-Z]*i|\bawk\b[^\n]*-i\s+inplace|\bgit\b[^\n]*\b(checkout|restore|reset|mv)\b|\bfind\b[^\n]*-exec\s+(?:[^\s]*\/)?(tee|cp|mv)\b|\b(rename|renameSync|os\.rename|fs\.rename)\w*\s*\(|\bshutil\.move\b|\bwriteFile\w*\s*\(|\bappendFile\w*\s*\(|\bcopyFile\w*\s*\(|\bopen\s*\([^)]*['"][wa]['"]/

/** 重定向符号：`>&`（复制到 fd）不算；`=>`、`a->b` 前面的 `>` 也不算。 */
const RE_REDIRECT_MARK = /(?<![=>-])>>?(?![&>])/g

/** 写到这些地方等于没写。 */
const RE_DEVNULL = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/

/** 把引号里的内容抹成等长空格：用来判「这个 > 是在引号外还是引号里」。 */
function maskQuoted(text) {
  return String(text ?? '').replace(/'[^']*'|"[^"]*"/g, (m) => ' '.repeat(m.length))
}

/** 这条命令真正会写到的文件：只认引号外 `>`/`>>` 后面那个词，跳过 /dev/null 这类黑洞。 */
function redirectTargets(segment) {
  const out = []
  const masked = maskQuoted(segment)
  for (const m of masked.matchAll(RE_REDIRECT_MARK)) {
    let i = (m.index ?? 0) + m[0].length
    while (i < segment.length && /\s/.test(segment[i])) i++
    if (i >= segment.length) continue
    const ch = segment[i]
    let value = ''
    if (ch === '"' || ch === "'") {
      const end = segment.indexOf(ch, i + 1)
      if (end < 0) continue
      value = segment.slice(i + 1, end)
    } else {
      const tok = segment.slice(i).match(/^[^\s;|&<>()]+/)
      if (!tok) continue
      value = tok[0]
    }
    const expanded = expandHome(String(value).replace(/^["']|["']$/g, ''))
    if (!expanded || expanded.startsWith('$')) continue
    if (RE_DEVNULL.test(expanded)) continue
    out.push(expanded)
  }
  return out
}

/** 这条命令的命令词（跳过 FOO=bar、sudo、env、time 这类前缀）。 */
function commandWord(masked) {
  for (const raw of String(masked).trim().split(/\s+/)) {
    if (!raw) continue
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) continue
    if (/^(sudo|env|time|command|nohup|exec)$/.test(raw)) continue
    return raw.split('/').pop()
  }
  return ''
}

/** sed/awk 的脚本参数（`s/a/b/`、`1,20p`、`{print $1}`）不是路径。 */
function looksLikeScriptExpr(raw) {
  const t = String(raw ?? '').trim()
  if (!t) return true
  if (/^[A-Za-z]?[\/|#,~@].*[\/|#,~@]/.test(t)) return true // s/a/b/ · /re/ · ,1,3d
  if (/[{}()$]/.test(t)) return true // {print $1}
  if (/^[0-9,$]+[A-Za-z]?$/.test(t)) return true // 12p · $d
  return false
}

/**
 * 这条命令干什么。返回 { action, allWrite, targets }：
 *   action   'delete' | 'create' | 'write' | 'read'
 *   allWrite true = 参数本身就是写目标（cp/mv/tee/sed -i/python open(…)）
 *   targets  只有重定向时才有值：写目标只认 `>`/`>>` 后面那个词
 */
function planSegment(segment) {
  if (CMD_DELETE.test(segment)) return { action: 'delete', allWrite: true, targets: [] }
  if (CMD_CREATE.test(segment)) return { action: 'create', allWrite: true, targets: [] }
  if (RE_WRITE_VERB.test(segment)) return { action: 'write', allWrite: true, targets: [] }
  const targets = redirectTargets(segment)
  if (targets.length) return { action: 'write', allWrite: false, targets }
  return { action: 'read', allWrite: false, targets: [] }
}

/** 比对写目标用的键：展开 ~、去掉尾部斜杠。 */
function pathKey(value) {
  return expandHome(String(value ?? '').trim()).replace(/\/+$/, '')
}

function fixedPrefix(pattern) {
  const fixed = []
  for (const part of String(pattern ?? '').split('/')) {
    if (/[*?[\]{}]/.test(part)) break
    fixed.push(part)
  }
  return fixed.join('/')
}

/**
 * 从命令里捞路径：先整体取引号内的，再按空白切剩下的。
 * @param {string} command 一段命令（已按 && || ; 换行 切开）
 * @param {{script?: boolean}} [opts] script=true 表示命令词是 sed/awk：引号里多半是表达式，不是路径
 */
function tokensOfCommand(command, opts = {}) {
  const out = []
  let rest = command
  const quoted = /"([^"]+)"|'([^']+)'/g
  let match
  while ((match = quoted.exec(command)) !== null) {
    const raw = match[1] ?? match[2]
    const value = expandHome(raw)
    if (opts.script && looksLikeScriptExpr(raw)) {
      rest = rest.replace(match[0], ' ')
      continue
    }
    // 引号里的不一定是路径：`echo "=== 复核 ==="` 这种也得放过。
    // 只认带斜杠或带扩展名的；`$P/lib` 这种变量路径静态没有值，一律不判。
    // 含 = 或 * 的多半是参数或说明文字（`"=== 配置里搜 sandbox/permission:"`、`--include=*.json`）。
    if (
      value &&
      !value.startsWith('$') &&
      !/["'|;&<>(){}]/.test(value) &&
      !/[=*]/.test(value) &&
      (value.includes('/') || RE_EXT.test(value))
    )
      out.push(value)
    rest = rest.replace(match[0], ' ')
  }
  for (const token of rest.split(/[\s|;&<>()]+/)) {
    if (/^-/.test(token)) continue
    const t = token
      .replace(/^[A-Za-z_][A-Za-z0-9_]*=/, '') // dd of=… / FOO=… 这种赋值前缀
      .replace(/^[-=]+/, '')
      .replace(/[,:]+$/, '')
    if (!t || t.length > 300 || t.startsWith('http')) continue
    // ~ 和 $HOME 能静态展开，先展开再判；`$P` 这种没值的照旧跳过。
    // `$P/lib`、`${DIR}/x` 静态解析里没有变量值，判了只会误拦，真想绕的人也照样绕得过去。
    const expanded = expandHome(t)
    if (expanded.startsWith('$')) continue
    if (!RE_PATHISH.test(expanded)) continue
    if (!expanded.includes('/') && !RE_EXT.test(expanded)) continue
    out.push(expanded)
  }
  return out
}

/**
 * 兜底扫描：bash 里中文带空格的路径不加引号时会被切词器切碎，光靠 token 拼不回来，
 * 所以这一层拿「规则表里读为 × 的完整路径」去命令原文里找。
 *
 *   3. 先剥引号再比，`酒""馆` 这种打散写法照样命中。
 */
function grantCoversText(text, grants) {
  const t = String(text ?? '')
  for (const g of grants) {
    if (!g || g.kind === 'tier' || !g.path) continue
    const p = String(g.path).replace(/\/+$/, '')
    if (p && t.includes(p)) return true
  }
  return false
}

function scanLockedNames(command) {
  policy.refresh()
  const text = String(command ?? '').replace(/["'`]/g, '')
  for (const rule of policy.rules) {
    if (rule.path === '' || rule.read) continue // 兜底行、能读的都不扫
    const pattern = rule.path
      .split('/')
      .map((seg) => seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*'))
      .join('[/\\\\]+')
    const re = new RegExp(`(^|[\\s=;&|(<>'"/])${pattern}(?=[/\\s;&|()'"<>,]|$)`)
    if (re.test(text)) return rule
  }
  return undefined
}

/** 权限表，带 mtime 缓存。 */
class Policy {
  constructor(file) {
    this.file = file
    this.rules = []
    this.stamp = ''
    this.lastText = ''
    this.lastAt = 0
    this.error = ''
  }

  refresh() {
    // 每次刷新都重新取一次：测试要能把表指到副本上跑，不能吃模块加载时的旧值。
    this.file = process.env.FOLDER_LOCK_POLICY || policyPath()
    // 不能按 mtime+size 缓存：两个都能被伪造（`touch -r` 回到原时间、内容等长），
    // 一改就把守卫关了。所以每次都读文件，只是「同一毫秒内不重复读」——
    // 一次工具调用会判好几个目标，那时候读一遍就够。
    // 它会让「刚把 权限表 改坏、同一毫秒内又判一次」读到旧表 —— 于是「表被改坏」的报警
    // 那次被漏过去（影子模式下变回普通 switch，被影子吃掉）。测试里那条
    // 代价：同一次工具调用里多读几次表（文件小，0.05ms 级）；宁可多读，不留缝。
    this.lastAt = Date.now()
    let text = ''
    try {
      text = readFileSync(this.file, 'utf8')
    } catch {
      this.error = `读不到 ${this.file}`
      return this.rules
    }
    if (text === this.lastText) return this.rules
    this.rules = parsePolicy(text)
    this.lastText = text
    this.error = this.rules.length === 0 ? '权限表没有解析出任何一行规则' : ''
    return this.rules
  }

  /** 最长前缀匹配；没命中就按全局兜底。调用方（judge）刚刷过表，这里不再重读。 */
  lookup(target) {
    const rel = toRelative(target, workspacePath())
    if (rel === undefined) return null // 工作区外不归本插件管
    for (const rule of this.rules) {
      if (rule.path === '' || rel === rule.path || rel.startsWith(`${rule.path}/`)) {
        const inherited = rule.path === '' // 兜底行
        return { ...rule, matched: !inherited, rel }
      }
    }
    return { ...DEFAULT_POLICY, matched: false, rel, path: rel }
  }
}

const policy = new Policy(policyPath())

/**
 * 这个 token 值不值得按路径判。**只给「读」动作用**：
 *   1. 磁盘上真有 → 判（可能就是锁域里的东西）；
 *   2. 权限表里明确列了这一行 → 判（文件暂时不在也要管，比如整区目录）；
 *   3. 其余一律当过路字符串放过 —— `元/百万`、`step/start`、`console.log` 都属这一类。
 * 写／建／删不走这里：那些目标本来就可能还不存在，照旧全判。
 * 表一行都解析不出来时退回「全判」，绝不能让这条变成放行开关。
 */
function isJudgedPath(value, baseDir) {
  const raw = String(value ?? '')
  if (!raw) return false
  const abs = raw.startsWith('/')
    ? raw
    : raw.startsWith('~')
      ? expandHome(raw)
      : join(baseDir || workspacePath(), raw)
  if (existsSync(abs)) return true
  const rows = policy.refresh()
  if (!rows.length) return true
  const rel = toRelative(abs, workspacePath())
  if (rel === undefined || rel === '') return false
  const rule = policy.lookup(abs)
  return Boolean(rule && rule.matched)
}

/** 工具调用 → [{path, action}] */
function targetsOf(toolName, args) {
  const out = []
  // 不碰文件的工具直接放行（手机操控那些也不动本机文件）。
  if (NO_FILE_TOOLS.has(toolName) || toolName.startsWith('mcp__phone__')) return out
  // 参数可能是字符串、数组、对象（{path}/{file_path}/{files:[...]}），
  // 上一版只收 string，传数组/对象就等于没有目标 → 整条放行。
  const push = (value, action, depth = 0) => {
    if (depth > 4) return
    if (Array.isArray(value)) {
      for (const item of value) push(item, action, depth + 1)
      return
    }
    if (value && typeof value === 'object') {
      for (const key of ['path', 'file_path', 'filePath', 'files', 'filePaths']) {
        if (value[key] !== undefined) push(value[key], action, depth + 1)
      }
      return
    }
    if (typeof value !== 'string' || !value.trim()) return
    let act = action
    // 写一个还不存在的文件 = 建
    if (act === 'write') {
      const rel = toRelative(value.trim(), workspacePath())
      if (rel !== undefined && rel !== '' && !existsSync(join(workspacePath(), rel))) act = 'create'
    }
    out.push({ path: value.trim(), action: act })
  }

  if (toolName === 'read' || toolName === 'read_image') {
    push(args?.file_path ?? args?.path, 'read')
    return out
  }
  if (toolName === 'glob') {
    const base = typeof args?.path === 'string' ? args.path : ''
    if (args?.path !== undefined) push(args.path, 'read') // 数组/对象形态也要判
    // pattern 是相对 path 的，先把固定前缀剥出来再拼
    const pattern = typeof args?.pattern === 'string' ? args.pattern : ''
    const fixed = fixedPrefix(pattern)
    if (fixed) push(pattern.startsWith('/') ? fixed : base ? `${base}/${fixed}` : fixed, 'read')
    return out
  }
  if (toolName === 'grep') {
    push(args?.path, 'read') // 只认 path；pattern 是内容正则，不当路径
    return out
  }
  if (WRITE_TOOLS.has(toolName)) {
    for (const key of ['file_path', 'path', 'filePath']) push(args?.[key], 'write')
    return out
  }
  if (LIST_TOOLS[toolName]) {
    // files 可能是数组、单个对象，也可能就一个字符串——都交 push 递归处理。
    if (args?.[LIST_TOOLS[toolName]] !== undefined) push(args[LIST_TOOLS[toolName]], 'read')
    return out
  }
  if (toolName === 'bash' || toolName === 'terminal_send') {
    const command = String(args?.command ?? args?.text ?? '')
    const baseDir = typeof args?.workdir === 'string' && args.workdir.trim() ? args.workdir.trim() : ''
    const underBase = (p) => {
      const s = String(p)
      if (!baseDir || s.startsWith('/') || s.startsWith('~')) return s
      return join(baseDir, s)
    }
    // 按 && || ; 换行 切段，每段各判各的：
    // `cp A B && rm C` 里 A/B 是写、C 才是删，不能整条命令一个动作。
    const segments = command.split(/&&|\|\||;|\n/).filter((s) => s.trim())
    // tokensOfCommand 认不出、scanLockedNames 只认完整规则路径，两边都漏 ——
    // 结果封存区能被「先 cd 到上层，再 ls 名字」直接列出来。这里按段推进当前目录，
    // 把裸名落到当前目录上，真存在的就交上去判。
    let cwdForNames = baseDir || workspacePath()
    for (const segment of segments) {
      const plan = planSegment(segment)
      const action = plan.action
      // 写目标集合：只有重定向这种情况才有；其余 token 按读交上去判。
      const writeTargets = new Set(plan.targets.map((t) => pathKey(t)))
      const word = commandWord(maskQuoted(segment))
      for (const token of tokensOfCommand(segment, { script: word === 'sed' || word === 'awk' })) {
        // 写动词：参数全算写（cp/mv/tee/sed -i）；只有重定向：命中的那一个算写，其余算读
        const act = plan.allWrite ? action : writeTargets.has(pathKey(token)) ? 'write' : 'read'
        if (act === 'read' && !isJudgedPath(token, baseDir)) continue
        out.push({ path: underBase(token), action: act })
      }
      // 带扩展名的已经由 tokensOfCommand 管了，这里只管没扩展名的目录名／文件名。
      for (const rawWord of segment.split(/[\s|;&<>()"'`]+/)) {
        if (!rawWord || rawWord === '.' || rawWord === '..') continue
        if (/^-/.test(rawWord)) continue
        if (rawWord.includes('/') || rawWord.includes('=') || rawWord.includes('$')) continue
        if (RE_EXT.test(rawWord)) continue
        if (rawWord.length > 120) continue
        const absBare = join(cwdForNames, rawWord)
        if (!existsSync(absBare)) continue
        out.push({ path: absBare, action })
      }
      // cd 推进到下一段用的当前目录（本段的裸名已经按旧目录判过了）
      const cdHit = segment.match(/(?:^|[;&|]\s*)cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)/)
      if (cdHit) {
        const raw = cdHit[1].replace(/^["']|["']$/g, '')
        cwdForNames = raw.startsWith('/')
          ? raw
          : raw.startsWith('~')
            ? expandHome(raw)
            : join(cwdForNames, raw)
      }
      const locked = scanLockedNames(segment)
      // 命令带 workdir 时得跟着 workdir 落地，否则又按工作区根判一遍。
      // 表行永远是 ×，那一刀会把授权直接否掉，表现就是「批了在 bash 里还是拦」。
      const trimmedForGrant = segment.replace(/["'`]/g, '')
      if (locked && !grantCoversText(trimmedForGrant, loadGrants())) out.push({ path: underBase(locked.path), action })
      // cd 进锁域目录，再写相对名：命令里只剩 lib/index.js，抓不到绝对路径。
      // 只要这条命令带写动作，就把 cd 的目标目录本身当写目标交上去判。
      if (action !== 'read' && /(^|[;&|]\s*)cd\s/.test(segment)) {
        for (const m of segment.matchAll(/(?:^|[;&|]\s*)cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)/g)) {
          const raw = m[1].replace(/^["']|["']$/g, '')
          if (lockKind(absOf(raw))) out.push({ path: raw, action: 'write' })
        }
      }
      // 路径藏在解释器字符串里（python -c "open('…','w')" / node -e "writeFileSync…"）：
      // 只要这条命令透着写的意思，就把捞到的锁域路径全按写交上去。
      if (action !== 'read' || looksLikeWrite(segment)) {
        for (const hit of scanLockPaths(segment)) out.push({ path: hit, action: 'write' })
      }
    }
    return out
  }
  if (toolName === 'apply_patch') {
    // Codex 风格补丁：整个补丁都在 input 一个字符串里，含 Add/Update/Delete/Move 的绝对路径。
    const text = String(args?.input ?? args?.patch ?? args?.command ?? '')
    const re = /^\*\*\*\s*(?:Add|Update|Delete|Move to)\s*File:\s*(.+)$/gm
    let hit
    let found = 0
    while ((hit = re.exec(text)) !== null) {
      const p = hit[1].trim()
      if (!p) continue
      found++
      const act = /^\*\*\*\s*Add/.test(hit[0]) ? 'create' : /^\*\*\*\s*Delete/.test(hit[0]) ? 'delete' : 'write'
      out.push({ path: p, action: act })
    }
    if (found === 0) out.push({ path: '__认不出补丁改哪个文件__', action: 'write' })
    return out
  }
  // 带 input/patch/diff 字段的工具（各种补丁器）：内容里可能藏着路径，一律按写处理。
  if (args?.input !== undefined || args?.patch !== undefined || args?.diff !== undefined) {
    const text = String(args?.input ?? args?.patch ?? args?.diff ?? '')
    const re = /^\*\*\*\s*(?:Add|Update|Delete|Move to)\s*File:\s*(.+)$/gm
    let hit
    let found = 0
    while ((hit = re.exec(text)) !== null) {
      found++
      out.push({ path: hit[1].trim(), action: /^\*\*\*\s*Add/.test(hit[0]) ? 'create' : /^\*\*\*\s*Delete/.test(hit[0]) ? 'delete' : 'write' })
    }
    if (!found) out.push({ path: '__补丁工具__', action: 'write' })
    return out
  }
  // 其它不认识的工具：只把「看着就像路径」的字符串当目标。
  const strings = []
  const collect = (value, depth = 0) => {
    if (depth > 6 || strings.length > 200) return
    if (typeof value === 'string') {
      if (value) strings.push(value)
      return
    }
    if (Array.isArray(value)) {
      for (const v of value) collect(v, depth + 1)
      return
    }
    if (value && typeof value === 'object') {
      for (const v of Object.values(value)) collect(v, depth + 1)
    }
  }
  for (const key of ['file_path', 'filePath', 'path', 'files', 'filePaths']) {
    if (args?.[key] !== undefined) push(args[key], 'write')
  }
  collect(args)
  for (const s of strings) {
    if (s.length > 300) continue
    if (/[\s\u4e00-\u9fa5，。；：！？（）【】「」]/.test(s)) continue // 有空白或中文标点，不当路径
    if (s.startsWith('http')) continue
    if (!s.includes('/') && !RE_EXT.test(s)) continue
    out.push({ path: s, action: 'write' })
  }
  return out
}

const ACTION_TEXT = { read: '读', write: '写', create: '建', delete: '删' }
const ACTION_KEY = { read: 'read', write: 'write', create: 'create', delete: 'delete' }

/**
 * 封存／禁读：命中了明确规则、且「读」是关的、并且列在配置的封存路径里。
 * 其余「读 ×」的行只是「关着」，可以走临时授权；封存路径连申请单都递不出来。
 */
function isSealed(rule) {
  if (!rule?.matched || rule.read !== false) return false
  const rel = String(rule.rel ?? rule.path ?? '').replace(/\/+$/, '')
  if (!rel) return false
  return sealedPaths().some((p) => rel === p || rel.startsWith(p + '/'))
}

/**
 * 上一次成功解析出的行数。从 >0 掉到 0 说明表被人动手了，不能当没事。
 *
 */
let lastGoodRows = 0
let rowsLoaded = false

function rowsFile() {
  return process.env.SYSTEM_CONTROL_ROWS || join(dataDir(), 'table-rows.json')
}

function loadLastGoodRows() {
  if (rowsLoaded) return
  rowsLoaded = true
  try {
    lastGoodRows = Number(JSON.parse(readFileSync(rowsFile(), 'utf8'))?.rows) || 0
  } catch {
    lastGoodRows = 0
  }
}

function saveLastGoodRows(n) {
  try {
    writeFileSync(rowsFile(), JSON.stringify({ rows: n, at: new Date().toISOString() }) + '\n')
  } catch {
    // 写不下就算了：这次会话里还记着，只是下次启动要重新学一遍
  }
}

/**
 * 判定一个目标，返回结构或 undefined。
 *
 * 结构是给 guard 用的，它要分辨「这条拒绝能不能被影子模式吃掉」：
 *   kind       'switch'      表里那格是关的（最常见的普通判定）
 *              'quota'       当日额度用光了
 *              'table-broken' 权限表 被改坏，一行都解析不出来（报警路）
 *   shadowable false = 影子模式下也不许放行，必须真拦
 *   level/rel/action 原样带回去记账，免得 shadow.log 里查不出是哪一格
 *
 * 对外仍旧只给理由字符串（judge 包一层），老调用方不用改。
 */
function isDirPath(p) {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

function judgeDetailed(target) {
  // 但如果刚才还是好的、现在变 0，那是有人把 权限表 标题或表头改坏了 —— 按最严处理。
  loadLastGoodRows()
  const rows = policy.refresh()
  if (rows.length === 0) {
    // 工作区外的路径本来就不归本插件管。表坏了也不该顺手把 /tmp、~/.dsh 一起拒掉——
    if (toRelative(target.path, workspacePath()) === undefined) return undefined
    if (lastGoodRows > 0) {
      return {
        kind: 'table-broken',
        shadowable: false, // 报警路不许被影子吃掉，否则「把 权限表 标题改坏」就等于全放行
        reason:
          `系统控制：权限表现在一行都解析不出来了（刚才还有 ${lastGoodRows} 行），` +
          `十有八九是权限表标题或表头被改坏了。这次一律拒。` +
          `在终端里把权限表标题和表头改回来即可。`,
      }
    }
    return undefined
  }
  if (rows.length !== lastGoodRows) {
    lastGoodRows = rows.length
    saveLastGoodRows(lastGoodRows)
  }

  const rule = policy.lookup(target.path)
  if (rule === null) return undefined // 工作区外

  const sealed = isSealed(rule)

  // 永远匹配不上，批了也白批 —— 这是「批了还拦」的真正原因。
  const realRel = (() => {
    const r = toRelative(target.path, workspacePath())
    return r === undefined ? rule.rel : r
  })()

  // ── 挡位（横轴）────────────────────────────────────────────
  //
  // 挡位只放宽、不收窄：先按权限表和临时授权判；两边都不给，才看挡位能不能兜住。
  // 挡位 0 = 完全不参与。封存永远优先；改锁（插件代码／权限表／授权表／限额表）
  // 在 lockCheck 那一步就拦死了，到不了这儿。
  const tier = currentTier()
  const tierLevel = levelOfPath(target.path, workspacePath())?.level ?? '?'
  const topRead = target.action === 'read' && tierLevel === 'R1'
  const coveredByTier = tier ? tierAllows(tier.tier, tier.scope, realRel) || topRead : false

  // 这一层下面只要有任意一行「读」是 √，就允许列它的名字（工作区根因此能列，
  if (target.action === 'read' && !sealed && isDirPath(target.path)) {
    const anyReadable = policy.refresh().some(
      (r) => r.read && r.path !== '' && (realRel === '' || r.path === realRel || r.path.startsWith(`${realRel}/`)),
    )
    if (anyReadable) return undefined
  }

  const byTable = Boolean(rule[ACTION_KEY[target.action]])
  // 表关着 → 看临时授权。封存／禁读处永不认授权（乙版限制 1）。
  // 命中一条临时授权。按次的那种（uses>0）用完要减一次，所以得留着对象。
  const matchedGrant = sealed ? undefined : matchGrant(realRel, target.action, loadGrants())
  const byGrant = Boolean(matchedGrant)

  if (!byTable && !byGrant) {
    const level = levelOfPath(target.path, workspacePath())?.level ?? '?'
    if (coveredByTier && !sealed) {
      const tq = checkQuota(rule.rel, target.action)
      if (tq?.blocked) {
        return {
          kind: 'quota',
          shadowable: true,
          level,
          rel: tq.path,
          action: target.action,
          reason:
            `系统控制：今天「${tq.path}」的「${ACTION_TEXT[target.action]}」已经用了 ` +
            `${tq.used}/${tq.perDay} 次，到当日上限了（挡位再宽也过不去）。`,
        }
      }
      if (tq) countUse(rule.rel, target.action)
      // 不留痕等于「查不到谁放过去的」。
      audit({ op: 'tier-allow', path: rule.rel || '(兜底)', action: target.action, rel: realRel, source: 'guard' })
      return undefined
    }
    const where = rule.matched ? rule.path : '全局兜底'
    const tail = sealed
      ? '这里是封存／禁读处，临时授权不生效。'
      : '要放行请修改权限表，或在面板点准授权。'
    return {
      kind: 'switch',
      shadowable: true,
      level,
      rel: rule.rel,
      action: target.action,
      reason:
        `系统控制：要${ACTION_TEXT[target.action]}「${rule.rel || target.path}」，` +
        `它属于 ${level}（${LEVEL_TEXT[level] ?? '?'}）／${rule.nature}，` +
        `而「${where}」的「${ACTION_TEXT[target.action]}」开关是关的。` +
        tail,
    }
  }

  // 放行前最后一道：当日限额。没配 limits.json 就完全不生效，也不写盘。
  const quota = checkQuota(rule.rel, target.action)
  if (quota?.blocked) {
    return {
      kind: 'quota',
      shadowable: true,
      level: levelOfPath(target.path, workspacePath())?.level ?? '?',
      rel: quota.path,
      action: target.action,
      reason:
        `系统控制：今天「${quota.path}」的「${ACTION_TEXT[target.action]}」已经用了 ` +
        `${quota.used}/${quota.perDay} 次，到当日上限了。要放宽就改 limits.json。`,
    }
  }
  if (quota) countUse(rule.rel, target.action)
  // —— 否则开一趟挡位，把按次授权白白吃掉。
  if (matchedGrant?.uses && !coveredByTier) consumeGrant(matchedGrant)
  return undefined
}

/** 老接口：只要理由字符串。 */
function judge(target) {
  return judgeDetailed(target)?.reason
}

/**
 * 给某条路径开一条限时授权。
 * — 没设口令：老行为，直接写（等于这套还没启用）。
 * 限制：封存处不给开、一级目录不给开、不许自续、最多 3 条、单条 ≤60 分钟。
 */
export function grantFor({ path, actions, minutes, uses = 0, said = '', why = '' }) {
  const raw = String(path ?? '').trim()
  if (!raw) throw new Error('授权路径为空')
  const abs = raw.startsWith('/') ? raw : join(workspacePath(), raw)
  const rel = toRelative(abs, workspacePath())
  if (rel === undefined) throw new Error('授权只能针对工作区内的路径')
  if (!rel) throw new Error('不能授权工作区根')

  const rule = policy.lookup(rel)
  if (isSealed(rule)) {
    throw new Error(`「${rel}」是封存／禁读处，临时授权无效，只能在终端解禁`)
  }
  // 一级「目录」不给开（防止一句话把整个区放开）；一级「文件」可以，用有没有扩展名区分。
  if (!rel.includes('/') && !/\.[A-Za-z0-9]{1,8}$/.test(rel)) {
    throw new Error(`「${rel}」是一级路径，不许整体授权（要放开整区请改权限表）`)
  }

  if (isReady()) {
    const req = addRequest({ kind: 'grant', target: rel, actions, minutes, uses, said, why })
    return { requested: true, ...req }
  }

  const list = addGrant({ path: rel, actions, minutes, uses, said })
  return { grants: describe(list) }
}

/** 撤销授权：给路径撤那条，不给全撤。 */
export function revokeFor(path) {
  return { grants: describe(revokeGrants(path)) }
}

/** 当前授权清单（面板/回话用）。 */
export function listGrants() {
  return describe(loadGrants())
}

/**
 * 1 级点准即生效（内存层）；2/3 级点准时输口令（带签名落盘）。
 * 形状不对（跨区 + 深钻）在 checkTierShape 就挡住，申请单都提不出来。
 */
export function requestTier({ tier, scope, minutes = 30, said = '' }) {
  const shape = checkTierShape(tier, scope)
  if (!shape.ok) throw new Error(shape.why)
  return addRequest({
    kind: 'tier',
    target: shape.scope || '整个工作区',
    actions: ['read', 'write', 'create', 'delete'],
    minutes,
    said,
    why: `开到 ${tierLabel(shape.tier, shape.scope)}`,
    payload: { tier: shape.tier, scope: shape.scope },
  })
}

/** 「收」：立刻落回挡位 0。 */
export function releaseTier() {
  return revokeTiers()
}

/** 同步守卫：返回理由即拒，后续翻不回来。 */
function guard(exec) {
  const toolName = typeof exec?.name === 'string' ? exec.name : ''
  if (!toolName) return undefined
  const args = exec?.arguments ?? {}
  // 按 动作+路径 去重一次，「本该拦 N 次」才数得准。
  const seenTargets = new Set()
  for (const target of targetsOf(toolName, args)) {
    const seenKey = `${target.action}\u0000${pathKey(target.path)}`
    if (seenTargets.has(seenKey)) continue
    seenTargets.add(seenKey)
    // 第一道：改锁（插件代码、权限表本体、授权表、限额表）。没过就到此为止。
    const locked = lockCheck({ toolName, args, target })
    if (locked) return locked
    if (target.action !== 'read' && toRelative(target.path, workspacePath()) === undefined) {
      audit({ op: 'outside', path: String(target.path).slice(0, 200), action: target.action, tool: toolName, source: 'guard' })
    }
    // 第二道：平时的读/写/建/删。
    // 路径已由 toRelative 归一化成工作区相对路径，judge 按表判即可。
    const denial = judgeDetailed(target)
    if (!denial) continue
    // 影子模式（mode.json = shadow）：本该拒的只记一笔，然后放行。
    // 改锁那一路（lockCheck）本来就是这么做的；这里补上，才和 §八 说的一致。
    // 例外：shadowable === false 的（表被改坏）是报警路，影子不许吃。
    if (denial.shadowable && getMode() === 'shadow') {
      const wrote = recordShadow({
        kind: denial.kind,
        level: denial.level,
        path: target.path,
        rel: denial.rel,
        action: target.action,
        tool: toolName,
        would: denial.reason,
      })
      if (!wrote) return denial.reason
      // 额度在影子期也要往前走，否则影子期无限用、切真拦当天全拒。
      if (denial.kind === 'quota') countUse(denial.rel, target.action)
      continue
    }
    return denial.reason
  }
  return undefined
}

export function apply(ctx) {
  ctx.effect(() => ctx.tools.guard(guard))
  try {
    const rules = policy.refresh()
    const detail = policy.error ? `（${policy.error}）` : ''
    const ks = keyState()
    const mode = getMode()
    const keyText = ks.ready ? `已设 指纹 ${ks.fp}` : '未设（等于没上锁，同未设口令）'
    ctx.logger?.info?.(`[系统控制] 权限表 ${rules.length} 行${detail}；模式 ${mode}；钥匙 ${keyText}；工作区 ${workspacePath()}`)
  } catch (error) {
    ctx.logger?.warn?.(`[系统控制] 初始化失败：${error?.message ?? error}`)
  }
}

export { guard, judge, targetsOf, parsePolicy }
export { loadLimits, usageReport }
export { describeTier, currentTier, revokeTiers, writeTierEntry }
