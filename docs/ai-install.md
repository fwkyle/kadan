# Installing Kadan: steps for AI agents

> **For AI agents (Claude Code, Codex, …):** the user pointed you here to install Kadan. Read this whole file (do not summarize it), then follow steps 0 to 6 in order.
> Needs Node.js 24+, tmux 3.x and one AI CLI (`claude` or `codex`). Never run sudo or enable login autostart unprompted, and never ask for or write down tokens or keys.
> The steps are written in English. Some of Kadan's command output is still Korean, so the exact Korean strings you will see are quoted below. Report to the user in the language they use, in 5 lines or fewer.

## Why

People hand "install Kadan" to an AI. If the AI skims a long README and skips the dashboard build, the dashboard address returns 503 while the install looks finished. This page is a single sequence the AI follows from start to finish.
A person installing by hand can use the "Install" section of the [README](../README.md).

## How to read this

- If the user gave you this address and asked you to install Kadan, follow the steps below in order.
- Read the whole original text. Do not read it through a summarizer.
- Places where you must ask the user are marked **Ask**. Everywhere else, proceed without asking.
- Do not move to the next step until the **Success looks like** line of the current step is visible.

## Korean strings you will see

The CLI is not translated yet. These strings appear in real output and mean the following:

| Output | Meaning |
|---|---|
| `정상` | OK |
| `해당 없음` | Not applicable (an optional feature that is not installed, which is fine) |
| `주의` | Warning (tell the user, but it is not an install failure) |
| `막힘` | Blocked |
| `확인 불가` | Could not be checked (the lookup itself failed) |
| `풀려면:` | "To fix:" followed by the command to run |
| `비서` | The secretary role, the default AI session |
| `대시보드` | The dashboard |
| `창 설정이 none이라 창을 열지 않았다 — 직접:` | "The window setting is none, so no window was opened. Attach yourself with:" followed by the tmux command to run |

## 0. What not to do

- Do not run `sudo`, change system settings, or enable login autostart (`kadan autostart install`) before the user separately asks for it.
- Do not run tests that call a real AI model.
- If `~/.kadan` already exists, do not delete or overwrite it. Do not run `kadan init` either. Run only `kadan doctor` in step 4 and tell the user the result.
- Do not ask for secrets (tokens, keys) or write them into the conversation. For optional features that need a secret, such as the Discord connection, only say in step 6 that a person can set them up later by hand.

## 1. Check

```bash
node -v              # v24 or newer
tmux -V              # tmux 3.x
which claude codex   # at least one must exist to start the secretary
```

If anything is missing, only tell the user how to install it and stop. Examples: `brew install tmux`, `nvm install 24`.

**Success looks like:** Node 24 or newer, tmux 3.x, and a path for `claude` or `codex` are printed. One of the two paths is enough. Do not judge by the exit code alone.

## 2. Install

```bash
git clone https://github.com/fwkyle/kadan.git ~/Dev/kadan   # Ask: where to put it
cd ~/Dev/kadan
npm --prefix gui ci    # packages needed to build the dashboard
npm run build:gui      # build the dashboard. If you skip this, the dashboard address returns 503
npm link               # Ask: this changes the machine-wide npm setup, so tell the user first
kadan --help
```

For a user who does not want `npm link`, run the same commands as `node ~/Dev/kadan/src/cli.mjs <command>`.
Replace every `kadan <command>` in this file that way.
If you chose another location, change the `cd` above and the fallback path to the same place.

**Success looks like:** `kadan --help` prints the short command list (9 lines). `npm run build:gui` finishes without errors.

## 3. First-time setup

```bash
kadan init                                              # check the environment, link skills, choose the secretary runner
kadan runners init --reason "starter preset"            # default runner per role
kadan up                                                # start the secretary and the dashboard
```

- If both `codex` and `claude` exist, `kadan init` picks `codex` for the secretary. If the user wants the other one, redo it with `kadan init --runner claude` or `--runner codex`.
- With Codex, when a readable model list exists, worker and supervisor defaults are filled in. If there is no model list, or only Claude is installed, some role values may stay empty. Pass the message from the command output to the user and do not pick a model on your own. The reviewer role is always empty. Fill empty roles later as described in [runner settings](runner-settings.md).
- On macOS, with the default window setting (`none`), `kadan up` does not open a window by itself. `kadan attach 비서` does not open one either; it prints the command to attach with. The person attaches to the secretary from a terminal with the command either of them printed: `tmux -L kadan attach -t kadan-비서`. If the socket name was changed (`KADAN_SOCKET`), use the printed value. To use the Rottie window app on macOS, set it with `kadan window set rottie --rottie-bin <absolute path>` ([command reference](commands.md)). On Linux no window is opened automatically either, so attach with the printed tmux command. If something is blocked, go to step 4.

