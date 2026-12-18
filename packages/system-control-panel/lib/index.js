// 系统控制 · App 原生面板（只做界面和交互）
//
// 判定、门槛、封存、签名全在 ../../system-control/lib 里，这个文件一个字都不判、也不改判定。
//
// ── 口令怎么进面板（这一版的核心）──
//   聊天框打「/key 口令」→ 点输入框上方胶囊「取口令」
//   → 用核心的 unlock() 校验一次 → 存进引擎进程内存里的「口令舱」
//   → 回面板点「准」/「记基线」/「开挡位」，不用再去终端。
//   舱：30 分钟自动锁、可手点「锁上」、不写盘、不进对话、不进日志、不进 audit.log。
//
// ── 界面规矩 ──
//   一屏看完：挡位 / 模式 / 钥匙 / 基线 / 待批（外加口令舱）。
//   「收」永远在第一行，点完立刻落回挡位 0。
//   危险动作（切模式、一键全关、全批、记基线、开 2/3 级、批改表单）先翻到确认页，
//   再点一次「确认执行」才动手；出确认页不自动动手。
//   视图只用 stack / text / keyValue / list / actions / callout；
//   一个 form / textField 都不用：这版 App 的表单回传是空的（实测），画了就是骗人的按钮。
//
// 纯本地：不联网、不调模型、不花 token。

import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { readTable } from './table.js'
import {
  listGrants,
  revokeFor,
  usageReport,
  describeTier,
  releaseTier as releaseTierNow,
  requestTier,
} from '../../system-control/lib/index.js'
import { addRequest, approveRequest, describeRequests, loadRequests, rejectRequest, setModeSafe } from '../../system-control/lib/apply.js'
import { audit } from '../../system-control/lib/grants.js'
import { canonical, keyState, unlock, MIN_PASS } from '../../system-control/lib/keys.js'
import { getMode, needsKey, shadowReport, workspace } from '../../system-control/lib/seal.js'
import { baselineFile, checkBaseline, saveBaseline } from '../../system-control/lib/baseline.js'
import { levelOfPath } from '../../system-control/lib/levels.js'
import { policyFile } from '../../system-control/lib/paths.js'

export const name = 'dsh-system-control-panel'

// ───────── 文案（改一句话只改这里） ─────────

