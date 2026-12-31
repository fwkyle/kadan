// 사람 선택 창 감시(kadan/work-watch-choice-dialog). 감시기가 이미 읽은 화면에 결정식 판정(src/choice-dialog.mjs)을 한 번 돌린다.
// 화면을 새로 읽지 않고 AI를 부르지 않는다. 계정 창 자동 선택(아래)을 빼면 키도 보내지 않는다.
//
//  - Claude 계정 창(`This session belongs to another account`): 처음 본 주기에 바로 다룬다. 조건이 맞으면 4번째
//    `Continue, and don't ask again for …`가 있으면 4번째(복사 없이 이어 가고 그 방향을 영구 저장 — 저장된 방향은
//    account-copy.off로 되돌릴 수 없다), 없으면 `Copy to <지금 계정> and continue`를 자동 선택하고(src/account-copy.mjs,
//    기본 세대당 1회, 다시 누르는 조건은 accountPairGate) 성공이면 원장 기록만 남긴다. 자동 선택을 안 했거나 실패했으면
//    직속 감독에게 알리고, 사용자에게는 그 주기의 역할을 묶어 한 통으로 알린다.
//  - 그 밖의 선택 창(❯ 목록 + 바닥 줄): 같은 창 지문이 CHOICE_DIALOG_CYCLES 주기 이어질 때만 직속 감독에게 알린다
//    (사람이 `/model`·`/resume` 목록을 잠깐 연 것과 구분). 키는 보내지 않는다.
//
// 대상: 감시기가 화면을 읽는 모든 역할(작업자·검수자·감독, 대기 표시·미발령 포함). 호출한 쪽이 excluded로 빼는 슈퍼감독·비서는
// 계정 창만 다룬다(2026-12-03 kyle): 자동 선택은 같은 조건으로 하고, 안 됐으면 역할별 경보 없이 사용자 묶음에만 담는다.
// 그들의 그 밖의 선택 창은 경보도 키도 없다.
// 상태는 감시기 메모리에만 둔다: 역할별 창 지문과 이어진 주기 수, 세대별 자동 선택 결과. 원장은 주기마다 다시 읽지 않는다 —
// 자동 선택의 세대당 1회는 계정 창을 처음 본 세션에 한해 이번 주기가 이미 읽은 entries에서 한 번 찾아 메모리에 둔다(감시기 재시작 대비).
// 비용: 주기당 역할 수 × 화면 한 장 훑기. 원장·역할이 10배여도 역할당 일정하다.
import fs from "node:fs";
import path from "node:path";
import { choiceDialog, noDialogTrace } from "./choice-dialog.mjs";
import { autoCopyAccount } from "./account-copy.mjs";
import { superProfiles, isSuperRole } from "./super-role.mjs";
import { watchLedgerHandle } from "./watch-ledger-handle.mjs";
import { SECRETARY } from "./mailbox.mjs";

export const CHOICE_DIALOG_KIND = "선택창";
export const CHOICE_DIALOG_CYCLES = 2;
// 사용자에게 가는 계정 창 묶음 경보. 역할(session)을 달지 않는다 — 달면 감시 범위 밖 역할의 경보처럼 매 주기 퇴역·재발송된다.
export const ACCOUNT_USER_ALERT_ID = "choice-dialog:account:user";
// 실제 계정 창 화면 표본을 남기는 개수 상한(진단 폴더). 2단계 창은 실측 표본이 없어 첫 발생들을 모은다.
export const ACCOUNT_COPY_SAMPLES = 20;
const SAMPLE_DIR = ["diagnostics", "account-copy"];
const CLAUDE = /^(?:kadan-)?claude$/iu;

const alertId = (session, kind, fingerprint) => `choice-dialog:${session}:${kind}:${fingerprint}`;
const generationOf = (seen) => `${seen.startedAt ?? ""}:${seen.pid ?? ""}`;
// 원장 줄의 시각: 문자열이고 읽히는 것만 쓴다(숫자·객체·null·빈 글·못 읽는 글은 NaN = 모름이라 같은 쌍을 막는다).
const ledgerTime = (t) => (typeof t === "string" ? Date.parse(t) : NaN);
const pairOf = (from, to) => (typeof from === "string" && from && typeof to === "string" && to ? { from, to } : { from: null, to: null });

