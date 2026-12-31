// 자동 계속 멈춤 1회 자동 재개(src/watch-auto-continue-resume.mjs)의 판정·중복 막기·상한·전송 묶음·원장 왕복 시험.
// 가짜 시계·가짜 바닥·격리 홈만 쓴다. 화면은 합성이고 역할 이름은 운영 이름이 아닌 가짜다(tests/fixtures/auto-continue-screens.mjs).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AutoContinueResume, autoContinueStop, stopUnderDraft, enterSafe, isAutoContinueStopLine, AUTO_CONTINUE_RESUME_KIND, AUTO_CONTINUE_RESUME_OFF,
  SESSION_RESUMES_PER_WINDOW, TOTAL_RESUMES_PER_WINDOW, RESUME_WINDOW_MS,
} from '../src/watch-auto-continue-resume.mjs';
import {NUDGE_MESSAGE} from '../src/claude-nudge.mjs';
import {claudeLimitMatch} from '../src/claude-refresh.mjs';
import {claudeLimitLine} from '../src/claude-limit-line.mjs';
import {currentStopPhrases, phraseOfLine} from '../src/watch-stop-phrases.mjs';
import {createWatchSenders} from '../src/commands/watch.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {watchLedgerQueryStats} from '../src/watch-ledger-query.mjs';
import {createWatchLedgerHandle} from '../src/watch-ledger-handle.mjs';
import {listOf} from './helpers/watch-entries.mjs';
import {renderLedgerTable, eventLabel} from '../src/ledger-table.mjs';
import {ledgerDomain, classifyLedgerEntry} from '../src/ledger-domains.mjs';
import {renderActivity} from '../src/decision-wall.mjs';
import {renderLogEntry} from '../src/commands/inspect.mjs';
import {buildTree, renderTree} from '../src/cli-tree.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';
import * as A from './fixtures/auto-continue-screens.mjs';

const EPOCH = Date.parse('2026-12-07T05:00:00Z');
const MINUTE = 60_000;
const stamp = ms => new Date(ms).toISOString();
const ROLE = 'qa-worker', SESSION = `kadan-${ROLE}`;
const seenOf = (text, extra = {}) => ({role: ROLE, alive: true, pid: '11', expectedPid: '11', harness: 'claude',
  screen: text, startedAt: stamp(EPOCH), ...extra});
const observe = (text, extra = {}) => new Map([[SESSION, seenOf(text, extra)]]);

// 가짜 전송 묶음과 가짜 원장(배열). make()는 같은 원장을 읽는 새 감시기 한 대다.
function rig({seed = [], hold = () => null, send = () => {}, home = null, exists, failRecord = () => false} = {}) {
  const entries = [...seed], sends = [], holds = [], prints = [];
  let now = EPOCH;
  const sender = {
    hold: (role, pid, verify, cycle) => { holds.push({role, pid}); return hold({role, pid, verify, cycle}); },
    send: (role, message, pid, verify, cycle) => { sends.push({role, message, pid, at: now}); return send({role, message, pid, verify, cycle}); },
  };
  const record = row => { if (failRecord(row)) throw new Error('원장 쓰기 실패'); entries.push({...row, t: stamp(now)}); };
  const make = (options = {}) => new AutoContinueResume({record, sender, home, print: line => prints.push(line),
    ...(exists ? {exists} : {}), ...options});
  const rows = () => entries.filter(e => e.kind === AUTO_CONTINUE_RESUME_KIND);
  return {entries, sends, holds, prints, make, rows, at: ms => { now = ms; }, now: () => now,
    tick: (watch, observations, extra = {}) => watch.tick({observations, entries, now, ...extra})};
}

test('판정: 작업자 꼴·감독(슈퍼감독) 실측 꼴 화면은 재개 대상이고 멈춤 줄을 그대로 돌려준다', () => {
  for (const [name, text] of Object.entries({작업자: A.WORKER_STOP, 감독: A.SUPERVISOR_STOP})) {
    const found = autoContinueStop(text);
    assert.ok(found, name);
    assert.equal(found.line, A.STOP_AUTO, name);
    assert.match(found.fingerprint, /^[0-9a-f]{16}$/u, name);
    assert.equal(isAutoContinueStopLine(found.line), true);
  }
});

test('판정: 입력창 글자·일하는 중·인용·도구 출력·우편 미리보기·입력창 바로 위가 아닌 줄·로그인 시간 초과는 대상이 아니다', () => {
  for (const [name, text] of Object.entries(A.NOT_TARGETS)) assert.equal(autoContinueStop(text), null, name);
  assert.equal(isAutoContinueStopLine(A.STOP_LOGIN.split('\n')[0]), false);
  for (const value of [null, undefined, '', 12]) assert.equal(autoContinueStop(value), null);
});

test('리눅스 머리표(●): 대상·비대상이 ⏺ 화면과 같고, 같은 멈춤 1회·세션당 시간당 2회 상한도 그대로이며 agy 역할에는 보내지 않는다', () => {
  const linux = text => text.replaceAll('⏺', '●');
  for (const text of [A.WORKER_STOP, A.SUPERVISOR_STOP]) assert.equal(autoContinueStop(linux(text))?.line, linux(A.STOP_AUTO));
  for (const [name, text] of Object.entries(A.NOT_TARGETS)) assert.equal(autoContinueStop(linux(text)), null, name);
  const r = rig(), watch = r.make();
  for (let n = 0; n < 2; n++) assert.equal(r.tick(watch, observe(linux(A.WORKER_STOP))).size, n === 0 ? 1 : 0);
  assert.equal(r.tick(watch, observe(linux(A.WORKER_STOP_AGAIN))).size, 1);
  assert.equal(r.tick(watch, observe(linux(A.SUPERVISOR_STOP))).size, 0);
  assert.equal(r.rows().at(-1).reason, 'session-hourly-cap');
  assert.equal(r.sends.length, SESSION_RESUMES_PER_WINDOW);
  const other = rig();
  assert.equal(other.tick(other.make(), observe(linux(A.WORKER_STOP), {harness: 'agy'})).size, 0);
  assert.deepEqual([other.sends, other.rows()], [[], []]);
});

