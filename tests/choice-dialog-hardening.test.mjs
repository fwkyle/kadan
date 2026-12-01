// 1라운드 독립검수(중요 5·사소 2)의 발견을 하나씩 재현하는 시험. 가짜 화면·가짜 tmux 응답만 쓴다(실제 Claude·운영 세션 없음).
// 발견 번호는 검수 결과의 번호다. 각 시험은 고치기 전 코드에서 실패하고 고친 뒤 통과한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {autoCopyAccount} from '../src/account-copy.mjs';
import * as dialogs from '../src/choice-dialog.mjs';
const {accountCopyConfirm, accountSwitchDialog, choiceDialog} = dialogs;
import {sendTmuxAccountKey} from '../src/floor-tmux.mjs';
import {createWatchSenders, sendWatchMessage} from '../src/commands/watch.mjs';
import {ChoiceDialogWatch, writeAccountCopySample} from '../src/watch-choice-dialog.mjs';
import {WatchReports} from '../src/watch-report.mjs';
import {formatAlertBody} from '../src/watch-alert-body.mjs';
import {isNotificationHold} from '../src/notification-guard.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

const HOME = process.env.KADAN_HOME;
const SESSION = 'kadan-qa-review', ROLE = 'qa-review', PID = 12345;
const COPY = `Copy to ${S.NOW} and continue`;
const DONE = '⏺ 이어서 진행합니다.\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on';

// 실제 전용 키 함수(sendTmuxAccountKey)를 가짜 tmux 응답으로 돌린다. 화면은 키가 닿을 때의 줄로 해석한다.
// hooks: beforeKey(키 검사가 시작될 때 — has-session), afterSleep, afterFirstEnter·afterSecondEnter(그 Enter 뒤의 화면).
function simulatedPane({initial, beforeKey, afterSleep, afterFirstEnter, afterSecondEnter} = {}) {
  let clock = 0, screen = initial ?? S.accountDialog({marked: 2}), phase = 'account', entered = 0;
  const keys = [];
  const setScreen = next => { screen = next; };
  const run = ([command, ...args]) => {
    if (command === 'capture-pane') return screen;
    if (command === 'has-session') { beforeKey?.({phase, setScreen, keys}); return ''; }
    if (command === 'display-message') return args.at(-1) === '#{pane_in_mode}' ? '0' : `${PID}|0`;
    if (command === 'list-clients' || command === 'show-options') return '';
    assert.equal(command, 'send-keys');
    const key = args.at(-1);
    const parsed = phase === 'account' ? accountSwitchDialog(screen) : accountCopyConfirm(screen);
    const selected = parsed?.options[parsed.marked] ?? 'other-dialog';
    keys.push([phase, key, selected]);
    if (key !== 'Enter') return '';
    entered += 1;
    if (entered === 1 && /^Copy to \S.* and continue$/u.test(selected)) { phase = 'confirm'; setScreen(afterFirstEnter ?? S.copyConfirm({marked: 0})); }
    else if (phase === 'confirm' && selected === 'Go Back') { phase = 'account'; setScreen(S.accountDialog()); }
    else { phase = 'after'; setScreen(afterSecondEnter ?? DONE); }
    return '';
  };
  const execute = () => autoCopyAccount({
    home: HOME, read: () => screen, paneLive: () => true, now: () => clock,
    key: (name, verify) => sendTmuxAccountKey(SESSION, name, {expectedPid: PID, run, beforeKey: verify}),
    sleep: async ms => { clock += ms; afterSleep?.({ms, phase, setScreen}); },
  });
  return {keys, execute, enters: () => keys.filter(([, key]) => key === 'Enter').map(([, , selected]) => selected)};
}

