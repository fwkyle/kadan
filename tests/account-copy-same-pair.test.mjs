import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {ChoiceDialogWatch, ACCOUNT_USER_ALERT_ID, SAME_PAIR_GAP_MS} from '../src/watch-choice-dialog.mjs';
import {ACCOUNT_COPY_OFF} from '../src/account-copy.mjs';
import {formatAlertBody, seedAlertState} from '../src/watch-alert-body.mjs';
import {alertSendKey} from '../src/watch-runner.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

// 같은 세대에서 직전 accepted와 같은 (from, to) 창이 오래 뒤 새로 뜨면 1회 다시 누른다
// (kadan/work-account-copy-same-pair-repeat). 감시기 메모리 단위(ChoiceDialogWatch.tick) 시험이다.
// 시각은 주입한 now로만 움직이고 기다림(sleep)은 없다. 역할·계정 주소는 가짜다.
// 키는 실제 autoCopyAccount 경로(가짜 read/key)로 보낸다.
const MIN = 60_000;
const epoch = Date.parse('2026-12-01T04:00:00Z');
const stamp = ms => new Date(ms).toISOString();
const HOME = process.env.KADAN_HOME;
const ROLE = 'qa-worker', SESSION = `kadan-${ROLE}`;
const IDLE = '⏺ 결과를 기다립니다.\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on';
const GAP = SAME_PAIR_GAP_MS;
const FOUR_DAYS = 4 * 24 * 60 * MIN;

// 한 역할의 가짜 Claude 창. show()로 같은 (from, to) 창을 다시 띄운다.
function pane({started = S.STARTED, now = S.NOW} = {}) {
  const p = {stage: 'account', marked: 0, confirmMarked: 1, started, now, keys: []};
  const screen = () => {
    if (p.stage === 'account') return S.accountDialog({marked: p.marked, started: p.started, now: p.now});
    return p.stage === 'confirm' ? S.copyConfirm({marked: p.confirmMarked, account: p.now}) : IDLE;
  };
  const copy = {sleep: async () => {}, read: () => screen(), paneLive: () => true,
    key: (role, name, pid, verify) => {
      verify();
      p.keys.push(name);
      const list = p.stage === 'account'
        ? ['Exit Claude Code', 'Change login', `Copy to ${p.now} and continue`] : ['Continue', 'Go Back'];
      const at = p.stage === 'account' ? 'marked' : 'confirmMarked';
      if (name === 'Down') p[at] = Math.min(list.length - 1, p[at] + 1);
      else if (name === 'Up') p[at] = Math.max(0, p[at] - 1);
      else p.stage = p.stage === 'account' ? 'confirm' : 'done';
    }};
  const show = (extra = {}) => Object.assign(p, {stage: 'account', marked: 0, confirmMarked: 1}, extra);
  return Object.assign(p, {screen, copy, show});
}

// 감시기 + 가짜 시계 + 가짜 원장(entries). record가 원장 줄을 쌓고, tick은 그 entries를 그대로 읽는다.
function rig({claude = pane(), seed = [], role = ROLE, harness = 'claude', excluded = () => false} = {}) {
  const r = {clock: epoch, rows: [], entries: [...seed], claude};
  r.watch = new ChoiceDialogWatch({copy: claude.copy, home: HOME, sleep: async () => {}, now: () => r.clock,
    record: e => { r.rows.push(e); r.entries.push({...e, t: stamp(r.clock)}); }});
  const view = (screen, extra = {}) =>
    ({role, alive: true, pid: 1, expectedPid: 1, harness, screen, startedAt: stamp(epoch), ...extra});
  // ms 뒤 한 주기. observe: 'pane'(지금 화면) · 'idle'(계정 창 흔적 없는 정상 화면) · 'absent'(관찰에서 빠짐)
  // · 'unreadable'(빈 화면) · 'other-pid'(다른 PID)
  r.tickMs = async (ms, observe = 'pane') => {
    r.clock = epoch + ms;
    const sessions = {
      pane: () => [[SESSION, view(claude.screen())]], idle: () => [[SESSION, view(IDLE)]], absent: () => [],
      unreadable: () => [[SESSION, view('')]], 'other-pid': () => [[SESSION, view(claude.screen(), {pid: 2})]],
    };
    return r.watch.tick({observations: new Map(sessions[observe]()), entries: r.entries, excluded});
  };
  r.tickAt = (minutes, observe) => r.tickMs(minutes * MIN, observe);
  r.done = () => r.rows.filter(e => e.kind === 'account-copy' && e.result);
  return r;
}
const reasonOf = out => out.alerts.find(a => a.dialog === 'account')?.copy?.reason;
const base = {kind: 'account-copy', by: 'watch', role: ROLE, session: SESSION, pid: 1, startedAt: stamp(epoch)};
const pairRow = (t, extra) => ({...base, from: S.STARTED, to: S.NOW, keys: [], t: stamp(t), ...extra});
const accepted = t => [{...base, phase: 'attempt', t: stamp(t)},
  pairRow(t, {result: 'accepted', reason: 'copy-continue', keys: ['Enter']})];

