import './helpers/isolated-home.mjs'; // 날것 실행이 운영 홈·알림에 닿지 않게(2026-11-23 사고)
import test from 'node:test';
import assert from 'node:assert/strict';
import {runWatch} from '../src/watch-runner.mjs';

// 2026-12-04 오탐 회귀: 슈퍼감독 X가 업무 W에 열린 kyle 결정(--chat --work W)을 올려 두었으면 W는 사용자 답 대기라 X를 깨우지 않는다.
// 그날 운영 감시기는 옛 코드로 떠 있어 결정 목록 전체를 못 읽었고(I7), 그래서 모든 슈퍼가 같은 업무로 30분마다 깨워졌다.
// 행 모양은 운영 원장의 재현 두 건과 같다: card:null·chat:true·work·to:'@user'·reason·revision, 프로필 슈퍼는 requestedProfile:'super'.
const MIN = 60_000;
const epoch = Date.parse('2026-12-04T00:00:00Z');
const stamp = m => new Date(epoch + m * MIN).toISOString();
const X = 'p-슈퍼감독', Y = 'p-감독', WORKER = 'p-작업자';
const tree = requester => new Map([[WORKER, Y], [Y, requester], [requester, '@user']]);
const doneCard = {id: 't1', key: 'repo/t1', role: WORKER, board: 'p', status: 'done', activity: 'done',
  workType: 'execution', at: stamp(0)};
const work = (key, owner) => ({key, id: key.split('/')[1], status: 'open', owner, title: 't', goal: 'g', revision: 1,
  history: [], ownedAt: stamp(0), at: stamp(0), executions: [{key: 'repo/t1', phase: 'implementation', round: 1}]});
const decision = (over = {}) => ({id: 'dec-1', revision: 1, card: null, chat: true, work: 'repo/w1', to: '@user',
  requestedBy: X, question: '이 순서로 갈까요?', options: ['추천대로 진행', '보류'], recommendation: '추천대로 진행',
  reason: 'kyle에게 채팅으로 물은 질문', status: 'open', at: stamp(0), ...over});
// 하위 감독 Y가 X에게 W를 이어 보낸 질문 우편(재현 1 꼴: 보낸 쪽 Y가 답을 기다린다).
const question = (over = {}) => ({kind: 'send', mailId: 'q1', by: Y, role: X, t: stamp(0), expectReply: true,
  transport: 'mailbox', workKey: 'repo/w1', ...over});

async function simulate({minutes, decisions = [], requester = X, extra = [], ap = null,
  works = [work('repo/w1', requester)]}) {
  const table = tree(requester), nudges = [], alerts = [], records = [];
  let minute = 0;
  const controller = new AbortController();
  const starts = [...table.keys()].map((role, i) =>
    ({kind: 'start', role, session: 'kadan-' + role, panePid: i + 1, t: stamp(0)}));
  const entries = [...starts, {kind: 'send', role: WORKER, taskId: 't1', t: stamp(0)},
    {kind: 'done', role: WORKER, taskId: 't1', result: 'ok', t: stamp(1)}, ...extra];
  await runWatch({signal: controller.signal, intervalMs: MIN, stallN: 2, stallAfterMs: 300 * MIN, idleMs: 15 * MIN,
    parents: table, routes: new Map(), superRole: requester, now: () => epoch + minute * MIN,
    floor: {list: () => starts.map(s => ({session: s.session, pid: s.panePid})), read: () => 'frozen screen',
      alive: () => true},
    readEntries: () => entries, readCards: () => [doneCard], readWorks: () => works,
    readDecisions: () => (typeof decisions === 'function' ? decisions(minute) : decisions),
    ...(ap ? {readAutopilotWingman: () => ap} : {}),
    sendAlert: (role, msg) => { alerts.push({minute, role, msg}); },
    sendNudge: (role, msg) => { nudges.push({minute, role, msg}); },
    record: e => { records.push({...e, minute}); entries.push({...e, t: stamp(minute)}); },
    print: () => {}, spawn: () => ({status: 0, stdout: ''}),
    sleep: async () => { if (++minute >= minutes) controller.abort(); }});
  return {nudges, alerts, records, who: nudges.map(n => [n.minute, n.role])};
}

