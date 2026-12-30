// 명령 공용 바닥 함수 — 오류 종료·세션 이름·화면 글자 정리·최근 시작 기록 (HW-3-impl: cli.mjs에서 옮김)
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readMailBody, ledgerBy, readLedger } from "./ledger.mjs";

export function recentSends(entries) {
  // 카드 제목은 plan 줄에만 있다. 우편함에서 id만 보면 무슨 카드인지 모른다 (2026-09-06).
  const titles = new Map();
  for (const entry of entries) {
    if (entry?.kind === "plan" && entry.taskId && entry.title) titles.set(entry.taskId, entry.title);
  }
  return entries
    .filter((entry) => entry?.kind === "send")
    .slice(-20)
    .reverse()
    .map((entry) => ({
      at: entry.t,
      by: ledgerBy(entry),
      role: entry.role ?? "모름",
      taskId: entry.taskId ?? "-",
      ...(entry.taskId && titles.has(entry.taskId) ? { title: titles.get(entry.taskId) } : {}),
      ...(entry.preview ? { preview: entry.preview } : {}),
      ...(entry.digest ? { digest: entry.digest } : {}),
      ...(entry.digest && readMailBody(entry.digest) ? { body: readMailBody(entry.digest) } : {}),
      bytes: entry.bytes ?? null,
    }));
}

export const die = (message, code = 1) => {
  console.error(`오류: ${message}`);
  process.exit(code);
};

// 역할 이름의 정규화한 꼴(세션 이름에서 머리말을 뺀 것). 빈 이름에서도 죽지 않고 ""를 돌려준다.
export const canonicalRoleName = role => String(role)
  .trim()
  .replace(/[^\p{L}\p{N}\p{Extended_Pictographic}_-]+/gu, "-")
  .replace(/^-+|-+$/g, "");
export const EMPTY_ROLE_NAME = "역할 이름이 비어 있거나 부적합하다";

export function sessionName(role) {
  const safe = canonicalRoleName(role);
  if (!safe) die(EMPTY_ROLE_NAME);
  return `kadan-${safe}`;
}

// 시작 기록이 한 번이라도 있거나 활성 책임 관계(계층표)에 있는 역할만 아는 역할이다. 오타를 조용히 저장하지 않으려는 구분.
export function isKnownRole(entries, hierarchy, role) {
  const session = sessionName(role);
  if (entries.some(e => ['start', 'stop'].includes(e.kind) && (e.session === session || e.role === role))) return true;
  return hierarchy != null && (Object.hasOwn(hierarchy, role) || Object.values(hierarchy).includes(role));
}

export function stripAnsi(text) {
  return text
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
    // Rottie는 렌더된 화면이 아니라 원시 TUI 스트림을 준다. 절대 커서 이동을 그냥
    // 지우면 완료 줄과 다음 입력 프롬프트가 붙으므로 줄 경계로 보존한다(2026-08-30).
    .replace(/\x1b\[[0-9;?]*[Hf]/g, "\n")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "");
}

export function tailLines(text, count) {
  const lines = text.split("\n");
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return lines.slice(-count).join("\n");
}

