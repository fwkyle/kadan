import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {buildCardCenter} from '../src/card-center.mjs';
import {currentRuns} from '../src/card-list-facts.mjs';
import {statusContext} from '../src/card-status-context.mjs';
import {closeNoteHead, rallyCard} from '../src/work-close-note.mjs';
import {closableExecution} from '../src/work-store.mjs';
import {executionBucket} from '../src/dashboard-execution.mjs';

// Why: 재배정한 카드가 옛 담당의 실패 때문에 계속 실패로 보였다(TODO:KDN-TODO-516).
// 표시 상태는 지금 담당의 실행으로 정하고, 옛 담당의 결과는 이력(runs)에만 남긴다.
const at = minute => `2020-09-07T00:${String(minute).padStart(2, '0')}:00Z`;
const RUN = {taskId: 'card-a', executionKey: 'repo/card-a'};
const send = (role, minute) => ({kind: 'send', by: '감독', role, ...RUN, t: at(minute)});
const done = (role, result, minute) => ({kind: 'done', by: role, role, ...RUN, result, t: at(minute)});
const handover = (from, to, minute) => ({kind: 'handover', phase: 'transferred', handoverId: 'h' + minute, from, to,
  taskIds: ['card-a'], t: at(minute)});
const FAILED = [send('옛담당', 1), done('옛담당', 'failed', 2)];

function card(role, status = 'assigned', minute = 3) {
  const base = {key: 'repo/card-a', repo: 'repo', id: 'card-a', title: '카드', workType: 'execution'};
  const history = [{...base, role: '옛담당', status: 'assigned', revision: 1, at: at(0)},
    {...base, role, status, revision: 2, at: at(minute)}];
  return {...history.at(-1), history};
}
const alive = roles => [{roles: roles.map(role => ({role, life: {state: 'alive', pidState: 'match'}}))}];
const view = (source, entries, roles = ['새담당']) => buildCardCenter({cards: [source], entries, tree: alive(roles),
  now: Date.parse(at(30))}).cards[0];

test('재배정 뒤 새 담당이 발령 전이면 옛 담당의 실패가 아니라 카드 단계로 보인다', () => {
  for (const status of ['assigned', 'ready', 'draft']) {
    const c = view(card('새담당', status), FAILED);
    assert.equal(c.displayState, status);
    assert.deepEqual(c.runs.map(r => [r.role, r.state]), [['옛담당', 'failed']], '실패는 이력에 남는다');
  }
});

test('재배정 뒤 새 담당의 실행으로 상태를 정하고 옛 담당의 실패는 이력에 남는다', () => {
  const cases = [
    [[send('새담당', 4)], ['새담당'], 'unconfirmed'],
    [[send('새담당', 4)], [], 'orphaned'],
    [[send('새담당', 4), done('새담당', 'ok', 5)], [], 'done'],
    [[send('새담당', 4), done('새담당', 'failed', 5)], [], 'failed'],
  ];
  for (const [more, roles, expected] of cases) {
    const c = view(card('새담당'), [...FAILED, ...more], roles);
    assert.equal(c.displayState, expected);
    assert.deepEqual(c.runs.filter(r => r.role === '옛담당').map(r => r.state), ['failed']);
  }
  const running = {...card('새담당'), activity: 'running', activityRole: '새담당', activityAt: at(5)};
  assert.equal(view(running, [...FAILED, send('새담당', 4)]).displayState, 'running');
});

test('옛 담당이 재배정·완료 뒤에 늦게 낸 실패도 지금 상태를 바꾸지 않는다', () => {
  const late = [send('옛담당', 1), send('새담당', 4), done('새담당', 'ok', 5), done('옛담당', 'failed', 9)];
  assert.equal(view(card('새담당'), late).displayState, 'done');
  assert.equal(view(card('새담당', 'done', 6), late).displayState, 'done');
  assert.equal(view(card('새담당', 'hold', 6), late).displayState, 'hold');
});

test('인계받은 실행은 후임의 실행이라 실패·미완료가 그대로 지금 상태다', () => {
  const inherited = {...card('옛담당', 'assigned', 0)};
  assert.equal(view(inherited, [send('옛담당', 1), handover('옛담당', '새담당', 2)]).displayState, 'unconfirmed');
  const failed = view(inherited, [...FAILED, handover('옛담당', '새담당', 3)]);
  assert.deepEqual([failed.role, failed.displayState], ['새담당', 'failed']);
  assert.equal(failed.runs[0].inheritedFrom, '옛담당');
});

test('담당이 적히지 않은 카드는 지금처럼 모든 실행으로 정한다', () => {
  assert.equal(view(card(null), FAILED).displayState, 'failed');
  assert.equal(view(card(undefined), [...FAILED, send('새담당', 4), done('새담당', 'ok', 5)]).displayState, 'failed');
});

test('막힌 것 묶음도 새 담당 기준이다: 진행 전으로 되돌린 카드는 막힌 것이 아니다', () => {
  const c = view(card('새담당', 'ready'), FAILED);
  assert.equal(executionBucket(c, Date.parse(at(30))), 'planned');
});