test('I1: W에 X가 연 열린 채팅 결정이 있으면 X에게 W 놀고 있음이 없다(재현 2 꼴)', async () => {
  assert.deepEqual((await simulate({minutes: 40, decisions: [decision()]})).who, []);
});

test('I1: 프로필 슈퍼(이름이 -슈퍼감독이 아니고 requestedProfile:super)가 연 결정도 같다', async () => {
  const requester = 'p-슈퍼';
  const row = decision({requestedBy: requester, requestedProfile: 'super'});
  assert.deepEqual((await simulate({minutes: 40, requester, decisions: [row]})).who, []);
  const control = await simulate({minutes: 20, requester, decisions: []});
  assert.deepEqual(control.who, [[15, requester]], '결정이 없으면 같은 업무는 깨운다');
});

test('I2: I1 + 하위 감독 Y가 W를 이어 보낸 질문 우편이 답 대기여도 X에게 답할 질문 경보가 없다(재현 1 꼴)', async () => {
  const none = await simulate({minutes: 40, decisions: [decision()], extra: [question()]});
  assert.deepEqual(none.who, []);
  const control = await simulate({minutes: 20, decisions: [], extra: [question()]});
  assert.deepEqual(control.who, [[15, X]], '결정이 없으면 같은 질문 우편으로 X를 깨운다');
  assert.match(control.nudges[0].msg, /답할 질문/);
});

test('I3: 결정이 answer·cancel로 닫히면 다음 계산에서 다시 X 본인 차례로 경보한다', async () => {
  for (const status of ['answered', 'cancelled']) {
    for (const extra of [[], [question()]]) {
      const run = await simulate({minutes: 40, decisions: m => [decision(m < 10 ? {} : {status, revision: 2})], extra});
      const first = run.nudges.find(n => n.role === X);
      assert.ok(first, `${status}${extra.length ? '+우편' : ''}: 닫힌 뒤 X를 깨운다`);
      assert.ok(first.minute >= 15 && first.minute <= 26, `닫힌 시각(10분)이 아니라 ${status} 뒤 멈춘 시간부터: ${first.minute}`);
    }
  }
});

test('I4: 결정 없는 질문 우편 답 대기, 결정 없는 내 차례는 기존대로 경보한다', async () => {
  assert.deepEqual((await simulate({minutes: 20, extra: [question()]})).who, [[15, X]]);
  assert.deepEqual((await simulate({minutes: 20})).who, [[15, X]]);
});

test('I5: 열린 결정이 다른 업무 W2에만 걸리면 W 경보는 그대로다', async () => {
  const works = [work('repo/w1', X), work('repo/w2', X)];
  const run = await simulate({minutes: 20, works, decisions: [decision({work: 'repo/w2'})]});
  assert.deepEqual(run.who, [[15, X]]);
  assert.match(run.nudges[0].msg, /w1/);
  assert.doesNotMatch(run.nudges[0].msg, /w2/);
});

test('I6: 완전자율에서 대기 시간이 지나 풀린 결정은 기존대로 요청 역할 X의 차례다', async () => {
  const ap = {on: true, level: 'full', startedAt: stamp(0), decideAfterMs: 30 * MIN};
  // 선택지·이유 문구에 금지 낱말(진행 등)이 있으면 자격이 안 생기므로(decision-proceed gatedDecisionText) 기존 F4 시험과 같은 값을 쓴다.
  const row = decision({options: ['예', '아니오'], recommendation: '예', reason: '순서 확인',
    reversible: '브랜치를 지운다', notProhibited: {by: X, at: stamp(0)}});
  const run = await simulate({minutes: 70, ap, decisions: [row]});
  // 자격이 생긴 순간의 1회 안내(진행자격)는 놀고 있음 안내와 따로 센다(autopilot-full-watch.test.mjs와 같은 구분).
  const mine = run.nudges.filter(n => n.role === X && !/대기 시간이 지났습니다\. 진행할 수 있는지 확인하세요/.test(n.msg));
  assert.ok(mine.length > 0, '자격이 생긴 뒤 X에게 놀고 있음 안내');
  assert.ok(mine[0].minute >= 45 && mine[0].minute <= 46, `자격 시각(30분)+유예(15분): ${mine[0].minute}`);
});

