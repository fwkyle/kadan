import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {autoCopyAccount, ACCOUNT_COPY_OFF, CONFIRM_ARM_MS} from '../src/account-copy.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-account-copy-')));
test.after(() => fs.rmSync(root, {recursive: true, force: true}));
const HOME = path.join(root, 'home');
fs.mkdirSync(HOME);

const COPY = `Copy to ${S.NOW} and continue`;
// 가짜 Claude 화면: 계정 창 → (Copy에서 Enter) 복사 확인 창 → (Continue에서 Enter, 뜬 지 0.5초 뒤부터) 일하는 화면.
// 가짜 시계는 sleep만큼만 흐른다. entered에는 Enter가 눌린 줄의 글자가 쌓인다.
function fakePane({options = ['Exit Claude Code', 'Change login', COPY], marked = 0, title, nowLine, confirmAccount = S.NOW,
  confirmOptions = ['Continue', 'Go Back'], confirmMarked = 1, dropKeys = 0, ignoreEnter = 0, stage = 'account', after = '⏺ 이어서 진행합니다.\n\n✻ Working… (2s)\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on',
  dieOnDone = false, keyError = null, attemptError = null, replaceAfterKey = null, onSleep = null} = {}) {
  const pane = {clock: 0, stage, marked, confirmMarked, confirmShownAt: null, keys: [], entered: [], attempts: 0, live: true};
  const screen = () => pane.stage === 'account' ? S.accountDialog({options, marked: pane.marked, title, nowLine})
    : pane.stage === 'confirm' ? S.copyConfirm({account: confirmAccount, options: confirmOptions, marked: pane.confirmMarked})
      : pane.stage === 'replaced' ? replaceAfterKey : after;
  const deps = {
    home: HOME,
    read: () => screen(),
    sleep: async ms => { pane.clock += ms; onSleep?.(pane, ms); },
    now: () => pane.clock,
    paneLive: () => pane.live,
    attempt: () => { pane.attempts += 1; if (attemptError) throw attemptError; },
    // 실제 전용 키 함수처럼, 검사를 마친 뒤 보내기 바로 앞에서 verify(화면 재확인)를 부른다. verify가 던지면 키는 가지 않는다.
    key: (name, verify) => {
      if (keyError) throw keyError;
      verify();
      pane.keys.push(name);
      if (dropKeys > 0) { dropKeys -= 1; return; }
      if (replaceAfterKey && pane.keys.length === 1) { pane.stage = 'replaced'; return; }
      const list = pane.stage === 'account' ? options : pane.stage === 'confirm' ? confirmOptions : null;
      if (!list) return;
      const at = pane.stage === 'account' ? 'marked' : 'confirmMarked';
      if (name === 'Down') pane[at] = Math.min(list.length - 1, pane[at] + 1);
      else if (name === 'Up') pane[at] = Math.max(0, pane[at] - 1);
      else if (name === 'Enter') {
        if (ignoreEnter > 0) { ignoreEnter -= 1; return; }
        const label = list[pane[at]];
        pane.entered.push(label);
        if (pane.stage === 'account') {
          if (label === COPY) { pane.stage = 'confirm'; pane.confirmShownAt = pane.clock; }
          else { pane.stage = 'gone'; pane.live = false; }
        } else if (label === 'Continue') {
          // 실행 파일의 armAfterMs 500: 그 전의 Enter는 먹지 않는다.
          if (pane.clock - pane.confirmShownAt < 500) { pane.entered.pop(); return; }
          pane.stage = 'done';
          if (dieOnDone) pane.live = false;
        } else pane.stage = 'account';
      }
    },
  };
  return {pane, deps};
}
// 어떤 경우에도 Exit·Change login·Go Back 줄에서 Enter가 눌리면 안 된다.
const onlySafeEnters = pane => assert.deepEqual(pane.entered.filter(label => ![COPY, 'Continue'].includes(label)), []);

