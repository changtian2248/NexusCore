# NexusCore

[简体中文](README.md) · **English**

NexusCore puts several AI coding executors (Claude Code, Codex, cc-haha, DSH,
MiniMax Code, Hermes, Antigravity) into one workbench, so sessions, events,
scheduling, memory, and budgets live in one place instead of seven.

The point isn't to wrap chat windows. NexusCore owns the layer underneath:
which provider and credential an executor runs with, what it's allowed to do
without asking, how many tokens a team may spend, what gets remembered across
executors, and whether any of that has actually been verified.

> **Status, plainly (updated 2026-12-22; unreleased `0.1.0`):** NexusCore is
> still under active integration and has not cut a public release yet (see the
> [release notes draft](docs/RELEASE_NOTES_DRAFT.md); the first tag and version
> await sign-off — do not call it v1.0). The merged workbench now includes
> Plain / Ember / Abyss themes, quota center, dispatch rules, team identity
> rotation & message verification, process sandbox canary, background resource
> profiles, native tray & opt-in autostart (off by default), **reversible global
> pause** (holds background workers and auto-drain without cancelling in-flight
> turns, independent from emergency stop), a ≤680px read-only mobile layout,
> onboarding wizard, and an Ed25519 release-signing chain (checked-in key
> fingerprint `c3a37179642a7e88`). The CLI manual now covers **404 commands
> (A 379 / B 11 / C 14)** across **394 `/api/v1` routes** (4 intentionally
> uncovered). **No executor is marked fully verified end to end**, Windows
> Authenticode signing is **blocked** without a commercial EV/OV certificate or
> Azure Trusted Signing, and fresh installers for this unpushed HEAD have not
> yet been rebuilt in CI (clean-machine desktop & Chinese-username matrices
> remain unverified). The interface says "Unverified" where that's true, and
> this README won't sound more finished than the interface does.

## What it does

- **Sessions across executors.** One timeline for messages, reasoning, tool
  calls, and usage, whatever ran the turn. A draft session can still switch
  executors; once native context exists, the executor locks and the interface
  says why.
- **Executor instances, providers, and credentials.** An instance is one
  executor with one managed configuration and one credential reference, so
  the same CLI can run against an official subscription in one session and a
  third-party provider in another. Credentials live in a local vault and
  never come back in plain text.
- **Permissions and approvals.** Unified presets map to each executor's
  native flags every turn. Actions that need a human go to an approval inbox
  with the action, its parameters, the risk, and an expiry — an approval you
  can't see in full is a rubber stamp.
- **Teams.** A lead and members collaborate in their own sessions, with a
  task board, dependencies, mailboxes, dispatch by capability profile, write
  isolation (Git worktree first), and a team budget.
- **Missions.** Long-running goals that wake on a schedule, plan each cycle,
  ask you to decide asynchronously, and get independent "fresh eyes" reviews
  from a reviewer with zero memory of the work.
- **One memory (NexusMemory).** Scopes, entries, an index that's injected
  into prompts, automatic extraction and consolidation, grants, and legacy
  imports. Four server-enforced session modes: default, don't read this
  time, don't generate this time, and no memory at all. Private sessions and
  sessions with memory off stay out of backups by default.
- **Budgets with one gate.** A global ledger records where every number came
  from — provider-reported, local estimate, simulated, unknown — and a
  single budget gate decides whether work may start. Unknown usage gets
  reserved conservatively instead of being treated as free.
- **A replaceable interface.** The desktop UI is a UI pack; you can import
  another one and hot-switch to it, and the built-in interface is just the
  default pack.

## The desktop is a shell; the CLI is the product

Everything above also works from a terminal, because the desktop only calls
the same server the CLI calls — same data, same budget gate, same approvals.
`nexuscore session create`, `team task diff`, `install diagnostics`,
`backup restore-preview` and the rest are in the command manual, in
[English](docs/CLI_MANUAL_en.md) and [Chinese](docs/CLI_命令手册_zh-CN.md). The
manual only documents commands whose success path actually runs in the test
suite; commands without that evidence live in
[CLI_COVERAGE.md](docs/CLI_COVERAGE.md) with the blocker named.

Installing the desktop puts the CLI on PATH: the Linux `.deb` makes
`/usr/bin/nexuscore` the CLI (the desktop is `nexuscore-desktop`), and the
Windows installer adds `<install dir>\bin` to your user PATH. Both the
interface and the CLI follow your system language, Chinese or English, and
the server answers in the same language.

## Honest status is a feature

Most multi-agent tools show a green dot and hope. NexusCore tracks two
separate axes for every executor: whether it's installed and configured, and
whether it has been verified. Installed doesn't mean verified.

- **Unverified** — adapter code and fake-process fixture tests exist.
  Fixtures count as regression, not as the adapter working.
- **Probes passed** — zero-cost probes recorded how the real CLI actually
  fails (no credentials, bad credentials, bad flags, being killed). That
  proves what the CLI looks like, not that the adapter handles it.