const TEXT = {
  title: ['系统控制', 'System control'],

  // 五个状态
  tierNow: ['挡位：{t}　·　到点自动收', 'Tier: {t} · auto-releases'],
  tierOff: ['挡位：0 级（没开）', 'Tier 0 (off)'],
  workSuffix: ['　｜　工作区 {w}　｜　{open}/{rows} 行能改', '　|　{w}　|　{open}/{rows} editable'],
  work: ['工作区', 'Workspace'],
  editOpen: ['{n} 行能改', '{n} editable'],
  tierName0: ['0 级（没开）', 'Tier 0 (off)'],
  tierShortOff: ['0级', 'T0'],
  tierName: ['{n} 级 · {scope}', 'Tier {n} · {scope}'],
  tierName3: ['3 级 · 整个工作区', 'Tier 3 · whole workspace'],
  tierShortOn: ['{n}级 剩{m}', 'T{n} {m}'],
  mode: ['模式', 'Mode'],
  enforce: ['真拦', 'enforce'],
  shadow: ['只看', 'shadow'],
  keyLabel: ['钥匙', 'Key'],
  noKey: ['没设', 'none'],
  needKey: ['要口令', 'needs key'],
  oneTap: ['点准就生效', 'one tap'],
  base: ['基线', 'Baseline'],
  baseOk: ['对得上', 'ok'],
  baseDiff: ['对不上', 'differs'],
  baseNone: ['没记', 'none yet'],
  baseGone: ['被删了', 'deleted'],
  pendingLabel: ['待批', 'Pending'],
  pendingN: ['{n} 条', '{n}'],
  pendingNone: ['0 条', '0'],
  vaultLabel: ['口令舱', 'Keyring'],
  vaultOff: ['锁着', 'locked'],
  vaultArmed: ['剩 {m}', '{m} left'],
  vaultLine: ['{m} · 来自{from}', '{m} · from {from}'],
  wouldBlock: ['本该拦', 'Would-block'],
  mins: ['{n} 分', '{n}m'],
  secs: ['{n} 秒', '{n}s'],
  stripPending: ['待批{n}', 'p{n}'],
  stripVault: ['舱{m}', 'k{m}'],

  // 按钮
  actRelease: ['收 · 落回 0 级', 'Release tier'],
  actTable: ['权限表', 'Rules'],
  actTier: ['挡位', 'Tier'],
  actKey: ['钥匙', 'Key'],
  actRefresh: ['刷新', 'Refresh'],
  actLock: ['锁上口令舱', 'Lock keyring'],
  actBatch: ['全批免口令', 'Approve free'],
  actZero: ['全部只读（只留顶层文档）', 'All read-only'],
  zeroDone: ['收好了：改了 {n} 格', 'Done: {n} cells'],
  zeroSome: ['改了 {n} 格，{m} 格没成', '{n} changed, {m} failed'],
  zeroNeed: ['要口令：先在面板上面输一次', 'Needs the key: type it first'],
  actMore: ['更多', 'More'],
  actBack: ['返回', 'Back'],
  actApprove: ['准', 'Approve'],
  actReject: ['驳', 'Reject'],
  actCopyCmd: ['复制批准命令', 'Copy command'],
  actSaveBase: ['记基线', 'Save baseline'],
  actReBaseline: ['记基线（消红字）', 'Re-baseline'],
  actToShadow: ['切回只看', 'To shadow'],
  actEnforce: ['锁死 · 切真拦', 'Lock · enforce'],
  actClearSearch: ['清空搜索', 'Clear search'],
  actTier2: ['开 2 级（本区）', 'Open tier 2'],
  actTier3: ['开 3 级（总）', 'Open tier 3'],
  actSearch: ['搜', 'Search'],
  confirmYes: ['确认执行', 'Confirm'],
  confirmNo: ['取消', 'Cancel'],

  // 首页提示
  pendingHint: ['待批 {n} 条 · 点一条看详情，再点准/驳', '{n} pending · tap to review'],
  footer: ['口令只在内存放 30 分钟，不写盘；到点自动锁。', 'The key lives in memory for 30 min only, then locks itself.'],
  modeShadowBanner: ['只看模式：除管理员专属数据（模式/钥匙/基线/日志）外，读写只记账不拦。点下面的「锁死 · 切真拦」恢复。', 'Shadow mode: everything except owner-only data (mode/key/baseline/logs) is recorded but not blocked. Tap "Lock · enforce" to restore.'],
  modeEnforceBanner: ['真拦：没授权的读写会被拦住。', 'Enforce: unapproved reads and writes are blocked.'],
  baselineScopeNote: ['基线只盯插件代码；改权限表不再报红。', 'Baseline watches plugin code only; rule changes never turn it red.'],
  needsNo: ['点准即可', 'one tap'],
  tierLabel: ['挡位', 'Tier'],
  groupCount: ['{n} 行', '{n} rules'],

  // 基线
  tamper: ['有人动过：{list}', 'Tampered: {list}'],

  // 二次确认页
  askModeShadowTitle: ['切回「只看」？', 'Switch to shadow?'],
  askModeShadowBody: ['这会关掉拦截：之后除模式/钥匙/基线/日志这些管理员专属数据外，AI 的读写只记账、不拦。还要口令舱开着。再点「确认执行」才会切。', 'This turns blocking off: except owner-only data (mode, key, baseline, logs), AI reads/writes are only recorded. The keyring must be open. Nothing changes until you tap Confirm.'],
  askModeEnforceTitle: ['锁死：切回「真拦」？', 'Lock: back to enforce?'],
  askModeEnforceBody: ['切回真拦后，没有授权的读写会被拦住。还要口令舱开着。', 'After this, unapproved reads and writes are blocked again. The keyring must be open.'],
  askZeroTitle: ['把权限表收成只读？', 'Make the rules read-only?'],
  askZeroBody: ['将改 {n} 格：顶层文档保留「读」（权限表、兜底除外），其余全部关掉。要口令舱开着。', 'This changes {n} cells: top-level docs keep read (except the policy table and fallback), everything else closes. The keyring must be open.'],
  askBatchTitle: ['一起批掉 {n} 条免口令申请？', 'Approve {n} key-free requests?'],
  askBatchBody: ['只批「限时授权」这类免口令的；开挡位、改表、改代码不会跟着批。', 'Only key-free grants are batched; tier, rule, and code requests stay separate.'],
  askBaseTitle: ['把当前插件代码记为基线？', 'Re-baseline current plugin code?'],
  askBaseBody: ['权限表不进基线；只有插件代码会记。要口令舱开着。', 'Rules are no longer part of the baseline; only plugin code is recorded. The keyring must be open.'],
  askTierTitle: ['开 {n} 级？', 'Open tier {n}?'],
  askTierBody: ['{what}，30 分钟；到点自动收。要口令舱开着。', '{what}, for 30 minutes; auto-releases when due. The keyring must be open.'],
  askTableTitle: ['批准改权限表？', 'Approve a rules change?'],
  askTableBody: ['{s}。改表一律要口令；确认后再点一次才会生效。', '{s}. Rules changes always need the key; tap Confirm to apply.'],

  // 权限表
  topGroup: ['顶层文档', 'Top-level'],
  tableHint: ['权限表 {rows} 行 · {groups} 组 · 点开一行逐格改（要口令）', '{rows} rules · {groups} groups · open a row and tap a cell (key needed)'],
  groupHint: ['{n} 行 · {cells}', '{n} rules · {cells}'],
  searchHint: ['搜「{q}」：{n} 行', 'Search "{q}": {n} rules'],
  searchNone: ['没搜到', 'No match'],
  searchForm: ['搜路径（备用）', 'Search paths (fallback)'],
  searchPlaceholder: ['文件夹或文件名', 'folder or file'],
  rowNeedsKey: ['{lv} 要口令：点一格当场改（先取口令）', '{lv} needs key: tap a cell to change it'],
  rowFree: ['点一格当场改。加行 / 删行仍走终端。', 'Tap a cell to change it. Add/delete rows stay in the terminal.'],
  level: ['层级', 'Level'],
  nature: ['性质', 'Nature'],
  lvR0: ['R0 插件代码', 'R0 plugin code'],
  lvR1: ['R1 顶层', 'R1 top level'],
  lvR2: ['R2 区管理', 'R2 district'],
  lvR3: ['R3 文件夹', 'R3 folder'],
  lvR4: ['R4 文件', 'R4 file'],
  open: ['全开', 'all on'],
  closed: ['全关', 'all off'],
  cellRead: ['读', 'R'],
  cellWrite: ['写', 'W'],
  cellCreate: ['建', 'C'],
  cellDelete: ['删', 'D'],
  cellOn: ['开着', 'on'],
  cellOff: ['关着', 'off'],
  permReadOnly: ['只读', 'read only'],
  permOn: ['开：{list}', 'on: {list}'],
  rulesSummary: ['{n} 条规则 · {m} 条可改', '{n} rules · {m} editable'],
  zoneMeta: ['{n} 条规则 · {m} 条可改 · {d} 个夹', '{n} rules · {m} editable · {d} folders'],
  thisLevel: ['本层', 'this layer'],
  filesLabel: ['本层文件（{n}）', 'Files here ({n})'],
  foldersLabel: ['下级文件夹（{n}）', 'Subfolders ({n})'],
  moreHidden: ['还有 {n} 个未显示', '{n} more hidden'],
  tableViewHint: ['点区或文件夹逐级看；点一条规则改四格。', 'Tap a district or folder to go down; tap a rule to edit it'],

  // 申请单
  reqTitle: ['申请详情', 'Request'],
  what: ['要做什么', 'Action'],
  why: ['为什么', 'Why'],
  said: ['你的原话', 'Your words'],
  reqKeyOn: ['这一条点准就生效（口令舱已开）。', 'One tap: the keyring is open.'],
  reqKeyOff: ['这一条要口令：先按下面的取口令法存进舱，再回来点准。', 'Needs the key: arm the keyring first, then approve.'],
  reqTable: ['改权限表一律要口令：点「准」后再确认一次；终端命令也留在下面。', 'Rules changes always need the key: tap Approve, then confirm again. The terminal command stays below.'],
  approvedToast: ['批好了：{s}', 'Approved: {s}'],
  rejectedToast: ['驳了：{s}', 'Rejected: {s}'],
  batchToast: ['批了 {n} 条', 'Approved {n}'],

  // 挡位页
  tierPageHint: ['同时只开一条；开新的先「收」。到点自动收。', 'One tier at a time; release before opening another.'],
  tierScopeHint: ['点一个区开这个区的挡位；再点一个夹开这个夹的。', 'Tap a district for its tier, a folder for tier 1.'],
  tierWhere: ['存在哪', 'Stored'],
  tierMem: ['内存（重启就没）', 'memory'],
  tierDisk: ['落盘（带签名）', 'signed on disk'],
  tierLeft: ['还剩', 'Left'],
  tierTier1: ['开 1 级：只看这一层文件', 'Tier 1: direct files only'],
  tierOpened: ['开好了：{t}', 'Opened: {t}'],
  tierReleased: ['已收：落回 0 级（撤了 {n} 条）', 'Released to tier 0'],
  tierNothing: ['现在就是 0 级，没东西可收', 'Already tier 0'],
  sealedNote: ['封存处不认挡位，开了也拦。', 'Sealed folders ignore tiers.'],

  // 钥匙页
  fp: ['指纹', 'Fingerprint'],
  created: ['设定于', 'Created'],
  wrongTries: ['错次数', 'Wrong tries'],
  lockedFor: ['锁多久', 'Locked'],
  keyPageHint: ['口令不写盘：舱里那 30 分钟，用完点「锁上」或者等它自己锁。', 'Nothing is written: the keyring holds it for 30 min.'],
  cmdSetKey: ['设 / 换口令（终端）：', 'Set / change key (terminal):'],
  cmdBaseline: ['重设基线（终端）：', 'Re-baseline (terminal):'],
  cmdEnforce: ['切成真拦（终端）：', 'Enforce (terminal):'],
  armHint: [
    '取口令：在聊天框里打「/key 你的口令」（别发送）→ 点上方「取口令」。别的草稿一律不碰。',
    'Key: type "/key YOURPASS" in the chat box (do not send), then tap "Arm key".',
  ],
  lastArm: ['上次取口令：{m}', 'Last attempt: {m}'],
  armNeedPrefix: ['没取（输入框里没有「/key 口令」）', 'nothing to take: no "/key pass" found'],
  armLocked: ['口令锁着，还差 {s} 秒（连错 3 次的锁定）', 'Key locked for {s}s more'],
  armOkDraft: ['口令收好了（30 分钟）；框里若还留着，自己删掉', 'Key armed 30 min; delete it from the box if it stays'],
  armOkClip: ['口令收好了（来自剪贴板，30 分钟）', 'Key armed from clipboard (30 min)'],
  armPlaceholder: ['（口令已取走，可删）', '(key taken, safe to delete)'],
  armShort: ['太短了：只有 {n} 个字', 'Too short: {n} chars'],
  armOk: ['口令对，舱开了 30 分钟', 'Key ok, armed 30 min'],
  armNoPass: ['没拿到口令：输入框里没有「/key 口令」', 'No passphrase received: no "/key pass" in the box'],
  armWrong: ['口令不对：{why}', 'Wrong key: {why}'],
  armNoKeys: ['还没设口令：先跑 keys.js init', 'No key yet: run keys.js init'],
  lockedToast: ['舱锁上了', 'Keyring locked'],
  lockedNone: ['舱本来就锁着', 'Already locked'],
  baseSaved: ['基线记好了：{n} 个文件', 'Baseline saved: {n} files'],
  baseNeed: ['记基线要口令：先在面板上面输一次', 'Baseline needs the keyring'],
  shadowToast: ['切回只看：除管理员专属数据外只记账不拦', 'Now shadow: records only (except owner-only data)'],

  // 更多
  grantsTitle: ['限时授权 {n} 条 · 点一下撤掉', 'Grants {n} · tap to revoke'],
  grantsNone: ['没有限时授权。', 'No grants.'],
  usageTitle: ['今日用量', 'Today'],
  shadowTitle: ['影子期：最近本该拦', 'Shadow: recent would-block'],
  shadowNone: ['影子期没有记录。', 'Nothing recorded.'],
  revokedToast: ['已撤销这条授权', 'Revoked'],

  // 报错（说人话，分开说）
  noPassToast: ['没拿到口令：先把口令复制好，再点这个', 'No passphrase found: copy it first'],
  badPassRun: ['口令不对：上面重新输一次再点准', 'Wrong key: type it again'],
  noRow: ['没找到这一行', 'Row not found'],
  noReq: ['这张单子不在了（可能过期了）', 'Request is gone'],
  noCell: ['没找到这一格', 'No such cell'],
  badCell: ['这一格认不出来', 'Unrecognised cell'],
  copiedCmd: ['命令已复制 · 粘到终端跑（会问口令）', 'Command copied · run it in a terminal'],
  tableTerminal: ['改表在终端做：点「复制批准命令」', 'Table edits happen in the terminal'],
  cellNeed: ['这一格要口令：先在面板上面输一次', 'Needs the key: type it above'],
  cellDone: ['改了：{p} 的 {cell} {from}→{to}', 'Changed {p} {cell} {from}→{to}'],
  cellFail: ['没改成：{why}', 'Failed: {why}'],
  noSearch: ['没拿到搜索词：这版表单回传是空的，用分组翻', 'No search text: use the groups'],
  noCut: ['没切成', 'Not switched'],
}

const VAULT_MS = 30 * 60 * 1000
/** 上次「取口令」的结果。这版 App 不显示 toast，所以结果要落在面板上才看得见。 */
let lastArm = null
const ARM_NOTE_MS = 10 * 60 * 1000

function noteArm(ok, text) {
  lastArm = { ok, text: String(text ?? '').slice(0, 80), at: Date.now() }
  pokeStrips()
}

function armNote() {
  if (!lastArm) return null
  if (Date.now() - lastArm.at > ARM_NOTE_MS) return null
  return lastArm
}

