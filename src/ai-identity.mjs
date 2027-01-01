// AI 실행기 신원 경계 — 2026-09-21 사고.
// `kadan start <역할> --profile <프로필>`을 --cmd 없이 실행하면 AI가 아닌 빈 셸 pane이
// 생기고, 이후 `kadan send --task/--execution`이 역할 지침과 카드 본문을 그 셸
// 프롬프트에 명령으로 붙여넣는다. 모델을 명시하지 않은 실행기 세션도 역할과 무관한
// 전역 기본 모델을 상속한다.
//
// 이 모듈은 두 경계를 검사한다.
// 1) inspectStartCmdPolicy — 프로필 세션의 새 pane 생성에 --cmd가 있는가.
// 2) inspectCardSendIdentity — 카드 연결 send 대상의 현재 세대를 시작한 명령이
//    등록 실행기이고 모델이 지정됐는가. 판정은 마지막 stop 이후의 start 기록에서
//    현재 pane PID와 같은 기록의 cmd를 읽는다. 이전 세대의 신원은 소급하지 않는다.
// 둘 다 실패하면 닫힌다 — 붙여넣기·Enter·send 원장 기록 모두 없다.

import { describeCommand } from "./command-summary.mjs";
import { lateStopAt } from "./lifecycle-tail.mjs";

// 카드 발령을 받을 수 있는 실행기 — agent-runners.json의 등록 실행기와 같다. agy는 2026-10-14 [kyle]이 정식 등록했다.
export const AI_HARNESS_NAMES = new Set(["codex", "omo", "claude", "devin", "agy"]);

// 단일 셸 명령만 허용한다. 인용 문자열은 한 인자로 유지하고 셸 연산/확장은 거부한다.
export function commandWords(command) {
  if (typeof command !== "string") return null;
  const words = []; let word = "", quote = "", started = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === "\n" || c === "\r") return null;
    if (quote) {
      if (c === quote) { quote = ""; continue; }
      if (quote === '"' && /[$`\\]/.test(c)) return null;
      word += c; continue;
    }
    if (c === "'" || c === '"') { quote = c; started = true; continue; }
    if (/\s/.test(c)) {
      if (started) words.push(word);
      word = ""; started = false; continue;
    }
    if (/[;&|<>#()$`\\*?{}~]/.test(c)) return null;
    word += c; started = true;
  }
  if (quote) return null;
  if (started) words.push(word);
  return words;
}