// 안 A(2026-12-02 슈퍼감독 정책): 같은 세대라도 직전 결과가 accepted이고, 새로 뜬 계정 창의 (from, to)가
// 직전 accepted 기록의 (from, to)와 다를 때 1회 자동 선택을 다시 허용한다.
// 12-03 보강: `failed`·`result-unconfirmed`("누른 뒤 입력창이 돌아온 것을 확인 못 함")는 실패가 아니라 "모름"이라 accepted와 같이 본다
// (키는 끝까지 갔고, 화면이 곧바로 일로 넘어가 확인만 못 했을 수 있다). 원장 모양은 그대로이고 reason으로만 연다.
// 그 밖의 failed(enter-ignored·prompt-remains 등)·skipped·interrupted(시도 줄만 남음)·from/to 없는 옛 기록은 차단한다.
// 12-07 보강(같은 쌍 재허용): 같은 (from, to)도 직전이 accepted(시각 T)이고, 이 등장 직전에 이 감시기가 "계정 창 없음"을 마지막으로 본
// 시각 C가 T보다 SAME_PAIR_GAP_MS 이상 늦을 때만 1회 허용한다(중간 전환이 그 세션 기록에 안 남아 며칠 뒤 같은 쌍이 다시 뜬 경우).
// 창은 C와 처음 읽은 시각 사이 어느 때든 떴을 수 있어(잠든 공백·원장/카드 조회 실패로 건너뛴 순회) 가장 이른 가능 시각 C로 비교한다.
// 복사가 먹지 않아 창이 곧바로 다시 뜨는 고리는 C − T가 짧아 그대로 막힌다. T·C 중 하나라도 모르면 막는다.
export const SAME_PAIR_GAP_MS = 60 * 60_000;
const pressedOrUnknown = (outcome) => outcome?.result === "accepted"
  || (outcome?.result === "failed" && outcome.reason === "result-unconfirmed");
// 반환: null(차단) · "other"(다른 쌍 재허용) · "same"(같은 쌍 재허용). clearedAt: 이 등장 직전 "창 없음"을 마지막으로 본 시각(모르면 null).
function accountPairGate(outcome, account, clearedAt) {
  if (!pressedOrUnknown(outcome) || !outcome.from || !outcome.to) return null;
  const next = pairOf(account?.started, account?.now);
  if (!next.from) return null;
  if (outcome.from !== next.from || outcome.to !== next.to) return "other";
  const gap = Number.isFinite(clearedAt) && Number.isFinite(outcome.at) ? clearedAt - outcome.at : NaN;
  return outcome.result === "accepted" && gap >= SAME_PAIR_GAP_MS ? "same" : null;
}

// 판정 대상에서 빼는 역할(슈퍼감독·비서)인지 답하는 함수를 만든다. 슈퍼감독 프로필 표(start 기록의 roleProfile)는 원장 배열을 한 번 훑어 만들고,
// 원장 길이가 그대로인 동안 다시 만들지 않는다(원장은 뒤에만 붙는다) — 선택 창이 여러 순회 남아 있어도 순회마다 원장을 훑지 않는다.
// entries는 순회가 이미 읽은 원장 배열(거르지 않은 것)이다.
// 자유 세션(solo)도 뺀다: 사람이 직접 쓰는 창이라 일반 선택 창 경보를 만들지 않는다. 계정 창 자동 선택과 자동 선택 실패의
// 사용자 묶음 알림은 빼지 않은 역할과 똑같이 남는다(tick의 userOnly 갈래).
export function dialogExclusion() {
  let cache = null;
  const excluded = (role, parents, profiles) =>
    ["secretary", "solo"].includes(profiles.get(role)) || isSuperRole(role, parents, profiles);
  return (role, entries, parents) => {
    if (role === SECRETARY) return true;
    // 감시 수집 손잡이면 접어 둔 프로필 표를 바로 읽는다(길이로 캐시하지 않는다: 손잡이는 길이가 없다).
    if (watchLedgerHandle(entries)) return excluded(role, parents, superProfiles(entries));
    if (!cache || cache.length !== entries.length) cache = { length: entries.length, profiles: superProfiles(entries) };
    return excluded(role, parents, cache.profiles);
  };
}