test('정상: 아래 화살표 2번 → Enter → (확인 창) 위 화살표 1번 → Enter, 두 창이 사라지면 accepted', async () => {
  const {pane, deps} = fakePane();
  const result = await autoCopyAccount(deps);
  assert.equal(result.result, 'accepted');
  assert.equal(result.reason, 'copy-continue');
  assert.deepEqual(result.keys, ['Down', 'Down', 'Enter', 'Up', 'Enter']);
  assert.deepEqual(pane.entered, [COPY, 'Continue']);
  assert.equal(pane.attempts, 1);
  assert.deepEqual([result.from, result.to], [S.STARTED, S.NOW]);
  // 표본: 1·2단계와 끝 화면의 끝 줄들이 남는다.
  assert.match(result.screens.account, /This session belongs to another account/u);
  assert.match(result.screens.confirm, /Copy this session to/u);
  // 평소 화면으로 돌아온 뒤의 글은 표본에 남기지 않는다.
  assert.match(result.screens.after, /화면 글은 저장하지 않음/u);
  assert.doesNotMatch(result.screens.after, /이어서 진행합니다/u);
});

// ---- 끝 확인: 진행 표시도 성공(2026-12-03) ----
// 복사한 세션이 곧바로 일을 이어 가면 화면은 입력창이 아니라 응답 생성 줄로 넘어간다. 그 화면을 성공으로 본다.
test('끝 확인 (a): Continue 뒤 화면 끝이 응답 생성 중이면 입력창이 안 그려졌어도 accepted(reason 그대로 copy-continue), 화면 글은 표본에 남기지 않는다', async () => {
  for (const [name, after] of Object.entries({
    '진행 줄만': '⏺ 이어서 진행합니다.\n\n✻ Puzzling… (2s)',
    '도구 실행 줄': '⏺ 이어서 진행합니다.\n\n✻ Cogitating… (3s · ↓ 12 tokens)\n',
  })) {
    const {pane, deps} = fakePane({after});
    const result = await autoCopyAccount(deps);
    assert.deepEqual([result.result, result.reason], ['accepted', 'copy-continue'], name);
    assert.deepEqual(result.keys, ['Down', 'Down', 'Enter', 'Up', 'Enter'], name);
    assert.match(result.screens.after, /응답 생성 중[\s\S]*화면 글은 저장하지 않음/u, name);
    assert.doesNotMatch(result.screens.after, /이어서 진행합니다|Puzzling|Cogitating/u, name);
    onlySafeEnters(pane);
  }
});

test('끝 확인 (b): 일하는 표시가 있어도 계정 창·확인 창이 화면 끝에 남아 있으면 accepted가 아니다', async () => {
  const cases = {
    '확인 창 위에 옛 일하는 표시': ['✻ Puzzling… (2s)', '', S.copyConfirm({account: S.NOW, marked: 0})].join('\n'),
    '계정 창 위에 옛 일하는 표시': ['✻ Puzzling… (2s)', '', S.accountDialog({})].join('\n'),
  };
  const wanted = {'확인 창 위에 옛 일하는 표시': 'prompt-remains', '계정 창 위에 옛 일하는 표시': 'returned-to-account-dialog'};
  for (const [name, after] of Object.entries(cases)) {
    const {pane, deps} = fakePane({after});
    const result = await autoCopyAccount(deps);
    assert.equal(result.result, 'failed', name);
    assert.equal(result.reason, wanted[name], name);
    assert.deepEqual(result.keys, ['Down', 'Down', 'Enter', 'Up', 'Enter'], `${name}: 더 누르지 않는다`);
    onlySafeEnters(pane);
  }
});

test('끝 확인 (c): 입력창도 일하는 표시도 아닌 화면은 끝까지 그대로면 여전히 failed(result-unconfirmed)다', async () => {
  const {deps} = fakePane({after: '⏺ 복사를 준비합니다.\n  계속되는 글'});
  const result = await autoCopyAccount(deps);
  assert.deepEqual([result.result, result.reason], ['failed', 'result-unconfirmed']);
  assert.deepEqual(result.keys, ['Down', 'Down', 'Enter', 'Up', 'Enter']);
});

// ---- 끝 확인: 진행 줄은 화면의 "지금 마지막 출력 줄"일 때만 성공(검수 fdfc891b-1) ----
const STALE = '✻ Puzzling… (2s)';
const STOPPED = '⏺ Automatic continue stopped · your login changed or ended · send a prompt to continue';
const BOX = ['', '────────', '❯ ', '────────', '  ⏵⏵ bypass permissions on'];