test('판정: 멈춤 줄 뒤에 사람 선택 창·한도 메뉴·폴더 신뢰 창이 떠 있으면 대상이 아니다', () => {
  const dialogs = {계정창A: S.ACCOUNT_A, 계정창B: S.ACCOUNT_B, 일반선택창: S.genericDialog(), 한도메뉴: S.LIMIT_MENU, 신뢰창: S.TRUST_PROMPT};
  for (const [name, dialog] of Object.entries(dialogs)) {
    assert.equal(autoContinueStop(A.screen(A.TOOL, A.STOP_AUTO, '', dialog)), null, name);
    assert.equal(autoContinueStop(`${A.WORKER_STOP}\n${dialog}`), null, `${name}(입력창 아래)`);
  }
});

test('지문: 바닥글의 남은 시간·ctx%가 바뀌어도 같은 멈춤이고, 멈춤 줄 위 글줄이 달라지면 다른 멈춤이다', () => {
  const first = autoContinueStop(A.WORKER_STOP).fingerprint;
  assert.equal(autoContinueStop(A.WORKER_STOP_LATER_FOOTER).fingerprint, first);
  assert.notEqual(autoContinueStop(A.WORKER_STOP_AGAIN).fingerprint, first);
  assert.notEqual(autoContinueStop(A.SUPERVISOR_STOP).fingerprint, first);
});

test('같은 멈춤당 1회: 첫 주기에 재개 문구 1통과 시도·결과 줄, 다음 주기와 바닥글만 바뀐 화면에는 보내지 않는다', () => {
  const r = rig();
  const watch = r.make();
  assert.deepEqual([...r.tick(watch, observe(A.WORKER_STOP))], [SESSION]);
  assert.deepEqual(r.sends.map(s => [s.role, s.message, s.pid]), [[ROLE, NUDGE_MESSAGE, '11']]);
  const rows = r.rows();
  assert.deepEqual(rows.map(row => row.phase ?? row.result), ['attempt', 'sent']);
  for (const row of rows) {
    assert.deepEqual([row.by, row.role, row.session, row.pid, row.startedAt, row.at],
      ['watch', ROLE, SESSION, '11', stamp(EPOCH), EPOCH]);
    assert.equal(row.fingerprint, autoContinueStop(A.WORKER_STOP).fingerprint);
  }
  r.at(EPOCH + MINUTE);
  assert.deepEqual([...r.tick(watch, observe(A.WORKER_STOP))], []);
  r.at(EPOCH + 2 * MINUTE);
  assert.deepEqual([...r.tick(watch, observe(A.WORKER_STOP_LATER_FOOTER))], []);
  assert.equal(r.sends.length, 1);
  assert.equal(r.rows().length, 2);
});

test('감시기를 다시 켜도(새 감시기, 같은 원장) 같은 멈춤에는 다시 보내지 않는다 — 결과 줄 없이 끊긴 시도 줄도 "이미 시도"다', () => {
  const r = rig();
  r.tick(r.make(), observe(A.WORKER_STOP));
  r.at(EPOCH + MINUTE);
  assert.deepEqual([...r.tick(r.make(), observe(A.WORKER_STOP))], []);
  assert.equal(r.sends.length, 1);
  // 시도 줄만 남기고 죽은 감시기: 재시작 뒤 같은 멈춤은 건너뛴다(보냈는지 모르면 다시 보내지 않는다).
  const fingerprint = autoContinueStop(A.SUPERVISOR_STOP).fingerprint;
  const crashed = rig({seed: [{kind: AUTO_CONTINUE_RESUME_KIND, by: 'watch', role: ROLE, session: SESSION, pid: '11',
    startedAt: stamp(EPOCH), fingerprint, at: EPOCH - MINUTE, phase: 'attempt', t: stamp(EPOCH - MINUTE)}]});
  assert.deepEqual([...crashed.tick(crashed.make(), observe(A.SUPERVISOR_STOP))], []);
  assert.deepEqual(crashed.sends, []);
  assert.equal(crashed.rows().length, 1);
});

test('다른 멈춤(같은 세션의 새 멈춤 화면, 새 시작 세대)은 따로 1회씩 센다', () => {
  const r = rig();
  const watch = r.make();
  r.tick(watch, observe(A.WORKER_STOP));
  r.at(EPOCH + 5 * MINUTE);
  assert.deepEqual([...r.tick(watch, observe(A.WORKER_STOP_AGAIN))], [SESSION]);
  assert.equal(r.sends.length, 2);
  // 같은 화면이라도 PID가 바뀐 새 시작 세대면 다른 멈춤이다(세션당 시간당 2회 상한 안).
  const fresh = rig();
  fresh.tick(fresh.make(), observe(A.WORKER_STOP));
  fresh.at(EPOCH + MINUTE);
  assert.deepEqual([...fresh.tick(fresh.make(), observe(A.WORKER_STOP, {pid: '12', expectedPid: '12', startedAt: stamp(EPOCH + MINUTE)}))], [SESSION]);
  assert.deepEqual(fresh.sends.map(s => s.pid), ['11', '12']);
});

test('세션당 시간당 2회 상한: 세 번째 멈춤은 보내지 않고 건너뜀 줄 1개만 남기며, 1시간이 지나면 다시 보낸다', () => {
  const r = rig();
  const watch = r.make();
  const third = A.screen(A.TOOL, '⏺ 세 번째 응답이다.', '', A.DONE, '', A.STOP_AUTO, '', A.composer());
  r.tick(watch, observe(A.WORKER_STOP));
  r.at(EPOCH + 10 * MINUTE);
  r.tick(watch, observe(A.WORKER_STOP_AGAIN));
  assert.equal(r.sends.length, SESSION_RESUMES_PER_WINDOW);
  r.at(EPOCH + 20 * MINUTE);
  assert.deepEqual([...r.tick(watch, observe(third))], []);
  r.at(EPOCH + 21 * MINUTE);
  assert.deepEqual([...r.tick(watch, observe(third))], []);
  assert.equal(r.sends.length, 2);
  const skipped = r.rows().filter(row => row.result === 'skipped');
  assert.deepEqual(skipped.map(row => row.reason), ['session-hourly-cap']);
  // 재시작한 감시기도 원장으로 같은 수를 센다.
  const fourth = A.screen(A.TOOL, '⏺ 네 번째 응답이다.', '', A.DONE, '', A.STOP_AUTO, '', A.composer());
  r.at(EPOCH + 30 * MINUTE);
  assert.deepEqual([...r.tick(r.make(), observe(fourth))], []);
  assert.equal(r.sends.length, 2);
  // 첫 전송에서 1시간이 지난 뒤의 새 멈춤은 다시 보낸다(창 안에는 두 번째 전송 하나만 남는다).
  const fifth = A.screen(A.TOOL, '⏺ 다섯 번째 응답이다.', '', A.DONE, '', A.STOP_AUTO, '', A.composer());
  r.at(EPOCH + RESUME_WINDOW_MS + MINUTE);
  assert.deepEqual([...r.tick(r.make(), observe(fifth))], [SESSION]);
  assert.equal(r.sends.length, 3);
});