/** 最近一次「确认页」动作的结果：App 有些版本不弹 toast，面板上留一行才看得见。 */
let lastAct = null
const ACT_NOTE_MS = 2 * 60 * 1000
function noteAct(ok, text) {
  lastAct = { ok, text: String(text ?? '').slice(0, 100), at: Date.now() }
}
function actNote() {
  if (!lastAct) return null
  if (Date.now() - lastAct.at > ACT_NOTE_MS) return null
  return lastAct
}
const ROOT = fileURLToPath(new URL('../../system-control/lib', import.meta.url))
const CELL_KEYS = ['cellRead', 'cellWrite', 'cellCreate', 'cellDelete']
const CELL_ZH = ['读', '写', '建', '删']
const LV_KEYS = { R0: 'lvR0', R1: 'lvR1', R2: 'lvR2', R3: 'lvR3', R4: 'lvR4' }

/** 口令舱：只有引擎进程内存里这一份，不写盘。 */
const vault = { pass: '', until: 0, from: '' }

const focus = new Map()
const history = new Map()
const keyOf = (scope) => String(scope?.sessionId ?? 'default')

/** 输入框上方胶囊的推送口：口令舱变了要立刻刷新那一行。 */
const strips = new Map()

// ───────── 文案解析 ─────────

function textOf(en, key, vars) {
  const row = TEXT[key]
  const raw = row ? (en ? row[1] : row[0]) : key
  if (!vars) return raw
  return raw.replace(/\{(\w+)\}/g, (_, k) => (vars[k] === undefined ? `{${k}}` : String(vars[k])))
}

function shortLeft(ms, t) {
  const s = Math.max(0, Math.ceil(Number(ms ?? 0) / 1000))
  return s >= 60 ? t('mins', { n: Math.ceil(s / 60) }) : t('secs', { n: s })
}

// ───────── 口令舱 ─────────

function vaultState() {
  const left = vault.until - Date.now()
  if (left > 0 && vault.pass) return { armed: true, left, from: vault.from }
  return { armed: false, left: 0, from: '' }
}

function vaultPass() {
  if (vaultState().armed) return vault.pass
  if (vault.pass || vault.until) {
    vault.pass = ''
    vault.until = 0
    vault.from = ''
  }
  return ''
}

function armVault(pass, from) {
  vault.pass = String(pass)
  vault.until = Date.now() + VAULT_MS
  vault.from = from
  pokeStrips()
}

function lockVault(why) {
  const had = Boolean(vault.pass)
  vault.pass = ''
  vault.until = 0
  vault.from = ''
  if (had) {
    try {
      audit({ op: 'panel-lock', why: why || 'manual', source: 'panel' })
    } catch {
      /* 留痕失败不影响锁 */
    }
  }
  pokeStrips()
  return had
}

// ───────── 安全取值（读不到也不许把整页弄白） ─────────

function safeTier() {
  try {
    return describeTier()
  } catch {
    return { tier: 0, scope: '', text: '', minutesLeft: 0, memory: false }
  }
}

function safePending() {
  try {
    return describeRequests().length
  } catch {
    return 0
  }
}

function modeNow() {
  try {
    return getMode()
  } catch {
    return 'shadow'
  }
}

function keysNow() {
  try {
    return keyState()
  } catch {
    return { ready: false, fp: '', wrongTries: 0, lockedFor: 0, createdAt: '' }
  }
}

function levelOfRow(path) {
  try {
    return levelOfPath(join(workspace(), path), workspace())?.level ?? 'R4'
  } catch {
    return 'R4'
  }
}

/** 表里有几行、其中几行「能改」（写/建/删 有一个开着）。 */
function tableStats() {
  try {
    const rows = readTable().rows
    return { rows: rows.length, open: rows.filter((r) => r.flags[1] === '√' || r.flags[2] === '√' || r.flags[3] === '√').length }
  } catch {
    return { rows: 0, open: 0 }
  }
}

function workName() {
  try {
    return String(workspace())
  } catch {
    return ''
  }
}

function readState() {
  try {
    return {
      rows: readTable().rows,
      grants: listGrants(),
      usage: usageReport(),
      pending: describeRequests(),
      keys: keyState(),
      mode: getMode(),
      shadow: shadowReport(5),
      base: checkBaseline(),
      tier: describeTier(),
    }
  } catch (error) {
    return { error: String(error?.message ?? error) }
  }
}

// ───────── 小工具 ─────────

function cellLine(flags, t) {
  return flags.map((f, i) => `${t(CELL_KEYS[i])}${f}`).join(' ')
}

function groupOf(path) {
  const raw = String(path ?? '')
  if (!raw) return ''
  if (raw.includes('/')) return raw.split('/')[0]
  // 区行解析后已去尾斜杠：无斜杠但在实际工作区里是目录的，仍是区（如 某个一级目录）
  return actualZoneDirs().includes(raw) ? raw : ''
}

function groupRows(rows) {
  const order = []
  const map = new Map()
  for (const r of rows) {
    const g = groupOf(r.path)
    if (!map.has(g)) {
      map.set(g, [])
      order.push(g)
    }
    map.get(g).push(r)
  }
  return order.map((g) => ({ name: g, rows: map.get(g) }))
}

function baseText(t, base) {
  if (!base) return t('baseNone')
  if (base.note && String(base.note).includes('被删')) return t('baseGone')
  if (!base.signed && !base.at) return t('baseNone')
  if (!base.ok) return t('baseDiff')
  return t('baseOk')
}

/** 一键全关时保留「读」的行：顶层文档（权限表 / 兜底 / 实际区目录除外）。预览和执行共用这一条。 */
function keepTopRead(p) {
  const raw = String(p ?? '')
  if (!raw || raw.includes('/') || raw === basename(policyFile()) || raw === '兜底') return false
  return !actualZoneDirs().includes(raw)
}

function zeroPreview(rows) {
  let n = 0
  for (const row of rows ?? []) {
    const want = keepTopRead(row.path) ? ['√', '×', '×', '×'] : ['×', '×', '×', '×']
    for (let col = 0; col < 4; col++) if (row.flags?.[col] !== want[col]) n++
  }
  return n
}

function tableCmd(row, col, value) {
  return `node ${ROOT}/apply.js table "${row.path}" ${col} ${value}`
}

function approveCmd(id) {
  return `node ${ROOT}/apply.js approve ${id}`
}

// ───────── 视图 ─────────

function viewHome(t, data, caps) {
  const tier = data.tier ?? { tier: 0, minutesLeft: 0, scope: '', memory: false }
  const on = Number(tier.tier) > 0
  const enforce = data.mode === 'enforce'
  const v = vaultState()
  const pending = data.pending ?? []
  const base = data.base ?? {}
  const free = pending.filter((p) => !p.needsKey && p.kind === 'grant').length

  const note = armNote()
  const children = []
  if (!enforce) children.push({ type: 'callout', tone: 'bad', text: t('modeShadowBanner') })
  children.push({ type: 'callout', tone: on ? 'warn' : 'good', text: { $: 'data.tierLine' } })
  // 成功失败都要在面板上留一行：这版 App 不弹 toast，这里就是唯一的反馈面
  if (note) children.push({ type: 'callout', tone: note.ok ? 'good' : 'bad', text: t('lastArm', { m: note.text }) })
  const act = actNote()
  if (act) children.push({ type: 'callout', tone: act.ok ? 'good' : 'bad', text: act.text })
  children.push({
    type: 'keyValue',
    items: [
      [t('work'), workName()],
      [t('mode'), enforce ? t('enforce') : t('shadow')],
      [t('keyLabel'), data.keys?.ready ? data.keys.fp : t('noKey')],
      [t('base'), baseText(t, base)],
      [t('pendingLabel'), { $: 'data.pendingShort' }],
      [t('vaultLabel'), { $: 'data.vaultShort' }],
      ...(enforce ? [] : [[t('wouldBlock'), String((data.shadow ?? []).length)]]),
    ],
  })
  children.push({ type: 'text', tone: 'muted', text: t('baselineScopeNote') })

  if (base && !base.ok) {
    const bits = (base.changed ?? []).slice(0, 3).map((f) => String(f).split('/').slice(-2).join('/'))
    const what = bits.length ? bits.join('；') : String(base.note ?? '').slice(0, 40)
    children.push({ type: 'callout', tone: 'bad', text: t('tamper', { list: what }) })
    children.push({ type: 'actions', items: [{ label: t('actReBaseline'), action: 'saveBaseline' }] })
  }

  const rowA = []
  if (!enforce) rowA.push({ label: t('actEnforce'), action: 'setEnforce', style: 'primary' })
  rowA.push({ label: t('actRelease'), action: 'releaseTier', style: on ? 'primary' : 'plain' })
  rowA.push({ label: t('actTable'), action: 'goTable' })
  rowA.push({ label: t('actTier'), action: 'goTier', style: on ? 'plain' : 'primary' })
  children.push({ type: 'actions', items: rowA.slice(0, 4) })

  const rowB = [
    { label: t('actKey'), action: 'goKey' },
    { label: t('actRefresh'), action: 'reload' },
  ]
  if (v.armed) rowB.push({ label: t('actLock'), action: 'lockVault' })
  rowB.push({ label: t('actMore'), action: 'goMore' })
  children.push({ type: 'actions', items: rowB.slice(0, 4) })
  if (free > 1) children.push({ type: 'actions', items: [{ label: t('actBatch'), action: 'batchFree' }] })

  // 口令入口只有一个：输入框上方的「取口令」胶囊。
  // 面板里的输入框这版 App 回传是空的（实测），删了，别留着骗人。
  children.push({ type: 'text', tone: 'muted', text: t('armHint') })

  if (pending.length) {
    const picks = (globalThis.__scPicks ??= { on: false, ids: new Map() })
    const en = t('title') === TEXT.title[1]
    const L = (zh, enS) => (en ? enS : zh)
    children.push({ type: 'text', text: t('pendingHint', { n: pending.length }) })
    children.push({
      type: 'list',
      items: pending.slice(0, 10).map((p) => {
        const picked = picks.on && picks.ids.has(p.id)
        return {
          title: `${picks.on ? (picked ? '✓ ' : '○ ') : ''}${p.level} ${p.summary}`,
          subtitle: (p.needsKey ? t('needKey') : t('oneTap')) + (p.why ? '｜' + String(p.why).slice(0, 24) : ''),
          trailing: picks.on ? (picked ? L('已选', 'selected') : '') : '',
          icon: p.kind === 'table' ? 'warning' : p.needsKey ? 'pending' : 'check',
          action: picks.on ? { id: 'pick', args: { id: p.id, token: freezeToken(p.token) } } : { id: 'openReq', args: { id: p.id } },
        }
      }),
    })
    if (picks.on) {
      const n = pending.filter((p) => picks.ids.has(p.id)).length
      children.push({
        type: 'actions',
        items: [
          { label: L(`批准所选 (${n})`, `Approve selected (${n})`), action: 'approvePicks', style: 'primary' },
          { label: L(`拒绝所选 (${n})`, `Reject selected (${n})`), action: 'rejectPicks', style: 'plain' },
          { label: L('全不选', 'Clear'), action: 'pickNone', style: 'plain' },
          { label: L('退出多选', 'Exit'), action: 'pickOff', style: 'plain' },
        ],
      })
    } else if (pending.length > 1) {
      children.push({ type: 'actions', items: [{ label: L('多选', 'Select'), action: 'pickOn', style: 'plain' }] })
    }
  } else {
    children.push({ type: 'text', tone: 'muted', text: t('pendingNone') })
  }

  children.push({ type: 'text', tone: 'muted', text: t('footer') })
  return { type: 'stack', title: t('title'), children }
}

