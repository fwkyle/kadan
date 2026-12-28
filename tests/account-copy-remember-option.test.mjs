import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {ACCOUNT_CHOICE, ACCOUNT_COPY_OFF, autoCopyAccount} from '../src/account-copy.mjs';
import {accountCopyConfirm, accountSwitchDialog, choiceDialog, dialogSample, noDialogTrace, normalPromptAtEnd}
  from '../src/choice-dialog.mjs';
import {ChoiceDialogWatch, SAME_PAIR_GAP_MS} from '../src/watch-choice-dialog.mjs';
import {formatAlertBody} from '../src/watch-alert-body.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

// 계정 창의 4번째 선택지 `Continue, and don't ask again for <처음> → <지금>` (Claude Code 2.1.337).
// 화면·계정은 가짜다. 키는 실제 autoCopyAccount 경로(가짜 read/key)로 보낸다.
const HOME = process.env.KADAN_HOME;
const COPY = `Copy to ${S.NOW} and continue`;
const REMEMBER = S.rememberOption();
const FOUR = S.accountOptions4();
const IDLE = '⏺ 이어서 진행합니다.\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on';

// 가짜 Claude: 계정 창 → (Copy·4번째에서 Enter) 그 선택의 확인 창 → (Continue에서 Enter) 입력창.
// afterOption: 선택지를 누른 뒤 뜨는 화면을 바꾼다. onKey(pane, name): 키가 먹은 뒤 화면을 흔든다.
function claude({options = FOUR, marked = 3, started = S.STARTED, now = S.NOW, afterOption = null, onKey = null,
  confirm = {}} = {}) {
  const p = {stage: 'account', options, marked, confirmMarked: 1, kind: null, keys: [], entered: [], override: null};
  const screen = () => {
    if (p.override !== null) return p.override;
    if (p.stage === 'account') return S.accountDialog({options: p.options, marked: p.marked, started, now});
    if (p.stage === 'confirm') {
      return p.kind === 'remember'
        ? S.rememberConfirm({marked: p.confirmMarked, account: now, from: started, to: now, ...confirm})
        : S.copyConfirm({marked: p.confirmMarked, account: now});
    }
    return IDLE;
  };
  const press = name => {
    p.keys.push(name);
    const list = p.stage === 'account' ? p.options : ['Continue', 'Go Back'];
    const at = p.stage === 'account' ? 'marked' : 'confirmMarked';
    if (name === 'Down') p[at] = Math.min(list.length - 1, p[at] + 1);
    else if (name === 'Up') p[at] = Math.max(0, p[at] - 1);
    else {
      p.entered.push(list[p[at]]);
      if (p.stage === 'account') {
        p.kind = list[p[at]].startsWith('Continue, ') ? 'remember' : 'copy';
        p.stage = afterOption ?? 'confirm';
        if (p.stage === 'confirm' && afterOption === null) p.confirmMarked = 1;
      } else p.stage = 'done';
    }
    onKey?.(p, name);
  };
  const deps = {home: HOME, read: () => screen(), sleep: async () => {}, now: () => 0, armMs: 0, settleMs: 0,
    paneLive: () => true, key: (name, verify) => { verify(); press(name); }};
  return Object.assign(p, {screen, press, deps});
}
const run = (pane, extra = {}) => autoCopyAccount({...pane.deps, ...extra});

// kyle 결정(2026-12-07 "방향 전환을 영구 저장")으로 기본값이 copy에서 remember로 바뀌었다.
test('고를 줄의 기본값은 remember다(4번째: 복사 없이 이어 가고 그 방향을 저장)', () => {
  assert.equal(ACCOUNT_CHOICE, 'remember');
});