test('끝 확인 (a): 오래된 진행 줄 아래에 더 새 정지 문구가 있으면 accepted가 아니라 failed(result-unconfirmed)이고 더 누르지 않는다', async () => {
  const cases = {
    '입력창 없이 진행 줄 + 정지 문구': [STALE, '', STOPPED].join('\n'),
    '진행 줄이 위로 멀리 밀림 + 정지 문구': [STALE, ...Array.from({length: 15}, (_, i) => `  로그 ${i}`), STOPPED].join('\n'),
    '입력창 위: 진행 줄 + 정지 문구 + 입력창이 아직 안 그려진 가로선': [STALE, '', STOPPED, '', '────────'].join('\n'),
  };
  for (const [name, after] of Object.entries(cases)) {
    const {pane, deps} = fakePane({after});
    const result = await autoCopyAccount(deps);
    assert.deepEqual([result.result, result.reason], ['failed', 'result-unconfirmed'], name);
    assert.deepEqual(result.keys, ['Down', 'Down', 'Enter', 'Up', 'Enter'], `${name}: 더 누르지 않는다`);
    onlySafeEnters(pane);
  }
});

test('끝 확인 (b): 진행 줄이 화면의 마지막 출력 줄이면 accepted — 입력창 없이도, 입력창·제목 줄·바닥글이 아래에 그려져도, 도구 실행 줄도 같다', async () => {
  const cases = {
    '진행 줄만': ['⏺ 이어서 진행합니다.', '', STALE].join('\n'),
    '진행 줄 + 빈 줄 + 가로선': ['⏺ 이어서 진행합니다.', '', STALE, '', '────────'].join('\n'),
    '진행 줄 + 제목 줄 + 입력창 + 바닥글(앞 1칸 제목)': ['⏺ 이어서 진행합니다.', '', STALE, '', '─ 가짜 세션 제목 ─', '❯ ', '────────', '  ⏵⏵ bypass permissions on'].join('\n'),
    '도구 실행 줄': ['⏺ Bash(sleep 5)', '  ⎿  Running… (3s)'].join('\n'),
  };
  for (const [name, after] of Object.entries(cases)) {
    const {deps} = fakePane({after});
    const result = await autoCopyAccount(deps);
    assert.deepEqual([result.result, result.reason], ['accepted', 'copy-continue'], name);
  }
});

test('끝 확인 (c): 진행 줄 아래에 응답 종료 줄·다른 새 출력이 있으면 accepted가 아니다', async () => {
  const cases = {
    '끝난 줄(✻ … for Ns)': [STALE, '', '✻ Cooked for 12s'].join('\n'),
    '진행 줄 + 응답 글': [STALE, '', '⏺ 작업을 마쳤습니다.'].join('\n'),
    '진행 줄 + 들여쓴 오류 줄': [STALE, '  ⎿  Error: connection reset'].join('\n'),
  };
  for (const [name, after] of Object.entries(cases)) {
    const {deps} = fakePane({after});
    const result = await autoCopyAccount(deps);
    assert.deepEqual([result.result, result.reason], ['failed', 'result-unconfirmed'], name);
  }
});

test('끝 확인 (c2): 입력창 상자가 없으면 제목 모양 줄(앞 1칸·2칸)도 출력 줄이다 — 진행 줄 아래의 `─ … ─` 경고 줄은 성공으로 닫지 않는다', async () => {
  const cases = {
    '1칸 제목 모양 인증 실패 줄': [STALE, '', '─ ⚠ Authentication failed (401 Unauthorized) ─'].join('\n'),
    '2칸 제목 모양 줄': [STALE, '', '──── ⚠ Authentication failed (401 Unauthorized) ─'].join('\n'),
    '진행 줄 + 1칸 제목 모양 줄 + 가로선만(상자 아님)': [STALE, '', '─ 가짜 경고 ─', '────────'].join('\n'),
  };
  for (const [name, after] of Object.entries(cases)) {
    const {pane, deps} = fakePane({after});
    const result = await autoCopyAccount(deps);
    assert.deepEqual([result.result, result.reason], ['failed', 'result-unconfirmed'], name);
    onlySafeEnters(pane);
  }
  // 대조: 같은 모양이 입력창 상자 바로 위 한 줄이면 제목 줄이라 건너뛴다(진행 줄이 마지막 출력 줄).
  for (const title of ['─ 가짜 세션 제목 ─', '──── 가짜 세션 제목 ─']) {
    const {deps} = fakePane({after: [STALE, '', title, '❯ ', '────────', '  ⏵⏵ bypass permissions on'].join('\n')});
    const result = await autoCopyAccount(deps);
    assert.deepEqual([result.result, result.reason], ['accepted', 'copy-continue'], title);
  }
});