function canEdit(row) {
  return row?.flags?.[1] === '√' || row?.flags?.[2] === '√' || row?.flags?.[3] === '√'
}

/** 列表只写人话摘要，四格去详情页看／改。 */
function permSummary(t, flags) {
  const on = []
  for (let i = 0; i < 4; i++) if (flags?.[i] === '√') on.push(t(CELL_KEYS[i]))
  if (!on.length) return t('closed')
  if (on.length === 4) return t('open')
  if (on.length === 1 && flags[0] === '√') return t('permReadOnly')
  return t('permOn', { list: on.join(' ') })
}

function baseName(path) {
  const raw = String(path ?? '').replace(/\/+$/, '')
  const cut = raw.lastIndexOf('/')
  return cut >= 0 ? raw.slice(cut + 1) : raw
}

function isDirPath(path) {
  try {
    const fs = process.getBuiltinModule?.('node:fs')
    return Boolean(fs?.statSync(join(workspace(), String(path))).isDirectory())
  } catch {
    return false
  }
}

function rowItem(t, r, icon = 'document', prefix = '') {
  const raw = String(r.path ?? '').replace(/\/+$/, '')
  const name = baseName(raw)
  return {
    title: name || raw || t('topGroup'),
    subtitle: `${prefix ? prefix + ' · ' : ''}${permSummary(t, r.flags)}`,
    icon,
    action: { id: 'open', args: { line: r.line } },
  }
}


function isEn(t) {
  return t('title') === TEXT.title[1]
}

function treeOf(rows) {
  const root = { name: '', path: '', row: null, children: new Map() }
  for (const r of rows ?? []) {
    if (!r || !r.path || r.path === '兜底') continue
    const segs = String(r.path).split('/').filter(Boolean)
    let node = root
    let acc = ''
    for (const seg of segs) {
      acc = acc ? `${acc}/${seg}` : seg
      if (!node.children.has(seg)) node.children.set(seg, { name: seg, path: acc, row: null, children: new Map() })
      node = node.children.get(seg)
    }
    node.row = r
  }
  return root
}

function treeFind(root, path) {
  let node = root
  for (const seg of String(path ?? '').split('/').filter(Boolean)) {
    node = node.children.get(seg)
    if (!node) return null
  }
  return node
}

function treeCount(node) {
  let n = node.row ? 1 : 0
  for (const c of node.children.values()) n += treeCount(c)
  return n
}

function treeRows(node) {
  const out = []
  if (node.row) out.push(node.row)
  for (const c of node.children.values()) out.push(...treeRows(c))
  return out
}

function childNodes(node) {
  const dirs = []
  const files = []
  for (const c of [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh'))) {
    if (c.children.size > 0) dirs.push(c)
    else if (c.row) files.push(c)
  }
  return { dirs, files }
}

function actualZoneDirs() {
  try {
    const fs = process.getBuiltinModule?.('node:fs')
    return (fs?.readdirSync(workspace(), { withFileTypes: true }) ?? [])
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name)
  } catch {
    return []
  }
}

function knownTopNames(rows) {
  const set = new Set()
  for (const r of rows ?? []) {
    const head = String(r.path ?? '').split('/')[0]
    if (head && head !== '兜底') set.add(head)
  }
  return set
}

function unregisteredZones(rows) {
  const known = knownTopNames(rows)
  return actualZoneDirs().filter((n) => !known.has(n))
}

function viewTable(t, data, caps, q) {
  const en = isEn(t)
  const L = (zh, enS) => (en ? enS : zh)
  const rows = data.rows ?? []
  const root = treeOf(rows)
  const children = []
  const actualDirs = actualZoneDirs()
  const dirSet = new Set(actualDirs)
  const editable = rows.filter(canEdit).length

  children.push({ type: 'text', text: t('rulesSummary', { n: rows.length, m: editable }) })
  children.push({ type: 'text', tone: 'muted', text: t('tableViewHint') })

  const topFiles = rows.filter((r) => r.path && !r.path.includes('/') && r.path !== '兜底' && !dirSet.has(r.path))
  if (topFiles.length) {
    children.push({ type: 'text', text: L(`顶层文档（${topFiles.length}）`, `Top-level documents (${topFiles.length})`), style: { size: 'title', weight: 'bold' } })
    children.push({ type: 'list', items: topFiles.slice(0, 50).map((r) => rowItem(t, r, 'document')) })
    if (topFiles.length > 50) children.push({ type: 'text', tone: 'muted', text: t('moreHidden', { n: topFiles.length - 50 }) })
  }

  const zones = [...root.children.values()].filter((n) => n.children.size > 0 || dirSet.has(n.name))
  if (zones.length) {
    children.push({ type: 'text', text: L(`区（${zones.length}）`, `Districts (${zones.length})`), style: { size: 'title', weight: 'bold' } })
    const items = zones.slice(0, 50).map((n) => {
      const subtree = treeRows(n)
      return {
        title: n.name,
        subtitle: t('zoneMeta', { n: subtree.length, m: subtree.filter(canEdit).length, d: childNodes(n).dirs.length }),
        icon: 'folder',
        action: { id: 'goGroup', args: { group: n.path } },
      }
    })
    children.push({ type: 'list', items })
    if (zones.length > 50) children.push({ type: 'text', tone: 'muted', text: t('moreHidden', { n: zones.length - 50 }) })
  }

  const missing = actualDirs.filter((n) => !knownTopNames(rows).has(n))
  if (missing.length) {
    children.push({ type: 'text', text: L(`表里未登记的区（${missing.length}）`, `Districts missing from the table (${missing.length})`), style: { size: 'title', weight: 'bold' } })
    children.push({ type: 'list', items: missing.map((n) => ({ title: n, subtitle: L('表里未登记 —— 走兜底（全关）', 'Missing from table — falls back to deny-all'), icon: 'warning', tone: 'warn' })) })
  }
  const fallback = rows.find((r) => r.path === '兜底')
  if (fallback) {
    children.push({ type: 'text', text: L('兜底', 'Fallback'), style: { size: 'title', weight: 'bold' } })
    children.push({ type: 'list', items: [rowItem(t, fallback, 'warning')] })
  }
  if (!rows.length) children.push({ type: 'callout', tone: 'warn', text: L('权限表里一行都没解析出来', 'No rules parsed from the table') })
  children.push({
    type: 'actions',
    items: [
      { label: t('actZero'), action: 'zeroAll', style: 'primary' },
      { label: t('actRefresh'), action: 'reload', style: 'plain' },
      { label: t('actBack'), action: 'back', style: 'plain' },
    ],
  })
  return { v: 2, type: 'stack', accent: 'teal', title: t('actTable'), children }
}