export function digest(text) {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

// entries를 주면 호출자가 이미 읽은 원장을 쓴다. 인자 없는 호출(start 등)은 지금처럼 새로 읽는다.
export function lastStartFor(session, entries = readLedger()) {
  const starts = entries.filter(
    (entry) => entry.kind === "start" && entry.session === session
  );
  return starts[starts.length - 1] || null;
}

export function recordedPid(entry) {
  return entry?.panePid ?? entry?.rottiePid ?? null;
}

export function normalizeFloorRead(value) {
  if (typeof value === "string") {
    return {
      text: value,
      cursor: null,
      gap: null,
      incremental: false,
    };
  }
  return {
    text: value?.text ?? "",
    cursor: value?.cursor ?? null,
    gap: value?.gap ?? null,
    incremental: value?.incremental === true,
  };
}
// `--옵션=값` 표기는 받지 않는다. parseFlags가 `옵션=값`을 통째로 옵션 이름으로 읽고 뒤 인자까지 삼켜, 모르는 옵션을 거르지 않는
// 명령에서 조용히 넘어가거나 엉뚱한 본문이 나갔다(KDN-TODO-765). `--` 뒤는 다른 명령의 인자라 보지 않는다.
// 이미 자기 문구와 종료 코드로 거절하는 명령은 그대로 둔다. 값은 비밀일 수 있어 문구에 넣지 않는다.
const refusesEqualsItself = (command, sub) => command === "work" ||
  (command === "runners" && ["block", "unblock"].includes(sub)) || (command === "senior" && sub === "cleanup");
export function rejectEqualsFlags(command, argv) {
  if (refusesEqualsItself(command, argv[0])) return;
  const end = argv.indexOf("--");
  const found = (end < 0 ? argv : argv.slice(0, end)).find(arg => /^--[^\s=]*=/.test(arg));
  if (found === undefined) return;
  const flag = found.slice(0, found.indexOf("="));
  die(`${flag}=값 형태는 받지 않습니다. 띄어 쓰세요: ${flag} <값> (값이 없는 옵션은 ${flag}만)`, 2);
}

export function sleepMs(ms) { if (ms > 0) spawnSync("sleep", [String(ms / 1000)]); }

// booleans: 명령별로만 불리언인 옵션 이름(예: discord send의 quiet). 같은 이름이 다른 명령에서는 값을 받는다(wait --quiet 초).
// switches: 값 없이 쓰는데 위 불리언 목록에는 없는 옵션 이름. 뒤 낱말을 값으로 읽는 것은 그대로 두고, 바로 뒤의 `-h`만 삼키지 않는다
// (`runners model … --remove -h`가 도움말이 아니라 실제로 지우지 않게). 값을 받는 옵션 뒤의 `-h`(`--reason -h`)는 값이다.
export function parseFlags(argv, {booleans = [], switches = []} = {}) {
  const flags = {};
  const rest = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    // `--` 뒤는 다른 명령의 인자라 해석하지 않고 그대로 넘긴다(kadan limit run, 2026-10-02 [kyle]).
    if (arg === "--") { rest.push(...argv.slice(index)); break; }
    if (
      arg === "--raw" || arg === "--hidden" || arg === "--user-notify" || arg === "--help" ||
      arg === "--writers-stopped" || arg === "--at-boundary" || arg === "--source-ended" ||
      arg === "--force-no-card" || arg === "--expect-reply" || arg === "--reply-final" || arg === "--keep-turn" || arg === "--all" ||
      arg === "--unread" || arg === "--mailbox" || arg === "--dry-run" || arg === "--close-card" || arg === "--inherit-mail" || arg === "--previous-generations" ||
      arg === "--once" || arg === "--stdin" || arg === "--archive" ||
      arg === "--from-screen" || arg === "--next-block" || arg === "--no-prompt" || arg === "--auto" ||
      arg === "--apply" || arg === "--manual" || arg === "--force" ||
      booleans.some(name => arg === `--${name}`)
    ) {
      flags[arg.slice(2)] = true;
    } else if (arg === "-h") {
      flags.help = true;
    } else if (arg.startsWith("--")) {
      const name = arg.slice(2);
      let value;
      if (index + 1 < argv.length && !argv[index + 1].startsWith("--") && !(argv[index + 1] === "-h" && switches.includes(name))) {
        value = argv[++index];
      } else {
        value = true;
      }
      if (Object.hasOwn(flags, name)) {
        flags[name] = Array.isArray(flags[name])
          ? [...flags[name], value]
          : [flags[name], value];
      } else {
        // `flags['__proto__'] = v`는 값이 객체가 아니면 속성을 만들지 않고 사라진다. 자기 속성으로 정의해 Object.keys(flags)에 보이게 한다.
        Object.defineProperty(flags, name, {value, writable: true, enumerable: true, configurable: true});
      }
    } else {
      rest.push(arg);
    }
  }
  return { flags, rest };
}