// 명령 맨 앞의 환경 변수 대입(`이름=값 `의 연속)과 나머지를 원문 글자 그대로 가른다. 이름이 따옴표 밖에 있는 것만 대입이다
// (셸과 같다 — 이름째 감싼 낱말은 명령 이름이다). 값이 안전한지는 보지 않는다: 부르는 쪽이 commandWords로 읽는다.
export function splitEnvPrefix(command) {
  const text = typeof command === "string" ? command : "";
  const prefix = text.match(/^\s*(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|[^\s'"])*\s+)+/)?.[0] ?? "";
  return { prefix, rest: text.slice(prefix.length) };
}

// 시작 명령의 실행 파일 이름(경로를 뗀 글자, 따옴표는 셸처럼 벗긴다). 단일 명령으로 확실히 읽힐 때만 돌려주고, 셸 결합·확장·
// 닫히지 않은 따옴표처럼 commandWords가 거절하는 명령은 null이다. `sh -c 'claude …'`·`env … claude`는 감싼 쪽(sh·env)이 이름이다.
export function executableNameOf(cmd) {
  if (!commandWords(cmd)) return null;
  const word = commandWords(splitEnvPrefix(`${cmd.trim()} `).rest)?.[0] ?? "";
  const name = word.split("/").pop();
  return name && !/\s/.test(name) ? name : null;
}

// 원장 start의 harness 칸에 적고 화면에 보일 이름. 새 기록(describeStartCmd)과 과거 기록 읽기(startDisplay)가 같이 쓴다.
// 확실히 읽지 못하는 명령은 예전처럼 첫 낱말을 옮기되, 낱말을 통째로 감싼 따옴표만 벗긴다. 자동으로 키를 넣는 판정에는 쓰지 않는다
// (그 판정은 executableNameOf만 믿는다 — watch-roles.mjs harnessOf).
export function shownHarnessOf(cmd) {
  const sure = executableNameOf(cmd);
  if (sure) return sure;
  const rest = splitEnvPrefix(`${String(cmd ?? "").trim()} `).rest.trim();
  // 따옴표로 감싼 첫 낱말은 빈칸까지 한 낱말로 읽는다(`"/opt/my tools/claude" --settings "$HOME/s.json"`).
  // 이름에 빈칸이 남으면 명령 전체를 감싼 글이라 쓰지 않는다.
  const quoted = rest.match(/^(?:'([^']*)'|"([^"]*)")(?=\s|$)/);
  const quotedName = (quoted?.[1] ?? quoted?.[2] ?? "").split("/").pop();
  if (quotedName && !/\s/.test(quotedName)) return quotedName;
  const tokens = rest.split(/\s+/);
  const first = tokens.find(token => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) ?? "";
  return first.replace(/^(['"])(.*)\1$/, "$2").split("/").pop() || undefined;
}

function modelOf(args) {
  let model = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") break;
    if (["--help", "-h", "--version", "-V"].includes(args[i])) return null;
    if (args[i] === "--model" || args[i] === "-m") {
      const value = args[++i];
      if (!value || value.startsWith("-") || /\s/.test(value)) return null;
      model = value;
    } else if (args[i].startsWith("--model=")) {
      const value = args[i].slice(8);
      if (!value || value.startsWith("-") || /\s/.test(value)) return null;
      model = value;
    }
  }
  return model;
}

// ps의 실제 실행 인자에서 실행 파일 또는 Node/Bun 스크립트 자리만 확인한다.
// 프롬프트/주석에 등장하는 실행기 이름은 프로세스 신원이 아니다.
export function matchesAiProcess(args, harness, model) {
  const words = commandWords(args);
  if (!words) return false;
  const base = value => value?.split("/").pop();
  const executable = base(words[0]);
  const offset = executable === harness ? 1 :
    ["node", "bun", "nodejs"].includes(executable) &&
    [harness, `${harness}.js`, `${harness}.mjs`, `${harness}.cjs`].includes(base(words[1])) ? 2 : 0;
  return offset > 0 && (model === undefined || modelOf(words.slice(offset)) === model);
}

// 실행 명령에서 env 앞붙임(`env A=B`·`env -u X`·`A=B`)을 벗기고, 경로·`kadan-<실행기>` 래퍼를 실행기 이름으로 줄인다.
// 실행기 판정(start-brief)과 이어 열기 판정(conversation-ref)이 같은 정규화를 본다. 읽을 수 없으면 null.
export function normalizeAiCommand(cmd) {
  const words = commandWords(typeof cmd === "string" ? cmd.trim() : cmd);
  if (!words?.length) return null;
  let i = 0;
  if (words[i]?.split("/").pop() === "env") {
    for (i++; i < words.length; i++) {
      if (words[i] === "-u" || words[i] === "--unset") i++;
      else if (!words[i].startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) break;
    }
  }
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] ?? "")) i++;
  const base = words[i]?.split("/").pop() ?? "";
  if (!base) return null;
  const harness = base.startsWith("kadan-") && AI_HARNESS_NAMES.has(base.slice(6)) ? base.slice(6) : base;
  return { harness, args: words.slice(i + 1) };
}

// 프로필을 달고 새 pane을 만들 때는 실행 명령이 필수다. 살아있는 세대 재사용에는
// 새 프로세스가 없으므로 명령을 요구하지 않는다.
export function inspectStartCmdPolicy({ roleProfile, cmd, reusing = false } = {}) {
  if (roleProfile == null || reusing) return { ok: true };
  if (typeof cmd === "string" && cmd.trim()) return { ok: true };
  return {
    ok: false,
    reason: "profile-needs-cmd",
    message:
      `KADAN_PROFILE_NEEDS_CMD: 역할 프로필(${roleProfile}) 세션을 --cmd 없이 만들 수 없다 — ` +
      `--cmd '<실행기> --model <모델> ...'로 AI 실행 명령을 붙여라. 빈 셸 pane에 카드 지시가 ` +
      `붙여넣어지는 사고를 막는 경계다. 살아있는 세대의 재사용은 명령 없이 허용된다.`,
  };
}

// 카드 연결 send 대상의 AI 신원. entries는 원장 사건 목록, currentPid는 floor.pid의
// 실측값이다. 성공이면 {ok:true, harness, model}, 실패면 {ok:false, reason, message}.
// reason: no-ai-launch(현재 pane의 실행 명령 기록 없음) · not-ai(등록 실행기 아님) ·
// no-model(실행기지만 모델 미지정).
export function inspectCardSendIdentity({ entries, session, currentPid } = {}) {
  const generation = [];
  for (const [index, entry] of (entries ?? []).entries()) {
    if (entry?.kind === "stop" && entry.session === session) {
      if (!lateStopAt(entries, index)) generation.length = 0;
    }
    else if (entry?.kind === "start" && entry.session === session) generation.push(entry);
  }
  const panePid = String(currentPid ?? "");
  const live = panePid
    ? generation.filter(
        (e) => String(e.panePid ?? e.rottiePid ?? "") === panePid
      )
    : [];
  // 끄기 기록 없이(또는 늦게 적힌 채) 같은 PID로 새 명령을 띄웠으면 나중 것이 지금 세대다(lifecycle-tail.mjs의 세대 규칙과 같다).
  const launch = live.findLast((e) => typeof e.cmd === "string" && e.cmd.trim());
  if (!launch) {
    return {
      ok: false,
      reason: "no-ai-launch",
      message:
        `카드 전송 불가: ${session}의 현재 pane을 AI로 시작한 기록(--cmd)이 없다 — ` +
        `빈 셸이나 기록 없는 pane에는 카드를 보내지 않는다`,
    };
  }
  const parsed = launchIdentityOf(launch.cmd);
  if (parsed.reason === "unsafe-command") return {ok:false, reason:"unsafe-command", message:"카드 전송 불가: 단일 AI 실행 명령만 허용한다 (셸 결합·주석·확장 불가)"};
  if (parsed.reason === "not-ai") {
    return {
      ok: false,
      reason: "not-ai",
      harness: parsed.harness,
      message:
        `카드 전송 불가: ${session}의 시작 명령은 등록 AI 실행기(codex·omo·claude·devin·agy)가 ` +
        `아니다: ${describeCommand(launch.cmd)}`,
    };
  }
  if (parsed.reason === "no-model") {
    return {
      ok: false,
      reason: "no-model",
      harness: parsed.harness,
      message:
        `카드 전송 불가: ${session}의 시작 명령에 모델이 없다(--model/-m) — ` +
        `모델을 확인할 수 없는 AI 세션에는 카드를 보내지 않는다`,
    };
  }
  return { ok: true, harness: parsed.harness, model: parsed.model, launch };
}

// 실행 명령 하나에서 등록 실행기와 모델을 읽는다. 실패하면 사유만 돌려주고 문장은 호출자가 만든다.
// 카드 발령 신원(inspectCardSendIdentity)과 옛 세션 대조(dispatch-runner-guard)가 같은 판독을 쓴다.
export function launchIdentityOf(cmd) {
  const words = commandWords(cmd);
  if (!words) return {ok:false, reason:"unsafe-command"};
  return identityOfWords(words);
}

// 이미 낱말로 나눈 명령의 실행기·모델 판독(launchIdentityOf와 같은 규칙). 받은 배열은 바꾸지 않는다.
export function identityOfWords(input) {
  const words = [...input];
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  const executable = words.shift()?.split("/").pop() ?? "";
  // `kadan-<실행기>` 래퍼(예: ~/.kadan/bin/kadan-claude)는 인증 환경만 준비하고 실행기로 exec한다.
  // 붙여넣기 직전 실제 전경 프로세스가 그 실행기·모델인지 matchesAiProcess로 다시 확인한다.
  const wrapped = executable.startsWith("kadan-") ? executable.slice(6) : "";
  const harness = AI_HARNESS_NAMES.has(wrapped) ? wrapped : executable;
  if (!AI_HARNESS_NAMES.has(harness)) return {ok:false, reason:"not-ai", harness};
  const model = modelOf(words);
  if (!model) return {ok:false, reason:"no-model", harness};
  return {ok:true, harness, model};
}