test('중요 1: 키 검사(생존·PID·사람 입력) 사이에 ❯ 줄이 바뀌면 Exit·Change login·Go Back에 Enter를 보내지 않는다', async () => {
  for (const target of ['Exit Claude Code', 'Change login', 'Go Back']) {
    const pane = simulatedPane({beforeKey: ({phase, setScreen}) => {
      if (target === 'Go Back' && phase === 'confirm') setScreen(S.copyConfirm({marked: 1}));
      if (target !== 'Go Back' && phase === 'account') setScreen(S.accountDialog({marked: target === 'Exit Claude Code' ? 0 : 1}));
    }});
    const outcome = await pane.execute();
    assert.ok(!pane.enters().includes(target), `${target}: ${JSON.stringify(pane.keys)}`);
    assert.deepEqual([outcome.result, outcome.reason], ['failed', 'screen-changed'], target);
  }
  // 대조: 화면이 그대로면 Copy와 Continue에만 Enter가 간다.
  const control = simulatedPane();
  const done = await control.execute();
  assert.deepEqual(control.keys, [['account', 'Enter', COPY], ['confirm', 'Enter', 'Continue']]);
  assert.equal(done.result, 'accepted');
});

test('중요 1: 화살표가 먹지 않아 기다리는 사이 다른 선택 창으로 바뀌면 그 창에 화살표를 다시 보내지 않는다', async () => {
  const pane = simulatedPane({initial: S.accountDialog(), afterSleep: ({ms, setScreen}) => { if (ms === 1200) setScreen(S.genericDialog()); }});
  const outcome = await pane.execute();
  assert.deepEqual(pane.keys, [['account', 'Down', 'Exit Claude Code']]);
  assert.deepEqual([outcome.result, outcome.reason], ['failed', 'screen-changed']);
});

test('중요 1: 전용 키 함수는 보내기 직전 확인(beforeKey) 없이는 키를 보내지 않는다', () => {
  const sent = [];
  const run = ([command, ...args]) => { if (command === 'send-keys') sent.push(args.at(-1)); return command !== 'display-message' ? '' : args.at(-1) === '#{pane_in_mode}' ? '0' : `${PID}|0`; };
  assert.throws(() => sendTmuxAccountKey(SESSION, 'Enter', {expectedPid: PID, run}), /보내기 직전 화면 확인/u);
  const order = [];
  const traced = args => { order.push(args[0]); return run(args); };
  sendTmuxAccountKey(SESSION, 'Down', {expectedPid: PID, run: traced, beforeKey: () => order.push('beforeKey')});
  // 확인은 모든 검사 뒤, send-keys 바로 앞이다.
  assert.deepEqual(order.slice(-2), ['beforeKey', 'send-keys']);
  assert.throws(() => sendTmuxAccountKey(SESSION, 'Enter', {expectedPid: PID, run, beforeKey: () => { throw new Error('화면 바뀜'); }}), /화면 바뀜/u);
  assert.deepEqual(sent, ['Down']);
});

test('중요 2: 확인 창에 세 번째 선택지가 다른 들여쓰기로 보이면 누르지 않는다(바닥 줄은 아는 문구만)', async () => {
  const third = S.copyConfirm({marked: 0, footer: ['  Cancel copy', '  Enter to confirm · Esc to cancel']});
  const pane = simulatedPane({afterFirstEnter: third});
  const outcome = await pane.execute();
  assert.deepEqual(pane.keys, [['account', 'Enter', COPY]]);
  assert.deepEqual([outcome.result, outcome.reason], ['failed', 'confirm-unrecognized']);
  // 같은 화면에 감시기 전송도 들어가지 않는다(누르는 판정은 가장 좁게, 막는 판정은 가장 넓게).
  assert.ok(choiceDialog(third));
  // 계정 창도 같다: 바닥 줄 자리에 모르는 줄이 있으면 계정 창으로 알리되 누르지 않는다.
  const odd = simulatedPane({initial: S.accountDialog({marked: 2, footer: ['  Something else', '  Enter to confirm · Esc to exit']})});
  const skipped = await odd.execute();
  assert.deepEqual([skipped.result, skipped.reason, odd.keys], ['skipped', 'footer-unknown', []]);
});