test('감시기 전체 시간당 30회 상한: 서른한 번째 세션은 보내지 않고, 같은 주기 안의 전송도 센다', () => {
  const many = count => new Map(Array.from({length: count}, (_, i) => {
    const role = `qa-w${i + 1}`;
    return [`kadan-${role}`, seenOf(A.WORKER_STOP, {role, pid: String(100 + i), expectedPid: String(100 + i)})];
  }));
  const r = rig();
  const sent = r.tick(r.make(), many(TOTAL_RESUMES_PER_WINDOW + 2));
  assert.equal(sent.size, TOTAL_RESUMES_PER_WINDOW);
  assert.equal(r.sends.length, TOTAL_RESUMES_PER_WINDOW);
  const skipped = r.rows().filter(row => row.result === 'skipped');
  assert.deepEqual(skipped.map(row => [row.role, row.reason]), [['qa-w31', 'total-hourly-cap'], ['qa-w32', 'total-hourly-cap']]);
  // 재시작 뒤에도 원장으로 센다: 새 세션의 멈춤도 창 안에서는 보내지 않는다.
  r.at(EPOCH + 30 * MINUTE);
  const late = new Map([['kadan-qa-late', seenOf(A.WORKER_STOP, {role: 'qa-late', pid: '900', expectedPid: '900'})]]);
  assert.deepEqual([...r.tick(r.make(), late)], []);
  assert.equal(r.sends.length, TOTAL_RESUMES_PER_WINDOW);
});

test('끔 파일(auto-continue-resume.off)이 있으면 보내지 않고 건너뜀 줄 1개만 남긴다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-auto-continue-off-'));
  fs.writeFileSync(path.join(home, AUTO_CONTINUE_RESUME_OFF), '');
  const r = rig({home: () => home});
  const watch = r.make();
  assert.deepEqual([...r.tick(watch, observe(A.WORKER_STOP))], []);
  r.at(EPOCH + MINUTE);
  assert.deepEqual([...r.tick(watch, observe(A.WORKER_STOP))], []);
  assert.deepEqual(r.sends, []);
  assert.deepEqual(r.holds, []);
  assert.deepEqual(r.rows().map(row => [row.result, row.reason]), [['skipped', 'switch-off']]);
  // 끔 파일이 없는 홈이면 보낸다.
  const on = rig({home: fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-auto-continue-on-'))});
  assert.deepEqual([...on.tick(on.make(), observe(A.WORKER_STOP))], [SESSION]);
});

test('세션 없음·PID 불일치·PID 모름·claude가 아닌 실행기·비서·전송 묶음 없음이면 보내지 않고 원장에도 쓰지 않는다', () => {
  const cases = {
    '세션 죽음': observe(A.WORKER_STOP, {alive: false}),
    'PID 불일치': observe(A.WORKER_STOP, {pid: '12'}),
    'PID 모름': observe(A.WORKER_STOP, {pid: null}),
    '기록된 PID 없음': observe(A.WORKER_STOP, {expectedPid: null}),
    'codex 실행기': observe(A.WORKER_STOP, {harness: 'codex'}),
    '실행기 모름': observe(A.WORKER_STOP, {harness: null}),
    '화면 못 읽음': observe(null),
    '비서 이름': new Map([['kadan-비서', seenOf(A.WORKER_STOP, {role: '비서'})]]),
  };
  for (const [name, observations] of Object.entries(cases)) {
    const r = rig();
    assert.deepEqual([...r.tick(r.make(), observations)], [], name);
    assert.deepEqual([r.sends, r.holds, r.rows()], [[], [], []], name);
  }
  // 비서 프로필로 시작한 다른 이름의 역할도 대상이 아니다.
  const secretary = rig({seed: [{kind: 'start', role: 'qa-desk', session: 'kadan-qa-desk', panePid: '11', roleProfile: 'secretary', t: stamp(EPOCH)}]});
  const desk = new Map([['kadan-qa-desk', seenOf(A.WORKER_STOP, {role: 'qa-desk'})]]);
  assert.deepEqual([...secretary.tick(secretary.make(), desk)], []);
  assert.deepEqual(secretary.sends, []);
  const none = rig();
  assert.deepEqual([...none.tick(none.make({sender: null}), observe(A.WORKER_STOP))], []);
  assert.deepEqual(none.rows(), []);
});

test('한 주기에 재개 신호 하나: 같은 주기에 429 재개·입력 큐·선택 창이 걸린 세션과 정기 대조 보류 중에는 보내지 않고, 풀리면 보낸다', () => {
  const r = rig();
  const watch = r.make();
  assert.deepEqual([...r.tick(watch, observe(A.WORKER_STOP), {blocked: new Set([SESSION])})], []);
  r.at(EPOCH + MINUTE);
  assert.deepEqual([...r.tick(watch, observe(A.WORKER_STOP), {autoAllowed: false})], []);
  assert.deepEqual([r.sends, r.holds, r.rows()], [[], [], []]);
  r.at(EPOCH + 2 * MINUTE);
  assert.deepEqual([...r.tick(watch, observe(A.WORKER_STOP))], [SESSION]);
  assert.equal(r.sends.length, 1);
});

test('사람이 입력 중(전송 묶음의 보류)이면 원장에 쓰지 않고 넘기며, 보류가 풀린 주기에 1회 보낸다', () => {
  let held = 'KADAN_HUMAN_ACTIVE';
  const r = rig({hold: () => held});
  const watch = r.make();
  assert.deepEqual([...r.tick(watch, observe(A.SUPERVISOR_STOP))], []);
  r.at(EPOCH + MINUTE);
  assert.deepEqual([...r.tick(watch, observe(A.SUPERVISOR_STOP))], []);
  assert.deepEqual([r.sends, r.rows()], [[], []]);
  assert.match(r.prints.at(-1), /보류\(KADAN_HUMAN_ACTIVE\)/u);
  held = null;
  r.at(EPOCH + 2 * MINUTE);
  assert.deepEqual([...r.tick(watch, observe(A.SUPERVISOR_STOP))], [SESSION]);
  // 보류 확인이 던져도 보내지 않는다.
  const broken = rig({hold: () => { throw new Error('화면 조회 실패'); }});
  assert.deepEqual([...broken.tick(broken.make(), observe(A.WORKER_STOP))], []);
  assert.deepEqual([broken.sends, broken.rows()], [[], []]);
});