// 화면 표본 파일. 선택 창 덩어리만 담긴다(account-copy.mjs의 screens: 창 밖 화면 글 없음, 메일 주소 꼴은 가림). 원장 홈 안(600)에만 쓰고
// 경로만 원장에 남긴다. 상한을 넘으면 쓰지 않는다.
export function writeAccountCopySample(home, { session, at, outcome }) {
  try {
    const dir = path.join(home, ...SAMPLE_DIR);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.readdirSync(dir).length >= ACCOUNT_COPY_SAMPLES) return null;
    const file = path.join(dir, `${new Date(at).toISOString().replace(/[:.]/gu, "-")}-${session}.txt`);
    const parts = Object.entries(outcome.screens ?? {}).map(([step, text]) => `===== ${step}\n${text}`);
    fs.writeFileSync(file, `${outcome.result} ${outcome.reason} keys=${outcome.keys.join(",")}\n${parts.join("\n")}\n`, { mode: 0o600 });
    return file;
  } catch { return null; }
}

export class ChoiceDialogWatch {
  // home: 원장 홈 경로 또는 그것을 주는 함수(끄기 파일·화면 표본 자리). 자동 선택을 실제로 할 때만 읽는다.
  // copy: 계정 창 키 전송 묶음 { read(role, pid), key(role, name, pid), paneLive(role, pid), sleep? } 또는 null(tmux가 아닌 바닥 — 자동 선택 없음).
  constructor({ record = () => {}, copy = null, home = null, sleep, now = Date.now, print = () => {}, writeSample = writeAccountCopySample } = {}) {
    Object.assign(this, { record, copy, home, sleep, now, print, writeSample });
    this.states = new Map();   // session → { fingerprint, cycles }
    this.restored = new Map(); // session → 재시작 전에 열려 있던 경보의 { at, handled, alert, stuck }. 첫 순회까지만 둔다
    this.shown = new Map();    // session → 마지막으로 읽힌 순회에 창이 보였을 때의 결과 { generation, handled, alert, stuck }
    this.attempts = new Map(); // session → { generation, outcome }
    this.scanned = new Map();  // session → 원장에서 그 세대의 기록을 이미 찾아본 세대(없었다)
    this.windows = new Map();  // session → { generation, shown, clearedAt }: 마지막 "계정 창 없음" 관찰 시각(세션당 작은 값)
  }

  // 감시기 재시작: 열려 있던 일반 선택 창 경보는 이미 CHOICE_DIALOG_CYCLES 주기를 채운 것이다. 이어 두지 않으면 첫 주기에 해소로 닫히고
  // 다음 주기에 같은 경보가 다시 울린다. 계정 창 경보와 사용자 묶음도 첫 순회의 화면을 못 읽을 때를 위해 이어 둔다(restored).
  // 비용: 열려 있던 선택 창 경보마다 그 경보의 마지막 기록 하나를 찾는다(감시기 수명당 한 번). 원장이 10배여도 손잡이는 색인 조회 한 번씩이다.
  seed(activeAlerts, entries = []) {
    const handle = watchLedgerHandle(entries);
    const timeOf = (id) => ledgerTime((handle ? handle.lastOf("alert", id)
      : entries.findLast((e) => e?.kind === "alert" && e.id === id))?.t);
    for (const alert of activeAlerts ?? []) {
      const hit = /^choice-dialog:(.+):(generic|account):([0-9a-f]+)$/u.exec(String(alert?.id ?? ""));
      if (!hit) continue;
      const [, session, dialog, fingerprint] = hit;
      if (dialog === "generic") this.states.set(session, { fingerprint, cycles: CHOICE_DIALOG_CYCLES });
      // 보류 표시는 경보 내용이 아니라 앞 감시기의 전송 상태다. 이어 두면 전달된 뒤의 기록에도 남아 다음 재시작이 또 보낸다.
      const { held: _held, holdCode: _holdCode, ...content } = alert;
      this.restored.set(session, { at: timeOf(alert.id), handled: true, alert: { ...content, dialog } });
    }
    const bundle = activeAlerts?.find((alert) => alert?.id === ACCOUNT_USER_ALERT_ID);
    let bundleAt; // 자기 경보가 없는 역할(슈퍼감독 등)이 있을 때만, 역할 수와 무관하게 한 번 찾는다
    for (const role of bundle?.dialogRoles ?? []) {
      const session = `kadan-${role}`, stuck = bundle.dialogReasons?.[role] ?? null;
      const own = this.restored.get(session) ?? { at: bundleAt ??= timeOf(bundle.id), handled: true, alert: null };
      this.restored.set(session, { ...own, stuck });
    }
  }

