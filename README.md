# dsh-ai-permission-gate

[English](README.en.md) | 简体中文

[![npm 版本](https://img.shields.io/npm/v/dsh-ai-permission-gate)](https://www.npmjs.com/package/dsh-ai-permission-gate)
[![CI](https://github.com/hhhppzz/dsh-ai-permission-gate/actions/workflows/ci.yml/badge.svg)](https://github.com/hhhppzz/dsh-ai-permission-gate/actions/workflows/ci.yml)
[![许可证](https://img.shields.io/npm/l/dsh-ai-permission-gate)](LICENSE)

给 dsh-go 的 AI 工具调用加一道权限门禁：**AI 只提单，人点准，插件自己落地。**

![宣传图](assets/social-preview.png)

## 先装门，再让 AI 跑

> 这一整套东西，人工代码含量：0%。
>
> 权限表、插件、面板、文档、安装说明、上架材料与图片，全由 AI 生成；人只做三件事：提需求、点“准”、验收。不会写代码，也能把 AI 管住。
>
> 敢把活全交出去，不是心大，是先把门装好了。每条路径的读、写、建、删，权限表先定；AI 想碰表外的东西，就得写申请单：动哪里、做什么、为什么。人点头，插件核对口令、把改动落下去，再记一笔审计。
>
> 它不替你防黑客，也不是操作系统沙箱，只是一条朴素的规矩：**动文件之前，先问一声。**
>
> AI 可以跑得快，但要让它知道边界在哪；人可以不懂代码，但要握着钥匙。
>
> 工具层门禁，MIT 开源。先把门装好，再让 AI 跑。
>
> *注：不只代码，连上架材料、这段故事和宣传图、架构图，也是 AI 生成的；人负责提需求、点头、握好钥匙。*

## 定位

- **系统控制插件是工具**：锁住工作区里没必要对 AI 敞开的文件，把 AI 框在权限表内；AI 想要权限可以写申请单。
- **总纲是每回合执行要求**：干活前先读的工作要求（不随本插件分发，属于使用者自己的工作流文档）。
- **总管理是大脑**：组织结构、权限表、自动化流程、新文件/新目录自动分级、备份管理都由它统筹（同样是使用者的规则文档层）。
- **系统控制文档是注释与改进记录**：说明工具怎么用、边界在哪、为什么这样设计。
- **全程自动化，人只验收**：申请 → 面板点准 → 插件落地；分级、适配、台账与备份自动跑，人只在关键节点核对。

本仓库 v0.1.2 只发布可复用的两层：**权限门禁插件**与**可选面板**。总纲/总管理那套文档体系是一种落地范式，文档里给出通用写法，不替你写个人规则。

> **平常只用读总纲**（每回合执行要求）；总管理与系统控制文档按需申请读，不是每回合全读。

## 适合谁

- 用 dsh-go 让 AI 改工作区文件，想先看申请再放行的人。
- 想先跑影子模式，看清 AI 会碰哪些文件，再切真拦的人。
- 不想写代码，但想学会给 AI 立规矩的人。

它不面向：把它当操作系统沙箱、用来防恶意本地用户或做跨账号隔离的人。v0.1.2 覆盖 dsh-go 的受控工具调用；工作区外的写入以审计留痕为主。

## 冷启动

第一次拿到仓库，按读者分流：[冷启动总入口](docs/冷启动.md)。

- **给人** → [冷启动-人.md](docs/冷启动-人.md)：大白话 6 步，照着做就行。
- **给 AI** → [冷启动-AI.md](docs/冷启动-AI.md)：严格流程——只读盘点 → 归纳原文 → 一次问全用户 → 预检 → 隔离安装 → 人设口令/基线 → 影子观察 → 用户确认后才切真拦；含故障处理与回执模板。
- 日常运行只读总纲这一份执行要求；总管理、系统控制文档和其他文件按权限按需读。

## 机制

![架构图](assets/architecture.png)

```
工具调用 → 目标路径 → 层级 R1–R4 → 权限表四开关 → 挡位 / 限时授权 / 一次授权
                                                    ↓
                                      放行 / 拒绝（或影子模式只记账）

AI 写申请单 → 人在面板点「准」（改锁要口令）→ 插件执行并留审计
```

- **层级 R1–R4**：只看路径结构；顶层 R1、区管理 R2、文件夹 R3、文件 R4，新目录自动归位。
- **四开关**：读 / 写 / 建 / 删 各自独立，权限表逐行给。
- **性质**：`工作` / `玩闹`，只影响提示语气，不影响判定。
- **挡位 0–3**：暂时放宽范围，到期自动落回。
- **限时授权 / 按次授权**：给具体路径的临时放行。
- **Ed25519 签名令牌**：改锁类操作凭口令签发，一次性使用。
- **影子模式**：默认只记 `shadow.log` 不拦，确认误伤可接受再切真拦。
- **审计与基线**：审计全量追加；基线盯插件代码，改了会亮警。
- **自动分级与适配**：新增目录/文件按层级规则进表，兜底行兜住没登记的路径。

## 安装

要求：Node.js ≥ 22，dsh 兼容范围见 `package.json` 的 `engines.dsh`。安装包名是 `dsh-ai-permission-gate`。

本仓库根目录就是一个 **dsh 组合包**，核心与面板一起装，不用再分开复制：

### 从 npm 安装

安装 npm 上的当前版本：

```bash
dsh plugin --profile web add dsh-ai-permission-gate
```

固定到指定版本：

```bash
dsh plugin --profile web add dsh-ai-permission-gate@0.1.2
```

### 从 GitHub Release 安装

下载 Release 里的 `dsh-ai-permission-gate-0.1.2.tgz`，在真终端执行：

```bash
dsh plugin --profile web add ./dsh-ai-permission-gate-0.1.2.tgz
```

Android 本机引擎还可以在 App 的「设置 → 插件 → 已安装 → 从本地导入」里选择这个 `.tgz`。

### 从源码安装

```bash
git clone https://github.com/hhhppzz/dsh-ai-permission-gate.git
cd dsh-ai-permission-gate
npm pack
dsh plugin --profile web add ./dsh-ai-permission-gate-0.1.2.tgz
```

### 初始化（推荐）

安装后，在真终端运行一次设置向导：

```bash
CORE=~/.dsh/profiles/web/node_modules/dsh-ai-permission-gate/packages/system-control
node "$CORE/lib/setup.js"
```

向导会询问工作区；权限表缺失时生成一份“顶层普通项只读、隐藏项和兜底全关”的初始表；配置已存在会保留自定义字段，权限表已存在不会覆盖。最后同一终端会用 `keys.js` 询问口令并记下基线。

完成后重启或重载 dsh-go，面板出现「系统控制」。默认 `shadow`；跑一段确认记录合理后切真拦：

```bash
node "$CORE/lib/apply.js" mode enforce
```

手动配置方式见 [docs/安装.md](docs/安装.md)。

> 如果曾装过旧版本插件（同用面板 id `permissions`），二者只装一份。本仓库版本不会动旧插件目录，但同一时间不要同时启用两个面板。

详细步骤见 [docs/安装.md](docs/安装.md)。

## 上手

- 权限表用六列 Markdown 表：`路径 | 性质 | 读 | 写 | 建 | 删`，勾用 `√`，叉用 `×`。
- 没登记的路径走兜底行；兜底默认全关。
- 权限表只给工作区用，工作区外路径不归本插件判定（写操作会留审计痕）。
- AI 申请权限走 `grantFor` / `addRequest`；面板上点准；改锁、改表、改代码要口令。

## 配置

`config.example.json` 列了全部字段：`workspace`、`policyFile`、`policyTableHeading`、`dataDir`、`pluginsDir`、`extraCodeDirs`、`sealedPaths`、`timezone`、`baselineWatchDirs`、`backupFile`。每项含义与环境变量覆盖见 [docs/配置.md](docs/配置.md)。

## 安全边界（先读这个）

这是**工具层守卫**，不是 OS 沙箱。bash 靠正则与分词判断，会漏判也会误报；工作区外写入不拦但留痕；威胁模型是防 AI 误动手，不是防恶意本地用户。详见 [docs/安全边界.md](docs/安全边界.md)。

## 目录结构

```
dsh-ai-permission-gate/
├── README.md / README.en.md
├── LICENSE
├── CHANGELOG.md
├── config.example.json
├── cordis.patch.yml            根组合包入口
├── packages/
│   ├── system-control/         核心插件
│   │   ├── lib/
│   │   └── test/
│   └── system-control-panel/   面板插件（可选）
│       └── lib/
├── docs/
│   ├── 冷启动.md
│   ├── 冷启动-人.md
│   ├── 冷启动-AI.md
│   ├── 安装.md
│   ├── 配置.md
│   ├── 权限表.md
│   ├── 安全边界.md
│   └── 设计思路.md
├── examples/权限表.example.md
├── tools/make-assets.py
└── assets/
```

## 开发测试

```bash
npm test
```

测试全部在临时目录里跑（fixture 工作区 + 临时数据目录），不依赖本机真实工作区或钥匙库。

## License

MIT © hhhppzz