test('중요 2: 닫히지 않은 도구 출력이 인용한 창 모양으로 화면이 끝나도 계정 창이 아니다', async () => {
  const quoted = ['⏺ 출력 예시를 보여 드립니다.', '  ⎿  아래는 카드에서 복사한 화면입니다.', S.accountDialog({marked: 2})].join('\n');
  assert.equal(accountSwitchDialog(quoted), null);
  const pane = simulatedPane({initial: quoted});
  // 원칙 E(4라운드): 누르는 쪽은 이 화면을 "사라짐"(null)이 아니라 "모양 모름"으로 돌려준다(키 0개).
  assert.equal((await pane.execute())?.result, 'unrecognized');
  assert.deepEqual(pane.keys, []);
  // 들여쓴 인용(도구 출력 안)도 아니다. 실측 A·B는 그대로 계정 창이다.
  assert.equal(accountSwitchDialog(S.accountDialog().split('\n').map(line => `     ${line}`).join('\n')), null);
  for (const screen of [S.ACCOUNT_A, S.ACCOUNT_B]) assert.ok(accountSwitchDialog(screen)?.strict);
  // 한계(문서에 적음): 인용이 실제 화면과 글자까지 같은 모양(빈 줄 + 가로선 + 앞쪽 제목)으로 화면 끝에 있고 입력창이 없으면 글자만으로는 가를 수 없다.
  const exact = ['⏺ 출력 예시를 보여 드립니다.', '  ⎿  아래는 카드에서 복사한 화면입니다.', '', S.accountDialog({marked: 2})].join('\n');
  assert.ok(accountSwitchDialog(exact), '실제 화면과 같은 모양은 계정 창으로 읽힌다(알려진 한계)');
  // 누를 수 있는 계정 창으로는 읽지 않아도 조용히 넘어가지 않는다. 원칙 E(4라운드): 화면 끝 덩어리에 계정 창 제목이 보이면 계정 창 종류다
  // (전송 보류 + 첫 주기 계정 경보. 입력창 없이 인용으로 끝나는 화면이 실제 창이 아니면 오탐 쪽으로 틀린다 — 문서의 한계).
  assert.equal(choiceDialog(quoted)?.kind, 'account');
  // 확인 창도 같은 구조 조건이다.
  const quotedConfirm = ['⏺ 확인 창은 이렇게 생겼습니다.', '  ⎿  예시:', S.copyConfirm({marked: 0})].join('\n');
  assert.ok(!accountCopyConfirm(quotedConfirm)?.strict);
});

const senderCalls = read => {
  const calls = [], blocked = [];
  const entries = [{kind: 'start', role: ROLE, session: SESSION, panePid: PID}];
  const senders = createWatchSenders(() => entries, {selectedFloor: {name: 'fake', read, sendEnter: () => calls.push('queue-enter')}, send: () => calls.push('watch-send')});
  for (const action of [() => senders.sendAlert(ROLE, 'test'), () => senders.sendNudge(ROLE, 'test'), () => senders.sendMailReminder(ROLE, 'test', PID),
    () => senders.resume429(ROLE, 'test', PID), () => senders.sendQueueEnter(ROLE, PID)]) {
    try { action(); } catch (error) { blocked.push(error); }
  }
  return {calls, blocked};
};

test('중요 3: 바닥 줄 없는 2단계 확인 창에도 감시기 전송 5가지가 모두 들어가지 않는다', () => {
  const noFooter = S.copyConfirm({footer: []});
  assert.ok(accountCopyConfirm(noFooter));
  assert.ok(choiceDialog(noFooter));
  const {calls, blocked} = senderCalls(() => noFooter);
  assert.deepEqual(calls, []);
  assert.deepEqual(blocked.map(error => error.code), Array(5).fill('KADAN_CHOICE_DIALOG'));
});