function viewGroup(t, data, name) {
  const en = isEn(t)
  const L = (zh, enS) => (en ? enS : zh)
  const rows = data.rows ?? []
  const node = treeFind(treeOf(rows), name)
  if (!node) {
    return {
      v: 2,
      type: 'stack',
      title: String(name || t('topGroup')),
      children: [
        { type: 'callout', tone: 'warn', text: L('这个路径在表里找不到了，可能刚被删掉', 'This path is no longer in the table') },
        { type: 'actions', items: [{ label: t('actBack'), action: 'back', style: 'plain' }] },
      ],
    }
  }
  const children = []
  const trail = String(name).split('/').filter(Boolean).join(' › ')
  children.push({ type: 'text', tone: 'muted', text: `${t('actTable')} › ${trail}` })
  if (node.row) {
    children.push({ type: 'list', items: [rowItem(t, node.row, isDirPath(node.path) ? 'folder' : 'document', t('thisLevel'))] })
  }
  const { dirs, files } = childNodes(node)
  if (dirs.length) {
    children.push({ type: 'text', text: t('foldersLabel', { n: dirs.length }), style: { size: 'title', weight: 'bold' } })
    const items = dirs.slice(0, 50).map((n) => {
      const subtree = treeRows(n)
      return {
        title: n.name,
        subtitle: t('rulesSummary', { n: subtree.length, m: subtree.filter(canEdit).length }),
        icon: 'folder',
        action: { id: 'goGroup', args: { group: n.path } },
      }
    })
    children.push({ type: 'list', items })
    if (dirs.length > 50) children.push({ type: 'text', tone: 'muted', text: t('moreHidden', { n: dirs.length - 50 }) })
  }
  if (files.length) {
    children.push({ type: 'text', text: t('filesLabel', { n: files.length }), style: { size: 'title', weight: 'bold' } })
    children.push({ type: 'list', items: files.slice(0, 50).map((n) => rowItem(t, n.row, isDirPath(n.path) ? 'folder' : 'document')) })
    if (files.length > 50) children.push({ type: 'text', tone: 'muted', text: t('moreHidden', { n: files.length - 50 }) })
  }
  if (!node.row && !files.length && !dirs.length) children.push({ type: 'text', tone: 'muted', text: L('这个路径下面没有规则', 'No rules below this path') })
  children.push({
    type: 'actions',
    items: [
      { label: t('actBack'), action: 'back', style: 'plain' },
      { label: t('actZero'), action: 'zeroAll', style: 'primary' },
    ],
  })
  return { v: 2, type: 'stack', accent: 'teal', title: node.name || t('topGroup'), children }
}

// 给离线自检用；App 不用。
export const __panelTree = { viewTable, viewGroup, treeOf }

function viewRow(t, data, line) {
  const r = (data.rows ?? []).find((x) => x.line === line)
  if (!r) return null
  const lv = levelOfRow(r.path)
  const key = needsKey(lv)
  return {
    type: 'stack',
    title: r.path,
    children: [
      {
        type: 'keyValue',
        items: [
          [t('level'), t(LV_KEYS[lv] ?? 'lvR4')],
          [t('nature'), r.nature],
          [t('keyLabel'), key ? t('needKey') : t('needsNo')],
        ],
      },
      { type: 'callout', tone: key ? 'warn' : 'info', text: key ? t('rowNeedsKey', { lv }) : t('rowFree') },
      {
        type: 'list',
        items: r.flags.map((f, i) => ({
          title: t(CELL_KEYS[i]),
          subtitle: f === '√' ? t('cellOn') : t('cellOff'),
          trailing: f,
          action: { id: 'cell', args: { line: r.line, col: i } },
        })),
      },
      { type: 'actions', items: [{ label: t('actBack'), action: 'back', style: 'plain' }] },
    ],
  }
}

function viewReq(t, data, id) {
  const req = (data.pending ?? []).find((p) => p.id === id)
  if (!req) return null
  const armed = vaultState().armed
  const children = [
    {
      type: 'keyValue',
      items: [
        [t('level'), `${req.level} ${levelWord(t, req.level)}`],
        [t('what'), req.summary],
        [t('why'), req.why || '—'],
        [t('said'), req.said || '—'],
      ],
    },
  ]

  if (req.kind === 'table') children.push({ type: 'callout', tone: 'warn', text: t('reqTable') })
  else if (req.needsKey && !armed) children.push({ type: 'callout', tone: 'warn', text: t('reqKeyOff') })
  else children.push({ type: 'callout', tone: 'good', text: t('reqKeyOn') })

  const items = [{ label: t('actApprove'), style: 'primary', action: { id: 'approve', args: { id: req.id, token: freezeToken(req.token) } } }]
  if (req.kind === 'table') items.push({ label: t('actCopyCmd'), action: { id: 'copyApprove', args: { id: req.id } } })
  items.push({ label: t('actReject'), action: { id: 'reject', args: { id: req.id } } })
  items.push({ label: t('actBack'), action: 'back', style: 'plain' })
  return { type: 'stack', title: t('reqTitle'), children: [...children, { type: 'actions', items: items.slice(0, 4) }] }
}

function levelWord(t, level) {
  const full = t(LV_KEYS[level] ?? 'lvR4')
  return full.split(' ').slice(1).join(' ')
}

function viewConfirm(t, data, f) {
  const ask = String(f.ask ?? '')
  let title = t('confirmYes')
  let body = ''
  let tone = 'warn'

  if (ask === 'toShadow') {
    title = t('askModeShadowTitle')
    body = t('askModeShadowBody')
    tone = 'bad'
  } else if (ask === 'toEnforce') {
    title = t('askModeEnforceTitle')
    body = t('askModeEnforceBody')
    tone = 'good'
  } else if (ask === 'zeroAll') {
    title = t('askZeroTitle')
    body = t('askZeroBody', { n: zeroPreview(data.rows ?? []) })
  } else if (ask === 'batchFree') {
    title = t('askBatchTitle', { n: f.n ?? 0 })
    body = t('askBatchBody')
  } else if (ask === 'saveBaseline') {
    title = t('askBaseTitle')
    body = t('askBaseBody')
  } else if (ask === 'openTier') {
    const n = Number(f.tier ?? 2)
    title = t('askTierTitle', { n })
    const what = n === 3 ? t('tierName3') : t('tierName', { n, scope: String(f.scope ?? '') })
    body = t('askTierBody', { what })
  } else if (ask === 'approveTable') {
    title = t('askTableTitle')
    body = t('askTableBody', { s: String(f.summary ?? '').slice(0, 80) })
  }

  const children = []
  if (ask === 'approveTable' && f.summary) {
    children.push({ type: 'keyValue', items: [[t('what'), String(f.summary)]] })
  }
  const act = actNote()
  if (act) children.push({ type: 'callout', tone: act.ok ? 'good' : 'bad', text: act.text })
  children.push({ type: 'callout', tone, text: body })
  children.push({
    type: 'actions',
    items: [
      { label: t('confirmYes'), action: 'confirmGo', style: 'primary' },
      { label: t('confirmNo'), action: 'back', style: 'plain' },
    ],
  })
  return { type: 'stack', title, children }
}

function viewTier(t, data) {
  const tier = data.tier ?? { tier: 0, minutesLeft: 0, memory: false, scope: '' }
  const on = Number(tier.tier) > 0
  const groups = groupRows(data.rows ?? []).filter((g) => g.name)
  const name = tier.tier === 3 ? t('tierName3') : tier.scope ? t('tierName', { n: tier.tier, scope: tier.scope }) : t('tierName0')
  const acts = []
  if (on) acts.push({ label: t('actRelease'), action: 'releaseTier', style: 'primary' })
  acts.push({ label: t('actTier3'), action: { id: 'openTier', args: { tier: 3, scope: '' } }, style: on ? 'plain' : 'primary' })
  acts.push({ label: t('actBack'), action: 'back', style: 'plain' })
  return {
    type: 'stack',
    title: t('actTier'),
    children: [
      {
        type: 'keyValue',
        items: [
          [t('tierLabel'), on ? name : t('tierName0')],
          [t('tierLeft'), on ? shortLeft(Number(tier.minutesLeft ?? 0) * 60_000, t) : '—'],
          [t('tierWhere'), on ? (tier.memory ? t('tierMem') : t('tierDisk')) : '—'],
        ],
      },
      { type: 'text', tone: 'muted', text: t('tierPageHint') },
      { type: 'actions', items: acts.slice(0, 4) },
      { type: 'text', text: t('tierScopeHint') },
      { type: 'text', tone: 'muted', text: t('sealedNote') },
      {
        type: 'list',
        items: groups.map((g) => ({
          title: g.name,
          subtitle: t('groupHint', { n: g.rows.length, cells: cellLine(g.rows[0].flags, t) }),
          action: { id: 'goTierScope', args: { scope: g.name } },
        })),
      },
    ],
  }
}

function viewTierScope(t, data, scope) {
  const rows = (data.rows ?? []).filter((r) => groupOf(r.path) === scope)
  const folders = new Map()
  for (const r of rows) {
    const raw = String(r.path).replace(/\/+$/, '')
    const cut = raw.lastIndexOf('/')
    const parent = cut > 0 ? raw.slice(0, cut) : ''
    if (parent && parent !== scope && parent.split('/').length === 2) folders.set(parent, true)
  }
  const children = [
    { type: 'text', text: t('tierScopeHint') },
    {
      type: 'actions',
      items: [
        { label: t('actTier2'), action: { id: 'openTier', args: { tier: 2, scope } }, style: 'primary' },
        { label: t('actBack'), action: 'back', style: 'plain' },
      ],
    },
  ]
  if (folders.size) {
    children.push({
      type: 'list',
      items: [...folders.keys()].slice(0, 50).map((p) => ({
        title: p.split('/').slice(-1)[0],
        subtitle: t('tierTier1'),
        action: { id: 'openTier', args: { tier: 1, scope: p } },
      })),
    })
  }
  return { type: 'stack', title: scope, children }
}