test('P1 실례 재현(원장 복원): 4일 전 accepted와 같은 쌍 — 창 없음을 본 뒤 새로 뜬 창은 실제 키로 다시 누른다', async () => {
  const r = rig({seed: accepted(epoch - FOUR_DAYS)});
  assert.deepEqual((await r.tickAt(0, 'idle')).alerts, []);
  r.claude.show();
  const out = await r.tickAt(1);
  assert.deepEqual(out.alerts, []);
  // P11: 둘째 차단(누르기 직전 다시 읽은 화면이 같은 쌍)도 함께 열려 실제로 누른다.
  assert.deepEqual(r.claude.keys, ['Down', 'Down', 'Enter', 'Up', 'Enter']);
  const rows = r.rows.filter(e => e.kind === 'account-copy');
  assert.deepEqual(rows.map(e => e.phase ?? e.result), ['attempt', 'accepted']);
  assert.deepEqual([r.done()[0].from, r.done()[0].to], [S.STARTED, S.NOW]);
});

test('P2·P3 accepted(T) 뒤 5분에 같은 쌍이 다시 뜨면 막고, 그 창이 T+61분·3시간까지 떠 있어도 계속 막는다', async () => {
  const r = rig();
  assert.deepEqual((await r.tickAt(0)).alerts, []);
  assert.equal(r.claude.keys.length, 5);
  await r.tickAt(1, 'idle');
  r.claude.show();
  for (const minutes of [5, 61, 180]) {
    const out = await r.tickAt(minutes);
    assert.equal(reasonOf(out), 'already-attempted', `T+${minutes}분`);
    assert.equal(r.claude.keys.length, 5, `T+${minutes}분 키 0개 추가`);
  }
  assert.equal(r.done().length, 1);
});

test('P4·P5 accepted(T) 뒤 T+61분까지 창 없음을 보고 다음 주기에 같은 쌍이 뜨면 다시 누르고, 곧바로 다시 뜬 같은 쌍은 막는다', async () => {
  const r = rig();
  await r.tickAt(0);
  await r.tickAt(1, 'idle');
  await r.tickAt(61, 'idle');
  r.claude.show();
  assert.deepEqual((await r.tickAt(62)).alerts, []);
  assert.equal(r.claude.keys.length, 10);
  assert.deepEqual(r.done().map(e => e.result), ['accepted', 'accepted']);
  // P5: T2=62분. 창 없음 뒤 4분 만에 같은 쌍이 다시 뜬다(복사가 먹지 않는 고리).
  await r.tickAt(63, 'idle');
  r.claude.show();
  assert.equal(reasonOf(await r.tickAt(67)), 'already-attempted');
  assert.equal(r.claude.keys.length, 10);
  // T2 기준으로 창 없음(C)이 60분 이상 늦으면 또 1회 다시 허용된다("조건에 맞는 등장 하나에 한 번").
  await r.tickAt(62 + 60, 'idle');
  r.claude.show();
  assert.deepEqual((await r.tickAt(62 + 61)).alerts, []);
  assert.equal(r.claude.keys.length, 15);
});

test('P4b accepted(T) 뒤 창 없음이 T+59분이 마지막이면 T+61분에 뜬 같은 쌍도 막는다', async () => {
  const r = rig();
  await r.tickAt(0);
  await r.tickAt(59, 'idle');
  r.claude.show();
  assert.equal(reasonOf(await r.tickAt(61)), 'already-attempted');
  assert.equal(r.claude.keys.length, 5);
});

test('간격 경계: 창 없음(C)이 T로부터 정확히 GAP이면 허용하고 1ms 모자라면 막는다', async () => {
  for (const [cleared, keys] of [[GAP, 10], [GAP - 1, 5]]) {
    const r = rig();
    await r.tickAt(0);
    await r.tickMs(cleared, 'idle');
    r.claude.show();
    await r.tickMs(cleared + 1);
    assert.equal(r.claude.keys.length, keys, `C = T + ${cleared}ms`);
  }
});

