// Why: kyle이 Claude 로그인 계정을 바꾸면 claude 역할마다 `This session belongs to another account` 창이 뜨고, 사람이 역할마다
// `Copy to <지금 계정> and continue`를 직접 눌러야 이어갔다(계정 전환 한 번에 수십 개). kyle 승인(2026-12-01 "자동 클릭 ㄱㄱ", 2단계 "A ㄱㄱ")으로
// 감시기가 이 창 하나에 한해 그 선택을 대신 누른다. 폴더 신뢰 창 자동 통과(src/trust-accept.mjs, #418)와 같은 모양이다:
// 조건이 하나라도 어긋나면 키를 더 보내지 않고 멈추며, 결과는 원장 `account-copy` 사건으로 남는다.
//
// 고르는 줄(kyle 결정 2026-12-07 "방향 전환을 영구 저장 -> 이걸로해"): 4번째 `Continue, and don't ask again for <처음> → <지금>`이
// 있으면 4번째(대화를 복사하지 않고 원래 대화를 새 계정으로 이어 가며 그 방향을 저장 — 그 방향의 창은 다시 뜨지 않는다),
// 없으면 `Copy to <지금> and continue`(새 계정에 사본, 원본은 처음 계정에 남는다).
// 어느 쪽이든 대화 기록과 Claude가 읽은 파일이 새 계정에 공유된다(2단계 확인 창의 문구). 끄기: `$KADAN_HOME/account-copy.off`.
// 이미 저장된 방향은 창이 뜨지 않으므로 끄기 파일의 영향 밖이다.
// 다른 선택 창(승인·권한·일반 선택)에는 쓰지 않는다 — 그쪽은 알림만이다(src/watch-choice-dialog.mjs).
//
// 절차(창 모양 근거는 src/choice-dialog.mjs):
//  1단계 계정 창: 선택 목록에서 `Copy to <X> and continue` 줄이 정확히 하나이고 X가 같은 창의 `Logged in as <Y>`의 Y와 같을 때만.
//    고를 줄은 ACCOUNT_CHOICE(지금 `remember`, 4번째가 없는 창이면 Copy)다. 지금 ❯ 줄과 그 줄의 차이만큼 필요한 쪽(위·아래) 화살표를 한 번씩 보내고,
//    보낼 때마다 화면을 다시 읽어 ❯가 한 줄 옮겨 갔는지 본다.
//    ❯가 그 줄에 있는 것을 다시 읽어 확인한 뒤에만 Enter. `Exit Claude Code`·`Change login` 줄에서는 Enter를 보내지 않는다.
//  2단계 확인 창 — 4번째를 골랐으면 `Continue this session as <Y>?`(본문에 처음·지금 계정 쌍), Copy면 `Copy this session to <Y>?`:
//    고른 선택지의 창이고 제목(과 4번째 창 본문)의 계정이 1단계와 같고 선택지가 `Continue`·`Go Back` 둘뿐일 때만.
//    기본 선택은 `Go Back`이라 ❯를 `Continue`로 옮긴다(위/아래 중 필요한 쪽 1번). `Continue`는 창이 뜬 뒤 0.5초 동안 눌리지 않으므로
//    (실행 파일의 armAfterMs 500) 창을 처음 본 뒤 그보다 오래 기다리고, ❯가 `Continue`에 있는 것을 다시 읽어 확인한 뒤에만 Enter.
//    확인 창을 알아보지 못하면(다른 모양·다른 판, 모르는 줄이 낀 창) 넘어간 것으로 치지 않고 failed다 — 그 화면의 모양을 표본으로 남겨 사람이 본다.
//  끝 확인: 화면 끝에 계정 창·확인 창 제목이 없고(choiceDialog) 화면에 창의 흔적이 한 줄도 없으며, (1) 화면 끝이 정상 입력창(가로선 사이의 ❯)이거나
//    (2) 화면 끝에 일하는 표시(응답 생성 중, src/watch-status-line.mjs의 readStatusLine)가 있을 때 accepted다 — 넘어간 세션이 곧바로 일을 이어 가는 경우.
//    (2)는 그 진행 줄이 화면의 마지막 출력 줄(입력창 위, 빈 줄·가로선·제목 줄 제외)일 때만이다 — 아래에 더 새 출력이 있으면 지나간 줄이다.
//    (2)도 창 제목 검사와 흔적 검사를 먼저 통과해야 한다: 창이 남아 있으면 위쪽 기록에 일하는 표시가 있어도 성공이 아니다. 그 밖의 일부만 남은 화면·모르는 화면은
//    기다렸다가 끝까지 그대로면 failed다(성공으로 닫지 않는다).
//
// 판정 원칙(2026-12-01 재검수 뒤): 누름은 덩어리 전체가 아는 줄뿐일 때만(strict), 막기·알림은 넓게, 성공은 긍정 근거만, 표본 글자는 strict만.
//
// 키 한 개마다의 확인(검수 2026-12-01 중요 1): 키는 `key(name, verify)`로 보낸다. 받는 쪽(바닥의 전용 키 함수)은 세션 생존·pane PID·기록보기·
// 사람 입력 검사를 모두 통과한 **뒤, 키를 보내기 바로 앞**에서 verify()를 부른다. verify는 화면을 다시 읽어 그 키가 눌릴 줄이 기대한 줄일 때만
// 통과시키고, 아니면 던져서 그 키를 막는다(검사하는 사이에 ❯ 줄이나 창이 바뀐 경우). 화살표를 다시 보낼 때도 같은 확인을 거친다.
// 받아들인 한계: 그 마지막 읽기와 실제 키 전달 사이(tmux 명령 두 번, 수 ms)에 화면이 바뀌는 것은 막지 못한다.
// 끄기 파일도 시작할 때뿐 아니라 verify에서 화면 확인 뒤에 다시 본다(2026-12-07 검수: 4번째의 마지막 Enter는 되돌릴 수 없는 저장이라
// 진행 중에 둔 파일이 다음 키부터 막아야 한다). 보낸 키가 없으면 skipped(switch-off), 있으면 failed(switch-off-midway)다.
// 키가 먹지 않은 것(❯가 안 움직임)은 한 번만 기다렸다 다시 보낸다 — 이 창은 밀려 들어온 키를 잠깐 버린다(`Not answered yet · wait a second`).
// 화살표는 Enter 없이 선택을 바꾸지 않으므로 다시 보내도 안전하다. Enter는 다시 보내지 않는다.
import fs from "node:fs";
import path from "node:path";
import { accountSwitchDialog, accountCopyConfirm, choiceDialog, confirmKind, dialogSample, emailPair,
  lastOutputLine, noDialogTrace, normalPromptAtEnd, rememberLine } from "./choice-dialog.mjs";
