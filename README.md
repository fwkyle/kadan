English | [한국어](README.ko.md)

# kadan

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg)](#requirements)
[![Core Deps](https://img.shields.io/badge/core%20deps-0-black.svg)](#why-fail-closed-tmux--sqlite)

**A fail-closed `tmux` control plane for shipping real PRs with any AI coding CLI.**

Not another agent IDE or high-autonomy vibe-coding factory. Run Claude Code, Codex, OmO, agy, Devin, or any terminal CLI under a persistent tech lead (`kadan super`) per repository—moving project state out of chat windows into an append-only SQLite ledger, pairing workers with an independent reviewer from a different model family, and refusing to guess when something goes wrong.

> **Fastest install:** Give [`docs/ai-install.md`](https://github.com/fwkyle/kadan/blob/main/docs/ai-install.md) ([raw](https://raw.githubusercontent.com/fwkyle/kadan/main/docs/ai-install.md)) to your AI coding agent (`claude`, `codex`, `agy`, `omo`, …) and ask it to install Kadan.

<!-- Demo GIF/video slot: 45s walkthrough -->

---

## Why Kadan?

Once you run more than one AI coding session on a real codebase, two problems hit fast:

- **You become the middle manager** — pasting tasks across tabs, wondering who stalled, and letting the same model write code *and* grade its own homework.
- **Your workflow is trapped inside one CLI's chat** — when a session gets foggy or hits a rate limit, switching CLIs or models (`claude`, `codex`, `agy`, `omo`, …) breaks continuity.

Kadan keeps your AI CLIs completely unmodified in plain interactive `tmux` sessions, while moving **project state** (work items, cards, role mail, audit trail) into **SQLite**—and putting conservative guardrails around every handoff.

```text
You ──▶ Tech Lead (kadan super)
            ├── Worker   (e.g. Codex / OmO)  ──┐
            └── Reviewer (e.g. Claude / agy) ◀─┘ auto-loop (up to 3 rounds)
                       │
      SQLite append-only ledger · PID & human-typing guards · human merge gate
```

---

## Three commands

### 1. `kadan super` — A persistent tech lead for your repo

```bash
cd ~/work/my-app
kadan super

# Or start a fresh one on another model for the day:
kadan super --as codex:<model> --reason "try codex lead"
```

Run it from any repository. Kadan starts that repo's persistent tech lead—or reconnects if one is already running. It splits work into cards, dispatches workers and reviewers, and escalates only decisions and merge approvals to you.

### 2. `kadan take` — Hand off the chat you're already in, without switching tools

```bash
# Inside Claude Code, Codex, or agy (conversation ID is detected automatically)
kadan take

# For OmO, or when Kadan cannot tell which conversation to move (pass the ID; --harness claude|codex|agy|omo)
kadan take --model <model> --resume <conversation-id> --harness codex
```

You do not need to move into a new agent IDE. Halfway through a Claude Code, Codex, agy, or OmO session and ready to step away? `kadan take` moves the **full conversation** (not a summary) into a managed background session—forking with permissions carried over for Claude Code and Codex, or handing over `agy` and `omo` sessions too (`--harness claude|codex|agy|omo`).

If the repo has no tech lead yet, this chat becomes the tech lead. If one is already running, it joins underneath as a supervisor and introduces itself. Stop typing in the original tab once handed off. A free session opened with `kadan solo` can be promoted the same way: run `kadan take` inside it, or `kadan take --from <solo-role>` from outside, and the original window is closed only after the new supervisor accepts and the original is confirmed idle. *(Old names `kadan promote` and `kadan adopt` still work. Edge cases & limits: [docs/adopt.md](docs/adopt.md).)*

### 3. `kadan refresh` — Change the brain, keep the work

```bash
# 1) Inspect the handover plan (outgoing lead, successor, open work)
kadan refresh

# 2) Confirm and hand over — same CLI fresh, or switch CLI/model with --as
kadan refresh --at-boundary --context /absolute/path/approvals-and-cards.md \
  --as codex:<model> --reason "switch lead to codex"
```

Chat getting foggy, or hitting a rate limit mid-project? Because cards, ledger, mail, and child roles live in SQLite—not inside one vendor's chat—only the supervisor session changes (`claude`, `codex`, `agy`, `omo`, …). The old session stays alive until the successor reads the state and confirms takeover.

- `kadan refresh` — Keep the ledger, hand the role to a fresh session (`--as` changes the CLI or model).
- `kadan claude refresh` — Restart the same Claude conversation or wake a usage-limit screen.

*(Need explicit control over every flag? `kadan swap` / `kadan handover` still work. Details: [docs/handover.md](docs/handover.md).)*

---

## Independent cross-model review & human merge gate

A supervisor pairs a **worker** and an **independent reviewer** from a different model family (for example, Codex writes and Claude audits). After one setup (`kadan work auto-configure` + `kadan work auto-run`), implementation and review hand off automatically until a pass, an exception, or the end of round 3. If the round 2 review still asks for changes, the handoff pauses, and round 3 starts once the supervisor has checked and set it up again.

Merging to `main` waits for your approval by default, with commit-SHA verification (`kadan merge-check`) between the reviewed commit and the PR head. When you step away, optional [Autopilot levels](docs/autopilot-levels.md) let the tech lead merge PRs that pass the merge gate while keeping destructive actions locked.

Details: [automatic review](docs/automatic-review.md) · [review rounds](docs/rallies.md)

---

## Why fail-closed tmux + SQLite?

Hardened across 550+ merged PRs in this repo—by building Kadan with Kadan.

- **Zero core runtime dependencies.** Node 24 built-in `node:sqlite` + `tmux`—no external database server or daemon stack. (The optional local dashboard is a static React bundle built once with npm.)
- **Zero per-CLI adapters & zero screen scraping.** We removed screen-layout input detection after CLI UI updates broke it three times, replacing it with one reliable signal: tmux `client_activity` (30s pause default, 2m on tech leads). Any terminal CLI runs in tmux; structured card dispatch checks registered runners (`claude`, `codex`, `omo`, `agy`, `devin`) with an explicit model.
- **Real interactive terminals, never headless black boxes.** No `claude -p`. Every role is a live tmux session you can watch or type into anytime (`tmux -L kadan attach -t <session>`, or `kadan attach <role>` with a window app).
- **Fail-closed safety by default.** Verifies live pane PID before sending keys, never kills sessions Kadan did not create, records every event in an immutable append-only SQLite ledger, and reports unknown failures instead of silently retrying.

Read the locked rules and incident history: [docs/design.md](docs/design.md).

---

## How Kadan compares

| Tool | Focus | How Kadan differs |
|---|---|---|
| **Herdr / Claude Squad** | AI terminal multiplexers (the floor) | Kadan sits *above* the floor (even tested on Herdr)—adding work cards, cross-model review loops, an append-only ledger, and merge gates. |
| **Orca** | Worktree-first desktop agent IDE | Kadan needs no GUI or per-CLI hooks/adapters (zero core deps) and enforces a supervised build → independent review → merge-gate workflow. |
| **OmO / Claude Agent Teams** | Multi-agent sub-sessions inside one TUI/ecosystem | Kadan mixes Claude Code, Codex, OmO, agy, and other CLIs freely, and lets you swap the supervisor's CLI/model mid-project (`kadan refresh --as`) without losing open work. |
| **Gas Town (Beads)** | High-autonomy vibe-coding factory | Kadan is conservative and **fail-closed**: zero external DBs, live PID & human-typing guards, independent review, and a human merge gate by default. |

---

## Quick start

### Requirements

Node.js **24+** (`node:sqlite`), **tmux 3.x**, a terminal AI CLI (`claude`, `codex`, `agy`, `omo`, …), on **macOS or Linux**.

```bash
git clone https://github.com/fwkyle/kadan.git
cd kadan
npm --prefix gui ci   # dashboard build packages (core has zero dependencies)
npm run build:gui     # build the local web dashboard
npm link              # put `kadan` on your PATH (or run `node src/cli.mjs`)
```

First-time setup, then open a tech lead in your project:

```bash
kadan init                                     # check environment, link skills
kadan runners init --reason "starter preset"   # set default runners per role
kadan up                                       # start local dashboard (http://127.0.0.1:8790) & services
kadan doctor                                   # read-only check; prints fix commands if anything is blocked

cd ~/work/my-app
kadan super                                    # start or reconnect to this repo's tech lead
```

By default Kadan does not pop open terminal windows; attach with the `tmux -L kadan attach -t <session>` command printed by `kadan super` (or configure a window app with `kadan window`).

<details>
<summary><strong>Drive roles manually (worker + card dispatch, no supervisor)</strong></summary>

```bash
kadan start worker --cmd 'codex --model <model>'
kadan dispatch worker --task card-1 \
  "Do card-1. When finished, print KADAN:DONE <card-id> <ok|failed> as the last line. The card id is card-1."
kadan wait worker      # reports the DONE marker or silence without guessing
kadan attach worker    # opens a window, or with none configured prints: tmux -L kadan attach -t kadan-worker
kadan status           # live roles
kadan stop worker      # stops only sessions created by Kadan
```

Never place a completed `KADAN:DONE` string inside the prompt itself—only the format and card ID—so echoed input is not misread as completion.

</details>

---

## Honest rough edges

- **Korean UI today.** Commands and flags are English, while CLI output, dashboard labels, and some default role names (`<folder>-슈퍼감독`, `비서`) are currently Korean. [`docs/ai-install.md`](docs/ai-install.md) maps the exact strings for AI agents. Translation PRs are welcome.
- **Source install.** Clone + build dashboard + `npm link` for now (or hand `docs/ai-install.md` to your AI agent).
- **macOS & Linux only.** Requires Node 24+ and tmux 3.x.

---

## Roles & everyday commands

Three core roles (`supervisor`, `worker`, `reviewer`) sit under each repo's `kadan super`, watched by a background watcher that alerts the right superior when a role stalls.

| Command | What it does |
|---|---|
| `kadan super` | Start or reconnect to this repo's persistent tech lead |
| `kadan conductor` | Start a new supervisor for this repo (a fresh session every time, under the tech lead if one is running) |
| `kadan solo` | Open a free session outside the supervisor/worker hierarchy: pick a CLI and model, the name is automatic |
| `kadan solo mail <text>` | Send the same message to every live free session in this repo (`--all`: on this machine) |
| `kadan take [name]` | Hand off your live CLI chat (`claude`, `codex`, `agy`, `omo`) into Kadan |
| `kadan refresh` | Replace the tech lead session (or CLI/model with `--as`) while keeping the ledger |
| `kadan status` / `kadan doctor` | Inspect live roles / run read-only health check |
| `kadan mail <role> <msg>` | Send a message to a role (`kadan inbox` to inspect) |
| `kadan work` / `kadan card` | Manage work items and execution cards |
| `kadan sleep <role>` / `kadan wake <role>` | Park an idle role and reopen the exact same conversation later |
| `kadan stop <role>` | Stop a Kadan-managed role |
| `kadan help --all` | Show every command ([full reference](docs/commands.md)) |

---

## Scaling to multiple repositories

One repository only needs `kadan super`. When you juggle 5+ repositories at once—or want to check in from Discord while away—use the **secretary** (`비서`) started by `kadan up`, plus optional [Autopilot](docs/autopilot-levels.md).

```bash
kadan up            # prints the tmux attach command for the secretary
kadan attach 비서    # opens it when a window app is configured
kadan stop 비서      # stop the secretary (`kadan stop 대시보드` stops the dashboard)
```

---

## Learn more

| Topic | Doc |
|---|---|
| Full flow map (roles, mail, watcher alerts) | [docs/flows.md](docs/flows.md) |
| Design principles & locked safety rules | [docs/design.md](docs/design.md) |
| Handing off a live chat (`kadan take`) | [docs/adopt.md](docs/adopt.md) |
| Session & model handover (`kadan refresh`, `kadan swap`) | [docs/handover.md](docs/handover.md) |
| Command reference & legacy aliases | [docs/commands.md](docs/commands.md) |
| All docs | [docs/README.md](docs/README.md) |

<details>
<summary><strong>Advanced: five-layer diagram, environment variables & tests</strong></summary>

### Architecture (Korean labels)

![Kadan architecture: user talks directly to per-repo tech leads; dashboard, secretary, and Discord are side doors. Roles run in tmux, watcher alerts superiors, and every event appends to SQLite. Free sessions (solo) sit outside the hierarchy: one command mails all of them, and a free session can be promoted into a tech lead.](docs/architecture.svg)

### Environment variables

All state lives in `~/.kadan` (append-only SQLite ledger).

| Variable | Purpose | Default |
|---|---|---|
| `KADAN_HOME` | Data directory | `~/.kadan` |
| `KADAN_FLOOR` | Session backend (`tmux` \| experimental `herdr`) | `tmux` |
| `KADAN_HERDR_SOCKET` | Socket path for experimental `herdr` server (pair with separate `KADAN_HOME`) | none |
| `KADAN_WINDOW` | Window opener (`none` \| `rottie` \| `orca`) | `none` |
| `KADAN_SOCKET` | Dedicated tmux socket name | `kadan` |

### Tests

```bash
npm test               # core tests in an isolated environment (tests/run.mjs)
npm run test:gui       # dashboard request/cancel/timeout contracts
npm run build:gui      # dashboard type-check + build
npm run check:public   # ensure no personal paths or private logs slip in
```

</details>

## Contributing & License

Read [CONTRIBUTING.md](CONTRIBUTING.md) first (applies to AI coding agents too). Licensed under **Apache-2.0** — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
