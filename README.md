English | [한국어](README.ko.md)

# kadan

**Other tools give you an amnesic coding agent per chat. Kadan gives every repository a persistent tech lead (`kadan super`). Its state lives in a SQLite ledger, not in a chat window, so you can swap the session, the model or the CLI behind it without losing the work items.**

Kadan runs Claude Code, Codex and other AI CLIs as named roles in tmux: a tech lead per repository, workers that implement, and reviewers from a different model family. The core has no runtime dependencies (Node built-ins and tmux) and no per-CLI adapters. Nothing is a headless black box: every role is the normal interactive CLI in its own tmux session, and you can open it and type whenever you want.

> **Install with your AI agent.** Give it this link and ask it to install kadan:
> [`docs/ai-install.md`](https://github.com/fwkyle/kadan/blob/main/docs/ai-install.md)
> ([raw text](https://raw.githubusercontent.com/fwkyle/kadan/main/docs/ai-install.md) if the agent should read it verbatim).

<!-- Demo GIF/video slot: 45s walkthrough -->

## What you get

### 1. `kadan super`: a tech lead that stays with the repository

Run it from a repository folder. Kadan starts the tech lead for that repository, or finds the one that is already running. By default no window opens: run `tmux -L kadan attach -t <session>` with the session name that `kadan super` prints (a newly created one is named `kadan-<folder>-슈퍼감독`; `kadan attach <role>` does the same when a window app is configured).

```bash
cd ~/work/my-app
kadan super                       # starts (or finds) the supervisor for this repository

# Or, only when none is running yet, start a fresh one on another model for the day:
kadan super --as codex:<model> --reason "<why>"
```

The supervisor is a normal AI CLI session with a role. It writes cards, dispatches workers and reviewers, and reports to you. The cards, the ledger and the mail between roles are stored by Kadan, so the work does not disappear when the chat does. If a supervisor already runs for this repository, `kadan super` never replaces it; it attaches instead.

### 2. `kadan take`: bring the conversation you are already in

You are halfway through a task in Claude Code or Codex and want to leave. Run this from the folder where the conversation started:

```bash
# Claude Code (the conversation ID is read automatically)
kadan take

# Codex (the ID cannot be read automatically, so pass it)
kadan take --model <model> --resume <conversation-id> --harness codex
```

Kadan picks the role for you. If this repository has no tech lead running, the conversation becomes the tech lead (`<folder>-슈퍼감독`). If exactly one is running, it becomes a supervisor under it (`<folder>-감독`, or `<folder>-감독-2`, `-3` … when that name was used before). If it cannot tell, for example when two tech leads are running, it stops before doing anything. You can name the role yourself with `kadan take <name>`. Without `--model`, it uses the default model in your runner settings, and it stops if that default belongs to a different AI CLI than this conversation; then pass `--model <model>`.

Kadan forks the whole conversation, not a summary, into a new background session and carries over the permission mode (Claude Code) or the approval policy and sandbox (Codex). Tools pre-allowed with `--allowed-tools` are not copied, and options it cannot preserve safely, such as restricted tool lists, make it stop and ask instead of dropping them. You do not explain the task again. The old names `kadan promote` and `kadan adopt` still work. Do not type into the original tab afterwards; step into the new session with `tmux -L kadan attach -t <session>` using the session name that `kadan take` prints (or `kadan attach <role>` when a window app is configured).

Details and limits: [take guide](docs/adopt.md).

### 3. `kadan refresh`: change the brain, keep the work

A tech lead's chat fills up, or you want a different model or CLI to lead. Because the cards, the ledger, mail and the roles under it stay where they are, only the session is replaced:

```bash
kadan refresh                                   # shows the plan: who hands over to whom, and what is still open
kadan refresh --at-boundary --context /absolute/path/approvals-and-cards.md \
  --as codex:<model> --reason "<why>"           # after you check the plan, start the handover
```

Run it from the repository folder. Kadan fills in the rest: the outgoing role (this repository's running tech lead), the successor's name (`…-2`, `-3` …) and the role map that the running watcher loaded (it stops if no watcher is running). It never fills in `--at-boundary` (your confirmation that the old session has stopped taking new work) or `--context` (the document with the current approvals and cards); without them it only prints the plan and the command to run. Leave out `--as` to start the successor on the same command as before, with the conversation ID removed so that it starts a fresh conversation. The successor reads the cards, the ledger and the results, and confirms the takeover. Until it does, the old session is not ended. It hands over documents and cards, not memory, and it does not widen any approval. For full control, `kadan swap` (old name `kadan handover`) still works with every option spelled out. Details: [refresh and swap guide](docs/handover.md).

Two commands share the name, so here is the difference:

- `kadan refresh`: keep the ledger, hand the role over to a new session (`--as` changes the runner or model).
- `kadan claude refresh`: restart the same Claude conversation, or wake a session stuck on a usage-limit screen.

### 4. Independent review: one worker, one reviewer, no relay work by you

Start one worker and one reviewer from a different model family (say, Codex writes and Claude reviews). A supervisor sets up the work item once with `kadan work auto-configure` and `kadan work auto-run`. After that, implementation and review hand off to each other automatically. The loop stops on a pass, an exception, or round 3 so that the supervisor can decide.

Merging to `main` is a human decision by default. If you turn on Autopilot while you are away, the top supervisor merges pull requests that pass the merge gate. Only on the highest level (`full`) can an unanswered decision go ahead on its own after a wait, and only if it was filed as reversible and does not touch the prohibited list (merges, the merge gate, policy, deploys, deletion, secrets).

Details: [automatic review](docs/automatic-review.md), [rounds](docs/rallies.md).

### 5. Design bets

- **Core has zero runtime dependencies.** Node 24 with its built-in `node:sqlite`, plus tmux. The dashboard is a static React bundle you build once with `npm run build:gui`.
- **No per-CLI adapters.** If a terminal CLI runs inside tmux, kadan can run it. Card dispatch does check that the registered runner and an explicit model are present.
- **Interactive TUI, not headless, and you can look.** No `claude -p` black box. Every role is a real tmux session, so you can watch it and type into it (`kadan attach <role>` opens it when a window app is configured; otherwise run `tmux -L kadan attach -t kadan-<role>` yourself). You rarely need to; it is there so that you can trust what the roles do.
- **Append-only ledger, fail closed.** Events are only appended (SQLite). Before any message is pushed into a terminal, kadan checks that the session exists and the pane PID matches. If a person typed in that window in the last 30 seconds, the message waits. Unknown failures are reported, not retried.

## Roles

Examples in this README use three role names:

| Role | What it does |
|---|---|
| `supervisor` | Splits work, writes cards, dispatches them, checks results |
| `worker` | Implements |
| `reviewer` | Checks the result independently |

Around them are the top-level supervisor of each repository (`kadan super`) and a watcher that alerts the right superior when a role stalls. If you run many repositories, a secretary and a Discord bridge sit on top; see [Scaling to multiple repositories](#scaling-to-multiple-repositories). The full five-layer map is under [Advanced](#advanced).

> **Language note.** Kadan was built in Korean first. Some command output, the dashboard text, and the default secretary role name (`비서`, "secretary") are still Korean. Commands and options are English. The labels in `docs/architecture.svg` and most documents other than [`docs/ai-install.md`](docs/ai-install.md) are Korean too; that guide lists the exact Korean strings an agent will see. Role names such as `supervisor` work as examples, but a few watcher checks still recognise supervisors by the Korean suffix `…감독` (for example, screen-read alerts are exempted only for names ending that way), so an English-named supervisor is treated slightly differently until role kinds are decided by profile instead of name. Translation contributions are welcome.

## Requirements

| Item | Version | Notes |
|---|---|---|
| Node.js | 24 or newer | Uses the built-in `node:sqlite` |
| tmux | 3.x | The default session backend (`floor`) that roles live in |
| An AI CLI | n/a | `claude` or `codex`, for the roles you start |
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
kadan init          # first time: check node and tmux, link skills, pick the default runner
kadan runners init --reason "starter preset"   # default runner per role
kadan up            # every day: start the dashboard and the background services
kadan doctor        # read-only check; prints the fix command for anything blocked
```

Then, from the folder of the repository you want to work on:

```bash
kadan super         # start this repository's tech lead; prints how to step into it
```

`kadan up` prints the dashboard address (default `http://127.0.0.1:8790`). It also starts a secretary session in the background, an AI CLI that takes your requests; you can ignore it until you run several repositories (see [Scaling to multiple repositories](#scaling-to-multiple-repositories)). Stop a role with `kadan stop <role>`.

## Drive roles by hand

No secretary needed. This starts a worker, gives it a card, and waits:

```bash
kadan start worker --cmd 'codex --model <model>'
kadan dispatch worker --task card-1 \
  "Do card-1. When you finish, print KADAN:DONE <card-id> <ok|failed> as the last line. The card id is card-1."
kadan wait worker      # reports the DONE marker or silence; it never judges for you
kadan attach worker    # opens the terminal if a window app is set; by default run: tmux -L kadan attach -t kadan-worker
kadan status           # live roles
kadan stop worker      # only sessions kadan created can be stopped
```

Put only the marker format in the prompt, never a finished marker. A finished marker left on screen can be read as completion.

If your settings tie a role name to a profile and you start it with a different `--cmd`, add `--reason "<why>"`. The refusal message names the setting.

## Everyday commands

| Command | What it does |
|---|---|
| `kadan init` | First-time setup |
| `kadan up` | Start the dashboard, the watcher and a secretary session |
| `kadan super` | Start or find this repository's tech lead |
| `kadan take [name]` | Hand the current conversation to Kadan as a tech lead or supervisor |
| `kadan refresh` | Hand a tech lead's role to a new session; the ledger stays (`--as` changes the model) |
| `kadan claude refresh` | Restart the same conversation, or wake a session stuck on a usage-limit screen |
| `kadan attach <role>` | Open a role's terminal |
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
| Taking over a conversation you already have (`kadan take`) | [take guide](docs/adopt.md) |
| Handing a role's duties to a fresh session (`kadan refresh`, `kadan swap`) | [refresh and swap guide](docs/handover.md) |
| Every command and option | [command reference](docs/commands.md) |
| Install steps written for AI agents | [AI install guide](docs/ai-install.md) |

## Scaling to multiple repositories

One repository needs `kadan super` and nothing else. When you run several repositories at once, add the secretary: a role that takes your requests, answers questions about the other roles, and passes your instructions on. `kadan up` starts it together with the dashboard.

```bash
kadan up            # prints the tmux command for the secretary, normally: tmux -L kadan attach -t kadan-비서
kadan attach 비서    # opens it when a window app is configured
kadan stop 비서      # stop the secretary; `kadan stop 대시보드` stops the dashboard
```

You can also reach the secretary from Discord, and you can turn on Autopilot (see [Advanced](#autopilot)) while you are away.

## Advanced

### The five layers

The main path is you talking directly with the top-level supervisor of each repository; the dashboard, the secretary and Discord are side doors. The top-level supervisor hands work to a supervisor, who dispatches a worker to implement and a reviewer to verify independently. The watcher reads screens and the ledger, and when a role stalls it alerts that role's direct superior. Decisions and merge approval travel up the chain to the user. The map and the rules for who talks to whom are in the [flow map](docs/flows.md).

![Kadan structure (labels in the diagram are Korean): the user talks directly with the per-repository top supervisor; the dashboard, secretary and Discord are side doors. Dispatch, report, question, decision and mail flow between the top supervisor, supervisors, workers and reviewers; supervisors can ask a senior model for advice. The watcher raises alerts, every event is appended to the ledger, and a person can enter any role with kadan attach](docs/architecture.svg)

### Autopilot

While you are away you can turn on Autopilot at one of three levels: `cruise`, `autopilot` or `full`. At every level, pull requests that pass the merge gate are merged by the top supervisor. Only at `full` can a decision you did not answer go ahead with the recommended option after a wait (2 hours by default, set with `--decide-after`), and only if it was filed as reversible and not on the prohibited list; decisions about merges, the merge gate and policy never go ahead on their own. The level table is in [docs/autopilot-levels.md](docs/autopilot-levels.md).

### Data and environment variables

All data lives in `~/.kadan`. Events are only appended.

| Variable | Meaning | Default |
|---|---|---|
| `KADAN_HOME` | Data folder | `~/.kadan` |
| `KADAN_FLOOR` | Session backend, called the floor (`tmux`, or the experimental `herdr`) | `tmux` |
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