import { readStatusLine } from "./watch-status-line.mjs";

export const ACCOUNT_COPY_OFF = "account-copy.off";
// 계정 창에서 고를 선택지: "copy"(`Copy to <X> and continue`) 또는 "remember"(2.1.337의 4번째 `Continue, and don't ask again for …`,
// 4번째가 없는 창이면 copy). "remember"는 copy에 저장을 더한 것이 아니다(2.1.337 코드): 대화를 복사하지 않고 원래 대화를 새 계정으로
// 이어 가며, 전역 설정 `approvedAccountMoves`에 그 방향을 저장해 앞으로 그 방향의 창이 아예 뜨지 않는다. 바꾸는 것은 사용자 결정이다.
export const ACCOUNT_CHOICE = "remember";
// 2단계 창의 Continue가 눌리기 시작하는 시간(실행 파일 값 500ms)에 여유를 더한 값. 창을 처음 본 뒤 이만큼 지나야 Enter를 보낸다.
export const CONFIRM_ARM_MS = 800;
// 끝 확인에서 입력창·일하는 표시가 돌아오기를 기다리는 횟수와 간격(합 10초). 실제로 넘어가는 데 걸리는 시간은 재 보지 못했다:
// 짧으면 성공한 선택을 실패로 알리고(역할마다 헛경보 1통) 길면 순회가 그만큼 늦어진다. 역할별로 함께 기다리므로 순회는 역할 수만큼 길어지지 않는다.
export const DONE_TRIES = 20, DONE_INTERVAL_MS = 500;
const SCREEN_CHANGED = "KADAN_ACCOUNT_SCREEN_CHANGED";
const SWITCHED_OFF = "KADAN_ACCOUNT_SWITCHED_OFF";