test('끝 확인 (b2): 화면 어딘가에 창 문구 줄(창의 흔적)이 남아 있으면 일하는 표시만으로는 accepted가 아니다', async () => {
  const after = ['⏺ 이어서 진행합니다.', `  Copy to ${S.NOW} and continue`, '', '✻ Puzzling… (2s)'].join('\n');
  const {deps} = fakePane({after});
  const result = await autoCopyAccount(deps);
  assert.deepEqual([result.result, result.reason], ['failed', 'result-unconfirmed']);
});

test('❯가 이미 Copy 줄에 있으면 1단계 화살표는 0번이다', async () => {
  const {pane, deps} = fakePane({marked: 2});
  const result = await autoCopyAccount(deps);
  assert.equal(result.result, 'accepted');
  assert.deepEqual(result.keys, ['Enter', 'Up', 'Enter']);
  onlySafeEnters(pane);
});

test('2단계 Enter는 확인 창을 처음 본 뒤 0.5초 넘게 지난 다음에만 나간다(가짜 시계)', async () => {
  const {pane, deps} = fakePane();
  let confirmSeenAt = null, enterAt = null;
  const read = deps.read, key = deps.key;
  deps.read = () => { const text = read(); if (confirmSeenAt === null && /Copy this session to/u.test(text)) confirmSeenAt = pane.clock; return text; };
  deps.key = (name, verify) => { if (name === 'Enter' && pane.stage === 'confirm') enterAt = pane.clock; key(name, verify); };
  // 기다림 설정을 아주 짧게 줘도 무시 구간보다 먼저 누르지 않는다.
  const result = await autoCopyAccount({...deps, stepMs: 10, settleMs: 10, intervalMs: 10});
  assert.equal(result.result, 'accepted');
  assert.ok(enterAt - confirmSeenAt >= CONFIRM_ARM_MS, `${enterAt - confirmSeenAt}ms`);
  assert.ok(CONFIRM_ARM_MS > 500);
});

test('2단계 선택지 순서가 바뀌어 Continue가 아래면 아래 화살표로 옮기고, 이미 Continue면 화살표 없이 Enter', async () => {
  const swapped = fakePane({confirmOptions: ['Go Back', 'Continue'], confirmMarked: 0});
  assert.deepEqual((await autoCopyAccount(swapped.deps)).keys, ['Down', 'Down', 'Enter', 'Down', 'Enter']);
  onlySafeEnters(swapped.pane);
  const already = fakePane({confirmMarked: 0});
  assert.deepEqual((await autoCopyAccount(already.deps)).keys, ['Down', 'Down', 'Enter', 'Enter']);
});

test('Copy를 고른 뒤 확인 창을 알아보지 못하면 넘어간 것으로 치지 않는다: failed(confirm-unrecognized), 더 누르지 않고 그 화면을 표본으로 남긴다', async () => {
  // 모르는 모양의 확인 창(다른 판·다른 그리기), 그리고 창 없이 바로 다른 화면으로 넘어간 경우 모두 실패로 닫는다.
  const UNKNOWN = '  Share this conversation with the new account?\n\n  ❯ Not now\n    Yes, share\n\n  Enter to confirm · Esc to cancel';
  for (const [name, next] of [['모르는 확인 창', UNKNOWN], ['바로 넘어감', '⏺ 이어서 진행합니다.\n\n✻ Working… (2s)']]) {
    const {pane, deps} = fakePane();
    const key = deps.key, read = deps.read;
    let replaced = false;
    deps.key = (name, verify) => { key(name, verify); if (pane.stage === 'confirm') replaced = true; };
    deps.read = () => (replaced ? next : read());
    const result = await autoCopyAccount(deps);
    assert.deepEqual([result.result, result.reason, result.keys], ['failed', 'confirm-unrecognized', ['Down', 'Down', 'Enter']], name);
    // 표본은 글자를 지운 모양이다(줄 수·들여쓰기·❯·아는 문구만 남는다).
    assert.equal(result.screens.confirm.split('\n').length, next.split('\n').length, name);
    assert.doesNotMatch(result.screens.confirm, /Share|conversation|이어서/u, name);
  }
});