test('판독: 선택지 3개 옛 창과 4개 새 창 모두 strict, 4번째 줄 번호를 알려 준다', () => {
  for (const marked of [0, 1, 2, 3]) {
    const dialog = accountSwitchDialog(S.accountDialog({options: FOUR, marked}));
    assert.deepEqual([dialog.strict, dialog.marked, dialog.copy.index, dialog.remember, dialog.rememberMismatch],
      [true, marked, 2, {index: 3}, false]);
  }
  const three = accountSwitchDialog(S.accountDialog());
  assert.deepEqual([three.strict, three.remember, three.rememberMismatch], [true, null, false]);
});

test('Q1 선택지 3개 옛 창, 커서 Exit: 그대로 아래 2번으로 Copy(고를 값이 remember여도 4번째가 없으면 Copy)', async () => {
  for (const choice of [undefined, 'remember']) {
    const pane = claude({options: ['Exit Claude Code', 'Change login', COPY], marked: 0});
    const result = await run(pane, choice ? {choice} : {});
    assert.deepEqual([result.result, result.reason], ['accepted', 'copy-continue']);
    assert.deepEqual(result.keys, ['Down', 'Down', 'Enter', 'Up', 'Enter']);
    assert.deepEqual(pane.entered, [COPY, 'Continue']);
  }
});

test('Q2 4개 창, 커서 4번째, 고를 값 remember: 화살표 없이 Enter → 전용 확인 창 → Continue → accepted', async () => {
  const pane = claude({marked: 3});
  const result = await run(pane, {choice: 'remember'});
  assert.deepEqual([result.result, result.reason], ['accepted', 'remember-continue']);
  assert.deepEqual(result.keys, ['Enter', 'Up', 'Enter']);
  assert.deepEqual(pane.entered, [REMEMBER, 'Continue']);
});

test('Q3 4개 창, 커서 4번째, 고를 값 copy: 위 1번으로 Copy → Enter → 복사 확인 창 → Continue → accepted', async () => {
  const pane = claude({marked: 3});
  const result = await run(pane, {choice: 'copy'});
  assert.deepEqual([result.result, result.reason], ['accepted', 'copy-continue']);
  assert.deepEqual(result.keys, ['Up', 'Enter', 'Up', 'Enter']);
  assert.deepEqual(pane.entered, [COPY, 'Continue']);
});

test('Q4 4개 창, 커서 Exit: 고를 줄까지 아래로 옮긴다', async () => {
  for (const [choice, downs, line] of [['copy', 2, COPY], ['remember', 3, REMEMBER]]) {
    const pane = claude({marked: 0});
    const result = await run(pane, {choice});
    assert.equal(result.result, 'accepted', choice);
    assert.deepEqual(result.keys, [...Array(downs).fill('Down'), 'Enter', 'Up', 'Enter'], choice);
    assert.equal(pane.entered[0], line);
  }
});

test('Q5 4번째 줄의 처음·지금 계정이 계정 줄과 다르면 어느 줄도 누르지 않는다', async () => {
  const wrong = [{from: '<계정C>'}, {to: '<계정C>'}, {from: S.NOW, to: S.STARTED}];
  for (const accounts of wrong) {
    for (const choice of ['copy', 'remember']) {
      const pane = claude({options: S.accountOptions4(accounts)});
      let attempts = 0;
      const result = await run(pane, {choice, attempt: () => { attempts += 1; }});
      assert.deepEqual([result.result, result.reason], ['skipped', 'continue-account-mismatch']);
      assert.deepEqual([pane.keys, attempts], [[], 0]);
      assert.equal(accountSwitchDialog(pane.screen()).strict, false);
    }
  }
  const body = formatAlertBody({kind: '선택창', dialog: 'account', role: 'qa-worker',
    copy: {result: 'skipped', reason: 'continue-account-mismatch'}});
  assert.match(body, /네 번째 선택지\(다시 묻지 않기\)의 계정이 창의 계정 줄과 다름/u);
});