test('P6 새 인스턴스의 첫 주기에 이미 떠 있던 같은 쌍 창은 막고, 창이 사라졌다 다시 뜨면 누른다', async () => {
  const r = rig({seed: accepted(epoch - FOUR_DAYS)});
  assert.equal(reasonOf(await r.tickAt(0)), 'already-attempted');
  assert.equal(reasonOf(await r.tickAt(120)), 'already-attempted', '창이 그대로 떠 있으면 시간이 지나도 시작 시각은 모름');
  assert.deepEqual(r.claude.keys, []);
  await r.tickAt(121, 'idle');
  r.claude.show();
  assert.deepEqual((await r.tickAt(122)).alerts, []);
  assert.equal(r.claude.keys.length, 5);
});

test('P7 창 사이에 세션이 관찰에서 빠진·화면을 못 읽은·PID가 다른 주기가 끼면 새로 뜬 창으로 치지 않는다', async () => {
  for (const gapCycle of ['absent', 'unreadable', 'other-pid']) {
    const r = rig();
    await r.tickAt(0);
    await r.tickAt(1, 'idle');
    await r.tickAt(30, gapCycle);
    r.claude.show();
    assert.equal(reasonOf(await r.tickAt(90)), 'already-attempted', gapCycle);
    assert.equal(r.claude.keys.length, 5, gapCycle);
  }
  // 창이 떠 있는 동안 못 읽은 주기도 창이 사라진 것이 아니다.
  const open = rig({seed: accepted(epoch - FOUR_DAYS)});
  await open.tickAt(0, 'idle');
  open.claude.show();
  await open.tickAt(1, 'unreadable');
  assert.equal(reasonOf(await open.tickAt(2)), 'already-attempted');
  assert.deepEqual(open.claude.keys, []);
});

test('P8·P10 직전이 result-unconfirmed·다른 failed·skipped·interrupted·옛 기록이면 하루 뒤 같은 쌍도 막힌다', async () => {
  const old = epoch - 24 * 60 * MIN;
  const seeds = [
    ['result-unconfirmed', [pairRow(old, {result: 'failed', reason: 'result-unconfirmed'})]],
    ['enter-ignored', [pairRow(old, {result: 'failed', reason: 'enter-ignored'})]],
    ['switch-off', [pairRow(old, {result: 'skipped', reason: 'switch-off'})]],
    ['interrupted', [...accepted(old), {...base, phase: 'attempt', t: stamp(old)}]],
    ['already-attempted', [{...base, result: 'accepted', reason: 'copy-continue', keys: [], t: stamp(old)}]],
  ];
  for (const [reason, seed] of seeds) {
    const r = rig({seed});
    await r.tickAt(0, 'idle');
    r.claude.show();
    assert.equal(reasonOf(await r.tickAt(1)), reason);
    assert.deepEqual(r.claude.keys, [], reason);
  }
});

test('P9 직전 accepted 뒤 다른 쌍은 간격과 관계없이 지금처럼 다시 허용한다', async () => {
  const r = rig();
  await r.tickAt(0);
  r.claude.show({started: S.NOW, now: S.STARTED});
  assert.deepEqual((await r.tickAt(1)).alerts, []);
  assert.equal(r.claude.keys.length, 10);
});

test('P12 사용자 묶음: 이미 한 번 함·자동 선택 꺼짐·자동 선택 대상 아님이 사유별로 묶이고 계정 주소는 없다', async () => {
  const off = path.join(HOME, ACCOUNT_COPY_OFF);
  fs.writeFileSync(off, '');
  try {
    const ledger = accepted(epoch - 60 * MIN).map(e => ({...e, role: 'qa-a', session: 'kadan-qa-a'}));
    const claude = pane();
    const watch = new ChoiceDialogWatch({copy: claude.copy, home: HOME, sleep: async () => {}, now: () => epoch,
      record: () => {}});
    const seen = (role, harness, pid) =>
      [`kadan-${role}`, {role, alive: true, pid, expectedPid: pid, harness, screen: claude.screen(),
        startedAt: stamp(epoch)}];
    const observations = new Map([seen('qa-a', 'claude', 1), seen('qa-b', 'claude', 2), seen('qa-c', 'codex', 3)]);
    const out = await watch.tick({observations, entries: ledger});
    const user = out.alerts.find(a => a.id === ACCOUNT_USER_ALERT_ID);
    assert.deepEqual(user.dialogRoles, ['qa-a', 'qa-b', 'qa-c']);
    assert.deepEqual(user.dialogReasons, {'qa-a': 'already-attempted', 'qa-b': 'switch-off'});
    const text = formatAlertBody(user);
    assert.equal(text, 'Claude 계정 창에서 멈춘 역할 3개: qa-a(이 세션에서 이미 한 번 자동 선택함)'
      + ' · qa-b(자동 선택 꺼짐(account-copy.off)) · qa-c(자동 선택 안 함) — 각 창에서 직접 고른다(kadan attach <역할>)');
    assert.doesNotMatch(text, /<계정|@[a-z]|꺼져 있거나 되지 않았다/u);
    // 12개 상한·"외 N개"는 그대로다.
    const names = Array.from({length: 15}, (_, i) => `r${String(i).padStart(2, '0')}`);
    const reasons = Object.fromEntries(names.map((name, i) => [name, i % 2 ? 'switch-off' : 'already-attempted']));
    const long = formatAlertBody({...user, dialogRoles: names, dialogReasons: reasons});
    assert.match(long, /역할 15개: .* 외 3개 — /u);
    assert.doesNotMatch(long, /r12|r13|r14/u);
  } finally { fs.rmSync(off, {force: true}); }
});