test('확인 창이 늦게 그려져도(그리는 도중의 화면) 끝까지 기다렸다가 읽는다', async () => {
  const {pane, deps} = fakePane();
  const read = deps.read;
  let confirmReads = 0;
  // 확인 창으로 바뀐 뒤 처음 세 번은 반쯤 그려진 화면(제목만)이 읽힌다.
  deps.read = () => (pane.stage === 'confirm' && ++confirmReads <= 3 ? `  Copy this session to ${S.NOW}?` : read());
  const result = await autoCopyAccount(deps);
  assert.deepEqual([result.result, result.keys], ['accepted', ['Down', 'Down', 'Enter', 'Up', 'Enter']]);
});

test('마지막 Enter 뒤 다른 선택 창이 남아 있으면 accepted가 아니다', async () => {
  const {deps} = fakePane({after: S.genericDialog()});
  const result = await autoCopyAccount(deps);
  assert.deepEqual([result.result, result.reason], ['failed', 'prompt-remains']);
});

test('키 0개: 끄기 파일 account-copy.off가 있으면 누르지 않는다', async t => {
  const off = path.join(HOME, ACCOUNT_COPY_OFF);
  fs.writeFileSync(off, '');
  t.after(() => fs.rmSync(off, {force: true}));
  const {pane, deps} = fakePane();
  const result = await autoCopyAccount(deps);
  assert.deepEqual([result.result, result.reason, result.keys], ['skipped', 'switch-off', []]);
  assert.equal(pane.attempts, 0);
});

test('키 0개: Copy 줄의 계정이 Logged in as와 다르거나, Copy 줄이 없거나 둘이거나, organization·API 키 창이면 누르지 않는다', async () => {
  const cases = {
    'copy-account-mismatch': [{options: ['Exit Claude Code', 'Change login', 'Copy to <계정C> and continue']}],
    'not-account-login': [{title: 'This session belongs to another organization'}],
    // 선택지가 정확히 Exit·Change login·Copy 셋(이 순서)이 아니면 아는 계정 창 모양이 아니다(원칙 A): Copy 없음·Copy 둘·순서 다름.
    'footer-unknown': [{options: ['Exit Claude Code', 'Change login']}, {options: ['Exit Claude Code', COPY, 'Copy to <계정C> and continue']},
      {options: ['Exit Claude Code', COPY, 'Change login'], marked: 2}],
  };
  for (const [reason, list] of Object.entries(cases)) for (const options of list) {
    const {pane, deps} = fakePane(options);
    const result = await autoCopyAccount(deps);
    assert.deepEqual([result.result, result.reason, pane.keys], ['skipped', reason, []], `${reason} ${JSON.stringify(options)}`);
    assert.equal(pane.attempts, 0, reason);
  }
  const apiKey = fakePane({nowLine: `  Using         ${S.NOW}`});
  assert.equal((await autoCopyAccount(apiKey.deps)).reason, 'not-account-login');
});

test('계정 창이 아닌 화면(인용·다른 선택 창·일하는 중)은 키를 보내지 않는다 — 창의 흔적이 없는 정상 입력창만 null(사라짐)이다', async () => {
  // 원칙 E(4라운드): 계정 창으로 읽히지 않는 화면을 "사라짐"(null)으로 치는 것은 창의 흔적이 없고 정상 입력창이 돌아온 때뿐이다.
  // 창 문구가 화면에 남아 있거나(인용 포함) 다른 선택 창이면 'unrecognized'(모양 모름)로 돌려준다 — 어느 쪽이든 키는 0개다.
  for (const screen of [S.QUOTED_IN_WORKER, S.QUOTED_IN_SUPERVISOR, S.FENCED, S.WORKING, S.genericDialog(), S.copyConfirm(), S.ACCOUNT_THEN_COMPOSER]) {
    const {pane, deps} = fakePane();
    const outcome = await autoCopyAccount({...deps, read: () => screen});
    // 온전한 확인 창만 이유가 다르다(사람이 고르는 중, KDN-TODO-080).
    const reason = screen === S.copyConfirm() ? 'confirm-waiting' : 'shape-unknown';
    assert.deepEqual([outcome?.result, outcome?.reason, outcome?.keys], ['unrecognized', reason, []]);
    assert.deepEqual(pane.keys, []);
  }
  for (const screen of ['────────\n❯ \n────────\n  ⏵⏵ bypass permissions on', '⏺ 이어서 진행합니다.\n\n✻ Cogitating… (32s · esc to interrupt)\n\n────────\n❯ \n────────']) {
    const {pane, deps} = fakePane();
    assert.equal(await autoCopyAccount({...deps, read: () => screen}), null);
    assert.deepEqual(pane.keys, []);
  }
});