test('전송 실패는 failed 줄을 남기고 다시 보내지 않는다. 영수증 기록만 실패한 전송(delivery=sent)은 보낸 것이다', () => {
  const failing = rig({send: () => { throw Object.assign(new Error('전송 직전 화면 변경'), {delivery: 'not-sent'}); }});
  const watch = failing.make();
  assert.deepEqual([...failing.tick(watch, observe(A.WORKER_STOP))], []);
  failing.at(EPOCH + MINUTE);
  assert.deepEqual([...failing.tick(watch, observe(A.WORKER_STOP))], []);
  assert.equal(failing.sends.length, 1);
  assert.deepEqual(failing.rows().map(row => [row.phase ?? row.result, row.reason ?? null, row.delivery ?? null]),
    [['attempt', null, null], ['failed', '전송 직전 화면 변경', 'not-sent']]);
  const coded = rig({send: () => { throw Object.assign(new Error('전송 보류: 사람이 입력함'), {code: 'KADAN_HUMAN_ACTIVE'}); }});
  coded.tick(coded.make(), observe(A.WORKER_STOP));
  assert.deepEqual(coded.rows().at(-1).reason, 'KADAN_HUMAN_ACTIVE');
  assert.equal(coded.rows().at(-1).delivery, 'unknown');
  const receipt = rig({send: () => { throw Object.assign(new Error('영수증 기록 실패'), {delivery: 'sent'}); }});
  assert.deepEqual([...receipt.tick(receipt.make(), observe(A.WORKER_STOP))], [SESSION]);
  assert.deepEqual(receipt.rows().map(row => [row.phase ?? row.result, row.reason ?? null]), [['attempt', null], ['sent', 'receipt-failed']]);
});

test('시도 줄을 원장에 못 쓰면 보내지 않는다. 결과 줄만 못 써도 같은 감시기는 다시 보내지 않는다', () => {
  const noAttempt = rig({failRecord: row => row.phase === 'attempt'});
  assert.deepEqual([...noAttempt.tick(noAttempt.make(), observe(A.WORKER_STOP))], []);
  assert.deepEqual([noAttempt.sends, noAttempt.rows()], [[], []]);
  const noResult = rig({failRecord: row => row.result === 'sent'});
  const watch = noResult.make();
  assert.deepEqual([...noResult.tick(watch, observe(A.WORKER_STOP))], [SESSION]);
  noResult.at(EPOCH + MINUTE);
  assert.deepEqual([...noResult.tick(watch, observe(A.WORKER_STOP))], []);
  assert.deepEqual([...noResult.tick(noResult.make(), observe(A.WORKER_STOP))], []);
  assert.equal(noResult.sends.length, 1);
});

test('비용: 원장이 주기마다 자라도 훑기는 멈춤을 처음 본 주기뿐이고, 같은 멈춤이 남은 주기와 멈춤 없는 주기에는 훑지 않는다', () => {
  // 원장 배열을 통째로 훑는 길(filter·for…of·findLast 등)을 모두 센다. 길이·색인 읽기는 세지 않는다.
  let scans = 0;
  const ledger = Array.from({length: 5000}, (_, i) => ({kind: 'watch-cycle', by: 'watch', cycle: i}));
  const WALKS = new Set(['filter', 'find', 'findLast', 'some', 'every', 'map', 'forEach', 'reduce', 'slice', 'entries', 'values', Symbol.iterator]);
  const counted = new Proxy(ledger, {get(target, key, receiver) {
    if (WALKS.has(key)) scans += 1;
    return Reflect.get(target, key, receiver);
  }});
  const sends = [];
  const watch = new AutoContinueResume({record: row => ledger.push(row), home: null,
    sender: {hold: () => null, send: role => sends.push(role)}});
  let minute = 0;
  const cycle = observations => {
    ledger.push({kind: 'watch-cycle', by: 'watch', cycle: ledger.length});   // 운영처럼 주기마다 원장이 자란다
    watch.tick({observations, entries: counted, now: EPOCH + (minute += 1) * MINUTE});
  };
  for (let i = 0; i < 5; i += 1) cycle(observe('⏺ 일하는 중이다.\n\n' + A.composer()));
  assert.equal(scans, 0, '멈춤 없는 주기');
  cycle(observe(A.WORKER_STOP));
  const first = scans;
  assert.ok(first >= 1 && first <= 2, `처음 본 주기의 훑기 ${first}회(줄 모으기 1 + 프로필 표 1 이하)`);
  for (let i = 0; i < 30; i += 1) cycle(observe(A.WORKER_STOP));
  assert.equal(scans, first, '같은 멈춤이 남은 30주기');
  // 다른 세션이 새로 멈추면 프로필 표를 한 번 더 만든다(줄 모으기는 다시 하지 않는다).
  const other = new Map([[SESSION, seenOf(A.WORKER_STOP)], ['kadan-qa-other', seenOf(A.WORKER_STOP, {role: 'qa-other', pid: '21', expectedPid: '21'})]]);
  cycle(other);
  assert.equal(scans, first + 1);
  for (let i = 0; i < 10; i += 1) cycle(other);
  assert.equal(scans, first + 1);
  assert.deepEqual(sends, [ROLE, 'qa-other']);
});