test('Q6 선택지 5개·순서 다름·4번째 문구 다름·낱말 한가운데서 접힌 4번째 줄은 footer-unknown으로 막는다', async () => {
  const cases = {
    '5개': [...FOUR, 'Open settings'],
    '순서': ['Exit Claude Code', 'Change login', REMEMBER, COPY],
    '4번째 문구': ['Exit Claude Code', 'Change login', COPY, `Continue, and always allow ${S.STARTED} → ${S.NOW}`],
    '4번째 화살표 글자': ['Exit Claude Code', 'Change login', COPY, REMEMBER.replace('→', '->')],
    'Copy 없는 3개': ['Exit Claude Code', 'Change login', REMEMBER],
  };
  for (const [name, options] of Object.entries(cases)) {
    for (const choice of ['copy', 'remember']) {
      const pane = claude({options, marked: 0});
      const result = await run(pane, {choice});
      assert.deepEqual([result.result, result.reason], ['skipped', 'footer-unknown'], `${name} ${choice}`);
      assert.deepEqual(pane.keys, [], name);
    }
  }
  // 좁은 창에서 4번째 줄이 낱말 한가운데서 접힌 모양(공백 하나로 이으면 계정 글자가 달라진다). 낱말 사이에서 접힌 줄은
  // 이어 붙여 읽는다 — tests/account-copy-wrapped-option.test.mjs.
  for (const [head, tail] of [[`→ ${S.NOW.slice(0, 2)}`, S.NOW.slice(2)]]) {
    const folded = S.accountDialog({options: FOUR, marked: 0})
      .replace(`${head}${head.startsWith('for') ? ' ' : ''}${tail}`, `${head}\n    ${tail}`);
    assert.notEqual(folded, S.accountDialog({options: FOUR, marked: 0}));
    const result = await autoCopyAccount({...claude().deps, read: () => folded});
    assert.deepEqual([result.result, result.reason, result.keys], ['skipped', 'footer-unknown', []], head);
  }
});

test('Q7 키를 보낸 뒤나 보내기 직전의 화면이 기대와 다르면 screen-changed failed', async () => {
  // 위 화살표 뒤 ❯가 두 줄 올라감.
  const jumped = claude({onKey: (p, name) => { if (name === 'Up' && p.stage === 'account') p.marked = 1; }});
  const first = await run(jumped, {choice: 'copy'});
  assert.deepEqual([first.result, first.reason, first.keys], ['failed', 'screen-changed', ['Up']]);
  // 위 화살표 뒤 4번째 줄의 계정이 바뀜(다른 창).
  const swapped = claude({onKey: (p, name) => { if (name === 'Up') p.options = S.accountOptions4({to: '<계정C>'}); }});
  const second = await run(swapped, {choice: 'copy'});
  assert.deepEqual([second.result, second.reason, swapped.entered], ['failed', 'screen-changed', []]);
  // 4번째에서 Enter를 보내기 직전에 ❯가 옮겨 감.
  const moved = claude();
  const third = await run(moved, {choice: 'remember', sleep: async () => { moved.marked = 0; }});
  assert.deepEqual([third.result, third.reason, third.keys, moved.entered], ['failed', 'screen-changed', [], []]);
});

test('Q8 확인 창이 안 뜨거나 다른 선택의 확인 창이 뜨면 failed이고 더 누르지 않는다', async () => {
  for (const choice of ['copy', 'remember']) {
    // 선택지를 누르자 확인 창 없이 곧장 입력창.
    const pane = claude({afterOption: 'done'});
    const result = await run(pane, {choice});
    assert.deepEqual([result.result, result.reason], ['failed', 'confirm-unrecognized'], choice);
    assert.equal(result.keys.filter(key => key === 'Enter').length, 1);
    // 반대 선택의 확인 창.
    const other = choice === 'copy' ? 'remember' : 'copy';
    const crossed = claude({onKey: (p, name) => { if (name === 'Enter' && p.entered.length === 1) p.kind = other; }});
    const wrong = await run(crossed, {choice});
    assert.deepEqual([wrong.result, wrong.reason], ['failed', 'confirm-unrecognized'], `${choice} → ${other}`);
    assert.equal(crossed.entered.length, 1);
  }
});