test('누른 뒤 창이 남으면 failed이고 더 누르지 않는다: 1단계 Enter가 먹지 않음', async () => {
  const {pane, deps} = fakePane({ignoreEnter: 9});
  const result = await autoCopyAccount(deps);
  assert.deepEqual([result.result, result.reason, result.keys], ['failed', 'enter-ignored', ['Down', 'Down', 'Enter']]);
  onlySafeEnters(pane);
});

test('누른 뒤 확인 창이 남으면 failed(prompt-remains)이고 Enter를 다시 보내지 않는다', async () => {
  const {pane, deps} = fakePane();
  const key = deps.key;
  let enters = 0;
  deps.key = (name, verify) => { if (name === 'Enter' && ++enters === 2) { verify(); pane.keys.push(name); return; } key(name, verify); };
  const result = await autoCopyAccount(deps);
  assert.deepEqual([result.result, result.reason], ['failed', 'prompt-remains']);
  assert.deepEqual(result.keys, ['Down', 'Down', 'Enter', 'Up', 'Enter']);
});

test('확인 창의 계정이 Logged in as와 다르면 키 없이 failed', async () => {
  const {pane, deps} = fakePane({confirmAccount: '<계정C>'});
  const result = await autoCopyAccount(deps);
  assert.deepEqual([result.result, result.reason, result.keys], ['failed', 'confirm-account-mismatch', ['Down', 'Down', 'Enter']]);
  assert.deepEqual(pane.entered, [COPY]);
});

test('먹지 않은 화살표는 한 번만 기다렸다 다시 보내고, 두 번 다 안 먹으면 Enter 없이 failed', async () => {
  const once = fakePane({dropKeys: 1});
  const ok = await autoCopyAccount(once.deps);
  assert.equal(ok.result, 'accepted');
  assert.deepEqual(ok.keys, ['Down', 'Down', 'Down', 'Enter', 'Up', 'Enter']);
  const twice = fakePane({dropKeys: 2});
  const failed = await autoCopyAccount(twice.deps);
  assert.deepEqual([failed.result, failed.reason, failed.keys], ['failed', 'key-ignored', ['Down', 'Down']]);
  assert.deepEqual(twice.pane.entered, []);
});

// ---- 다시 보내기 전 재확인(KDN-TODO-1117) ----
// nth번째 키(1·2 = 계정 창의 Down 둘, 4 = 확인 창의 Up)를 붙잡아 두고, 다시 보내기 전 대기(retryMs) 동안 onRetry(pane, screen)로 화면을 바꾼다.
// calls는 전용 키 함수를 부른 횟수다: 보내기 직전 확인(verify)에서 막힌 재전송 시도까지 센다.
const RETRY_MS = 1200;
const ARROWS = [[1, '계정 창 첫 Down'], [2, '계정 창 둘째 Down'], [4, '확인 창 Up']];
const ALL_KEYS = ['Down', 'Down', 'Enter', 'Up', 'Enter'];
function heldArrow(nth, onRetry) {
  const screen = {override: undefined};
  let held = false, retries = 0;
  const {pane, deps} = fakePane({onSleep: (p, ms) => {
    if (ms !== RETRY_MS) return;
    retries += 1;
    if (held) { held = false; onRetry(p, screen); }
  }});
  const {key, read} = deps;
  pane.calls = 0;
  pane.retries = () => retries;
  deps.read = () => (screen.override === undefined ? read() : screen.override);
  deps.key = (name, verify) => {
    pane.calls += 1;
    if (pane.calls !== nth) return key(name, verify);
    verify();
    pane.keys.push(name);
    held = true;
  };
  return {pane, deps};
}
// 붙잡아 둔 화살표가 이제 먹는다: 계정 창은 한 줄 아래로, 확인 창은 한 줄 위로.
const landLate = pane => { if (pane.stage === 'account') pane.marked += 1; else pane.confirmMarked -= 1; };