// KDN-TODO-526: 비서가 풀어 준 뒤 다시 뜬 멈춤. 실제 감시 판독기로 칸이 남는지와 원장 조회 횟수를 함께 본다.
test('비서가 풀어 준 뒤 다시 뜬 멈춤: 실제 판독기에서도 막고, 발령·완료 조회는 멈춤당 한 번뿐이다', () => {
  for (const [name, instructed, holds] of [['새 지시 없음', false, false], ['새 지시 뒤 보류가 이어짐', true, true]]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-secretary-release-'));
    createDatabase(home); writeStorageMarker(home, 'sqlite');
    const add = (row, ms) => appendLedger({...row, t: stamp(ms)}, home);
    add({kind: 'start', role: ROLE, session: SESSION, panePid: '11', harness: 'claude'}, EPOCH);
    const row = {kind: AUTO_CONTINUE_RESUME_KIND, by: 'qa-sec', role: ROLE, session: SESSION, pid: '11', startedAt: stamp(EPOCH),
      fingerprint: 'earlier', stopKind: 'auto-continue', at: EPOCH + MINUTE};
    add({...row, phase: 'attempt'}, EPOCH + MINUTE);
    add({kind: 'send', role: ROLE, session: SESSION, by: 'qa-sec', nudge: true, digest: 'd', bytes: 1}, EPOCH + MINUTE + 1000);
    add({...row, result: 'sent'}, EPOCH + MINUTE + 9000);
    if (instructed) add({kind: 'send', role: ROLE, session: SESSION, by: 'qa-boss', digest: 'e', bytes: 1}, EPOCH + 2 * MINUTE);
    const reader = createWatchMailReader(home), sends = [];
    const watch = new AutoContinueResume({record: r => add(r, EPOCH + 5 * MINUTE), home,
      sender: {hold: () => holds ? 'human-input' : null, send: role => sends.push(role)}});
    const opens = [];
    for (let i = 5; i < 12; i += 1) {
      const entries = reader.readEntries(), before = watchLedgerQueryStats.opens;
      watch.tick({observations: observe(A.WORKER_STOP), entries, now: EPOCH + i * MINUTE});
      opens.push(watchLedgerQueryStats.opens - before);
    }
    assert.equal(sends.length, 0, name);
    assert.deepEqual(readLedger(home).filter(e => e.by === 'watch').map(e => e.reason), instructed ? [] : ['secretary-same-stop'], name);
    assert.ok(opens[0] >= 1 && opens[0] <= 2, `${name}: 처음 본 주기 조회 ${opens[0]}회(이 종류 줄 1 + 발령·완료 1)`);
    assert.deepEqual(opens.slice(1), [0, 0, 0, 0, 0, 0], `${name}: 뒤 주기 조회`);
  }
});

// 070290e3-5: 지문이 계속 바뀌어도 원장 전체는 비서 시도마다 한 번만 훑고, 그 뒤로는 새로 붙은 줄만 본다.
test('비서가 풀어 준 뒤 지문이 바뀌어도 원장 전체는 한 번만 훑고, 뒤늦게 온 새 지시·완료는 바로 알아본다', () => {
  const release = {kind: AUTO_CONTINUE_RESUME_KIND, by: 'qa-sec', role: ROLE, session: SESSION, pid: '11', startedAt: stamp(EPOCH),
    fingerprint: 'earlier', stopKind: 'auto-continue', at: EPOCH + MINUTE};
  const late = {send: {kind: 'send', role: ROLE, session: SESSION, by: 'qa-boss'}, done: {kind: 'done', role: ROLE, taskId: 'x', result: 'ok'}};
  const screen = n => `작업 진행 ${n}\n\n⏺ Automatic continue stopped · your login changed or ended · send a prompt to continue\n\n────────────\n❯ \n────────────`;
  for (const source of ['손잡이', '배열']) for (const [kind, row] of Object.entries(late)) {
    const rows = [{kind: 'start', role: ROLE, session: SESSION, panePid: '11', harness: 'claude', t: stamp(EPOCH)},
      {...release, phase: 'attempt', t: stamp(EPOCH + MINUTE)}, {...release, result: 'sent', t: stamp(EPOCH + MINUTE)}];
    let minute = 5, from = null, full = 0;
    const later = [], sends = [];
    const query = {kind: (names, {after = 0} = {}) => rows.slice(after).filter(e => names.includes(e.kind)),
      scan: kinds => { if (kinds.includes('send')) full += 1; return rows.filter(e => kinds.includes(e.kind)); },
      since: after => { later.push(rows.length - after); return rows.slice(after); }};
    const watch = new AutoContinueResume({record: r => rows.push({...r, t: stamp(EPOCH + minute * MINUTE)}),
      sender: {hold: () => null, send: role => sends.push(role)}});
    const cycle = n => {
      minute += 1;
      const position = rows.length;
      const entries = source === '배열' ? [...rows] : createWatchLedgerHandle({view: 'raw', generation: 'g', position, count: position,
        from, tail: from === null ? [] : rows.slice(from), states: new Map([['profiles', new Map()]]), query});
      watch.tick({observations: observe(screen(n)), entries, now: EPOCH + minute * MINUTE});
      from = position;
    };
    for (const n of [1, 1, 2, 2, 3, 3]) cycle(n);
    assert.equal(sends.length, 0, `${source} ${kind}`);
    if (source === '손잡이') assert.equal(full, 1, `${kind}: 전체 훑기 ${full}회`);
    assert.ok(later.every(count => count <= 2), `${kind}: 새로 붙은 줄만 읽는다 ${later}`);
    rows.push({...row, t: stamp(EPOCH + minute * MINUTE)});
    cycle(4);
    assert.equal(sends.length, 1, `${source}: 뒤늦게 온 ${kind}`);
    if (source === '손잡이') assert.equal(full, 1, `${kind}: 뒤늦은 지시도 전체를 훑지 않는다`);
  }
});

// --- 전송 묶음(src/commands/watch.mjs createWatchSenders) ---
const PID = '4242';
function senderRig({text = A.WORKER_STOP, profile = 'worker', notificationHold = () => null, pid = () => PID, alive = () => true} = {}) {
  const home = process.env.KADAN_HOME;
  const role = `qa-s${Math.random().toString(36).slice(2, 8)}`, session = `kadan-${role}`;
  const entries = [{kind: 'start', floor: 'tmux', role, session, panePid: PID, harness: 'claude',
    cmd: 'claude --model claude-haiku-5-5', roleProfile: profile, t: stamp(EPOCH)}];
  const state = {text, reads: 0, pasted: [], holds: []};
  const floor = {name: 'tmux', alive, pid, list: () => [{session, pid: PID, alive: true}],
    read: () => { state.reads += 1; return typeof state.text === 'function' ? state.text(state.reads) : state.text; },
    notificationHold: (name, guard) => { state.holds.push({name, guard}); return notificationHold(); },
    send: (name, message, options) => { state.pasted.push({name, message, options}); return {}; }};
  const records = [];
  const senders = createWatchSenders(() => entries, {selectedFloor: floor,
    send: args => guardedSendForTest({...args, record: row => records.push(row)})});
  const stop = autoContinueStop(A.WORKER_STOP);
  const verify = screen => autoContinueStop(screen)?.fingerprint === stop.fingerprint;
  // 감시 순회가 넘기는 값: 세대 열쇠·관찰 때의 원장 길이·Enter 직전 화면 확인.
  const cycle = () => ({generation: `${PID}:${stamp(EPOCH)}`, snapshot: entries.length, verifyEnter: screen => enterSafe(screen, stop.fingerprint)});
  return {home, role, session, entries, state, floor, records, verify, cycle, bundle: senders.autoContinueResume};
}
const {guardedSend: guardedSendForTest} = await import('../src/cli-guarded-send.mjs');