  // 재시작 전에 열려 있던 경보의 창 상태. 경보를 적은 뒤에 시작한 세대면(시각을 모를 때도) 잇지 않는다.
  restoredFor(session, seen) {
    const open = this.restored.get(session);
    return open && ledgerTime(seen.startedAt) <= open.at ? { ...open, generation: generationOf(seen) } : undefined;
  }

  // 세대당 1회(단, 직전 accepted·result-unconfirmed 뒤 다른 (from, to) 전환은 1회 재허용, 직전 accepted와 같은 (from, to)는 새로 뜬 창이
  // accepted 뒤 SAME_PAIR_GAP_MS 이상일 때만 재허용; 그 밖의 failed·skipped·interrupted는 차단).
  // 결과를 돌려준다: null(자동 선택 대상이 아님·이번 주기에 못 함 — 세대를 쓰지 않는다) 또는 { result, reason }.
  async copyOnce(session, seen, { entries, autoAllowed, dialog = null, clearedAt = null }) {
    const generation = generationOf(seen);
    // 알림·경보에는 계정 주소(from/to)를 싣지 않으므로 result·reason만 돌려준다.
    const again = (outcome) => (outcome.result === "accepted"
      ? { result: "skipped", reason: "already-attempted" }
      : { result: outcome.result, reason: outcome.reason });
    let prev = this.attempts.get(session);
    // 처음 본 화면이 fenceUnsure면 여기서 끝낸다: 다시 읽은 화면은 접힌 줄을 합쳐 누를 수 있는 창으로 보일 수 있다(tmux `-J`).
    // 원장 조회·화면 재읽기·키가 모두 없다. 이 세대에 이미 시도한 결과가 메모리에 있으면 그 이유를 먼저 쓴다.
    if (dialog?.fenceUnsure) {
      if (prev?.generation === generation && !accountPairGate(prev.outcome, dialog.account, null)) return again(prev.outcome);
      return this.copy && CLAUDE.test(String(seen.harness ?? "")) ? { result: "skipped", reason: "fence-unsure" } : null;
    }
    if (prev?.generation !== generation) {
      // 자동 선택을 아예 하지 않는 역할(키 묶음 없음·claude가 아님)은 원장도 찾아보지 않는다.
      if (!this.copy || !CLAUDE.test(String(seen.harness ?? ""))) return null;
      prev = null;
      // 감시기 재시작 대비: 이 세대의 마지막 기록이 원장에 있으면 from·to까지 복원한다. 시도 줄만 있고 결과 줄이 없으면 누르다 끊긴 것이다.
      // 세대마다 한 번만 찾아본다(없었다는 것도 기억한다 — 보류 중인 주기마다 원장 배열을 다시 훑지 않는다).
      // 찾아본 것으로 적는 것은 조회와 해석이 끝난 뒤다: 손잡이의 조회는 잠금(SQLITE_BUSY)으로 던질 수 있고, 그 주기만 건너뛴
      // 다음 주기에 이력을 다시 읽어야 한다(먼저 적으면 과거 실패 기록이 있는 세대를 기록 없음으로 보고 다시 누른다).
      if (this.scanned.get(session) !== generation) {
        // 손잡이면 그 세션의 기록만 종류 색인으로 읽는다(세대마다 한 번). 원장이 10배여도 그 세션의 기록 수만큼이다.
        const prior = (watchLedgerHandle(entries)?.kind(["account-copy"], { key: session }) ?? entries ?? [])
          .findLast((e) => e?.kind === "account-copy" && e.session === session
          && e.startedAt === (seen.startedAt ?? null) && String(e.pid) === String(seen.pid));
        if (prior) {
          const outcome = prior.result
            ? { result: prior.result, reason: prior.reason, ...pairOf(prior.from, prior.to), at: ledgerTime(prior.t) }
            : { result: "failed", reason: "interrupted", from: null, to: null };
          prev = { generation, outcome };
          this.attempts.set(session, prev);
        }
        this.scanned.set(session, generation);
      }
    }
    const gate = prev ? accountPairGate(prev.outcome, dialog?.account, clearedAt) : null;
    if (prev && !gate) return again(prev.outcome);
    if (!this.copy || !CLAUDE.test(String(seen.harness ?? ""))) return null;
    if (!autoAllowed) return null;
    // 누르기 직전 다시 읽은 화면이 직전 기록과 같은 (from, to)면 누르지 않는다(accepted와 result-unconfirmed 둘 다 — 이름은 옛 그대로).
    // 같은 쌍 재허용(gate "same")이면 이 비교도 같은 조건으로 연다 — 한쪽만 열면 실제로는 누르지 않는다.
    const previousAccepted = pressedOrUnknown(prev?.outcome) && gate !== "same"
      ? pairOf(prev.outcome.from, prev.outcome.to) : null;
    const base = { kind: "account-copy", by: "watch", role: seen.role, session, pid: seen.pid, startedAt: seen.startedAt ?? null };
    let outcome, home = null;
    try {
      home = typeof this.home === "function" ? this.home() : this.home;
      outcome = await autoCopyAccount({
        home, sleep: this.copy.sleep ?? this.sleep, now: this.now,
        previousAccepted: previousAccepted?.from ? previousAccepted : null,
        read: () => this.copy.read(seen.role, seen.pid),
        key: (name, verify) => this.copy.key(seen.role, name, seen.pid, verify),
        paneLive: () => this.copy.paneLive(seen.role, seen.pid),
        attempt: () => this.record({ ...base, phase: "attempt" }),
      });
    } catch (error) { outcome = { result: "failed", reason: "error", keys: [], screens: {}, error: error.message }; }
    // 방금 다시 읽은 화면에 창의 흔적이 없고 정상 입력창이 돌아왔다: 관찰한 창이 이미 지나간 것이다. 세대를 쓰지 않고 이번 주기는 넘어간다.
    if (!outcome) return { result: "vanished", reason: "screen-changed" };
    // 다시 읽은 화면이 직전 accepted와 같은 (from, to)로 바뀌어 있었다: 누르지 않고 기존 accepted 상태를 유지한 채 알린다.
    if (outcome.result === "skipped" && outcome.reason === "already-attempted") return { result: "skipped", reason: "already-attempted" };
    // 다시 읽은 화면이 계정 창으로도 사라진 화면으로도 읽히지 않는다(제목만 남음·덜 그려짐·확인 창이 남음·모르는 모양): 계정 창은 그대로다.
    // 누르지 않고 이번 주기에 알린다. 세대는 쓰지 않고 원장에도 남기지 않는다 — 누를 수 있는 모양이 되면 그때 누른다.
    // reason은 shape-unknown, 온전한 확인 창이면 confirm-waiting(사람이 고르는 중), 위쪽 코드 울타리의 짝이 확실하지 않으면 fence-unsure다.
    if (outcome.result === "unrecognized") return { result: "skipped", reason: outcome.reason };
    // 계정 창으로 관찰했는데 누르는 쪽에서 화면을 다시 읽지 못했다: 창이 사라진 것이 아니다. 누르지 않고 이번 주기에 알린다.
    // 세대는 쓰지 않고 원장에도 남기지 않는다(주기마다 같은 줄을 쌓지 않는다) — 다시 읽히면 그때 누른다.
    if (outcome.result === "unreadable") return { result: "skipped", reason: "screen-unreadable" };
    this.attempts.set(session, { generation,
      outcome: { result: outcome.result, reason: outcome.reason,
        ...pairOf(outcome.from, outcome.to), at: this.now() } });
    // 표본은 키를 실제로 보낸 시도만 남긴다(1·2단계 선택 창 덩어리). 계정 주소는 원장의 from/to에만 있다.
    const screenLog = outcome.keys.length > 0 && home ? this.writeSample(home, { session, at: this.now(), outcome }) : null;
    try {
      this.record({ ...base, result: outcome.result, reason: outcome.reason, keys: outcome.keys,
        ...(outcome.from ? { from: outcome.from, to: outcome.to } : {}), ...(screenLog ? { screenLog } : {}) });
    } catch (error) { this.print(`[watch] 계정 창 자동 선택 기록 실패: ${error.message}`); }
    this.print(`[감시sh] 계정 창 자동 선택 ${session}: ${outcome.result}(${outcome.reason}) 키 ${outcome.keys.length}개`);
    return { result: outcome.result, reason: outcome.reason };
  }