test('중요 3: 전송 전 화면 읽기가 실패하면 보내지 않는다(실패 닫힘, 다음 순회에 다시 시도하는 보류)', () => {
  // 읽기가 던짐·빈 응답·빈 화면(tmux 바닥은 조회 실패를 빈 글자로 준다) 모두 못 읽은 것이다.
  for (const read of [() => { throw new Error('synthetic capture failure'); }, () => null, () => '', () => '  \n\n']) {
    const {calls, blocked} = senderCalls(read);
    assert.deepEqual(calls, []);
    assert.equal(blocked.length, 5);
    for (const error of blocked) {
      assert.equal(error.code, 'KADAN_CHOICE_SCREEN_UNREADABLE');
      assert.equal(isNotificationHold(error), true);
    }
  }
  // 세션이 죽어서 못 읽은 것은 보류가 아니다: 전송의 생존 검사가 답하게 둔다(전달 실패 상신·보관 경로가 그대로 돈다).
  const dead = [];
  const deadFloor = {name: 'fake', read: () => null, alive: () => false, sendEnter: () => dead.push('queue-enter')};
  const senders = createWatchSenders(() => [{kind: 'start', role: ROLE, session: SESSION, panePid: PID}], {selectedFloor: deadFloor, send: () => dead.push('guarded-send')});
  senders.sendAlert(ROLE, 'test'); senders.sendMailReminder(ROLE, 'test', PID); senders.sendQueueEnter(ROLE, PID);
  assert.deepEqual(dead, ['guarded-send', 'guarded-send', 'queue-enter'], '죽은 세션은 이 검사를 지나 전송 쪽 생존 검사로 간다');
  // 밀림이 이어져 사용자에게 올라갈 때 "입력 보호 없이 넣음"이라고 말하지 않는다.
  const body = formatAlertBody({kind: '알림밀림', role: ROLE, holdCount: 3, holdCode: 'KADAN_CHOICE_SCREEN_UNREADABLE', heldSince: 't'});
  assert.match(body, /화면을 읽지 못해/u);
  assert.doesNotMatch(body, /입력 보호 없이 넣음/u);
});

test('중요 3: 계정 창으로 관찰한 역할에서 키 쪽 화면 읽기만 실패하면 "창 사라짐"이 아니라 그 주기에 바로 알린다', async () => {
  let keys = 0;
  const watch = new ChoiceDialogWatch({home: HOME, sleep: async () => {}, record: () => assert.fail('원장 기록 없음'),
    copy: {read: () => { throw new Error('synthetic capture failure'); }, key: () => { keys += 1; }, paneLive: () => true}});
  const observed = new Map([[SESSION, {role: ROLE, harness: 'claude', alive: true, pid: PID, screen: S.accountDialog()}]]);
  for (let tick = 0; tick < 2; tick++) {
    const view = await watch.tick({observations: observed});
    assert.deepEqual(view.alerts.map(a => [a.dialog, a.copy?.reason]), [['account', 'screen-unreadable'], ['account-user', undefined]], `tick ${tick}`);
  }
  assert.equal(keys, 0);
  // 읽기 실패는 세대의 1회를 쓰지 않는다: 읽히기 시작하면 그때 누른다.
  assert.equal(watch.attempts.size, 0);
  assert.match(formatAlertBody({kind: '선택창', dialog: 'account', session: SESSION, role: ROLE, line: 'x', copy: {result: 'skipped', reason: 'screen-unreadable'}}), /화면을 다시 읽지 못함/u);
});

test('중요 4: 2단계 Enter 뒤 일부만 남은 화면·모르는 화면은 성공으로 닫지 않는다(입력창·일하는 표시가 돌아와야 accepted)', async () => {
  const cases = {
    '제목만 남음': `  Copy this session to ${S.NOW}?`,
    '모르는 글': '  Preparing the copy',
    '확인 창이 남음': S.copyConfirm({footer: []}),
  };
  for (const [name, after] of Object.entries(cases)) {
    const pane = simulatedPane({afterSecondEnter: after});
    const outcome = await pane.execute();
    assert.equal(outcome.result, 'failed', name);
    assert.ok(['result-unconfirmed', 'prompt-remains'].includes(outcome.reason), `${name}: ${outcome.reason}`);
    assert.deepEqual(pane.enters(), [COPY, 'Continue'], name);
  }
  // 대조: 빈 입력창이 돌아오거나 일하는 표시가 보이면 accepted.
  for (const after of [DONE, '⏺ 이어서 진행합니다.\n\n✻ Cogitating… (3s · ↓ 12 tokens)\n\n────────\n❯ \n────────']) {
    assert.equal((await simulatedPane({afterSecondEnter: after}).execute()).result, 'accepted');
  }
  // 늦게 돌아와도(다시 읽기 유한 횟수 안) accepted.
  let reads = 0;
  const slow = simulatedPane({afterSecondEnter: '  Preparing the copy', afterSleep: ({phase, setScreen}) => { if (phase === 'after' && ++reads === 6) setScreen(DONE); }});
  assert.equal((await slow.execute()).result, 'accepted');
});