test('4번째 확인 창: 저장 안내의 계정이 다르면 failed, 관리자 문장이 붙어도 두 확인 창 모두 누른다', async () => {
  for (const confirm of [{from: '<계정C>'}, {to: '<계정C>'}]) {
    const pane = claude({confirm});
    const result = await run(pane, {choice: 'remember'});
    assert.deepEqual([result.result, result.reason], ['failed', 'confirm-account-mismatch']);
    assert.equal(pane.entered.length, 1);
  }
  const team = claude({confirm: {admins: true}});
  assert.equal((await run(team, {choice: 'remember'})).result, 'accepted');
  const copyScreen = S.copyConfirm().replace('with that account.',
    "with that account.\n  Its organization's admins may be able to read it.");
  assert.equal(accountCopyConfirm(copyScreen).strict, true);
  // 아는 문장이 아닌 줄이 붙으면 여전히 누르지 않는다.
  assert.equal(accountCopyConfirm(copyScreen.replace('may be able to', 'can')).strict, false);
});

test('4번째 확인 창도 감시 전송을 막고 성공 판정에서 창의 흔적으로 본다. 표본에는 계정 글자를 남기지 않는다', () => {
  const screen = S.rememberConfirm({from: 'old org', to: 'new org', account: 'new org'});
  const shown = choiceDialog(screen);
  assert.deepEqual([shown.kind, shown.line], ['account', 'Continue this session as <계정>? / Go Back']);
  assert.equal(noDialogTrace(screen), false);
  assert.equal(normalPromptAtEnd(screen), false);
  assert.doesNotMatch(dialogSample(screen), /old org|new org/u);
  assert.match(dialogSample(screen), /Continue this session as <계정>\?/u);
  // 그리다 만 확인 창(제목만).
  const half = '\n────────────────\n  Continue this session as new org?\n';
  assert.match(choiceDialog(half).line, /^Continue this session as <계정>\? 창\(모양 확인 안 됨\)$/u);
  // 4번째 줄만 남은 화면도 흔적이다.
  assert.equal(noDialogTrace(`  ❯ ${S.rememberOption('old org', 'new org')}`), false);
  const account = S.accountDialog({started: 'old org', now: 'new org', marked: 3,
    options: S.accountOptions4({from: 'old org', to: 'new org'})});
  assert.doesNotMatch(dialogSample(account), /old org|new org/u);
  assert.match(dialogSample(account), /❯ Continue, and don't ask again for <계정> → <계정>/u);
});

test('Q9 4개 창에서도 같은 쌍 재허용·고리 차단이 그대로다', async () => {
  const epoch = Date.parse('2026-12-07T04:00:00Z'), minute = 60_000;
  const pane = claude();
  const show = () => Object.assign(pane, {stage: 'account', marked: 3, confirmMarked: 1});
  let clock = epoch;
  const entries = [], done = () => entries.filter(e => e.kind === 'account-copy' && e.result);
  const watch = new ChoiceDialogWatch({home: HOME, sleep: async () => {}, now: () => clock,
    record: e => entries.push({...e, t: new Date(clock).toISOString()}),
    copy: {sleep: async () => {}, read: () => pane.screen(), paneLive: () => true,
      key: (role, name, pid, verify) => { verify(); pane.press(name); }}});
  const tick = async (at, screen) => {
    clock = epoch + at;
    const view = {role: 'qa-worker', alive: true, pid: 1, expectedPid: 1, harness: 'claude',
      screen: screen ?? pane.screen(), startedAt: new Date(epoch).toISOString()};
    return watch.tick({observations: new Map([['kadan-qa-worker', view]]), entries});
  };
  await tick(0);
  assert.deepEqual(pane.keys, ['Enter', 'Up', 'Enter']);
  await tick(minute, IDLE);
  show();
  const blocked = await tick(5 * minute);
  assert.equal(blocked.alerts.find(a => a.dialog === 'account')?.copy?.reason, 'already-attempted');
  assert.equal(pane.keys.length, 3);
  Object.assign(pane, {stage: 'done'});
  await tick(SAME_PAIR_GAP_MS + minute, IDLE);
  show();
  assert.deepEqual((await tick(SAME_PAIR_GAP_MS + 2 * minute)).alerts, []);
  assert.deepEqual(pane.keys.slice(3), ['Enter', 'Up', 'Enter']);
  assert.deepEqual(done().map(e => e.result), ['accepted', 'accepted']);
});

test('4번째에서 시작한 첫 위 화살표가 버려져 바닥 줄이 바뀌어도 한 번 다시 보내 이어 간다', async () => {
  // 2.1.337의 버린 키 표시는 두 꼴이다(`↓ after a second` — 위 화살표여도 같은 기호 — 와 `wait a second, then press again`).
  const dropped = ['Not answered yet · ↓ after a second', 'Not answered yet · wait a second, then press again'];
  for (const hint of dropped) {
    const pane = claude();
    let footer = 'Enter to confirm · Esc to exit', drops = 1;
    const read = () => (pane.stage === 'account'
      ? S.accountDialog({options: FOUR, marked: pane.marked, footer: ['', ` ${footer}`]}) : pane.screen());
    const key = (name, verify) => {
      verify();
      if (drops > 0) {
        drops -= 1;
        footer = hint;
        pane.keys.push(name);
        return;
      }
      pane.press(name);
    };
    const result = await run(pane, {choice: 'copy', read, key});
    assert.deepEqual([result.result, result.reason], ['accepted', 'copy-continue'], hint);
    assert.deepEqual(result.keys, ['Up', 'Up', 'Enter', 'Up', 'Enter'], hint);
    assert.deepEqual(pane.entered, [COPY, 'Continue']);
  }
});

// 확인 창을 키마다 다시 읽을 때 본문의 계정 쌍도 대조한다. 같은 도착 계정으로 가는 다른 방향을 영구 승인하지 않는다.
for (const [id, changeAt, sent] of [['Q7b', 'Up', ['Enter']], ['Q7c', 'Enter', ['Enter', 'Up']]]) {
  test(`${id} remember 확인 창의 본문 계정이 ${changeAt} 직전에 바뀌면 그 키부터 보내지 않는다`, async () => {
    for (const side of ['from', 'to']) {
      const confirm = {};
      const pane = claude({confirm});
      const key = (name, verify) => {
        if (pane.stage === 'confirm' && name === changeAt) confirm[side] = '<계정C>';
        verify();
        pane.press(name);
      };
      const result = await run(pane, {choice: 'remember', key});
      assert.deepEqual([result.result, result.reason, result.keys], ['failed', 'screen-changed', sent], side);
      assert.deepEqual(pane.entered, [REMEMBER], side);
    }
  });
}

test('Q7d 계정 쌍이 그대로인 remember는 accepted다', async () => {
  const pane = claude();
  const result = await run(pane, {choice: 'remember'});
  assert.deepEqual([result.result, result.reason, result.keys],
    ['accepted', 'remember-continue', ['Enter', 'Up', 'Enter']]);
});

// 아래 R 시험은 choice를 넘기지 않는다 — 기본값이 실제로 하는 일을 본다. 3개 옛 창의 기본값(R3)은 Q1이 본다.
test('R1 4개 창, 커서 4번째, 기본값: 4번째 Enter → 확인 창 Continue → accepted(remember-continue)', async () => {
  const pane = claude({marked: 3});
  const result = await run(pane);
  assert.deepEqual([result.result, result.reason], ['accepted', 'remember-continue']);
  assert.deepEqual(result.keys, ['Enter', 'Up', 'Enter']);
  assert.deepEqual(pane.entered, [REMEMBER, 'Continue']);
});

test('R2 4개 창, 커서 Exit, 기본값: 아래 3번으로 4번째를 고른다', async () => {
  const pane = claude({marked: 0});
  const result = await run(pane);
  assert.deepEqual([result.result, result.reason], ['accepted', 'remember-continue']);
  assert.deepEqual(result.keys, ['Down', 'Down', 'Down', 'Enter', 'Up', 'Enter']);
  assert.deepEqual(pane.entered, [REMEMBER, 'Continue']);
});

test('R4 4번째 줄의 계정이 다르면 기본값에서도 키를 하나도 보내지 않는다', async () => {
  for (const accounts of [{from: '<계정C>'}, {to: '<계정C>'}]) {
    const pane = claude({options: S.accountOptions4(accounts)});
    const result = await run(pane);
    assert.deepEqual([result.result, result.reason], ['skipped', 'continue-account-mismatch']);
    assert.deepEqual([result.keys, pane.keys], [[], []]);
  }
});

test('R5 4번째를 고른 뒤 Copy 확인 창이 뜨면 failed(confirm-unrecognized)이고 더 누르지 않는다', async () => {
  const pane = claude({onKey: (p, name) => { if (name === 'Enter' && p.entered.length === 1) p.kind = 'copy'; }});
  const result = await run(pane);
  assert.deepEqual([result.result, result.reason, result.keys], ['failed', 'confirm-unrecognized', ['Enter']]);
  assert.deepEqual(pane.entered, [REMEMBER]);
  assert.match(pane.screen(), /Copy this session to /u);
});

test('R6 원장 결과 행의 reason이 고른 선택지를 남기고 행의 칸은 두 창이 같다', async () => {
  const fields = ['by', 'from', 'keys', 'kind', 'pid', 'reason', 'result', 'role', 'screenLog', 'session',
    'startedAt', 'to'];
  const cases = [[FOUR, 'remember-continue'], [['Exit Claude Code', 'Change login', COPY], 'copy-continue']];
  for (const [index, [options, reason]] of cases.entries()) {
    const pane = claude({options, marked: 0});
    const entries = [];
    const watch = new ChoiceDialogWatch({home: HOME, sleep: async () => {}, record: e => entries.push(e),
      copy: {sleep: async () => {}, read: () => pane.screen(), paneLive: () => true,
        key: (role, name, pid, verify) => { verify(); pane.press(name); }}});
    const role = `qa-ledger-${index}`;
    const view = {role, alive: true, pid: 1, expectedPid: 1, harness: 'claude', screen: pane.screen(),
      startedAt: '2026-12-07T04:00:00.000Z'};
    await watch.tick({observations: new Map([[`kadan-${role}`, view]]), entries});
    const rows = entries.filter(e => e.kind === 'account-copy' && e.result);
    assert.deepEqual(rows.map(row => [row.result, row.reason]), [['accepted', reason]]);
    assert.deepEqual(Object.keys(rows[0]).sort(), fields);
  }
});

test('R7 확인 단계의 사유 문구는 어느 선택지에도 맞고 계정 주소가 없다', () => {
  const texts = {
    'confirm-account-mismatch': '확인 창의 계정이 다름',
    'confirm-unrecognized': '선택지를 고른 뒤 확인 창을 알아보지 못함',
    'returned-to-account-dialog': '확인 뒤 계정 창으로 돌아옴',
  };
  for (const [reason, text] of Object.entries(texts)) {
    const body = formatAlertBody({kind: '선택창', dialog: 'account', role: 'qa-worker',
      copy: {result: 'failed', reason}});
    assert.ok(body.includes(text), reason);
    assert.doesNotMatch(body, /복사|Copy|@\S+\.\S+/u, reason);
  }
});

// 끄기 파일은 키마다 다시 본다. 홈은 시험마다 따로 만들어 다른 시험에 파일이 남지 않게 한다.
const offHome = () => mkdtempSync(join(HOME, 'off-'));
const turnOff = home => writeFileSync(join(home, ACCOUNT_COPY_OFF), '');

test('R8 1단계 Enter 직후 끄기 파일이 생기면 확인 창 키 0개, failed(switch-off-midway)', async () => {
  for (const [choice, line] of [[undefined, REMEMBER], ['copy', COPY]]) {
    const home = offHome();
    const pane = claude({onKey: (p, name) => { if (name === 'Enter' && p.entered.length === 1) turnOff(home); }});
    const result = await run(pane, {home, ...(choice ? {choice} : {})});
    assert.deepEqual([result.result, result.reason], ['failed', 'switch-off-midway'], line);
    assert.deepEqual(pane.entered, [line], line);
    assert.equal(result.keys.at(-1), 'Enter', line);
    assert.equal(pane.stage, 'confirm', line);
  }
});

test('R8 확인 창의 마지막 Enter 직전에 생겨도 그 Enter를 보내지 않는다', async () => {
  const home = offHome();
  const pane = claude({onKey: (p, name) => { if (name === 'Up' && p.stage === 'confirm') turnOff(home); }});
  const result = await run(pane, {home});
  assert.deepEqual([result.result, result.reason, result.keys], ['failed', 'switch-off-midway', ['Enter', 'Up']]);
  assert.deepEqual(pane.entered, [REMEMBER]);
});

test('R9 1단계 화살표 사이에 끄기 파일이 생기면 그 키부터 보내지 않는다', async () => {
  const home = offHome();
  const pane = claude({marked: 0, onKey: () => turnOff(home)});
  const result = await run(pane, {home});
  assert.deepEqual([result.result, result.reason, result.keys], ['failed', 'switch-off-midway', ['Down']]);
  assert.deepEqual([pane.keys, pane.entered], [['Down'], []]);
});

test('R10 시도 전에 끄기 파일이 있으면 skipped(switch-off)이고 키·시도 기록이 없다', async () => {
  const home = offHome();
  turnOff(home);
  const pane = claude();
  let attempts = 0;
  const result = await run(pane, {home, attempt: () => { attempts += 1; }});
  assert.deepEqual([result.result, result.reason, result.keys], ['skipped', 'switch-off', []]);
  assert.deepEqual([pane.keys, attempts], [[], 0]);
});

test('R10 첫 키 직전에 생기면 보낸 키가 없으므로 skipped(switch-off)다', async () => {
  const home = offHome();
  const pane = claude();
  const result = await run(pane, {home, attempt: () => turnOff(home)});
  assert.deepEqual([result.result, result.reason, result.keys, pane.keys], ['skipped', 'switch-off', [], []]);
});

// 홈 자리를 보통 파일로 바꾸면 끄기 파일 확인이 ENOTDIR로 던진다(권한 오류처럼 "있는지 모름").
const breakHome = home => {
  renameSync(home, `${home}-moved`);
  writeFileSync(home, '');
};

test('R11 끄기 파일 확인이 던지면 그 키를 보내지 않고 accepted가 아니다', async () => {
  const before = offHome();
  breakHome(before);
  const untouched = claude();
  const first = await run(untouched, {home: before});
  assert.deepEqual([first.result, first.reason, untouched.keys], ['skipped', 'switch-off', []]);
  const during = offHome();
  const pane = claude({onKey: (p, name) => { if (name === 'Enter' && p.entered.length === 1) breakHome(during); }});
  const second = await run(pane, {home: during});
  assert.deepEqual([second.result, second.reason, second.keys], ['failed', 'switch-off-midway', ['Enter']]);
  assert.deepEqual(pane.entered, [REMEMBER]);
});

test('도중에 꺼진 사유 문구는 끄기 파일을 말하고 계정 주소가 없다', () => {
  const body = formatAlertBody({kind: '선택창', dialog: 'account', role: 'qa-worker',
    copy: {result: 'failed', reason: 'switch-off-midway'}});
  assert.ok(body.includes('누르는 도중 자동 선택이 꺼져 멈춤(account-copy.off)'));
  assert.doesNotMatch(body, /@\S+\.\S+/u);
});