  // 계정 창이 "새로 떴는지" 가리는 메모리 상태. 이 감시기가 그 세션을 살아 있고·화면을 읽었고·계정 창 흔적이 전혀 없는 상태로 본
  // 마지막 시각 clearedAt만 둔다. 창은 그 시각과 처음 읽은 시각 사이 어느 때든 떴을 수 있으므로 비교는 clearedAt으로 한다.
  // 세션이 관찰에서 빠진 주기·화면을 못 읽은 주기·PID가 다른 주기·다른 선택 창은 상태를 지워 clearedAt이 모름(null)이 된다.
  // 순회 자체를 건너뛴 경우(잠든 공백·원장/카드 조회 실패)는 tick이 불리지 않아 상태가 그대로이고, clearedAt은 공백 앞의 시각으로 남는다.
  trackWindow(session, seen, dialog, at = null) {
    const generation = generationOf(seen);
    const before = this.windows.get(session)?.generation === generation ? this.windows.get(session) : null;
    // fenceUnsure 창은 상태를 지운다(아래 else): 이 창을 본 것이 같은 쌍을 다시 누르는 근거가 되면 안 된다.
    if (dialog?.kind === "account" && !dialog.fenceUnsure) {
      if (!before?.shown) this.windows.set(session, { generation, shown: true, clearedAt: before?.clearedAt ?? null });
    } else if (!dialog && noDialogTrace(seen.screen)) {
      this.windows.set(session, { generation, shown: false, clearedAt: at ?? this.now() });
    } else this.windows.delete(session);
  }