function viewKey(t, data, caps) {
  const k = data.keys ?? { ready: false, fp: '', wrongTries: 0, lockedFor: 0, createdAt: '' }
  const v = vaultState()
  const children = [
    {
      type: 'keyValue',
      items: [
        [t('fp'), k.ready ? k.fp : t('noKey')],
        [t('created'), k.ready ? String(k.createdAt).slice(0, 19) : '—'],
        [t('wrongTries'), String(k.wrongTries ?? 0)],
        [t('lockedFor'), Number(k.lockedFor ?? 0) > 0 ? shortLeft(Number(k.lockedFor) * 1000, t) : '—'],
        [t('vaultLabel'), v.armed ? t('vaultLine', { m: shortLeft(v.left, t), from: v.from }) : t('vaultOff')],
      ],
    },
    { type: 'text', tone: 'muted', text: t('keyPageHint') },
  ]

  const items = []
  if (v.armed) items.push({ label: t('actLock'), action: 'lockVault', style: 'primary' })
  if (data.mode === 'enforce') items.push({ label: t('actToShadow'), action: 'setShadow', style: 'plain' })
  else items.push({ label: t('actEnforce'), action: 'setEnforce', style: 'primary' })
  items.push({ label: t('actSaveBase'), action: 'saveBaseline', style: v.armed ? 'plain' : 'primary' })
  items.push({ label: t('actBack'), action: 'back', style: 'plain' })
  children.push({ type: 'actions', items: items.slice(0, 4) })
  const act = actNote()
  if (act) children.push({ type: 'callout', tone: act.ok ? 'good' : 'bad', text: act.text })
  children.push({ type: 'text', tone: 'muted', text: t('baselineScopeNote') })

  children.push({ type: 'text', tone: 'muted', text: t('cmdSetKey') })
  children.push({ type: 'text', text: `node ${ROOT}/keys.js init` })
  children.push({ type: 'text', tone: 'muted', text: t('cmdBaseline') })
  children.push({ type: 'text', text: `node ${ROOT}/baseline.js save` })
  children.push({ type: 'text', tone: 'muted', text: t('cmdEnforce') })
  children.push({ type: 'text', text: `node ${ROOT}/apply.js mode enforce` })
  return { type: 'stack', title: t('actKey'), children }
}

function viewMore(t, data) {
  const grants = data.grants ?? []
  const children = []
  if (grants.length) {
    children.push({ type: 'text', text: t('grantsTitle', { n: grants.length }) })
    children.push({
      type: 'list',
      items: grants.slice(0, 10).map((g) => ({
        title: g.path,
        subtitle: `${(g.actions || []).join('/')} · ${t('mins', { n: g.minutesLeft })}${g.memory ? ' · ' + t('tierMem') : ''}`,
        action: { id: 'revoke', args: { path: g.path } },
      })),
    })
  } else {
    children.push({ type: 'text', tone: 'muted', text: t('grantsNone') })
  }

  if ((data.usage ?? []).length) {
    children.push({ type: 'text', text: t('usageTitle') })
    children.push({ type: 'keyValue', items: data.usage.slice(0, 12).map((u) => [`${u.path} ${u.action}`, `${u.used}/${u.perDay}`]) })
  }

  const shadow = data.shadow ?? []
  children.push({ type: 'text', text: t('shadowTitle') })
  if (shadow.length) {
    children.push({
      type: 'list',
      items: shadow.slice(0, 8).map((s) => ({
        title: `${s.level} ${s.rel ?? s.path}`,
        subtitle: `${s.tool ?? ''} ${s.action ?? ''}`.trim(),
        tone: 'bad',
      })),
    })
  } else {
    children.push({ type: 'text', tone: 'muted', text: t('shadowNone') })
  }

  children.push({ type: 'actions', items: [{ label: t('actBack'), action: 'back', style: 'plain' }] })
  return { type: 'stack', title: t('actMore'), children }
}

// ───────── 胶囊文案 ─────────

function stripText(en) {
  const t = (k, v) => textOf(en, k, v)
  const tier = safeTier()
  const on = Number(tier.tier) > 0
  const v = vaultState()
  const n = safePending()
  const bits = [on ? t('tierShortOn', { n: tier.tier, m: shortLeft(Number(tier.minutesLeft ?? 0) * 60_000, t) }) : t('tierShortOff')]
  bits.push(modeNow() === 'enforce' ? t('enforce') : t('shadow'))
  if (n) bits.push(t('stripPending', { n }))
  if (v.armed) bits.push(t('stripVault', { m: shortLeft(v.left, t) }))
  return bits.join(' ')
}

/** 胶囊颜色：挡位开着或模式是「只看」，都用警示色提醒。 */
function stripTone() {
  return Number(safeTier().tier) > 0 || modeNow() === 'shadow' ? 'warn' : undefined
}

function pokeStrips() {
  for (const s of strips.values()) {
    try {
      s.emit({ text: stripText(s.en), tone: stripTone() })
    } catch {
      /* 推不出去就等下一 tick */
    }
  }
}

// ───────── 面板 ─────────

function buildView(scope, caps) {
  const en = String(caps?.locale ?? '').startsWith('en')
  const t = (k, v) => textOf(en, k, v)
  const data = readState()
  if (data?.error) {
    return { type: 'stack', title: t('title'), children: [{ type: 'callout', tone: 'bad', text: String(data.error).slice(0, 160) }] }
  }
  const f = focus.get(keyOf(scope)) ?? { view: 'home' }

  if (f.view === 'table') return viewTable(t, data, caps, String(f.q ?? ''))
  if (f.view === 'group') return viewGroup(t, data, String(f.group ?? ''))
  if (f.view === 'confirm') return viewConfirm(t, data, f)
  if (f.view === 'tier') return viewTier(t, data)
  if (f.view === 'tierScope') return viewTierScope(t, data, String(f.scope ?? ''))
  if (f.view === 'key') return viewKey(t, data, caps)
  if (f.view === 'more') return viewMore(t, data)
  if (f.view === 'req') return viewReq(t, data, String(f.id ?? '')) ?? viewHome(t, data, caps)
  if (f.view === 'row') return viewRow(t, data, Number(f.line)) ?? viewTable(t, data, caps, '')
  return viewHome(t, data, caps)
}

/** 推给界面的动态数字：挡位倒计时 / 待批 / 口令舱。 */
function snapshot(en) {
  const t = (k, v) => textOf(en, k, v)
  const tier = safeTier()
  const on = Number(tier.tier) > 0
  const v = vaultState()
  const n = safePending()
  const name = tier.tier === 3 ? t('tierName3') : tier.scope ? t('tierName', { n: tier.tier, scope: tier.scope }) : t('tierName0')
  const left = shortLeft(Number(tier.minutesLeft ?? 0) * 60_000, t)
  const stats = tableStats()
  const head = on ? t('tierNow', { t: `${name} · ${left}` }) : t('tierOff')
  // 表读不出来（解析 0 行）时不要显示「0/0 行能改」——那会读成「没东西能改」
  const work = stats.rows > 0 ? t('workSuffix', { w: workName(), open: stats.open, rows: stats.rows }) : ''
  return {
    tierLine: head + work,
    pendingShort: n ? t('pendingN', { n }) : t('pendingNone'),
    vaultShort: v.armed ? t('vaultLine', { m: shortLeft(v.left, t), from: v.from }) : t('vaultOff'),
  }
}

// ───────── 二次确认后真正要做的动作（一屏确认页只管问，动手都在这儿） ─────────

function msgOf(error, fallback = '没成') {
  return String(error?.message ?? fallback)
}

function doMode(target) {
  const need = keysNow().ready
  const pass = need ? vaultPass() : ''
  if (need && !pass) return { ok: false, msg: '切模式要口令：先在面板上面输一次' }
  try {
    setModeSafe(target, pass)
    pokeStrips()
    return { ok: true, msg: target === 'enforce' ? '锁死了：真拦（有授权才放）' : '切回只看：除管理员专属数据外只记账不拦' }
  } catch (error) {
    const why = msgOf(error, '没切成')
    if (why.includes('口令不对')) lockVault('bad-pass')
    return { ok: false, msg: why }
  }
}

function doOpenTier(tier, sc) {
  const need = tier >= 2
  const pass = need ? vaultPass() : ''
  if (need && !pass) return { ok: false, msg: '开 2/3 级要口令：先在面板上面输一次' }
  let req = null
  try {
    req = requestTier({ tier, scope: sc, minutes: 30, said: '面板操作' })
    approveRequest(req.id, pass)
    pokeStrips()
    const now = safeTier()
    const name = now.tier === 3 ? '3 级 · 整个工作区' : `${now.tier} 级 · ${now.scope}`
    return { ok: true, msg: `开好了：${name}` }
  } catch (error) {
    if (req?.id) {
      try {
        rejectRequest(req.id)
      } catch {
        /* 已经不在了就算了 */
      }
    }
    const why = msgOf(error, '没开成')
    if (why.includes('口令不对')) lockVault('bad-pass')
    return { ok: false, msg: why }
  }
}