test('전송 묶음: tmux 바닥에서만 주고, 보내기 직전 화면·생존·PID를 다시 확인한 뒤 알림 전용으로 재개 문구를 넣는다', () => {
  assert.equal(createWatchSenders(() => [], {selectedFloor: {name: 'fake', read: () => ''}, send: () => {}}).autoContinueResume, null);
  const r = senderRig();
  assert.equal(r.bundle.hold(r.role, PID, r.verify, r.cycle()), null);
  assert.deepEqual(r.state.holds.map(h => [h.name, h.guard.humanIdleMs]), [[r.session, 30_000]]);
  r.bundle.send(r.role, NUDGE_MESSAGE, PID, r.verify, r.cycle());
  assert.equal(r.state.pasted.length, 1);
  const [paste] = r.state.pasted;
  assert.equal(paste.name, r.session);
  assert.match(paste.message, /멈춘 곳부터 이어서 진행하라/u);
  assert.equal(paste.options.notificationGuard.humanIdleMs, 30_000);
  assert.equal(paste.options.notificationGuard.force, undefined);
  assert.equal(String(paste.options.expectedPid), PID);
  const receipt = r.records.find(row => row.kind === 'send');
  assert.ok(receipt, '전송 영수증 줄');
  assert.deepEqual([receipt.role, receipt.by, receipt.notificationOnly], [r.role, 'watch', true]);
});

test('전송 묶음: 슈퍼감독 창은 사람 입력 보호 2분으로 본다', () => {
  const r = senderRig({profile: 'super'});
  assert.equal(r.bundle.hold(r.role, PID, r.verify, r.cycle()), null);
  assert.equal(r.state.holds[0].guard.humanIdleMs, 120_000);
  r.bundle.send(r.role, NUDGE_MESSAGE, PID, r.verify, r.cycle());
  assert.equal(r.state.pasted[0].options.notificationGuard.humanIdleMs, 120_000);
});

test('전송 묶음 보류: 세대 변경·화면 변경(입력창 글자·선택 창·못 읽음)·사람 입력이면 이유를 돌려주고 아무것도 넣지 않는다', () => {
  const changed = senderRig();
  assert.equal(changed.bundle.hold(changed.role, '9999', changed.verify, changed.cycle()), 'generation-changed');
  const typed = A.screen(A.TOOL, A.BANNER, '', A.DONE, '', A.STOP_AUTO, '', A.composer(' 사람이 치는 중'));
  for (const [name, text] of Object.entries({글자: typed, 계정창: `${A.WORKER_STOP}\n${S.ACCOUNT_A}`, 빈화면: '', 다른멈춤: A.WORKER_STOP_AGAIN})) {
    const r = senderRig({text});
    assert.equal(r.bundle.hold(r.role, PID, r.verify, r.cycle()), 'screen-changed', name);
    assert.deepEqual(r.state.pasted, [], name);
  }
  const unreadable = senderRig({text: () => { throw new Error('화면 조회 실패'); }});
  assert.equal(unreadable.bundle.hold(unreadable.role, PID, unreadable.verify, unreadable.cycle()), 'screen-changed');
  const human = senderRig({notificationHold: () => ({code: 'KADAN_HUMAN_ACTIVE', message: '사람이 최근 입력함'})});
  assert.equal(human.bundle.hold(human.role, PID, human.verify, human.cycle()), 'KADAN_HUMAN_ACTIVE');
  assert.deepEqual(human.state.pasted, []);
});

test('전송 묶음 전송: 붙여넣기 바로 앞에서 화면이 바뀌었거나 세대·PID가 다르면 넣지 않고 not-sent로 던진다', () => {
  const cases = {
    '세대 변경(기록된 PID 다름)': {rigOptions: {}, pid: '9999', match: /세대 변경/u},
    '전송 직전 입력창에 글자': {rigOptions: {text: reads => (reads <= 1 ? A.WORKER_STOP
      : A.screen(A.TOOL, A.BANNER, '', A.DONE, '', A.STOP_AUTO, '', A.composer(' 사람 입력')))}, pid: PID, match: /전송 직전 화면 변경/u},
    '전송 직전 선택 창': {rigOptions: {text: reads => (reads <= 1 ? A.WORKER_STOP : `${A.WORKER_STOP}\n${S.ACCOUNT_A}`)}, pid: PID, match: /전송 직전 화면 변경/u},
    '창 PID가 바뀜': {rigOptions: {pid: () => '7777'}, pid: PID, match: /./u},
    '세션 없음': {rigOptions: {alive: () => false}, pid: PID, match: /./u},
  };
  for (const [name, {rigOptions, pid, match}] of Object.entries(cases)) {
    const r = senderRig(rigOptions);
    // 순회가 본 화면(첫 읽기)은 멈춤 화면이었고, 붙여넣기 바로 앞의 다시 읽기에서 달라진다.
    if (pid === PID) assert.equal(r.bundle.hold(r.role, PID, r.verify, r.cycle()), null, name);
    assert.throws(() => r.bundle.send(r.role, NUDGE_MESSAGE, pid, r.verify, r.cycle()), error => {
      assert.match(error.message, match, name);
      assert.notEqual(error.delivery, 'sent', name);
      return true;
    }, name);
    assert.deepEqual(r.state.pasted, [], name);
  }
});

