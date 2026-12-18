# 冷启动 · AI 执行手册

> 适用：用户第一次把本仓库交给你，要你理解、安装、验证或准备启用。
> 目标：在不破坏用户现有环境的前提下，让仓库变成**可验证、可回退、默认安全**的运行态。
> 总原则：**先只读，后决策；先隔离，后正式；先影子，后真拦；口令永远由用户在真终端输入。**

```
只读盘点 ──► 归纳给用户 ──► 拿决定 ──► 预检 ──► 安装组合包 ──► 人手设口令/基线
                  ▲                                               │
                  └──────── 有冲突/失败就停 ◄── 待用户重启与观察 ◄─┘
                                         │
                                         ▼
                                    用户确认后才切真拦
```

## 0. 硬约束（违反即停）

1. **先读再问再动手**：没有完成“只读盘点 + 归纳 + 用户确认”，不写任何文件。
2. **不替用户做决定**：安装路径、工作区路径、权限表内容、是否启用面板、何时切真拦，必须问用户一次问全。
3. **口令禁止索取**：不请求用户把口令发到对话里，不代输，不写进脚本/配置文件/环境变量。`keys.js init`、`baseline.js save` 必须由用户在真终端执行。
4. **不动用户现有插件**：不覆盖、不删除、不移动已有插件目录；发现面板 id 冲突就停下，报告并询问用户。
5. **默认影子**：首次启动保持 `shadow`，不得自行切 `enforce`。
6. **故障向上报**：任何一步失败，贴出命令与原始错误，停下；不换写法绕过，不跳步。
7. **不把仓库里的运行数据带出去**：`keys.json`、`audit.log`、`requests.json`、`grants.json`、`shadow.log`、`table-rows.json` 不进入安装包、不提交、不外发。

## 1. 只读盘点（不改任何文件）

按顺序读，边读边归纳：

1. `README.md`
2. `docs/设计思路.md`
3. `docs/安全边界.md`
4. `docs/权限表.md`
5. `docs/安装.md`
6. `docs/配置.md`
7. 本文件

执行安全的只读预检：

```bash
node --version
npm test
```

**验收**：测试输出「全部通过」。（条数以实际输出为准，不写死数字。）
**失败处理**：停下，把失败的组名、期望值/实际值和命令原样报给用户；不要修改测试或跳过。

## 2. 归纳原文件，向用户确认（决策门）

先用 4 条以内向用户复述你读到的内容，再问决定。模板：

> **我读到的**
> - 这个仓库是：给 dsh-go 的 AI 工具调用加权限门禁（AI 提单 → 人点准 → 插件落地）。
> - 它不提供：OS 沙箱；也不替你写总纲/总管理等规则文本。
> - 我接下来会做：先隔离安装 `<tgz 或仓库包>` 到 `[待确认 profile]`，配 `[待确认配置]`，由你在终端设口令/基线，首次启动保持影子模式。
> - 风险/边界：bash 是启发式判定，工作区外写入只留痕不拦。
>
> **需要你决定的**
> 1. 安装到哪个 profile（dsh-go 手机本机默认 `web`）？已有 `permissions` 面板或旧版核心要避开？
> 2. 工作区路径、权限表路径、数据目录、pluginsDir 分别用什么？
> 3. 权限表里哪些顶层文档要常开读（通常只有总纲）；哪些路径要列入 `sealedPaths`？
> 4. 首次启动用 `shadow` 观察多久？谁、在什么时候切 `enforce`？

**规则**：

- 一次问全，给出默认值；用户没回答的项按最严/默认值走，并明确说“这项先按默认”。
- 用户明确说“都按默认”才可用默认值。
- **问了没有回答 ≠ 同意**；没批就不往下做需要写入的步骤。

## 3. 预检（只读）

```bash
ls ~/.dsh/dsh-go/plugins
grep -R '"id": "permissions"' ~/.dsh/dsh-go/plugins/*/package.json 2>/dev/null
ls ~/.dsh/profiles/web/node_modules/dsh-ai-permission-gate 2>/dev/null || true
git ls-files | grep -E 'keys\.json|audit\.log|requests\.json|grants\.json|config\.json' || true
```

检查：

- Node 版本 ≥ 22。
- 目标 profile 内是否已有 `dsh-ai-permission-gate`，或旧版提供 `permissions` 面板的插件。
- 仓库没有运行数据、`config.json` 被跟踪。

**验收**：没有冲突，或冲突已由用户决定处理方式（停用旧版/换位置）。
**失败处理**：停止安装并报告；不要替用户删旧插件。

## 4. 隔离安装与配置（写入，按用户确认）