test('늦게 먹은 화살표: 다시 보내기 전 대기 중에 목표 줄로 옮겨졌으면 재전송 없이 accepted(1단계·2단계)', async () => {
  for (const [nth, name] of ARROWS) {
    const {pane, deps} = heldArrow(nth, landLate);
    const result = await autoCopyAccount(deps);
    assert.deepEqual([result.result, result.reason, result.keys], ['accepted', 'copy-continue', ALL_KEYS], name);
    assert.deepEqual([pane.keys, pane.calls, pane.retries()], [ALL_KEYS, ALL_KEYS.length, 1], `${name}: 재전송 시도 없음`);
    assert.deepEqual(pane.entered, [COPY, 'Continue'], name);
    onlySafeEnters(pane);
  }
});

test('대기 뒤에도 ❯가 그대로면 같은 화살표를 한 번만 다시 보내고 accepted(1단계·2단계)', async () => {
  for (const [nth, name] of ARROWS) {
    const {pane, deps} = heldArrow(nth, () => {});
    const result = await autoCopyAccount(deps);
    const wanted = [...ALL_KEYS.slice(0, nth), ...ALL_KEYS.slice(nth - 1)];
    assert.deepEqual([result.result, result.keys, pane.keys], ['accepted', wanted, wanted], name);
    onlySafeEnters(pane);
  }
});

test('대기 중 화면이 그 밖의 것(다른 창·다른 줄·읽기 실패)으로 바뀌면 재전송 시도 없이 failed(screen-changed)', async () => {
  const other = {
    '다른 선택 창': (pane, screen) => { screen.override = S.genericDialog(); },
    '읽기 실패': (pane, screen) => { screen.override = null; },
    '다른 줄 또는 앞 창': pane => {
      if (pane.stage === 'account') pane.marked = pane.marked === 0 ? 2 : 0;
      else { pane.stage = 'account'; pane.marked = 0; }
    },
  };
  for (const [nth, name] of ARROWS) for (const [change, onRetry] of Object.entries(other)) {
    const {pane, deps} = heldArrow(nth, onRetry);
    const result = await autoCopyAccount(deps);
    const label = `${name} / ${change}`;
    assert.deepEqual([result.result, result.reason], ['failed', 'screen-changed'], label);
    assert.deepEqual([result.keys, pane.keys, pane.calls], [ALL_KEYS.slice(0, nth), ALL_KEYS.slice(0, nth), nth], label);
    assert.deepEqual(pane.entered, nth === 4 ? [COPY] : [], label);
  }
});

test('재확인에서 그대로였어도 보내기 바로 앞에서 ❯가 옮겨졌으면 다시 보내지 않는다(보내기 직전 확인은 그대로)', async () => {
  for (const [nth, name] of ARROWS) {
    const {pane, deps} = heldArrow(nth, () => {});
    const key = deps.key;
    deps.key = (keyName, verify) => { if (pane.calls === nth) landLate(pane); return key(keyName, verify); };
    const result = await autoCopyAccount(deps);
    assert.deepEqual([result.result, result.reason, pane.keys], ['failed', 'screen-changed', ALL_KEYS.slice(0, nth)], name);
    onlySafeEnters(pane);
  }
});

test('대기 중 끄기 파일이 생기면 늦게 먹었든 그대로든 그 뒤 키를 보내지 않는다', async t => {
  const off = path.join(HOME, ACCOUNT_COPY_OFF);
  t.after(() => fs.rmSync(off, {force: true}));
  for (const [nth, name] of ARROWS) for (const late of [true, false]) {
    const {pane, deps} = heldArrow(nth, p => { fs.writeFileSync(off, ''); if (late) landLate(p); });
    const result = await autoCopyAccount(deps);
    fs.rmSync(off, {force: true});
    const label = `${name} / ${late ? '늦게 먹음' : '그대로'}`;
    assert.deepEqual([result.result, result.reason, pane.keys],
      ['failed', 'switch-off-midway', ALL_KEYS.slice(0, nth)], label);
    onlySafeEnters(pane);
  }
});