// --- 원장 왕복: 새 종류의 줄이 감시기의 실제 읽기 경로에서 칸을 잃지 않고, 읽는 쪽이 던지지 않는다 ---
test('원장 왕복: auto-continue-resume 줄은 감시기 읽기(createWatchMailReader)·전체 읽기에서 칸이 그대로이고 재시작 뒤 중복 막기에 쓰인다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-auto-continue-ledger-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  appendLedger({kind: 'start', role: ROLE, session: SESSION, panePid: '11', harness: 'claude', t: stamp(EPOCH)}, home);
  let clock = EPOCH;
  const sends = [];
  const record = row => appendLedger({...row, t: stamp(clock)}, home);
  const sender = {hold: () => null, send: role => sends.push(role)};
  const reader = createWatchMailReader(home);
  const first = new AutoContinueResume({record, sender, home});
  assert.deepEqual([...first.tick({observations: observe(A.WORKER_STOP), entries: reader.readEntries(), now: clock})], [SESSION]);
  const fingerprint = autoContinueStop(A.WORKER_STOP).fingerprint;
  for (const entries of [listOf(reader.readEntries()), readLedger(home)]) {
    const rows = entries.filter(e => e.kind === AUTO_CONTINUE_RESUME_KIND);
    assert.deepEqual(rows.map(row => row.phase ?? row.result), ['attempt', 'sent']);
    for (const row of rows) {
      assert.deepEqual([row.by, row.role, row.session, row.pid, row.startedAt, row.fingerprint, row.at],
        ['watch', ROLE, SESSION, '11', stamp(EPOCH), fingerprint, EPOCH]);
    }
  }
  clock = EPOCH + MINUTE;
  const restarted = new AutoContinueResume({record, sender, home});
  assert.deepEqual([...restarted.tick({observations: observe(A.WORKER_STOP), entries: reader.readEntries(), now: clock})], []);
  assert.deepEqual(sends, [ROLE]);
});

test('읽는 쪽: 새 종류의 줄을 기록 표·kadan log·판 트리·대시보드 활동 화면이 던지지 않고, 시스템 영역으로 분류하며 이름표로 보여 준다', () => {
  const base = {kind: AUTO_CONTINUE_RESUME_KIND, by: 'watch', role: ROLE, session: SESSION, pid: '11', startedAt: stamp(EPOCH),
    fingerprint: 'f'.repeat(16), at: EPOCH, t: stamp(EPOCH)};
  const rows = [{...base, phase: 'attempt'}, {...base, result: 'sent'}, {...base, result: 'skipped', reason: 'switch-off'},
    {...base, result: 'failed', reason: '전송 직전 화면 변경', delivery: 'not-sent'}];
  assert.equal(ledgerDomain(AUTO_CONTINUE_RESUME_KIND), 'system');
  for (const row of rows) {
    assert.deepEqual(classifyLedgerEntry(row), {domains: ['system'], dispatch: null});
    assert.equal(eventLabel(row), '자동 계속 멈춤 재개');
    assert.equal(typeof renderLogEntry(row), 'string');
  }
  assert.match(renderLedgerTable(rows), /자동 계속 멈춤 재개/u);
  const start = {kind: 'start', role: ROLE, session: SESSION, panePid: '11', harness: 'claude', t: stamp(EPOCH)};
  assert.equal(typeof renderTree(buildTree([start, ...rows], {[SESSION]: true})), 'string');
  assert.match(renderActivity({entries: [start, ...rows], ledgerLines: rows.length + 1}, new URL('http://localhost/')), /자동 계속 멈춤 재개/u);
});

// --- 수정 2라운드(판정표) 재현 시험 ---
test('판정(18fe48ff-3): 멈춤 줄과 입력창 사이에 턴 끝 줄이 있으면 대상이 아니고, 턴 끝 줄이 멈춤 줄 위에 있는 실측 꼴은 대상이다', () => {
  const copied = A.NOT_TARGETS['응답 글에 옮겨 적은 문구(턴 끝 줄이 멈춤 줄 아래)'];
  assert.equal(autoContinueStop(copied), null);
  // 같은 화면에서 턴 끝 줄만 빼면 대상이다(막은 이유가 턴 끝 줄뿐임을 고정한다).
  assert.ok(autoContinueStop(A.screen('❯ 오류가 뭐였지?', '', A.STOP_AUTO, '', A.composer())));
  assert.ok(autoContinueStop(A.WORKER_STOP), '턴 끝 줄 → 멈춤 줄 → 빈 입력창');
});

test('판정(b9d44758-3): 실제 한도 바닥글 2줄 짝이 같이 보이면 대상이 아니고, 한 줄짜리 안내 바닥글 실측 꼴은 대상이다', async () => {
  const {claudeLimitFooter} = await import('../src/claude-limit-line.mjs');
  const limited = A.NOT_TARGETS['실제 한도 바닥글(자동 계속 예약)이 같이 보임'];
  assert.ok(claudeLimitFooter(limited));
  assert.equal(autoContinueStop(limited), null);
  assert.equal(claudeLimitFooter(A.WORKER_STOP), null);
  assert.ok(autoContinueStop(A.WORKER_STOP));
  const r = rig(), watch = r.make();
  r.tick(watch, observe(limited));
  assert.deepEqual([r.sends, r.rows()], [[], []]);
});

test('지문(18fe48ff-4 = b9d44758-2): 창 너비가 바뀌어 줄이 다르게 접혀도 같은 멈춤이라 1회만 보낸다', () => {
  const wide = A.screen(A.TOOL, A.BANNER, '', A.DONE, '', A.STOP_AUTO, '', A.composer());
  const narrow = A.screen(A.TOOL, A.BANNER, '', A.DONE, '', A.STOP_WRAPPED, '', A.composer());
  const reflowed = A.screen('⏺ Bash(npm test)', '  ⎿  12', '     passed', '', A.BANNER.replace(' · set', '\n  · set'), '', A.DONE, '',
    A.STOP_WRAPPED, '', `${A.WIDE_RULE}\n❯ \n${A.WIDE_RULE}\n${A.footer()}`);
  const prints = [wide, narrow, reflowed].map(text => autoContinueStop(text)?.fingerprint);
  assert.ok(prints[0]);
  assert.deepEqual(prints, [prints[0], prints[0], prints[0]]);
  const r = rig(), watch = r.make();
  [wide, narrow, wide, reflowed].forEach((text, i) => { r.at(EPOCH + i * MINUTE); r.tick(watch, observe(text)); });
  assert.equal(r.sends.length, 1);
  assert.deepEqual(r.rows().map(row => row.phase ?? row.result), ['attempt', 'sent']);
});