test('중요 5: 진단 표본에는 선택 창 덩어리만 남고(그 밖 화면 글 없음) 메일 주소 꼴은 가려진다', async () => {
  const SECRET = 'SYNTHETIC_REVIEW_SECRET=fictional-marker';
  const mail = 'someone@example.test';
  const account = [`⏺ ${SECRET}`, '', S.accountDialog({marked: 2}).replaceAll(S.NOW, mail)].join('\n');
  const confirm = `${SECRET}\n\n${S.copyConfirm({marked: 0, account: mail})}`;
  // 성공한 경우, 2단계를 못 알아본 경우(모르는 화면), 끝 화면에 창 일부가 남은 경우.
  const runs = [
    simulatedPane({initial: account, afterFirstEnter: confirm, afterSecondEnter: `${SECRET}\n${DONE}`}),
    simulatedPane({initial: account, afterFirstEnter: `${SECRET}\n  Totally unknown dialog for ${mail}\n  ❯ Maybe\n    Later`}),
    simulatedPane({initial: account, afterFirstEnter: confirm, afterSecondEnter: `${SECRET}\n  Copy this session to ${mail}?`}),
  ];
  const results = [];
  for (const [index, pane] of runs.entries()) {
    const outcome = await pane.execute();
    const dir = fs.mkdtempSync(path.join(HOME, 'sample-'));
    const file = writeAccountCopySample(dir, {session: SESSION, at: index, outcome});
    assert.ok(file, `run ${index}`);
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(!text.includes('SYNTHETIC_REVIEW_SECRET') && !text.includes('fictional-marker'), `run ${index}: 창 밖 글이 남음`);
    assert.ok(!text.includes(mail) && !text.includes('@'), `run ${index}: 메일 주소가 남음`);
    assert.match(text, /This session belongs to another account/u, `run ${index}`);
    results.push(`${outcome.result}:${outcome.reason}`);
  }
  // 세 경우가 실제로 서로 다른 길(성공 / 2단계 못 알아봄 / 끝 화면 미확인)을 지났는지 확인한다.
  // (끝 화면에 확인 창 제목이 남은 경우는 3라운드 원칙 B·C로 "창이 남음"이다.)
  assert.deepEqual(results, ['accepted:copy-continue', 'failed:confirm-unrecognized', 'failed:prompt-remains']);
  // 못 알아본 화면에서, 창의 문구와 같은 말로 시작하는 대화 글(값이 들어가는 자리)도 그대로 남지 않는다.
  const tricky = [`Using the ${SECRET} token`, `Started as ${SECRET}`, `Logged in as ${mail}`, `Copy to ${SECRET} and continue`,
    `Copy this session to ${SECRET}?`, `Not answered yet · ${SECRET} after a second`, '  ❯ Go Back'].join('\n');
  const shape = dialogs.dialogSample?.(tricky) ?? tricky;
  assert.ok(!shape.includes('SYNTHETIC_REVIEW_SECRET') && !shape.includes('fictional-marker') && !shape.includes('@'), shape);
  const shapeLines = shape.split('\n');
  assert.deepEqual([...shapeLines.slice(0, 5), shapeLines[6]], ['Using <계정>', 'Started as <계정>', 'Logged in as <계정>', 'Copy to <계정> and continue',
    'Copy this session to <계정>?', '  ❯ Go Back']);
  // 버린 키 표시의 기호 자리에 낱말이 있으면 아는 바닥 줄이 아니라서(3라운드 원칙 A) 글자를 모두 지운다.
  assert.match(shapeLines[5], /^[x _=·-]+$/u);
  // 알아본 2단계 창은 덩어리가 남는다(표본의 목적).
  const ok = await simulatedPane({initial: account, afterFirstEnter: confirm}).execute();
  assert.match(ok.screens.confirm, /Copy this session to <계정>\?[\s\S]*Continue[\s\S]*Go Back/u);
});

