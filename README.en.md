# dsh-system-control

A permission gate for dsh-go AI tool calls: **the AI files a request, you approve it, the plugin applies it.**

![Architecture](assets/architecture.en.png)

## Put the gate up first. Then let the AI run.

> Every line of this project's code was written by AI. Human code contribution: 0%.
>
> Permission table, plugin, panel, docs, install and release material: all written by AI. The human does three things — asks, taps Approve, accepts the result. You don't need to write code to keep an AI under control.
>
> Handing over the work takes nerve. So I built the gate first. For every path, the permission table decides read, write, create and delete. If the AI wants something outside the table, it stops and files a request: which file, what change, and why. A human approves; the plugin checks the key, applies the change, and writes an audit entry.
>
> It will not stop an attacker, and it is not an OS sandbox. It is one plain rule: **ask before you touch a file.**
>
> An AI can move fast, but it needs to know where the walls are. A human can skip the code, but keeps the key.
>
> A tool-layer gate, MIT licensed. Put the gate up first. Then let the AI run.
>
> *Note: not just the code — the release material and this story were written by AI too. The human asks, nods, and keeps the key.*

## What it is

- **The system-control plugin is a tool**: it locks files the AI does not need and keeps the AI inside a permission table. The AI can request access.
- **The charter is the per-turn execution requirement**: what to read before working. It is part of your own workflow, not bundled here.
- **The master policy is the brain**: structure, permission table, automation, auto-classification for new files, and backup management.
- **The system-control docs are comments and change records**: how the tool works, where the boundaries are, and why it is built this way.
- **Automation first, humans only accept**: requests, approval, apply, level derivation, audit and baseline are automated; you verify at checkpoints.

v0.1.0 ships the reusable gate plugin and the optional panel. The charter/policy document layer is a pattern described in the docs; you write your own rules.

## Who it is for

- dsh-go users who let AI edit workspace files and want to approve requests first.
- People who want to start in shadow mode, see what the AI touches, and then switch to enforce.
- People who don't write code but want to set rules for their AI.

Not for: OS-level sandboxing, stopping a hostile local user, or cross-account isolation. v0.1.0 covers guarded dsh-go tool calls; writes outside the workspace are audited, not blocked.

## Cold start

First time here? Start at `docs/冷启动.md` (Chinese), then pick by reader:

- **Humans** → `docs/冷启动-人.md`: six plain-language steps.
- **AI** → `docs/冷启动-AI.md`: strict flow — read-only inventory → summarize the repo → ask all user decisions at once → preflight → isolated install → human sets passphrase/baseline → shadow observation → enforce only after user confirmation. Includes failure handling and a handoff template.
- Daily operation: only the charter is read each turn; master policy and system-control docs are read on demand under permissions.

## How it works

- **Levels R1–R4** by path shape: top level, section index, folder, file.
- **Four switches**: read / write / create / delete, per rule row.
- **Tiers 0–3**: temporary widening that expires by itself.
- **Time grants / per-use grants** for specific paths.
- **Signed tokens** (Ed25519, private key encrypted with scrypt + AES-256-GCM): key changes need a passphrase.
- **Shadow mode**: records would-block entries without blocking; switch to enforce when ready.
- **Audit log + signed code baseline**.
- **Auto classification and adaptation**: new folders and files derive their level from structure; the fallback row closes unlisted paths.

## Install

Requires Node.js ≥ 22. Copy the two packages to `~/.dsh/dsh-go/plugins/` as sibling directories named `system-control` and `system-control-panel`. Copy `config.example.json` to `~/.dsh/system-control/config.json`, create your `权限表.md` in the workspace (see `docs/权限表.md`), then in a real terminal:

```bash
node ~/.dsh/dsh-go/plugins/system-control/lib/keys.js init
node ~/.dsh/dsh-go/plugins/system-control/lib/baseline.js save
```

Default mode is `shadow`. After reviewing `shadow.log`, switch to enforce:

```bash
node ~/.dsh/dsh-go/plugins/system-control/lib/apply.js mode enforce
```

See `docs/安装.md` (Chinese) for the full walkthrough and `docs/配置.md` for every config key.

## Boundary

This is a **tool-layer guard, not an OS sandbox**. Bash is parsed with regex and tokenization; it can miss or over-block. Writes outside the workspace are not blocked (they are audited). It is designed against accidental AI actions, not a hostile local user. Read `docs/安全边界.md` (Chinese) before relying on it.

## Development

```bash
npm test
```

Tests run in a temp directory with fixture workspace and temporary data.

## License

MIT © hhhppzz