test('화살표 뒤 화면이 다른 것으로 바뀌면 Enter 없이 failed(screen-changed)', async () => {
  const {pane, deps} = fakePane({replaceAfterKey: S.genericDialog()});
  const result = await autoCopyAccount(deps);
  assert.deepEqual([result.result, result.reason, result.keys], ['failed', 'screen-changed', ['Down']]);
  assert.deepEqual(pane.entered, []);
});

test('Enter 직전에 다시 읽는다: 기다리는 사이 ❯가 다른 줄로 옮겨졌으면 Enter를 보내지 않는다(1단계·2단계)', async () => {
  // 1단계: 마지막 아래 화살표를 확인한 뒤 Enter 전 기다림(1초) 사이에 사람이 ❯를 Exit 줄로 올렸다.
  const first = fakePane({onSleep: (pane, ms) => { if (pane.stage === 'account' && ms === 1000) pane.marked = 0; }});
  const one = await autoCopyAccount(first.deps);
  assert.deepEqual([one.result, one.reason, one.keys], ['failed', 'screen-changed', ['Down', 'Down']]);
  assert.deepEqual(first.pane.entered, []);
  // 2단계: Continue로 옮긴 것을 확인한 뒤 무시 구간을 기다리는 사이에 ❯가 Go Back으로 돌아갔다.
  const second = fakePane({onSleep: (pane, ms) => { if (pane.stage === 'confirm' && ms >= 500 && pane.confirmMarked === 0) pane.confirmMarked = 1; }});
  const two = await autoCopyAccount(second.deps);
  assert.deepEqual([two.result, two.reason, two.keys], ['failed', 'screen-changed', ['Down', 'Down', 'Enter', 'Up']]);
  assert.deepEqual(second.pane.entered, [COPY]);
});

test('사람이 최근 입력한 창은 누르지 않고 skipped(human-active), 그 밖의 키 거절은 failed', async () => {
  const human = Object.assign(new Error('전송 보류'), {code: 'KADAN_HUMAN_ACTIVE'});
  const first = fakePane({keyError: human});
  assert.deepEqual(await autoCopyAccount(first.deps).then(r => [r.result, r.reason, r.keys]), ['skipped', 'human-active', []]);
  const other = fakePane({keyError: new Error('PID 불일치')});
  assert.deepEqual(await autoCopyAccount(other.deps).then(r => [r.result, r.reason, r.keys]), ['failed', 'key-refused', []]);
});

test('시도 기록(attempt)이 실패하면 키를 보내지 않는다', async () => {
  const {pane, deps} = fakePane({attemptError: new Error('database is locked')});
  const result = await autoCopyAccount(deps);
  assert.deepEqual([result.result, result.reason, pane.keys], ['skipped', 'ledger-unavailable', []]);
});

test('받는 쪽이 보내기 직전 확인(verify)을 부르지 않으면 더 누르지 않는다(연결 오류를 조용히 지나치지 않는다)', async () => {
  const {pane, deps} = fakePane();
  const result = await autoCopyAccount({...deps, key: name => { pane.keys.push(name); }});
  assert.deepEqual([result.result, result.reason, pane.keys], ['failed', 'unverified-key', ['Down']]);
});

test('화면을 읽지 못하면 "계정 창 아님"(null)이 아니라 읽기 실패로 구분해 돌려준다', async () => {
  const {deps} = fakePane();
  for (const read of [() => { throw new Error('x'); }, () => null]) {
    const result = await autoCopyAccount({...deps, read});
    assert.deepEqual([result.result, result.reason, result.keys], ['unreadable', 'screen-unreadable', []]);
  }
});

test('끝 확인에서 pane이 죽었으면 failed(pane-dead)', async () => {
  const {deps} = fakePane({dieOnDone: true});
  const result = await autoCopyAccount(deps);
  assert.deepEqual([result.result, result.reason], ['failed', 'pane-dead']);
});