test('사소 1: 감시AI 보고도 받을 감독의 창이 선택 창이면 그 창에 넣지 않고 다음 상위로 넘긴다', () => {
  const parents = new Map([[ROLE, 'qa-boss'], ['qa-boss', 'qa-upper'], ['qa-upper', '@user']]);
  for (const blocked of [[], ['qa-boss'], ['qa-boss', 'qa-upper']]) {
    const dir = fs.mkdtempSync(path.join(HOME, 'ai-'));
    const calls = [], records = [], user = [];
    const floor = {list: () => [ROLE, 'qa-boss', 'qa-upper'].map(role => ({session: `kadan-${role}`, alive: true})),
      read: which => (blocked.includes(which.slice(6)) ? S.accountDialog() : DONE)};
    const reports = new WatchReports({home: HOME, floor, record: row => records.push(row),
      send: (role, message) => (role === '@user' ? user.push(message) : sendWatchMessage(role, message, {selectedFloor: floor, readStart: () => null, send: () => calls.push(role)}))});
    const result = reports.deliver({requestId: `qa-report-${blocked.length}`, role: ROLE, session: SESSION, key: `stall:${SESSION}`, routes: [],
      superRole: 'qa-upper', evidencePath: dir, source: 'stall'}, {verdict: '정체', level: 'AMBER'}, 'synthetic report', parents, true);
    const expected = blocked.length === 0 ? 'qa-boss' : blocked.length === 1 ? 'qa-upper' : '@user';
    assert.equal(result.recipient, expected, JSON.stringify(blocked));
    assert.equal(result.delivery, 'sent');
    assert.deepEqual(calls, expected === '@user' ? [] : [expected]);
    assert.equal(user.length, expected === '@user' ? 1 : 0);
    assert.ok(!records.some(row => row.held), '선택 창 때문에 보류로 남기지 않는다');
  }
});

test('사소 2: 자동 선택의 키 경로는 원장을 읽지 않고, 슈퍼감독 프로필 표는 원장이 그대로면 다시 만들지 않는다', async () => {
  let ledgerReads = 0;
  const entries = [{kind: 'start', role: ROLE, session: SESSION, panePid: PID}];
  const senders = createWatchSenders(() => { ledgerReads += 1; return entries; }, {selectedFloor: {name: 'tmux', read: () => DONE}, send: () => {}});
  assert.ok(senders.accountCopy);
  // 키 함수는 tmux를 부르기 전에 원장(시작 기록)을 찾지 않는다. tmux가 없는 가짜 세션이라 호출 자체는 실패해도 된다.
  for (let i = 0; i < 5; i++) { try { senders.accountCopy.key(ROLE, 'Down', PID, () => {}); } catch { /* 가짜 세션 */ } }
  assert.equal(ledgerReads, 0);
  const {dialogExclusion} = await import('../src/watch-choice-dialog.mjs');
  assert.equal(typeof dialogExclusion, 'function');
  const counted = count => {
    let visits = 0;
    const list = Array.from({length: count}, (_, i) => (i === 0 ? {kind: 'start', role: 'qa-top', session: 'kadan-qa-top', roleProfile: 'super'} : {kind: 'note'}));
    return {list: new Proxy(list, {get: (target, property, receiver) => { if (typeof property === 'string' && /^\d+$/u.test(property)) visits += 1; return Reflect.get(target, property, receiver); }}),
      visits: () => visits};
  };
  const excluded = dialogExclusion();
  const ledger = counted(1000), parents = new Map([[ROLE, 'qa-top'], ['qa-top', '@user']]);
  assert.equal(excluded('qa-top', ledger.list, parents), true);
  assert.equal(excluded(ROLE, ledger.list, parents), false);
  const first = ledger.visits();
  assert.equal(first, 1000);
  // 선택 창이 남아 있는 다음 순회들: 원장 길이가 같으면 다시 훑지 않는다.
  for (let cycle = 0; cycle < 5; cycle++) { excluded('qa-top', ledger.list, parents); excluded(ROLE, ledger.list, parents); }
  assert.equal(ledger.visits(), first);
});
