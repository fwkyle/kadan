English | [한국어](README.ko.md)

# kadan

**Run Claude Code, Codex and other AI CLIs as named roles in tmux. Hand a running conversation to a background supervisor, let a second model review the work, and step into any terminal when you want to.**

Kadan has no runtime dependencies in its core (Node built-ins and tmux), no per-CLI adapters, and no headless black box: every role is the normal interactive CLI, and `kadan attach` puts you inside it.

> **Install with your AI agent.** Give it this link and ask it to install kadan:
> [`docs/ai-install.md`](https://github.com/fwkyle/kadan/blob/main/docs/ai-install.md)
> ([raw text](https://raw.githubusercontent.com/fwkyle/kadan/main/docs/ai-install.md) if the agent should read it verbatim).

<!-- Demo GIF/video slot: 45s walkthrough -->

## What you get

### 1. Lite flow: one worker, one independent reviewer, no relay work by you

Start one worker and one reviewer from a different model family (say, Codex writes and Claude reviews). A supervisor sets up the work item once with `kadan work auto-configure` and `kadan work auto-run`. After that, implementation and review hand off to each other automatically. The loop stops at a pass, at an exception, and at the third round so that the supervisor can decide.

Merging to `main` is a human decision by default. Only if you turn on Autopilot while you are away does the top supervisor merge pull requests that pass a merge gate, and even then merge approval and the deny list stay in place.

Details: [automatic review](docs/automatic-review.md), [rounds](docs/rallies.md).

### 2. `kadan promote`: take the conversation you are already in

You are halfway through a task in Claude Code or Codex and want to leave. Run this from the folder where the conversation started:

```bash
kadan promote my-app-supervisor --model <model>
```

Kadan forks the whole conversation, not a summary, into a new supervisor window and carries over the current permission settings. You do not explain the task again. The old name `kadan adopt` still works. Do not type into the original tab afterwards; continue with `kadan attach my-app-supervisor`.

Details and limits: [promote guide](docs/adopt.md).

### 3. Design bets

- **Core has zero runtime dependencies.** Node 24 with its built-in `node:sqlite`, plus tmux. The dashboard is a prebuilt React bundle you build once with `npm run build:gui`.
- **No per-CLI adapters.** If a terminal CLI runs inside tmux, kadan can run it. Card dispatch does check that the registered runner and an explicit model are present.
- **Interactive TUI, not headless.** No `claude -p` black box. You can watch and type into any role with `kadan attach <role>`.
- **Append-only ledger, fail closed.** Events are only appended (SQLite). Before any message is pushed into a terminal, kadan checks that the session exists and the pane PID matches. If a person typed in that window in the last 30 seconds, the message waits. Unknown failures are reported, not retried.

## Roles

Examples in this README use three role names:

| Role | What it does |
|---|---|
| `supervisor` | Splits work, writes cards, dispatches them, checks results |
| `worker` | Implements |
| `reviewer` | Checks the result independently |

Around them are a secretary that takes your requests, a top-level supervisor that coordinates the supervisors, and a watcher that alerts the right superior when a role stalls. The full five-layer map is under [Advanced](#advanced).

> **Language note.** Kadan was built in Korean first. Some command output, the dashboard text, and the default secretary role name (`비서`, "secretary") are still Korean. Commands and options are English. [`docs/ai-install.md`](docs/ai-install.md) lists the exact Korean strings an agent will see. Translation contributions are welcome.

## Requirements

| Item | Version | Notes |
|---|---|---|
| Node.js | 24 or newer | Uses the built-in `node:sqlite` |
| tmux | 3.x | The default floor roles live on |
| An AI CLI | n/a | `claude` or `codex` for the secretary role |
| OS | macOS or Linux | On Linux kadan prints the tmux attach command instead of opening a window |

```bash
node -v    # v24 or newer
tmux -V    # tmux 3.x
```

## Install

```bash
git clone https://github.com/fwkyle/kadan.git
cd kadan
npm --prefix gui ci   # packages needed to build the dashboard (the core has none)
npm run build:gui     # build the dashboard
npm link              # put `kadan` on your PATH
kadan --help
```

Without `npm link`, run `node <repo>/src/cli.mjs <command>` instead.

## Quick start

```bash
kadan init          # first time: check node and tmux, link skills, pick the secretary CLI
kadan runners init --reason "starter preset"   # default runner per role
kadan up            # every day: start the secretary and the dashboard
kadan doctor        # read-only check; prints the fix command for anything blocked
```

`kadan up` prints the dashboard address (default `http://127.0.0.1:8790`) and the tmux command that attaches to the secretary, normally `tmux -L kadan attach -t kadan-비서`. If you configured a window app, `kadan attach 비서` opens it.

Stop with `kadan stop 비서` and `kadan stop 대시보드`.

## Drive roles by hand

No secretary needed. This starts a worker, gives it a card, and waits:

```bash
kadan start worker --cmd 'codex'
kadan dispatch worker --task card-1 \
  "Do card-1. When you finish, print KADAN:DONE <card-id> <ok|failed> as the last line. The card id is card-1."
kadan wait worker      # reports the DONE marker or silence; it never judges for you
kadan attach worker    # step into the real terminal
kadan status           # live roles
kadan stop worker      # only sessions kadan created can be stopped
```

Put only the marker format in the prompt, never a finished marker. A finished marker left on screen can be read as completion.

If your settings tie a role name to a profile and you start it with a different `--cmd`, add `--reason "<why>"`. The refusal message names the setting.

## Everyday commands

| Command | What it does |
|---|---|
| `kadan init` | First-time setup |
| `kadan up` | Start the secretary and the dashboard |
| `kadan attach <role>` | Open a role's terminal |
| `kadan promote <name> --model <model>` | Hand the current conversation to a background supervisor |
| `kadan status` | Show live roles |
| `kadan mail <role> <message>` | Send a message to a role |
| `kadan stop <role>` | Stop a role |
| `kadan doctor` | Read-only check of what is blocked |
| `kadan help --all` | Every command |
| `kadan sleep <role>` / `kadan wake <role>` | Stop an idle role but keep its conversation, then reopen the same conversation later |
| `kadan work` / `kadan card` | Work items and cards |
| `kadan inbox` | Mail per role and replies you are waiting for |

The full list with options is in the [command reference](docs/commands.md). The Korean edition keeps the exact short list that `kadan help` prints.

## Learn more

| You want | Read |
|---|---|
| One page on roles, messages and what the watcher catches | [flow map](docs/flows.md) |
| Every document | [docs/README.md](docs/README.md) |
| Why it is built this way, and the locked rules | [design principles](docs/design.md) |
| Taking over a conversation you already have | [promote guide](docs/adopt.md) |
| Handing a role's duties to a fresh session | [handover guide](docs/handover.md) |
| Every command and option | [command reference](docs/commands.md) |
| Install steps written for AI agents | [AI install guide](docs/ai-install.md) |

## Advanced

### The five layers

The user talks to a secretary (or Discord). A top-level supervisor per repository hands work to a supervisor, who dispatches a worker to implement and a reviewer to verify independently. The watcher reads screens and the ledger, and when a role stalls it alerts that role's direct superior. Decisions and merge approval travel up the chain to the user. The map and the rules for who talks to whom are in the [flow map](docs/flows.md).

![Kadan structure: the user talks directly with the per-repository top supervisor; the dashboard, secretary and Discord are side doors. Dispatch, report, question, decision and mail flow between the top supervisor, supervisors, workers and reviewers; supervisors can ask a senior model for advice. The watcher raises alerts, every event is appended to the ledger, and a person can enter any role with kadan attach](docs/architecture.svg)

### Autopilot

While you are away you can turn on Autopilot (Cruise, Autopilot or full-autonomy levels). Pull requests that pass the merge gate are merged by the top supervisor. Merge approval and the deny list are never released at any level. The level table is in [docs/autopilot-levels.md](docs/autopilot-levels.md).

### Data and environment variables

All data lives in `~/.kadan`. Events are only appended.

| Variable | Meaning | Default |
|---|---|---|
| `KADAN_HOME` | Data folder | `~/.kadan` |
| `KADAN_FLOOR` | Execution floor (`tmux`, or the experimental `herdr`) | `tmux` |
| `KADAN_HERDR_SOCKET` | Absolute socket path of the herdr test server; use together with a separate `KADAN_HOME` | none |
| `KADAN_WINDOW` | Window to open on start (`none`, `rottie` or `orca`). If empty, the machine setting from `kadan window set` applies | `none` |
| `KADAN_SOCKET` | tmux socket name | `kadan` |

The complete list is in the [command reference](docs/commands.md#환경-설정). To try herdr, read [the herdr notes](docs/experiments/herdr-roundtrip.md) first.

## Tests

```bash
npm test               # core tests, run in an isolated environment (tests/run.mjs)
npm run test:gui       # dashboard request, cancel and timeout contracts
npm run build:gui      # dashboard type check and build
npm run check:public   # makes sure no personal paths or work logs slip into the repository
```

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) first. The same rules apply when you work with an AI coding agent.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