// 끄기 파일이 있는가. 없다고 확인된 때(ENOENT)만 거짓이다 — 권한 등으로 확인하지 못하면 꺼진 것으로 쳐서 누르지 않는다.
// existsSync는 확인 실패도 "없음"으로 답해 쓰지 않는다.
function switchedOff(home) {
  const flag = path.join(home, ACCOUNT_COPY_OFF);
  try { fs.lstatSync(flag); } catch (error) { return error?.code !== "ENOENT"; }
  return true;
}

// 반환: 창이 사라졌으면(창의 흔적이 없고 정상 입력창이 돌아옴) null(원장에 남기지 않는다). 화면을 읽지 못했으면 { result: 'unreadable' },
// 읽었지만 계정 창으로도 사라진 화면으로도 볼 수 없으면 { result: 'unrecognized' } — 둘 다 키 없이 그 주기에 알리는 쪽이다.
// 계정 창이면 { result: accepted|skipped|failed, reason, keys: 실제로 보낸 키 목록, from, to, screens: { account, confirm?, after? } }.
// screens는 선택 창 덩어리만 담는다(dialogSample: 창 밖의 화면 글은 버리고 메일 주소 꼴은 가린다).
// deps(모두 이 세션 하나에 묶여 있다):
//   read()             화면 문자열. 실패하면 던진다.
//   key(name, verify)  Up·Down·Enter 한 개. 생존·pane PID·기록보기·사람 입력 검사를 통과한 뒤 보내기 바로 앞에서 verify()를 부르고,
//                      verify가 던지면 보내지 않는다. 검사에 걸리면 던진다(error.code).
//   paneLive()         같은 세션·같은 pane PID·살아 있는 pane이면 true.
//   attempt()          첫 키 직전에 한 번 부른다(원장에 시도를 남긴다). 던지면 키를 보내지 않는다 — 세대당 1회를 기록 없이 넘기지 않는다.
//   previousAccepted   같은 세대의 직전 accepted(또는 result-unconfirmed) 기록의 { from, to } 또는 null. 다시 읽은 화면의 (from, to)가 이와 같으면 키를 보내지 않고 already-attempted.
//                      부르는 쪽(watch-choice-dialog.mjs)이 "accepted 뒤 60분 넘어 새로 뜬 같은 쌍 창"을 다시 허용할 때는 null로 넘겨 이 차단도 같이 연다.
//   sleep(ms)          기다림(Promise). now() 지금 시각(ms).
export async function autoCopyAccount({ home, read, key, paneLive, attempt = () => {}, sleep, now = Date.now,
  previousAccepted = null, choice = ACCOUNT_CHOICE,
  stepMs = 300, retryMs = 1200, settleMs = 1000, armMs = CONFIRM_ARM_MS, tries = 10, intervalMs = 300,
  doneTries = DONE_TRIES, doneIntervalMs = DONE_INTERVAL_MS } = {}) {
  let screen;
  try { screen = read(); } catch { return { result: "unreadable", reason: "screen-unreadable", keys: [], screens: {} }; }
  // 빈 화면·공백뿐인 화면도 읽지 못한 것이다(tmux 바닥은 조회 실패를 빈 글자로 준다). "계정 창이 아님"으로 합치지 않는다.
  if (typeof screen !== "string" || screen.trim() === "") return { result: "unreadable", reason: "screen-unreadable", keys: [], screens: {} };
  // 위쪽 코드 울타리의 짝이 확실하지 않은 창(계정·확인·제목만)은 누르지 않고 알리기만 한다. 세대도 쓰지 않는다(KDN-TODO-552).
  if (choiceDialog(screen)?.fenceUnsure) return { result: "unrecognized", reason: "fence-unsure", keys: [], screens: {} };
  const dialog = accountSwitchDialog(screen);
  // 계정 창으로 읽히지 않을 때 "창이 사라졌다"고 답하는 것은 긍정 근거가 있을 때뿐이다(원칙 E·C): 창의 흔적이 없고 화면 끝이 정상 입력창이다.
  // 제목이나 창의 줄이 남았거나 모양을 모르면 사라진 것이 아니다 — 누르지 않고 "모양 모름"으로 돌려줘 그 주기에 알리게 한다.
  // 온전한 확인 창이면 사람이 직접 고르는 중으로 보고 이유만 다르게 돌려준다(누르지 않는 것은 같다).
  if (!dialog) {
    if (normalPromptAtEnd(screen)) return null;
    const reason = accountCopyConfirm(screen)?.strict ? "confirm-waiting" : "shape-unknown";
    return { result: "unrecognized", reason, keys: [], screens: {} };
  }
  if (previousAccepted?.from && previousAccepted?.to && dialog.started === previousAccepted.from && dialog.now === previousAccepted.to) {
    return { result: "skipped", reason: "already-attempted", keys: [], screens: {} };
  }
  const keys = [], screens = { account: dialogSample(screen) };
  const outcome = (result, reason) => ({ result, reason, keys, from: dialog.started, to: dialog.now, screens });
  if (switchedOff(home)) return outcome("skipped", "switch-off");
  if (dialog.differsBy !== "account" || dialog.nowLabel !== "Logged in as") return outcome("skipped", "not-account-login");
  // 덩어리에 모르는 줄이 하나라도 있거나 선택지가 Exit·Change login·Copy(+4번째)가 아닌 창은 알리기만 하고 누르지 않는다.
  // 4번째 줄의 계정이 계정 줄과 다른 창도 어느 줄도 누르지 않는다(고를 줄이 copy여도).
  if (dialog.rememberMismatch) return outcome("skipped", "continue-account-mismatch");
  if (!dialog.strict || !dialog.copy) return outcome("skipped", "footer-unknown");
  if (dialog.copy.account !== dialog.now) return outcome("skipped", "copy-account-mismatch");

  let started = false;
  const reread = () => { try { const text = read(); return typeof text === "string" ? text : null; } catch { return null; } };
  // 키 한 개. expect(지금 화면)가 참일 때만 보낸다 — 확인은 받는 쪽이 모든 검사를 마친 뒤 보내기 바로 앞에서 부른다.
  // 거절되면 그 결과를 돌려준다(화면이 바뀌었으면 failed, 보낸 키가 없고 사람 입력 때문이면 skipped, 그 밖은 failed).
  const send = (name, expect) => {
    if (!started) {
      try { attempt(); } catch { return outcome("skipped", "ledger-unavailable"); }
      started = true;
    }
    let verified = false;
    try {
      key(name, () => {
        verified = true;
        if (!expect(reread())) throw Object.assign(new Error("키를 보내기 직전 화면이 기대와 다르다"), { code: SCREEN_CHANGED });
        if (switchedOff(home)) throw Object.assign(new Error("자동 선택이 꺼졌다"), { code: SWITCHED_OFF });
      });
    } catch (error) {
      if (error?.code === SCREEN_CHANGED) return outcome("failed", "screen-changed");
      if (error?.code === SWITCHED_OFF) {
        return keys.length === 0 ? outcome("skipped", "switch-off") : outcome("failed", "switch-off-midway");
      }
      const human = error?.code === "KADAN_HUMAN_ACTIVE" || error?.code === "KADAN_HUMAN_ACTIVITY_UNKNOWN";
      return outcome(keys.length === 0 && human ? "skipped" : "failed", human ? "human-active" : "key-refused");
    }
    keys.push(name);
    // 받는 쪽이 보내기 직전 확인을 부르지 않았다면 연결이 잘못된 것이다. 확인 없이 더 누르지 않는다.
    return verified ? null : outcome("failed", "unverified-key");
  };
  // 화살표 한 번: before(화면)가 참일 때만 보내고, 보낸 뒤 다시 읽어 after(화면)가 'moved'면 통과, 'same'이면 한 번만 기다렸다 다시 보낸다
  // (다시 보낼 때도 before를 거친다). 기다리는 사이 앞 화살표가 늦게 먹었을 수 있어, 다시 보내기 전에 한 번 더 읽어
  // 이미 'moved'면 보내지 않고 통과한다. 그 밖은 화면이 바뀐 것이다.
  const arrow = async (name, before, after) => {
    for (let round = 0; round < 2; round++) {
      const refused = send(name, before);
      if (refused) return refused;
      await sleep(stepMs);
      let state = after(reread());
      if (state === "same" && round === 0) {
        await sleep(retryMs);
        state = after(reread());
      }
      if (state === "moved") return null;
      if (state !== "same") return outcome("failed", "screen-changed");
    }
    return outcome("failed", "key-ignored");
  };
  // 같은 계정 창(누를 수 있는 모양 그대로)이고 ❯가 at 줄에 있는가.
  const accountAt = (text, at) => {
    const next = text && accountSwitchDialog(text);
    return Boolean(next && next.strict && next.fingerprint === dialog.fingerprint && next.marked === at);
  };
  const pick = choice === "remember" && dialog.remember
    ? { kind: "remember", index: dialog.remember.index, line: rememberLine(dialog.started, dialog.now) }
    : { kind: "copy", index: dialog.copy.index, line: `Copy to ${dialog.now} and continue` };

  // 1단계: ❯를 고를 줄로 한 줄씩 옮긴다(4번째에서 시작했으면 위로).
  const step = pick.index > dialog.marked ? 1 : -1;
  for (let at = dialog.marked; at !== pick.index; at += step) {
    const failed = await arrow(step > 0 ? "Down" : "Up", (text) => accountAt(text, at),
      (text) => (accountAt(text, at + step) ? "moved" : accountAt(text, at) ? "same" : "changed"));
    if (failed) return failed;
  }
  // Enter: 잠깐 기다린 뒤, 같은 창이고 ❯가 고를 줄(글자로 확인)에 있을 때만.
  await sleep(settleMs);
  const enterRefused = send("Enter",
    (text) => accountAt(text, pick.index) && accountSwitchDialog(text).options[pick.index] === pick.line);
  if (enterRefused) return enterRefused;

  // 2단계 확인 창을 끝까지 기다린다(그리는 도중의 화면 한 장으로 판단하지 않는다). 설치됐던 판(2.1.329~2.1.337)은 두 선택지 모두
  // 확인 창을 거치므로, 누를 수 있는 모양(strict)이면서 고른 선택지의 창으로 알아보지 못한 화면은 "넘어갔다"가 아니라 실패다: 마지막 화면의 모양을 표본으로 남기고 더 누르지 않는다.
  const strictConfirm = (text) => {
    const next = text && accountCopyConfirm(text);
    // 접힌 확인 제목은 계정 창과 같은 조건이다: 1단계의 두 계정이 모두 이메일 꼴일 때만 읽는다.
    if (next?.wrapped && !emailPair(dialog.started, dialog.now)) return null;
    return next?.strict && confirmKind(next) === pick.kind ? next : null;
  };
  let confirm = null, confirmAt = null, last = null;
  for (let i = 0; i < tries && !confirm; i++) {
    await sleep(intervalMs);
    const text = reread();
    if (text === null) continue;
    last = text;
    confirm = strictConfirm(text);
    if (confirm) confirmAt = now();
  }
  if (last !== null) screens.confirm = dialogSample(last);
  if (!confirm) return outcome("failed", last !== null && accountSwitchDialog(last) ? "enter-ignored" : "confirm-unrecognized");
  // 저장 안내 문장의 두 계정도 같아야 한다(본문은 접힌 줄을 이어 붙여 읽어 공백이 하나로 줄어 있다).
  const flat = (value) => value.replace(/[‘’]/gu, "'").replace(/\s+/gu, " ");
  const approvalDiffers = confirm.approval
    && (confirm.approval.from !== flat(dialog.started) || confirm.approval.to !== flat(dialog.now));
  if (confirm.account !== dialog.now || approvalDiffers) return outcome("failed", "confirm-account-mismatch");
  const target = confirm.options.indexOf("Continue");
  // 같은 확인 창이고 ❯가 at 줄에 있는가. 처음 읽을 때 대조한 것을 키마다 모두 다시 본다: 창 종류(strictConfirm), 제목의 계정,
  // 본문의 처음·지금 계정 쌍(remember 창 — 제목이 같아도 처음 계정이 바뀌면 다른 방향의 영구 승인이다. 복사 창 본문에는 계정이 없다),
  // 선택지, 커서.
  const confirmAtLine = (text, at) => {
    const next = strictConfirm(text);
    return Boolean(next && next.account === confirm.account
      && next.approval?.from === confirm.approval?.from && next.approval?.to === confirm.approval?.to
      && next.options.join() === confirm.options.join() && next.marked === at);
  };
  if (confirm.marked !== target) {
    const failed = await arrow(confirm.marked > target ? "Up" : "Down", (text) => confirmAtLine(text, confirm.marked),
      (text) => (confirmAtLine(text, target) ? "moved" : confirmAtLine(text, confirm.marked) ? "same" : "changed"));
    if (failed) return failed;
  }
  await sleep(Math.max(settleMs, armMs - (now() - confirmAt)));
  const refused = send("Enter", (text) => confirmAtLine(text, target) && strictConfirm(text).options[target] === "Continue");
  if (refused) return refused;

  // 끝 확인: 더 누르지 않는다. 긍정 근거(화면에 창 제목이 없고 화면 끝이 정상 입력창)를 봤을 때만 accepted다.
  let remains = false;
  const acceptedReason = `${pick.kind}-continue`;
  for (let i = 0; i < doneTries; i++) {
    await sleep(doneIntervalMs);
    let live = false;
    try { live = paneLive() === true; } catch { live = false; }
    if (!live) return outcome("failed", "pane-dead");
    const text = reread();
    if (text === null) continue;
    screens.after = dialogSample(text);
    if (accountSwitchDialog(text)) return outcome("failed", "returned-to-account-dialog");
    remains = Boolean(choiceDialog(text));
    if (remains) continue;
    if (normalPromptAtEnd(text)) {
      // 평소 화면으로 돌아왔다. 그 화면의 글은 표본으로 남기지 않는다.
      screens.after = "(입력창이 돌아옴 — 화면 글은 저장하지 않음)";
      return outcome("accepted", acceptedReason);
    }
    // 넘어간 세션이 곧바로 일을 이어 가면 화면은 입력창이 아니라 응답 생성 줄로 넘어간다. 창 제목이 화면 끝에 없음(위 두 검사)과 창의 흔적이
    // 화면 어디에도 없음(noDialogTrace — 입력창 성공과 같은 조건)을 본 뒤에, 화면 끝의 일하는 표시(readStatusLine, 감시가 쓰는 같은 판정)가
    // 있으면 창이 닫히고 일이 이어진 것이다(reason은 입력창 성공과 같다). 그 진행 줄이 화면의 마지막 출력 줄일 때만이다 —
    // readStatusLine은 끝 14줄 안의 아무 진행 줄이나 집으므로, 그 아래에 정지·오류 문구 같은 더 새 출력이 있으면 지나간 줄이다(성공 아님).
    const last = lastOutputLine(text);
    if (noDialogTrace(text) && last !== null && readStatusLine(last).kind === "working") {
      screens.after = "(응답 생성 중 — 화면 글은 저장하지 않음)";
      return outcome("accepted", acceptedReason);
    }
  }
  return outcome("failed", remains ? "prompt-remains" : "result-unconfirmed");
}
