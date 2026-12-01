// Why: kyle이 Claude 로그인 계정을 바꾸면 claude 역할마다 `This session belongs to another account` 창이 뜨고, 사람이 역할마다
// `Copy to <지금 계정> and continue`를 직접 눌러야 이어갔다(계정 전환 한 번에 수십 개). kyle 승인(2026-12-01 "자동 클릭 ㄱㄱ", 2단계 "A ㄱㄱ")으로
// 감시기가 이 창 하나에 한해 그 선택을 대신 누른다. 폴더 신뢰 창 자동 통과(src/trust-accept.mjs, #418)와 같은 모양이다:
// 조건이 하나라도 어긋나면 키를 더 보내지 않고 멈추며, 결과는 원장 `account-copy` 사건으로 남는다.
//
// 이 선택은 대화 기록과 Claude가 읽은 파일을 새 계정에 공유한다(2단계 확인 창의 문구). 끄기: `$KADAN_HOME/account-copy.off`.
// 다른 선택 창(승인·권한·일반 선택)에는 쓰지 않는다 — 그쪽은 알림만이다(src/watch-choice-dialog.mjs).
//
// 절차(창 모양 근거는 src/choice-dialog.mjs):
//  1단계 계정 창: 선택 목록에서 `Copy to <X> and continue` 줄이 정확히 하나이고 X가 같은 창의 `Logged in as <Y>`의 Y와 같을 때만.
//    지금 ❯ 줄과 그 줄의 차이만큼 아래 화살표를 한 번씩 보내고, 보낼 때마다 화면을 다시 읽어 ❯가 한 줄 내려갔는지 본다.
//    ❯가 그 줄에 있는 것을 다시 읽어 확인한 뒤에만 Enter. `Exit Claude Code`·`Change login` 줄에서는 Enter를 보내지 않는다.
//  2단계 복사 확인 창 `Copy this session to <Y>?`: 제목의 계정이 1단계의 Y와 같고 선택지가 `Continue`·`Go Back` 둘뿐일 때만.
//    기본 선택은 `Go Back`이라 ❯를 `Continue`로 옮긴다(위/아래 중 필요한 쪽 1번). `Continue`는 창이 뜬 뒤 0.5초 동안 눌리지 않으므로
//    (실행 파일의 armAfterMs 500) 창을 처음 본 뒤 그보다 오래 기다리고, ❯가 `Continue`에 있는 것을 다시 읽어 확인한 뒤에만 Enter.
//    확인 창을 알아보지 못하면(다른 모양·다른 판) 넘어간 것으로 치지 않고 failed다 — 그 화면을 표본으로 남겨 사람이 본다.
//  끝 확인: 두 창이 모두 사라지고 다른 선택 창도 없고 pane이 살아 있으면 accepted. 창이 남았거나 계정 창으로 돌아왔거나 pane이 죽었으면 failed.
// 키가 먹지 않은 것(❯가 안 움직임)은 한 번만 기다렸다 다시 보낸다 — 이 창은 밀려 들어온 키를 잠깐 버린다(`Not answered yet · wait a second`).
// 화살표는 Enter 없이 선택을 바꾸지 않으므로 다시 보내도 안전하다. Enter는 다시 보내지 않는다.
import fs from "node:fs";
import path from "node:path";
import { accountSwitchDialog, accountCopyConfirm, choiceDialog } from "./choice-dialog.mjs";

export const ACCOUNT_COPY_OFF = "account-copy.off";
// 2단계 창의 Continue가 눌리기 시작하는 시간(실행 파일 값 500ms)에 여유를 더한 값. 창을 처음 본 뒤 이만큼 지나야 Enter를 보낸다.
export const CONFIRM_ARM_MS = 800;
const COPY_LINE = /^Copy to \S.* and continue$/u;
const SAMPLE_LINES = 30;

// 표본으로 남길 화면 끝 줄들(계정 주소가 들어 있으므로 원장 홈의 진단 폴더에만 쓴다. 알림·출력에는 싣지 않는다).
const tail = (screen) => String(screen ?? "").replace(/\s+$/u, "").split("\n").map((line) => line.replace(/\s+$/u, "")).slice(-SAMPLE_LINES).join("\n");