// ---- I7: 결정 목록을 못 읽음 ----
const unreadable = records => records.filter(r => r.kind === 'alert' && r.id === 'decisions:unreadable');
const fail = message => () => { throw new Error(message); };

test('I7: 결정 목록이 연속 3주기 못 읽히면 최상위 슈퍼감독에게 모름 경보 1회, 4·5주기째는 중복이 없다', async () => {
  const run = await simulate({minutes: 8, decisions: fail('결정 이력 손상\n두 번째 줄은 싣지 않는다')});
  const raised = unreadable(run.records).filter(r => !r.resolved);
  assert.equal(raised.length, 1, '경보 기록 1회');
  assert.equal(raised[0].minute, 2, '3번째 주기(0·1·2분 중 2분)에 난다');
  const sent = run.alerts.filter(a => /결정 목록/.test(a.msg));
  assert.deepEqual(sent.map(a => [a.minute, a.role]), [[2, X]], '받는 쪽은 원장 읽기 실패와 같은 최상위 슈퍼감독, 1번만');
  assert.match(sent[0].msg, /결정 이력 손상/);
  assert.doesNotMatch(sent[0].msg, /두 번째 줄/);
});

test('I7: 1~2주기 실패는 조용하고, 읽히면 해소된다', async () => {
  const quiet = await simulate({minutes: 8, decisions: m => (m === 3 || m === 4 ? fail('일시 실패')() : [])});
  assert.deepEqual(unreadable(quiet.records), [], '연속 2주기 실패는 경보가 없다');
  assert.equal(quiet.alerts.filter(a => /결정 목록/.test(a.msg)).length, 0);
  const run = await simulate({minutes: 10, decisions: m => (m < 4 ? fail('결정 이력 손상')() : [])});
  const recs = unreadable(run.records);
  assert.deepEqual(recs.map(r => [Boolean(r.resolved), r.minute]), [[false, 2], [true, 4]], '2분에 경보, 읽힌 4분에 해소');
});

test('I7: 경보 이유는 첫 줄 120자 안이고 결정 본문은 싣지 않는다', async () => {
  const run = await simulate({minutes: 4, decisions: fail('가'.repeat(300))});
  const body = run.alerts.find(a => /결정 목록/.test(a.msg)).msg;
  assert.ok(body.includes('가'.repeat(120)) && !body.includes('가'.repeat(121)), '이유는 120자까지');
});

test('I7: 못 읽는 동안 놀고 있음 판정은 지금처럼 아무것도 빼지 않는다', async () => {
  const run = await simulate({minutes: 20, decisions: fail('결정 이력 손상')});
  assert.deepEqual(run.who, [[15, X]], '열린 결정이 있어도 못 읽으면 W는 평소대로 깨운다');
  assert.match(run.nudges[0].msg, /내 차례/, '재현 2의 경보 이유("내 차례")가 이때 난다');
  const asked = await simulate({minutes: 20, decisions: fail('결정 이력 손상'), extra: [question()]});
  assert.deepEqual(asked.who, [[15, X]]);
  assert.match(asked.nudges[0].msg, /답할 질문/, '재현 1의 경보 이유("답할 질문")가 이때 난다');
});

test('I7: 결정이 열린 채 정상으로 읽히는 동안에는 모름 경보가 나지 않는다', async () => {
  const run = await simulate({minutes: 10, decisions: [decision()]});
  assert.deepEqual(unreadable(run.records), []);
});