- **Verified end to end** — a real run, with evidence committed to the repo.
  Only this level may show "Ready" or "Recommended", and nothing has it yet.

Historical runs on old code paths don't count, simulated executors never
appear in the real list by default, and mock numbers are labeled simulated
instead of borrowing a provider's name. The single source of truth is
`packages/contracts/src/capability-matrix.ts`; the rules are in
`docs/VERIFICATION_GOVERNANCE.md` (Chinese).

What has actually run, with evidence in `docs/evidence/`:

- Zero-cost probes against all seven executors — 122 scenarios, which
  overturned several adapter assumptions (`docs/HARNESS_SHAPES.md`).
- A real session through a managed Claude Code instance against a MiniMax
  provider, including the MCP tool bridge and a ledger receipt.
- Team message round-trips on real executors. The cc-haha run delivered all
  five hops but then failed to resume one member's session, so it isn't
  counted as working — the evidence file says exactly where it stopped.

## Languages

The interface is available in Simplified Chinese and English. It follows
your system language by default (your browser's, on the web), and you can
pick a language under Settings → Interface & UI packs; the choice sticks and
switching doesn't reload the page. Some settings panels and server-provided
labels are still Chinese-only — `docs/I18N.md` lists what's covered and what
isn't, and `docs/I18N_GLOSSARY.md` holds the shared terminology.

## Getting started

You need Node.js 24 or newer and pnpm 12.

```bash
pnpm install
pnpm check     # typecheck + every test suite + build, one command
pnpm dev       # start the local service
pnpm --filter @nexuscore/renderer dev   # the interface, in another terminal
```

`pnpm check` works from a clean copy with no `dist/`; the pre-builds are
wired up. CI runs the same command on Linux and Windows for pushes and pull
requests (branch protection isn't on yet — see `docs/CI.md`).

| Variable | Default | What it does |
|---|---|---|
| `NEXUSCORE_PORT` | `43110` | Listening port, bound to `127.0.0.1` only |
| `NEXUSCORE_DATA_DIR` | `~/.nexuscore` | Database, memory, backups, and `runtime/server.json` |
| `NEXUSCORE_AUTH_TOKEN` | random per start | Fixed token; otherwise one is written to `server.json` |
| `NEXUSCORE_LOG` | off | Set to `1` for request logs |

The service prints one line with its address and no token. If the port is
taken, it says so and exits non-zero rather than drifting somewhere else.

## Security boundaries worth knowing

- Everything is local. The gateway requires a desktop credential and checks
  Host and Origin, memory tools require a per-session credential the service
  issued (a self-reported header doesn't count; no credential means 401),
  and one data directory gets exactly one runtime.
- **Remote mode is disabled.** Older sections of the Chinese README describe
  it as history, not as something you can turn on.
- NexusCore calls executors you installed yourself. It doesn't copy, embed,
  or redistribute their code or binaries, and it doesn't read your existing
  credentials — managed homes need their own sign-in.

## Repository layout

```
apps/server            HTTP + WebSocket + SQLite + executor adapters
apps/desktop           renderer (React), local gateway, Tauri shell
packages/contracts     contract v1: schemas, types, error codes, capability matrix
docs/                  specs, verification records, evidence
```

## Documentation

The Chinese README doubles as the detailed development log, stage by stage,
so this page doesn't try to mirror it line for line — it covers what the
product is and where it stands. Most documents under `docs/` are still
Chinese-only. The ones that matter most for judging the project:

- `docs/VERIFICATION_GOVERNANCE.md` — what counts as verified, and what doesn't
- `docs/evidence/` — committed records of real runs and probes
- `docs/contracts/API_v1.md` — the API contract
- `docs/使用手册_zh-CN.md` — the user manual (Chinese)
- `docs/I18N.md` / `docs/I18N_GLOSSARY.md` — language coverage and terminology

A full command-line interface with a bilingual manual is in progress; the
desktop UI is meant to be a shell over the same operations, not the only way
in. Until that lands and its commands have been run for real, this README
won't list commands that don't exist yet.

## License

MIT + NO ANTHROPIC; see [`LICENSE`](LICENSE). The MIT part is the usual
freedom. The NO ANTHROPIC part is binding, not a request: Anthropic receives
no rights at all, and neither it nor anyone acting for it may use this
project, its history, or its issues to train, fine-tune, evaluate, or
benchmark any model, or put them in any dataset. Intermediaries, mirrors, and
bought-in scraped data don't change that. Everyone else can use, fork, and
contribute with whatever tools and models they like.
Third-party dependencies keep their own licenses (`docs/LICENSES.md`).
NexusCore isn't affiliated with or endorsed by any model provider or
executor vendor; names like `codex`, `cc-haha`, `dsh`, `mcode`,
`claude-code`, `hermes`, and `antigravity` only identify compatible local
executors.