// 반환: 지금 화면이 계정 창이 아니면 null(원장에 남기지 않는다). 계정 창이면
//   { result: accepted|skipped|failed, reason, keys: 실제로 보낸 키 목록, from, to, screens: { account, confirm?, after? } }.
// deps(모두 이 세션 하나에 묶여 있다):
//   read()      화면 문자열. 실패하면 던진다.
//   key(name)   Up·Down·Enter 한 개. 생존·pane PID·기록보기·사람 입력 검사에 걸리면 던진다(error.code).
//   paneLive()  같은 세션·같은 pane PID·살아 있는 pane이면 true.
//   attempt()   첫 키 직전에 한 번 부른다(원장에 시도를 남긴다). 던지면 키를 보내지 않는다 — 세대당 1회를 기록 없이 넘기지 않는다.
//   sleep(ms)   기다림(Promise). now() 지금 시각(ms).
export async function autoCopyAccount({ home, read, key, paneLive, attempt = () => {}, sleep, now = Date.now,
  stepMs = 300, retryMs = 1200, settleMs = 1000, armMs = CONFIRM_ARM_MS, tries = 10, intervalMs = 300 } = {}) {
  let screen;
  try { screen = read(); } catch { return null; }
  const dialog = accountSwitchDialog(screen);
  if (!dialog) return null;
  const keys = [], screens = { account: tail(screen) };
  const outcome = (result, reason) => ({ result, reason, keys, from: dialog.started, to: dialog.now, screens });
  if (fs.existsSync(path.join(home, ACCOUNT_COPY_OFF))) return outcome("skipped", "switch-off");
  if (dialog.differsBy !== "account" || dialog.nowLabel !== "Logged in as") return outcome("skipped", "not-account-login");
  const copyLines = dialog.options.filter((text) => COPY_LINE.test(text)).length;
  if (copyLines !== 1) return outcome("skipped", copyLines === 0 ? "copy-missing" : "copy-ambiguous");
  if (dialog.copy.account !== dialog.now) return outcome("skipped", "copy-account-mismatch");
  const downs = dialog.copy.index - dialog.marked;
  // 아래 화살표만 쓴다. ❯가 목표 줄보다 아래에 있으면 목록이 도는지 추측하지 않고 멈춘다.
  if (downs < 0) return outcome("skipped", "marker-below-copy");

  let started = false;
  // 키 한 개. 거절되면 그 결과를 돌려준다(보낸 키가 없고 사람 입력 때문이면 skipped, 그 밖은 failed).
  const send = (name) => {
    if (!started) {
      try { attempt(); } catch { return outcome("skipped", "ledger-unavailable"); }
      started = true;
    }
    try { key(name); keys.push(name); return null; }
    catch (error) {
      const human = error?.code === "KADAN_HUMAN_ACTIVE" || error?.code === "KADAN_HUMAN_ACTIVITY_UNKNOWN";
      return outcome(keys.length === 0 && human ? "skipped" : "failed", human ? "human-active" : "key-refused");
    }
  };
  const reread = () => { try { const text = read(); return typeof text === "string" ? text : null; } catch { return null; } };
  // 화살표 한 번: 보낸 뒤 다시 읽어 check(화면)가 'moved'면 통과, 'same'이면 한 번만 기다렸다 다시 보낸다. 그 밖은 화면이 바뀐 것이다.
  const arrow = async (name, check) => {
    for (let round = 0; round < 2; round++) {
      const refused = send(name);
      if (refused) return refused;
      await sleep(stepMs);
      const state = check(reread());
      if (state === "moved") return null;
      if (state !== "same") return outcome("failed", "screen-changed");
      if (round === 0) await sleep(retryMs);
    }
    return outcome("failed", "key-ignored");
  };

  // 1단계: ❯를 Copy 줄로 한 줄씩 내린다.
  for (let at = dialog.marked; at < dialog.copy.index; at++) {
    const failed = await arrow("Down", (text) => {
      const next = text && accountSwitchDialog(text);
      if (!next || next.fingerprint !== dialog.fingerprint) return "changed";
      return next.marked === at + 1 ? "moved" : next.marked === at ? "same" : "changed";
    });
    if (failed) return failed;
  }
  // Enter 직전: 잠깐 기다린 뒤 다시 읽어 같은 창이고 ❯가 Copy 줄(글자로 확인)에 있을 때만.
  await sleep(settleMs);
  const ready = accountSwitchDialog(reread() ?? "");
  if (!ready || ready.fingerprint !== dialog.fingerprint || ready.marked !== dialog.copy.index
    || ready.options[ready.marked] !== `Copy to ${dialog.now} and continue`) return outcome("failed", "screen-changed");
  const enterRefused = send("Enter");
  if (enterRefused) return enterRefused;

  // 2단계 확인 창을 끝까지 기다린다(그리는 도중의 화면 한 장으로 판단하지 않는다). 설치된 모든 판(2.1.329~2.1.333)에 확인 창이 있으므로,
  // 알아보지 못한 화면은 "넘어갔다"가 아니라 실패다: 마지막 화면을 표본으로 남기고 더 누르지 않는다.
  let confirm = null, confirmAt = null, last = null;
  for (let i = 0; i < tries && !confirm; i++) {
    await sleep(intervalMs);
    const text = reread();
    if (text === null) continue;
    last = text;
    confirm = accountCopyConfirm(text);
    if (confirm) confirmAt = now();
  }
  if (last !== null) screens.confirm = tail(last);
  if (!confirm) return outcome("failed", last !== null && accountSwitchDialog(last) ? "enter-ignored" : "confirm-unrecognized");
  if (confirm.account !== dialog.now) return outcome("failed", "confirm-account-mismatch");
  const target = confirm.options.indexOf("Continue");
  if (confirm.marked !== target) {
    const failed = await arrow(confirm.marked > target ? "Up" : "Down", (text) => {
      const next = text && accountCopyConfirm(text);
      if (!next || next.account !== confirm.account || next.options.join() !== confirm.options.join()) return "changed";
      return next.marked === target ? "moved" : next.marked === confirm.marked ? "same" : "changed";
    });
    if (failed) return failed;
  }
  await sleep(Math.max(settleMs, armMs - (now() - confirmAt)));
  const armed = accountCopyConfirm(reread() ?? "");
  if (!armed || armed.account !== dialog.now || armed.options[armed.marked] !== "Continue") return outcome("failed", "screen-changed");
  const refused = send("Enter");
  if (refused) return refused;

  // 끝 확인: 두 창이 사라지고 다른 선택 창도 없고 pane이 살아 있어야 한다. 더 누르지 않는다.
  for (let i = 0; i < tries; i++) {
    await sleep(intervalMs);
    let live = false;
    try { live = paneLive() === true; } catch { live = false; }
    if (!live) return outcome("failed", "pane-dead");
    const text = reread();
    if (text === null) continue;
    screens.after = tail(text);
    if (accountSwitchDialog(text)) return outcome("failed", "returned-to-account-dialog");
    if (!accountCopyConfirm(text) && !choiceDialog(text) && text.trim()) return outcome("accepted", "copy-continue");
  }
  return outcome("failed", "prompt-remains");
}