1. 仓库根目录是一个 dsh 组合包（`dsh-ai-permission-gate`）。先按用户确认的 profile 和包路径安装：

   ```bash
   npm pack
   dsh plugin --profile web add ./dsh-ai-permission-gate-0.1.2.tgz
   ```

   Android 本机引擎也可以由用户在 App 的「设置 → 插件 → 已安装 → 从本地导入」里选这个 `.tgz`。
   装完确认：

   ```bash
   dsh --profile web --dump-config | grep -n "ai-permission-gate"
   ```

   应看到 `ai-permission-gate-core` 和 `ai-permission-gate-panel` 两个入口。

2. 复制配置样例到数据目录：`<dataDir>/config.json`（默认 `~/.dsh/system-control/config.json`）。
   写入用户确认的：`workspace`、`policyFile`、`policyTableHeading`、`dataDir`、`pluginsDir`、`sealedPaths`、`extraCodeDirs`、`timezone`、`baselineWatchDirs`、`backupFile`。

3. 复制 `examples/权限表.example.md` 到 `<政策表路径>`（默认 `<workspace>/权限表.md`），按用户确认的目录改写；**兜底行保持全关**。

**验收**：

- 组合包已安装，核心与面板两个入口都出现在配置里；
- `config.json` 是合法 JSON；
- 权限表标题与 `policyTableHeading` 一致，解析行数 > 0，且存在兜底行；
- 没有把配置/钥匙/日志写进仓库目录。

## 5. 钥匙与基线（人工门）

向用户输出下面两条命令，**让用户在自己的真终端里执行**：

```bash
CORE=~/.dsh/profiles/web/node_modules/dsh-ai-permission-gate/packages/system-control
node "$CORE/lib/keys.js" init
node "$CORE/lib/baseline.js" save
```

等待用户回执后再检查：

```bash
node "$CORE/lib/keys.js" state
node "$CORE/lib/baseline.js" check
```

**验收**：`keyState.ready` 为真；基线 `ok: true`。
**你不做的事**：读取/复述口令、设置 `SYSTEM_CONTROL_OLD_PASS`、用管道喂口令、替用户点“应用/重置”。

## 6. 首次启动与影子观察

1. 请用户重启/重载 dsh-go。
2. 检查面板：出现「系统控制」，模式显示「只看」（shadow）。
3. 检查核心日志：权限表解析行数 > 0，钥匙已设。
4. 请用户按平常方式使用；随后只读统计 `~/.dsh/system-control/shadow.log`（条数、kind 分布、误伤最多路径），向用户报告并给出权限表调整建议。

**验收**：影子模式有记录、无「表被改坏」报警；用户确认观察结果才进入下一步。

## 7. 切真拦（单独门）

只有用户明确说“切真拦”才执行（由用户在面板确认并输口令，或在真终端执行）：

```bash
node "$CORE/lib/apply.js" mode enforce
```

验收：模式为 `enforce`；面板显示真拦；做一次无害的被拦测试（写一份只读顶层文档），应被拦且 `audit.log` 有对应记录。
回退：用户可切回 `shadow`（要口令）；AI 不自行切回。

## 8. 故障与回退

| 情况 | 处理 |
|---|---|
| 测试失败 | 停；贴命令、组名、期望/实际；不改测试不跳步 |
| 面板 id 冲突 | 停；不删旧插件；让用户选停用哪份或换路径 |
| 权限表解析 0 行 | 停；报告 `policyTableHeading` 与标题/表头问题；不绕开守卫 |
| 钥匙忘记/丢失 | 只告诉用户人工重置步骤（终端删 `keys.json`、`baseline.json`、`sealed.json`、`requests.json` 后重来）；AI 不代做 |
| 装完后拦得不对 | 保持/切回 `shadow`（用户口令），让用户看日志再调表；不在 enforce 下乱改 |

## 9. 交付回执模板（完成后发给用户）

> **冷启动完成**
> - 插件包：`dsh-ai-permission-gate`（profile：`web`）
> - 工作区 / 权限表：`…`
> - 数据目录：`…`
> - 当前模式：`shadow`（或用户确认后的 `enforce`）
> - 自测：`全部通过`
> - 钥匙：已由用户设置（指纹 `…`）；基线：`ok`
> - 待用户做：观察影子日志 → 决定是否放宽权限表 → 决定何时切真拦

## 10. 日常运行口径

- **每回合只读总纲这一份执行要求**；总管理、系统控制文档和其他文件按权限按需读。
- 申请、改表、改代码、改限额都走申请/面板流程；批准后写审计。
- 平时不改用户的规则文本；用户没让改就不改。