test('P13 사유 칸이 없는 옛 묶음 경보·복원 경보·이상한 칸은 던지지 않고 지금 문구 그대로 나온다', () => {
  const old = {id: ACCOUNT_USER_ALERT_ID, kind: '선택창', level: 'AMBER', dialog: 'account-user', dialogRoles: ['b', 'a']};
  const legacy = 'Claude 계정 창에서 멈춘 역할 2개: b, a — 자동 선택이 꺼져 있거나 되지 않았다. '
    + '각 창에서 직접 고른다(kadan attach <역할>)';
  assert.equal(formatAlertBody(old), legacy);
  // 객체가 아닌 칸은 없는 것으로 본다.
  for (const dialogReasons of [null, 'x', ['a'], 7]) assert.equal(formatAlertBody({...old, dialogReasons}), legacy);
  assert.doesNotThrow(() => formatAlertBody({...old, dialogReasons: {a: 5, b: null}}));
  const row = {kind: 'alert', id: ACCOUNT_USER_ALERT_ID, alertKind: '선택창', level: 'AMBER',
    dialogRoles: ['b', 'a'], recipient: '@user', delivered: true, t: stamp(epoch)};
  const restoredOld = seedAlertState([row]).active[0];
  assert.equal(restoredOld.dialogReasons, undefined);
  assert.equal(formatAlertBody({...restoredOld, dialog: 'account-user'}), legacy);
  const restoredNew = seedAlertState([{...row, dialogReasons: {a: 'switch-off'}}]).active[0];
  assert.deepEqual(restoredNew.dialogReasons, {a: 'switch-off'});
  assert.match(formatAlertBody({...restoredNew, dialog: 'account-user'}), /b\(자동 선택 안 함\) · a\(자동 선택 꺼짐/u);
});

test('P14 같은 역할 집합에서 사유만 바뀌면 중복 막기 키가 같다', () => {
  const a = {id: ACCOUNT_USER_ALERT_ID, kind: '선택창', level: 'AMBER', dialog: 'account-user', dialogRoles: ['x', 'y']};
  const first = alertSendKey({...a, dialogReasons: {x: 'switch-off'}});
  assert.equal(first, alertSendKey({...a, dialogReasons: {x: 'already-attempted', y: 'key-refused'}}));
  assert.equal(alertSendKey({...a, dialogRoles: ['y', 'x']}), alertSendKey(a));
  assert.notEqual(alertSendKey({...a, dialogRoles: ['x']}), alertSendKey(a));
});

test('P15 슈퍼감독·비서(userOnly) 역할: 묶음에 사유가 붙고 역할별 경보는 만들지 않는다', async () => {
  const r = rig({seed: accepted(epoch - 60 * MIN), excluded: () => true});
  const out = await r.tickAt(0);
  assert.deepEqual(out.alerts.map(a => a.dialog), ['account-user']);
  assert.deepEqual(out.alerts[0].dialogReasons, {[ROLE]: 'already-attempted'});
  assert.match(formatAlertBody(out.alerts[0]), /qa-worker\(이 세션에서 이미 한 번 자동 선택함\)/u);
  assert.deepEqual(r.claude.keys, []);
});

test('P20 원장 복원 시각(t)이 문자열이 아니거나 못 읽히면 모름이라 막고, 던지지 않고 순회를 계속한다', async () => {
  const old = stamp(epoch - FOUR_DAYS);
  const bad = [['숫자 0', 0], ['객체', {toString: null}], ['null', null], ['빈 문자열', ''],
    ['못 읽는 문자열', '어제'], ['없음', undefined]];
  for (const [name, t] of bad) {
    const seed = accepted(epoch - FOUR_DAYS).map(e => ({...e, t}));
    const r = rig({seed});
    await r.tickAt(0, 'idle');
    r.claude.show();
    const out = await r.tickAt(1);
    assert.equal(reasonOf(out), 'already-attempted', name);
    assert.deepEqual(r.claude.keys, [], name);
    await r.tickAt(2);
  }
  // 대조: 읽히는 문자열이면 같은 흐름에서 누른다.
  const ok = rig({seed: accepted(epoch - FOUR_DAYS).map(e => ({...e, t: old}))});
  await ok.tickAt(0, 'idle');
  ok.claude.show();
  await ok.tickAt(1);
  assert.equal(ok.claude.keys.length, 5);
});

test('P21 복원한 묶음 경보를 바로 서식 함수에 넣어도 묶음 문구가 나온다(새 행은 사유 묶음, 옛 행은 옛 문구)', () => {
  const row = {kind: 'alert', id: ACCOUNT_USER_ALERT_ID, alertKind: '선택창', level: 'AMBER',
    dialogRoles: ['b', 'a'], recipient: '@user', delivered: true, t: stamp(epoch)};
  const oldText = formatAlertBody(seedAlertState([row]).active[0]);
  assert.equal(oldText, 'Claude 계정 창에서 멈춘 역할 2개: b, a — 자동 선택이 꺼져 있거나 되지 않았다. '
    + '각 창에서 직접 고른다(kadan attach <역할>)');
  const newText = formatAlertBody(seedAlertState([{...row, dialogReasons: {a: 'switch-off'}}]).active[0]);
  assert.match(newText, /^Claude 계정 창에서 멈춘 역할 2개: b\(자동 선택 안 함\) · a\(자동 선택 꺼짐\(account-copy\.off\)\) — /u);
  assert.doesNotMatch(`${oldText}${newText}`, /선택 창에서 사람 선택 대기/u);
});

test('P22 사유 칸·역할별 경보의 사유가 표에 없는 글이면 원문(가짜 주소 포함)을 싣지 않고 고정 글을 쓴다', () => {
  const address = 'qa-person@example.invalid';
  const bundle = {id: ACCOUNT_USER_ALERT_ID, kind: '선택창', level: 'AMBER', dialog: 'account-user',
    dialogRoles: ['a', 'b', 'c'],
    dialogReasons: {a: address, b: 'constructor', c: '__proto__'}};
  const text = formatAlertBody(bundle);
  assert.equal(text, 'Claude 계정 창에서 멈춘 역할 3개: a, b, c(알 수 없는 사유) — 각 창에서 직접 고른다(kadan attach <역할>)');
  assert.doesNotMatch(text, /qa-person|example/u);
  const perRole = {id: 'choice-dialog:kadan-a:account:x', kind: '선택창', level: 'AMBER', role: 'a', session: 'kadan-a',
    dialog: 'account',
    line: 'This session belongs to another account', copy: {result: 'skipped', reason: address}};
  const own = formatAlertBody(perRole);
  assert.match(own, /자동 선택 안 함: 알 수 없는 사유/u);
  assert.doesNotMatch(own, /qa-person|example/u);
});

test('순회 시각(at)을 받으면 "창 없음" 관찰에 시계를 따로 부르지 않고, 그 시각이 C가 된다', async () => {
  const claude = pane();
  let clockCalls = 0;
  const watch = new ChoiceDialogWatch({copy: claude.copy, home: HOME, sleep: async () => {}, record: () => {},
    now: () => { clockCalls += 1; return epoch; }});
  const ledger = accepted(epoch - FOUR_DAYS);
  const seen = screen => new Map([[SESSION, {role: ROLE, alive: true, pid: 1, expectedPid: 1, harness: 'claude', screen,
    startedAt: stamp(epoch)}]]);
  await watch.tick({observations: seen(IDLE), entries: ledger, at: epoch - 5 * MIN});
  assert.equal(clockCalls, 0);
  assert.equal(watch.windows.get(SESSION).clearedAt, epoch - 5 * MIN);
  await watch.tick({observations: seen(claude.screen()), entries: ledger, at: epoch});
  assert.equal(claude.keys.length, 5);
});