test('입력창 잔류(18fe48ff-2 = b9d44758-4): 보낸 뒤 입력창에 글자가 남으면 failed(draft-left)를 1회 남기고 입력창을 비운 화면을 경보용으로 내준다', () => {
  const draft = A.screen(A.TOOL, A.BANNER, '', A.DONE, '', A.STOP_AUTO, '', A.composer(' 아무 글자'));
  const multi = A.screen(A.TOOL, A.BANNER, '', A.DONE, '', A.STOP_AUTO, '', A.composer(' 첫 줄\n  둘째 줄'));
  const stop = autoContinueStop(A.WORKER_STOP);
  for (const text of [draft, multi]) {
    assert.equal(autoContinueStop(text), null);
    assert.equal(stopUnderDraft(text).fingerprint, stop.fingerprint);
    assert.equal(autoContinueStop(stopUnderDraft(text).cleared).fingerprint, stop.fingerprint);
  }
  assert.equal(stopUnderDraft(A.WORKER_STOP), null, '빈 입력창은 평소 판정');
  assert.equal(stopUnderDraft(A.NOT_TARGETS['입력창에 글자 있음'].replace(A.STOP_AUTO, '⏺ 다른 응답')), null);
  const r = rig(), watch = r.make();
  r.tick(watch, observe(A.WORKER_STOP));
  assert.equal(watch.drafts.size, 0);
  r.at(EPOCH + MINUTE); r.tick(watch, observe(draft));
  assert.deepEqual(r.rows().map(row => [row.phase ?? row.result, row.reason ?? null]),
    [['attempt', null], ['sent', null], ['failed', 'draft-left']]);
  assert.equal(autoContinueStop(watch.drafts.get(SESSION)).fingerprint, stop.fingerprint);
  // 그 뒤 주기: 줄은 더 늘지 않고, 정기 대조 보류·다른 재개 신호·감시기 재시작과 무관하게 경보용 화면은 계속 내준다.
  r.at(EPOCH + 2 * MINUTE); r.tick(watch, observe(draft), {autoAllowed: false, blocked: new Set([SESSION])});
  const restarted = r.make();
  r.at(EPOCH + 3 * MINUTE); r.tick(restarted, observe(draft));
  assert.equal(r.rows().length, 3);
  assert.ok(watch.drafts.has(SESSION) && restarted.drafts.has(SESSION));
  assert.equal(r.sends.length, 1);
  // 입력창이 비워져 같은 멈춤으로 돌아오면 평소 판정이다(다시 보내지 않고 경보용 화면도 없다).
  r.at(EPOCH + 4 * MINUTE); r.tick(watch, observe(A.WORKER_STOP));
  assert.deepEqual([watch.drafts.size, r.sends.length, r.rows().length], [0, 1, 3]);
  // Enter를 보류해 실패로 적은 멈춤도 경보용 화면은 내주되 줄은 더 쓰지 않는다. 시도한 적 없는 멈춤의 사람 글은 건드리지 않는다.
  const withheld = rig({send: () => { throw Object.assign(new Error('Enter 보류'), {delivery: 'unknown'}); }}), second = withheld.make();
  withheld.tick(second, observe(A.WORKER_STOP));
  withheld.at(EPOCH + MINUTE); withheld.tick(second, observe(draft));
  assert.deepEqual(withheld.rows().map(row => row.phase ?? row.result), ['attempt', 'failed']);
  assert.ok(second.drafts.has(SESSION));
  const untouched = rig(), third = untouched.make();
  untouched.tick(third, observe(draft));
  assert.deepEqual([third.drafts.size, untouched.rows().length, untouched.sends.length], [0, 0, 0]);
  // 붙여넣기 전에 거절한 실패(not-sent)와 건너뜀은 글이 들어간 적이 없다: 그 뒤 입력창 글은 사람 글이라 경보를 지금처럼 둔다.
  const refused = rig({send: () => { throw Object.assign(new Error('전송 직전 화면 변경'), {delivery: 'not-sent'}); }}), fourth = refused.make();
  refused.tick(fourth, observe(A.WORKER_STOP));
  refused.at(EPOCH + MINUTE); refused.tick(fourth, observe(draft));
  assert.deepEqual([refused.rows().map(row => row.phase ?? row.result), fourth.drafts.size], [['attempt', 'failed'], 0]);
  const off = rig({home: '/qa-home', exists: () => true}), fifth = off.make();
  off.tick(fifth, observe(A.WORKER_STOP));
  off.at(EPOCH + MINUTE); off.tick(fifth, observe(draft));
  assert.deepEqual([off.rows().map(row => row.result), fifth.drafts.size], [['skipped'], 0]);
});

// ---- 검수 74a82ac8-2: 코드 블록 인용·접힌 우편 때문에 자동으로 글을 넣는 화면이 늘지 않는다 ----
test('울타리: 닫히지 않은 인용 속 멈춤 줄은 경보도 전송도 0건, 접힌 우편 아래 진짜 멈춤은 경보만 1건이고 전송은 0건이다', () => {
  const box = ['', '─'.repeat(80), '❯ ', '─'.repeat(80)];
  const count = lines => {
    const screen = [...lines, '', A.STOP_AUTO, ...box].join('\n'), r = rig();
    r.tick(r.make(), observe(screen));
    const alerts = [...currentStopPhrases(screen).values()].filter(line => phraseOfLine(line)?.id === 'claude-auto-continue-stopped');
    return {sends: r.sends.length, nudge: Boolean(claudeLimitMatch(screen) || claudeLimitLine(screen)), alerts: alerts.length};
  };
  assert.deepEqual(count(['❯ 계속']), {sends: 1, nudge: true, alerts: 1}, '대조: 울타리 없음');
  assert.deepEqual(count(['⏺ 예시', '', '  ```text', '❯ previous input', '  ```', '', '❯ 계속']), {sends: 1, nudge: true, alerts: 1}, '대조: 닫힌 울타리');
  const quoted = {
    '첫 칸 ❯': ['⏺ transcript', '', '  ```text', '❯ previous input'], '첫 칸 ⏺': ['• example', '  ```text', '⏺ example'],
    '첫 칸 ✻': ['• example', '  ```', '✻ Cooked for 9s'], '첫 칸 ❯ + 접힘': ['⏺ transcript', '  ```text', '❯ previous input', '  … +20 lines'],
    '맨 앞 울타리': ['⏺ transcript', '', '```text', '❯ previous input'],
  };
  for (const [name, lines] of Object.entries(quoted)) assert.deepEqual(count(lines), {sends: 0, nudge: false, alerts: 0}, name);
  for (const fence of ['  ```', '  ```text'])
    assert.deepEqual(count(['❯ qa-boss → qa-worker', '', fence, '  result', '  … +106 lines']), {sends: 0, nudge: false, alerts: 1}, `접힌 우편 ${fence}`);
});
