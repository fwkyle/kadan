import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {MailWatch} from '../src/watch-mail.mjs';
import {createWatchSenders} from '../src/commands/watch.mjs';
import {NotifyHoldTracker, NOTIFY_FORCE_AT, NOTIFY_WARN_AT} from '../src/watch-notify-hold.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';
import * as Q from './fixtures/question-dialog-screens.mjs';

// 받는 창이 막혀 있는 동안 옛 규칙 미확인 우편(표지 없는 우편·비서 앞 우편)이 순회마다 원장에 2줄씩 쌓이던 문제(12-25 F03)의 재현 시험.
// 보내기 묶음은 운영과 같은 createWatchSenders이고, 창 붙여넣기만 가짜다.
const at = n => new Date(n).toISOString();
const DONE = '⏺ 끝\n\n❯ \n';
const CYCLES = NOTIFY_FORCE_AT + 4;

function fixture({role = 'qa-worker', mails = 3} = {}) {
  const session = `kadan-${role}`;
  const entries = [{kind: 'start', role, session, panePid: 1, t: at(0)},
    ...Array.from({length: mails}, (_, i) => ({kind: 'send', mailId: `q${i}`, role, by: 'qa-boss', t: at(0), expectReply: true}))];
  const f = {role, entries, records: [], pasted: [], now: 300_000, screen: DONE, trust: DONE, hold: null, broken: false};
  const floor = {name: 'fake', alive: () => true, list: () => [{session, alive: true, pid: 1}], read: () => f.screen,
    notificationHold: (_, guard) => (f.hold && !(guard.force && f.forceable) ? {code: f.hold, message: '미룸'} : null)};
  const read = () => { if (f.broken) throw new Error('원장 읽기 실패'); return [...entries]; };
  // 바닥은 붙여넣기 직전에 질문 창·신뢰 창·입력 보호를 거절한다.
  const send = ({message, notificationGuard}) => {
    const code = f.trust === DONE ? floor.notificationHold(null, notificationGuard)?.code : f.trustCode;
    if (code) throw Object.assign(new Error('전송 보류'), {code, delivery: 'not-sent'});
    f.pasted.push(message);
    return {};
  };
  f.restart = () => {
    f.tracker = new NotifyHoldTracker({record: () => {}});
    f.senders = createWatchSenders(read, {selectedFloor: floor, tracker: f.tracker, send, readTrust: () => f.trust});
    f.watch = new MailWatch({record: e => { f.records.push(e); entries.push(e); }, send: f.senders.sendMailReminder, hold: f.senders.mailHold});
  };
  f.restart();
  // 순회 한 번: 원장에 늘어난 줄을 돌려준다.
  f.cycle = () => {
    const before = f.records.length;
    f.tracker.beginCycle();
    f.watch.tick({entries: [...entries], cards: [], works: [], now: f.now += 60_000, floor,
      readEntries: () => [...entries], readCards: () => [], readWorks: () => []});
    f.tracker.endCycle(f.now);
    return f.records.slice(before);
  };
  f.run = (count = CYCLES) => Array.from({length: count}, () => f.cycle().length);
  return f;
}
const quiet = count => Array(count).fill(0);

const blocked = {
  '선택 창': [f => { f.screen = S.accountDialog(); }, 'KADAN_CHOICE_DIALOG'],
  '화면을 읽지 못함': [f => { f.screen = ''; }, 'KADAN_CHOICE_SCREEN_UNREADABLE'],
  '질문 창': [f => { f.trust = Q.MULTI_CHOICE; f.trustCode = 'KADAN_QUESTION_DIALOG'; }, 'KADAN_QUESTION_DIALOG'],
  '폴더 신뢰 창': [f => { f.trust = S.TRUST_PROMPT; f.trustCode = 'KADAN_TRUST_PROMPT'; }, 'KADAN_TRUST_PROMPT'],
  '강제로도 못 푸는 복사 모드 조회 실패': [f => { f.hold = 'KADAN_PANE_MODE_UNKNOWN'; }, 'KADAN_PANE_MODE_UNKNOWN'],
};
for (const role of ['qa-worker', '비서']) for (const [name, [block, code]] of Object.entries(blocked)) {
  test(`막힌 창 앞 옛 규칙 우편은 처음 한 번만 기록하고, 풀리면 한 번 전달한다: ${role} · ${name}`, () => {
    const f = fixture({role});
    block(f);
    assert.deepEqual(f.run(), [1, ...quiet(CYCLES - 1)]);
    assert.deepEqual([f.records[0].kind, f.records[0].code, f.records[0].mailIds.length], ['watch-mail-held', code, 3]);
    assert.equal(f.tracker.streaks.get(role).count, CYCLES, '밀림 횟수는 그대로 센다');
    f.restart();
    assert.deepEqual(f.run(), [1, ...quiet(CYCLES - 1)], '재시작마다 한 줄뿐이다');
    assert.deepEqual(f.pasted, []);
    Object.assign(f, {screen: DONE, trust: DONE, hold: null});
    const sent = f.cycle();
    assert.deepEqual(sent.map(e => [e.action, e.delivery]), [...Array(3).fill(['reserved', undefined]), ...Array(3).fill(['result', 'sent'])]);
    assert.equal(f.pasted.length, 1);
    f.restart();
    assert.deepEqual(f.run(3), quiet(3));
    assert.equal(f.pasted.length, 1);
  });
}

test('막힌 사유가 바뀌면 그 순회에 한 번 기록하고 다시 조용하다', () => {
  const f = fixture();
  f.screen = S.accountDialog();
  assert.deepEqual(f.run(3), [1, 0, 0]);
  f.screen = '';
  assert.deepEqual(f.run(3), [1, 0, 0]);
  assert.deepEqual(f.records.map(e => e.code), ['KADAN_CHOICE_DIALOG', 'KADAN_CHOICE_SCREEN_UNREADABLE']);
});

test('강제로 풀 수 있는 입력 보호는 지금처럼 5번 밀린 다음 순회에 전달한다', () => {
  const f = fixture();
  Object.assign(f, {hold: 'KADAN_HUMAN_ACTIVE', forceable: true});
  assert.deepEqual(f.run(NOTIFY_FORCE_AT), [1, ...quiet(NOTIFY_FORCE_AT - 1)]);
  assert.equal(f.tracker.alerts().length, 1);
  assert.ok(NOTIFY_FORCE_AT > NOTIFY_WARN_AT);
  f.cycle();
  assert.equal(f.pasted.length, 1);
});

test('사전 확인은 원장 읽기 오류를 보류 없음으로 삼키지 않고 던지고, 보류 코드가 아닌 바닥 거절도 그대로 돌려준다', () => {
  const f = fixture();
  f.broken = true;
  assert.throws(() => f.senders.mailHold(f.role), /원장 읽기 실패/);
  f.broken = false;
  f.hold = 'KADAN_AI_PROCESS_UNVERIFIED';
  assert.equal(f.senders.mailHold(f.role).code, 'KADAN_AI_PROCESS_UNVERIFIED');
  assert.equal(f.senders.alertHold(f.role), null, '경보 쪽 확인은 예전과 같다');
});