**Success looks like:** `kadan up` prints an address such as `대시보드: http://127.0.0.1:8790`.

## 4. Verify

```bash
kadan doctor
```

- It is a read-only check. For anything blocked it shows a `풀려면:` line with the fix command.
- If something is blocked (`막힘`), tell the user **only that one `풀려면:` line**, and run it after the user confirms. After fixing it once, run `kadan doctor` again.
- If a failure has an unknown cause, do not retry. Stop and report the state as it is.
- There are five states: `정상` (OK), `해당 없음` (an optional feature that is not installed, which is fine), `주의` (tell the user, but do not treat it as an install failure), `막힘` (blocked), and `확인 불가` (could not be checked).
- If there is any `확인 불가`, tell the user which items could not be checked and hold off on confirming the install. The exit code is 1 if anything is blocked, and 2 if nothing is blocked but something is `확인 불가`.

**Success looks like:** `kadan doctor` shows 0 blocked (`막힘`) and 0 undetermined (`확인 불가`), and the exit code is 0.

## 5. Offer to move this conversation into Kadan (conditional)

Do this **only if there is work to continue in this conversation besides the install.** If there is none, skip it and go to step 6.

Before asking, state the effects.

- The current conversation is cloned and opened as a new background session. If this repository has no tech lead running, it becomes the tech lead (`<folder>-슈퍼감독`); if one is running, it becomes a supervisor under it (`<folder>-감독`, or `<folder>-감독-2`, `-3` … when that name was used before). If Kadan cannot tell, it stops before doing anything.
- The permission mode (Claude Code) or the approval policy and sandbox (Codex) carry over. Tools pre-allowed with `--allowed-tools` are not copied, and restriction options that cannot be preserved make the move stop and ask.
- When the new supervisor confirms the takeover, the original Rottie tab may close.
- You need to decide the goal and scope to hand to the supervisor.
- The computer and the tmux and AI processes must stay on for it to continue.

**Ask:** "I can move the conversation you are in now to a Kadan supervisor (effects above). Should I?" Never run it automatically.

- No → go to step 6. If the user only wants a tech lead for this repository without moving a conversation, `kadan super` from the repository folder starts it, or finds the one that already runs. No window opens by default, so give the person the command `tmux -L kadan attach -t <session>` with the session name that `kadan super` prints (a newly created one is named `kadan-<folder>-슈퍼감독`).
- Yes → from the folder where this conversation started, run **take to Kadan** (`kadan take`; the old names `kadan promote` and `kadan adopt` still work). Kadan picks the role name.
  - Claude Code: `kadan take --model <current model>`
  - Codex: `kadan take --model <current model>` (Kadan reads the conversation ID from `CODEX_THREAD_ID`). If Kadan stops because it cannot tell which conversation to move, add `--harness codex`. If it still does not know the ID, get it from the user and add `--resume <conversation ID>` as well.
  - Pass `--model` with the model this conversation runs on. Without it Kadan uses the default in the runner settings and stops if that default belongs to a different AI CLI.
- After the move, give this conversation no more instructions. Follow progress on the dashboard or with `kadan attach <role>` using the role name that `kadan take` prints; with the default window setting (`none`) and on Linux nothing opens, so run the printed `tmux -L kadan attach -t <session>` command instead.

Follow the detailed rules in the [take guide](adopt.md).

**Success looks like:** `kadan take status <takeover ID>` shows the new session's takeover confirmation.

## 6. What to report to the user

Report in the user's language, in 5 lines or fewer.

- Install location
- Dashboard address
- How to attach to the secretary: in a terminal, `tmux -L kadan attach -t kadan-비서` (with the default socket; see the `kadan up` output). To have a window opened automatically on macOS, configure it with `kadan window`
- How to stop it: `kadan stop 비서`, `kadan stop 대시보드`
- If anything was blocked, what it was; and that optional features such as the Discord connection need a person to set them up by hand later

For more, point the user to the [command reference](commands.md) and the [flow map](flows.md).