  // observations: 이번 순회에 읽은 화면(collectRoles). excluded(role): 계정 창만 다루고 감독 경보를 만들지 않는 역할(슈퍼감독·비서)
  // — 창을 본 세션에만 부른다.
  // at: 이번 순회의 시각(ms). 주면 "창 없음" 관찰 시각에 그대로 쓰고 시계를 따로 부르지 않는다(순회당 시계 호출 수를 늘리지 않는다).
  // autoAllowed: 자동 행동 보류(정기 대조) 중이면 false — 누르지 않고 알림으로 간다(세대를 쓰지 않아 보류가 풀리면 누른다).
  // 살아 있는 같은 세대(PID·시작 시각)의 화면만 못 읽은 순회는 창이 닫힌 것이 아니라 모르는 것이다: 마지막으로 읽힌 순회의 창 상태와
  // 이미 낸 경보를 그대로 넘긴다(버리면 '해결됨' 뒤 같은 경보가 다시 울린다). 주기 수는 세지 않고 키도 누르지 않는다.
  // 반환: alerts(이번 주기에 열려 있는 경보), sessions(선택 창이 보인 모든 세션 — 감시기가 글을 넣지 않을 창),
  //       handled(경보를 냈거나 자동 선택한 세션 — 같은 화면의 정체·멈춤·감시AI 경로에서 뺀다).
  async tick({ observations, entries = [], elapsedMs = 0, intervalMs = 0, excluded = () => false, autoAllowed = true,
    at = null, slept = intervalMs > 0 && elapsedMs > intervalMs * 3 }) {
    const sessions = new Set(), handled = new Set(), alerts = [], accounts = [];
    const states = new Map(), shown = new Map(), stuck = [], reasons = [];
    const keep = (session, seen, { handled: done = false, alert = null, stuck: reason } = {}) => {
      shown.set(session, { generation: generationOf(seen), handled: done, alert, stuck: reason });
      if (done) handled.add(session);
      if (alert) alerts.push(alert);
      if (reason !== undefined) stuck.push(seen.role);
      if (reason) reasons.push([seen.role, reason]);
    };
    for (const [session, seen] of observations) {
      const unreadable = seen?.alive !== true || typeof seen.screen !== "string" || seen.screen.trim() === "";
      const otherPid = seen?.expectedPid != null && String(seen.pid) !== String(seen.expectedPid);
      if (unreadable || otherPid) {
        this.windows.delete(session);
        const before = this.shown.get(session) ?? this.restoredFor(session, seen ?? {});
        if (seen?.alive === true && !otherPid && before?.generation === generationOf(seen)) {
          sessions.add(session);
          keep(session, seen, before);
          if (this.states.has(session)) states.set(session, this.states.get(session));
        }
        continue;
      }
      const dialog = choiceDialog(seen.screen);
      this.trackWindow(session, seen, dialog, at);
      if (!dialog) continue;
      sessions.add(session);
      const userOnly = excluded(seen.role);
      if (dialog.kind === "account") { accounts.push({ session, seen, dialog, userOnly }); continue; }
      if (userOnly) { keep(session, seen); continue; }
      const before = this.states.get(session);
      // 잠든 공백 뒤의 첫 주기는 세지 않는다(잠들기 전에 연 목록이 깨어나자마자 울리지 않게).
      const cycles = before?.fingerprint === dialog.fingerprint ? before.cycles + (slept ? 0 : 1) : 1;
      states.set(session, { fingerprint: dialog.fingerprint, cycles });
      if (cycles < CHOICE_DIALOG_CYCLES) { keep(session, seen); continue; }
      keep(session, seen, { handled: true, alert: { id: alertId(session, "generic", dialog.fingerprint),
        kind: "선택창", level: "AMBER", role: seen.role, session, dialog: "generic", line: dialog.line, cycles } });
    }
    // 계정 창: 역할마다 따로 누른다(창이 서로 달라 함께 기다려도 된다 — 한 주기가 역할 수만큼 길어지지 않는다).
    const outcomes = await Promise.all(accounts.map(({ session, seen, dialog }) => this.copyOnce(session, seen,
      { entries, autoAllowed, dialog, clearedAt: this.windows.get(session)?.clearedAt ?? null })));
    accounts.forEach(({ session, seen, dialog, userOnly }, i) => {
      const copy = outcomes[i];
      // 자동 선택으로 지나간 창은 다음에 화면을 못 읽어도 이어 두지 않는다(열린 경보가 없다).
      if (copy?.result === "accepted" || copy?.result === "vanished") { handled.add(session); return; }
      // 슈퍼감독·비서는 세션 달린 역할별 경보를 만들지 않는다: 알림은 세션 없는 사용자 묶음 한 통뿐이다.
      keep(session, seen, { handled: true, stuck: copy?.reason ?? null, alert: userOnly ? null
        : { id: alertId(session, "account", dialog.fingerprint), kind: "선택창", level: "AMBER", role: seen.role, session,
          dialog: "account", line: dialog.line, ...(copy ? { copy } : {}) } });
    });
    // 위 자동 선택의 원장 조회가 던지면 이 순회는 건너뛴다. 그때 앞 순회의 상태가 남도록 끝난 뒤에만 바꾼다.
    this.states = states;
    this.shown = shown;
    this.restored = new Map();
    for (const memo of [this.attempts, this.scanned, this.windows]) {
      for (const session of memo.keys()) if (!observations.has(session)) memo.delete(session);
    }
    // dialogReasons: 역할 → copyOnce가 돌려준 reason(자동 선택 대상이 아니거나 보류 중이면 칸이 없다). 계정 주소는 싣지 않는다.
    if (stuck.length > 0) {
      alerts.push({ id: ACCOUNT_USER_ALERT_ID, kind: "선택창", level: "AMBER", dialog: "account-user",
        dialogRoles: stuck.sort(), dialogReasons: Object.fromEntries(reasons) });
    }
    return { alerts, sessions, handled };
  }
}