test('업무 마감 관문은 느슨해지지 않는다: 옛 담당의 미완료 실행이 있으면 새 담당이 끝내도 닫지 못한다', () => {
  const open = view(card('새담당'), [send('옛담당', 1), send('새담당', 4), done('새담당', 'ok', 5)], []);
  assert.equal(open.displayState, 'done');
  assert.equal(closableExecution(open), false);
  const finished = view(card('새담당'), [...FAILED, send('새담당', 4), done('새담당', 'ok', 5)], []);
  assert.equal(closableExecution(finished), true);
  assert.equal(closableExecution({...open, status: 'done'}), true, '감독이 완료로 정한 카드는 지금처럼 닫을 수 있다');
});

test('지금 담당이 정해진 뒤 다른 역할에게 나간 발령은 옛 담당의 것이 아니라 앞 결과에 가려지지 않는다', () => {
  const entries = [...FAILED, send('새담당', 4), done('새담당', 'ok', 5), send('다른역할', 6)];
  assert.equal(view(card('새담당'), entries, ['다른역할']).displayState, 'unconfirmed');
});

// rows: [담당, 시각, 담당을 실제로 바꿨다는 표시(roleRevision)를 남긴 줄인가]
function roles(...rows) {
  const history = rows.map(([role, minute, explicit], i) => ({key: 'repo/card-a', repo: 'repo', id: 'card-a',
    title: '카드', workType: 'execution', role, status: 'assigned', revision: i + 1, at: at(minute),
    ...(explicit ? {roleRevision: i + 1} : {})}));
  return {...history.at(-1), history};
}

test('담당이 돌아와도 다시 발령하기 전이면 그 역할의 옛 실행은 지금 상태가 아니다', () => {
  // 표시가 생기기 전의 옛 카드(explicit 없음)도 같다.
  for (const explicit of [true, false]) for (const result of ['ok', 'failed', null]) {
    const old = [send('가', 1), ...(result ? [done('가', result, 2)] : [])];
    const back = roles(['가', 0], ['나', 3, explicit], ['가', 5, explicit]);
    const c = view(back, old, ['가']);
    assert.equal(c.displayState, 'assigned', `${explicit} ${result}`);
    assert.equal(c.runs.length, 1, '옛 실행은 이력에 남는다');
    assert.equal(view(back, [...old, send('가', 6)], ['가']).displayState, 'unconfirmed', '다시 발령하면 지금 실행이다');
  }
  const released = roles(['가', 0], [null, 3, true], ['가', 5, true]);
  assert.equal(view(released, FAILED.map(e => ({...e, role: '가'}))).displayState, 'failed', '비웠다가 같은 담당이면 바뀐 것이 아니다');
});

test('확정 인계 뒤 첫 메모로 담당 이름이 바뀐 줄은 재배정이 아니다', () => {
  const moved = [send('가', 1), handover('가', '나', 3)];
  const noted = roles(['가', 0], ['나', 5]);
  assert.equal(view(noted, [...moved, done('나', 'ok', 4)]).displayState, 'done', '인계받은 실행');
  assert.equal(view(noted, [handover('가', '나', 3), send('나', 4)], ['나']).displayState, 'unconfirmed', '발령 전 인계 뒤 새 발령');
  const unknown = {role: '나', sentAt: at(1), ownedAt: null, state: 'done'};
  assert.deepEqual(currentRuns({...roles(['가', 0], ['나', 5, true]), runs: [unknown]}), [unknown], '인계 시각을 모르면 센다');
  // 인계 뒤 선임으로 되돌리면 앞 줄과 이름이 같다. 선임의 늦은 완료는 지금 실행이 아니다.
  assert.equal(view(roles(['가', 0], ['가', 6, true]), [...moved, done('가', 'ok', 5)]).displayState, 'assigned');
});

test('취소한 카드는 전처럼 모든 실행으로 본다: 늦게 온 판정이 머지 명단에서 사라지지 않는다', () => {
  const late = [send('옛담당', 1), done('옛담당', 'ok', 30)];
  assert.equal(view(card('새담당', 'cancelled'), late).displayState, 'done');
});

test('마감으로 닫힌 카드의 묶음 표시와 상태 근거도 옛 담당의 실패를 쓰지 않는다', () => {
  const entries = [...FAILED, send('새담당', 4), done('새담당', 'ok', 5)];
  const closed = {...card('새담당', 'done', 6), statusReason: `${closeNoteHead('auto', 'repo/w', 'done')}ok (새담당 ok)`};
  assert.equal(rallyCard(view(closed, entries)).displayState, 'done');
  const own = view(closed, [...entries.slice(0, 3), done('새담당', 'failed', 5)]);
  assert.equal(rallyCard(own).displayState, 'failed', '지금 담당의 실패는 닫은 뒤에도 묶음에 실패로 남는다');
  const late = view(card('새담당'), [send('옛담당', 1), send('새담당', 4), done('새담당', 'failed', 5), done('옛담당', 'failed', 9)]);
  assert.equal(statusContext(late).displayEvidence.at, at(5));
});