function doZeroAll() {
  const pass = vaultPass()
  if (!pass) return { ok: false, msg: '要口令：先在面板上面输一次' }
  let table
  try {
    table = readTable()
  } catch {
    return { ok: false, msg: '读不到表，一格没改' }
  }
  let done = 0
  let fail = 0
  for (const row of table.rows) {
    const want = keepTopRead(row.path) ? ['√', '×', '×', '×'] : ['×', '×', '×', '×']
    for (let col = 0; col < 4; col++) {
      if (row.flags[col] === want[col]) continue
      try {
        const req = addRequest({
          kind: 'table',
          target: row.path,
          minutes: 60,
          said: '面板操作：全部收成只读，只留顶层文档',
          why: '面板一键全关',
          payload: { col, value: want[col] },
        })
        approveRequest(req.id, pass)
        done++
      } catch {
        fail++
      }
    }
  }
  pokeStrips()
  return { ok: true, msg: fail ? `改了 ${done} 格，${fail} 格没成` : `收好了：改了 ${done} 格` }
}

/** 冻结 token 只递短哈希（64 个十六进制字符）：整份 canonical 原文常超 App 1024 字节的动作参数上限，超了「准」会被忽略。 */
function freezeToken(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

/** 批准前核对冻结记号：requests.json 对 AI 是敞开的，展示后被换过就不批。 */
function frozenReq(id, token) {
  const raw = (() => {
    try {
      return loadRequests().find((r) => r.id === id)
    } catch {
      return null
    }
  })()
  if (!raw) return { err: '这张单子不在了（可能过期了）' }
  if (typeof token !== 'string' || !token || freezeToken(canonical(raw)) !== token) {
    return { err: '这张单子刚被改过，重新点开看一遍' }
  }
  return { raw }
}

function doApproveTable(id, token) {
  const hit = frozenReq(id, token)
  if (hit.err) return { ok: false, msg: hit.err }
  if (hit.raw.kind !== 'table') return { ok: false, msg: '这张单子不是改表的' }
  const pass = vaultPass()
  if (!pass) return { ok: false, msg: '改表要口令：先在面板上面输一次' }
  try {
    const out = approveRequest(id, pass)
    return { ok: true, msg: `批好了：${out.summary}` }
  } catch (error) {
    const why = msgOf(error, '没成')
    if (why.includes('口令不对')) lockVault('bad-pass')
    return { ok: false, msg: why }
  }
}

function doBatchFree(items) {
  const list = Array.isArray(items) ? items : []
  let ok = 0
  let miss = 0
  for (const item of list) {
    const hit = frozenReq(String(item?.id ?? ''), item?.token)
    // 只批确认时看过的那一批「限时授权」；被改过、换过、没了的都跳过
    if (hit.err || hit.raw.kind !== 'grant') {
      miss++
      continue
    }
    try {
      approveRequest(hit.raw.id, '')
      ok++
    } catch {
      miss++
    }
  }
  pokeStrips()
  return { ok: true, msg: ok ? `批了 ${ok} 条${miss ? `（${miss} 条变了/没成）` : ''}` : '没有能一起批的' }
}

function doSaveBase() {
  const pass = vaultPass()
  if (!pass) return { ok: false, msg: '记基线要口令：先在面板上面输一次' }
  try {
    const out = saveBaseline(pass)
    return { ok: true, msg: `基线记好了：${out.files} 个文件` }
  } catch (error) {
    const why = msgOf(error, '没记成')
    if (why.includes('口令不对')) lockVault('bad-pass')
    return { ok: false, msg: why }
  }
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.on('open-permissions', () => ({ open: 'panel:permissions' }))

    // 口令进面板的唯一通道：聊天输入框，格式 `/key 你的口令`。
    // 为什么非要前缀：输入框里随时可能有半句话，全都拿去试口令会白烧错次（连错 3 次锁 5 分钟）。
    // 结果一律写进 lastArm，由面板顶部显示 —— 这版 App 不显示 toast，靠弹窗等于没有反馈。
    ctx.dshGo.on('arm-key', (scope, event) => {
      const en = String(event?.locale ?? '').startsWith('en')
      const tt = (k, v) => textOf(en, k, v)
      const draft = String(scope?.draft ?? '')
      const cut = draft.match(/(?:^|\s)(?:\/?key|\u53e3\u4ee4)\s*[:：]?\s*(\S.*)$/i)
      // 把上次留下的占位符从尾部削掉（App 若把 insert 当追加，框里会叠着它）
      const pass = (cut ? cut[1] : '')
        .replace(/\s*[（(]\s*\u53e3\u4ee4\u5df2\u53d6\u8d70[^）)]*[）)]\s*$/, '')
        .replace(/\s*\(key taken[^)]*\)\s*$/i, '')
        .trim()

      if (!pass) {
        noteArm(false, tt('armNeedPrefix'))
        return { open: 'panel:permissions' }
      }
      if (!keysNow().ready) {
        noteArm(false, tt('armNoKeys'))
        return { open: 'panel:permissions' }
      }
      const locked = Number(keysNow().lockedFor ?? 0)
      if (locked > 0) {
        noteArm(false, tt('armLocked', { s: locked }))
        return { open: 'panel:permissions' }
      }
      if (pass.length < MIN_PASS) {
        noteArm(false, tt('armShort', { n: pass.length }))
        return { open: 'panel:permissions' }
      }

      try {
        unlock(pass)
      } catch (error) {
        const why = String(error?.message ?? '口令不对')
        try {
          audit({ op: 'panel-arm', ok: false, why: 'bad-pass', source: 'draft' })
        } catch {
          /* 记不上也算失败 */
        }
        noteArm(false, why)
        return { open: 'panel:permissions' }
      }

      armVault(pass, '输入框')
      try {
        audit({ op: 'panel-arm', ok: true, source: 'draft' })
      } catch {
        /* 同上 */
      }
      noteArm(true, tt('armOkDraft'))
      const out = { open: 'panel:permissions' }
      out.insert = tt('armPlaceholder')
      return out
    })

    ctx.dshGo.panel('permissions', {
      view: (scope, caps) => buildView(scope, caps),
      data: (scope, emit, caps) => {
        const en = String(caps?.locale ?? '').startsWith('en')
        let sent = false
        const push = () => {
          try {
            emit(sent ? snapshot(en) : { ...snapshot(en), q: '', pass: '' })
          } catch {
            /* 推到界面失败：下个 tick 再来 */
          }
          sent = true
        }
        push()
        const timer = setInterval(push, 15_000)
        return () => clearInterval(timer)
      },
      actions: {
        goTable: (scope) => go(scope, { view: 'table' }),
        goGroup: (scope, event) => go(scope, { view: 'group', group: String(event?.value?.group ?? '') }),
        goTier: (scope) => go(scope, { view: 'tier' }),
        goTierScope: (scope, event) => go(scope, { view: 'tierScope', scope: String(event?.value?.scope ?? '') }),
        goKey: (scope) => go(scope, { view: 'key' }),
        goMore: (scope) => go(scope, { view: 'more' }),
        open: (scope, event) => {
          const line = Number(event?.value?.line)
          if (!Number.isInteger(line)) return { toast: '没找到这一行' }
          return go(scope, { view: 'row', line })
        },
        openReq: (scope, event) => {
          const id = String(event?.value?.id ?? '')
          if (!id) return { toast: '没找到这张单子' }
          return go(scope, { view: 'req', id })
        },
        pickOn: () => {
          const picks = (globalThis.__scPicks ??= { on: false, ids: new Map() })
          picks.on = true
          picks.ids = new Map()
          return { toast: '多点要批的单子，选好后点批准所选', refresh: true }
        },
        pick: (scope, event) => {
          const picks = (globalThis.__scPicks ??= { on: false, ids: new Map() })
          const id = String(event?.value?.id ?? '')
          if (!id) return { toast: '没找到这张单子', refresh: true }
          if (picks.ids.has(id)) picks.ids.delete(id)
          else picks.ids.set(id, String(event?.value?.token ?? ''))
          return { refresh: true }
        },
        pickNone: () => {
          const picks = (globalThis.__scPicks ??= { on: false, ids: new Map() })
          picks.ids = new Map()
          return { refresh: true }
        },
        pickOff: () => {
          const picks = (globalThis.__scPicks ??= { on: false, ids: new Map() })
          picks.on = false
          picks.ids = new Map()
          return { refresh: true }
        },
        approvePicks: () => {
          const picks = (globalThis.__scPicks ??= { on: false, ids: new Map() })
          const list = (() => {
            try {
              return describeRequests()
            } catch {
              return []
            }
          })()
          const chosen = list.filter((p) => picks.ids.has(p.id))
          if (!chosen.length) return { toast: '还没选单子', refresh: true }
          const need = chosen.some((p) => p.needsKey || ['table', 'code', 'limits'].includes(p.kind))
          const pass = vaultPass()
          if (need && !pass) return { toast: '有要口令的单：先取口令', refresh: true }
          let ok = 0
          let miss = 0
          for (const p of chosen) {
            const hit = frozenReq(p.id, picks.ids.get(p.id))
            if (hit.err) {
              miss++
              continue
            }
            try {
              approveRequest(p.id, pass)
              ok++
            } catch {
              miss++
            }
          }
          picks.on = false
          picks.ids = new Map()
          return { toast: `批了 ${ok} 条${miss ? `（${miss} 条没成）` : ''}`.slice(0, 40), refresh: true }
        },
        rejectPicks: () => {
          const picks = (globalThis.__scPicks ??= { on: false, ids: new Map() })
          const list = (() => {
            try {
              return describeRequests()
            } catch {
              return []
            }
          })()
          const chosen = list.filter((p) => picks.ids.has(p.id))
          if (!chosen.length) return { toast: '还没选单子', refresh: true }
          let ok = 0
          let miss = 0
          for (const p of chosen) {
            try {
              rejectRequest(p.id)
              ok++
            } catch {
              miss++
            }
          }
          picks.on = false
          picks.ids = new Map()
          return { toast: `驳了 ${ok} 条${miss ? `（${miss} 条没成）` : ''}`.slice(0, 40), refresh: true }
        },
        back: (scope) => {
          const key = keyOf(scope)
          const stack = history.get(key) ?? []
          const prev = stack.pop()
          history.set(key, stack)
          if (prev) focus.set(key, prev)
          else focus.delete(key)
          return { refresh: true }
        },
        reload: () => ({ refresh: true }),

        // ── 口令舱 ──
        lockVault: () => ({ toast: lockVault('manual') ? '舱锁上了' : '舱本来就锁着', refresh: true }),
        // ── 挡位 ──
        releaseTier: () => {
          const was = Number(safeTier().tier) > 0
          try {
            const out = releaseTierNow()
            pokeStrips()
            return { toast: was ? `已收：落回 0 级（撤了 ${out.removed} 条）`.slice(0, 40) : '现在就是 0 级，没东西可收', refresh: true }
          } catch (error) {
            return { toast: String(error?.message ?? '没收到').slice(0, 40), refresh: true }
          }
        },
        openTier: (scope, event) => {
          const tier = Number(event?.value?.tier)
          const sc = String(event?.value?.scope ?? '')
          // 1 级是窄范围，点准即开；2/3 级先翻确认页
          if (tier >= 2) return go(scope, { view: 'confirm', ask: 'openTier', tier, scope: sc })
          const out = doOpenTier(tier, sc)
          return { toast: out.msg.slice(0, 40), refresh: true }
        },

        // ── 申请单 ──
        approve: (scope, event) => {
          const id = String(event?.value?.id ?? '')
          const token = String(event?.value?.token ?? '')
          const hit = frozenReq(id, token)
          if (hit.err) return { toast: hit.err, refresh: true }
          const req = (() => {
            try {
              return describeRequests().find((p) => p.id === id)
            } catch {
              return null
            }
          })()
          if (!req) return { toast: '这张单子不在了（可能过期了）', refresh: true }
          if (req.kind === 'table') {
            return go(scope, { view: 'confirm', ask: 'approveTable', id: req.id, summary: req.summary, token })
          }
          const need = Boolean(req.needsKey)
          const pass = need ? vaultPass() : ''
          if (need && !pass) return { toast: '口令舱锁着：先在面板上面输一次口令', refresh: true }
          try {
            const out = approveRequest(id, pass)
            backHome(scope)
            pokeStrips()
            return { toast: `批好了：${out.summary}`.slice(0, 40), refresh: true }
          } catch (error) {
            const why = String(error?.message ?? '没成')
            if (why.includes('口令不对')) lockVault('bad-pass')
            return { toast: why.slice(0, 40), refresh: true }
          }
        },
        reject: (scope, event) => {
          try {
            const out = rejectRequest(String(event?.value?.id ?? ''))
            backHome(scope)
            pokeStrips()
            return { toast: `驳了：${out.summary}`.slice(0, 40), refresh: true }
          } catch (error) {
            return { toast: String(error?.message ?? '没成').slice(0, 40), refresh: true }
          }
        },
        copyApprove: (scope, event) => ({ copy: approveCmd(String(event?.value?.id ?? '')), toast: '命令已复制 · 粘到终端跑' }),
        batchFree: (scope) => {
          const items = (() => {
            try {
              return describeRequests()
                .filter((p) => !p.needsKey && p.kind === 'grant')
                .map((p) => ({ id: p.id, token: freezeToken(p.token) }))
            } catch {
              return []
            }
          })()
          if (!items.length) return { toast: '没有能一起批的', refresh: true }
          return go(scope, { view: 'confirm', ask: 'batchFree', n: items.length, items })
        },

        // ── 一键全关：除顶层文档的「读」，其余全 ×××× ──
        // 先翻确认页；确认后每格都走 addRequest → approveRequest，audit 里会有一串 approved。
        zeroAll: (scope) => go(scope, { view: 'confirm', ask: 'zeroAll' }),

        // ── 权限表一格：点一下 = 提一张单 + 当场批 ──
        // 走核心的申请单链路（addRequest → approveRequest），跟终端里 `apply.js table` 同一条路：
        // 要口令的格子从口令舱取，改完 audit.log 里有 approved。面板自己不经手写盘。
        cell: (scope, event) => {
          const line = Number(event?.value?.line)
          const col = Number(event?.value?.col)
          const row = (() => {
            try {
              return readTable().rows.find((r) => r.line === line)
            } catch {
              return null
            }
          })()
          if (!row || !Number.isInteger(col)) return { toast: '没找到这一格', refresh: true }
          const flag = row.flags[col]
          if (flag !== '√' && flag !== '×') return { toast: '这一格认不出来', refresh: true }
          const next = flag === '√' ? '×' : '√'
          let req = null
          // 不管这一行几级，一律要口令舱开着；核心 approveRequest 还会当场重算层级再验一次。
          const pass = vaultPass()
          if (!pass) return { toast: '改表要口令：先在面板上面输一次', refresh: true }
          try {
            req = addRequest({
              kind: 'table',
              target: row.path,
              minutes: 60,
              said: '面板操作',
              why: '面板改一格',
              payload: { col, value: next },
            })
            approveRequest(req.id, pass)
            return { toast: `改了：${row.path} 的 ${CELL_ZH[col]} ${flag}→${next}`.slice(0, 40), refresh: true }
          } catch (error) {
            // 单子提了但没批成：把它驳掉，别在「待批」里留孤儿
            if (req?.id) {
              try {
                rejectRequest(req.id)
              } catch {
                /* 已经不在了就算了 */
              }
            }
            const why = String(error?.message ?? '没成')
            if (why.includes('口令不对')) lockVault('bad-pass')
            return { toast: `没改成：${why}`.slice(0, 40), refresh: true }
          }
        },

        // ── 基线 / 模式 / 授权 ──
        saveBaseline: (scope) => go(scope, { view: 'confirm', ask: 'saveBaseline' }),
        setShadow: (scope) => go(scope, { view: 'confirm', ask: 'toShadow' }),
        setEnforce: (scope) => go(scope, { view: 'confirm', ask: 'toEnforce' }),

        // ── 确认页上的「确认执行」：按当前确认页的 ask 动手 ──
        confirmGo: (scope) => {
          const key = keyOf(scope)
          const f = focus.get(key) ?? {}
          if (f.view !== 'confirm') {
            noteAct(false, '确认页已经过期了')
            return { toast: '确认页已经过期了', refresh: true }
          }
          let out = { ok: false, msg: '认不出这个确认页' }
          if (f.ask === 'toEnforce' || f.ask === 'toShadow') {
            out = doMode(f.ask === 'toEnforce' ? 'enforce' : 'shadow')
          } else if (f.ask === 'openTier') {
            out = doOpenTier(Number(f.tier ?? 2), String(f.scope ?? ''))
          } else if (f.ask === 'zeroAll') {
            out = doZeroAll()
          } else if (f.ask === 'approveTable') {
            out = doApproveTable(String(f.id ?? ''), String(f.token ?? ''))
          } else if (f.ask === 'batchFree') {
            out = doBatchFree(f.items)
          } else if (f.ask === 'saveBaseline') {
            out = doSaveBase()
          }
          noteAct(out.ok, out.msg)
          if (!out.ok) return { toast: String(out.msg ?? '').slice(0, 60), refresh: true }
          if (f.ask === 'approveTable') backHome(scope)
          else leave(scope)
          return { toast: String(out.msg ?? '').slice(0, 60), refresh: true }
        },
        revoke: (scope, event) => {
          try {
            revokeFor(String(event?.value?.path ?? ''))
            return { toast: '已撤销这条授权', refresh: true }
          } catch {
            return { toast: '撤销失败', refresh: true }
          }
        },
      },
    })
  })
}

/** 前进：记一步历史，返回就是原路退。 */
function go(scope, next) {
  const key = keyOf(scope)
  const cur = focus.get(key)
  if (cur) {
    const stack = history.get(key) ?? []
    stack.push(cur)
    history.set(key, stack.slice(-8))
  }
  focus.set(key, next)
  return { refresh: true }
}

function backHome(scope) {
  focus.delete(keyOf(scope))
  history.delete(keyOf(scope))
}

/** 确认页办完就退回上一屏（跟「返回」同一条路，但不再压确认页进历史）。 */
function leave(scope) {
  const key = keyOf(scope)
  const stack = history.get(key) ?? []
  const prev = stack.pop()
  history.set(key, stack)
  if (prev) focus.set(key, prev)
  else focus.delete(key)
}
