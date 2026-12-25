import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {runWatch} from '../src/watch-runner.mjs';
import {tmuxFloor} from '../src/floor-tmux.mjs';
import {explainAlertRoute} from '../src/watch.mjs';

// 12-25 F09: tmux 세션 목록 조회가 한 번 실패한 것을 '세션이 하나도 없음'으로 읽어, 살아 있는 역할 모두에
// 종료 의심이 나고 예약한 429 재개가 취소됐다. 세션 목록은 실제 tmux 바닥의 list에 가짜 tmux 결과를 넣어 읽는다.
const MINUTE = 60_000, BOSS = 'x-감독', WORKERS = ['x-작업자', 'x-작업자2'];
const ROLES = [BOSS, ...WORKERS];
const iso = minute => new Date(minute * MINUTE).toISOString();
const ok = {status: 0, stderr: '', stdout: ROLES.map((role, i) => `kadan-${role}\t0\t0\t${i + 1}`).join('\n')};
const FAIL = {
  '권한 오류': {status: 1, stdout: '', stderr: 'error connecting to /tmp/fixture (Permission denied)'},
  '실행 실패': {status: null, stdout: null, stderr: null, error: new Error('spawnSync tmux EAGAIN')},
};
const ABSENT = {status: 1, stdout: '', stderr: 'no server running on /tmp/fixture'};
const SCREEN_429 = '■ exceeded retry limit, last status: 429 Too Many Requests\n\n›\n';

async function watch({until = 6, list = () => ok, screen = () => '작업 중', ledger = () => true, before = [],
  idleMs = 600 * MINUTE, options = {}}) {
  let minute = 0;
  const controller = new AbortController(), sent = [], resumes = [], cycles = [], parents = new Map(
    [...WORKERS.map(role => [role, BOSS]), [BOSS, '@user']]);
  const cards = WORKERS.map(role => ({id: `task-${role}`, key: `fixture/task-${role}`, role, status: 'assigned',
    workType: 'execution', activity: 'running', activityRole: role, activityAt: iso(0), at: iso(0)}));
  const entries = [...ROLES.map((role, i) => ({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1, t: iso(0)})),
    ...cards.map(card => ({kind: 'send', role: card.role, session: `kadan-${card.role}`, by: BOSS, mailId: card.id,
      taskId: card.id, executionKey: card.key, t: iso(0)})), ...before];
  const seeded = entries.length;
  await runWatch({
    floor: {name: 'tmux', list: options => tmuxFloor.list({...options, run: () => list(minute)}),
      read: session => screen(session, minute), alive: () => true},
    readEntries: () => { if (!ledger(minute)) throw new Error('원장 읽기 실패(시험)');return [...entries]; },
    readCards: () => cards, readWorks: () => [], parents, routes: new Map(), superRole: BOSS,
    record: e => { entries.push({...e, t: iso(minute)});if (e.kind === 'watch-cycle') cycles.push({minute, ok: e.ok}); },
    resume429: (...args) => { resumes.push({minute, args});return {}; },
    sendAlert: (role, message) => sent.push({minute, role, message}), sendNudge: () => {}, print: () => {},
    intervalMs: MINUTE, stallN: 100, idleMs, now: () => minute * MINUTE,
    spawn: () => ({status: 0, stdout: ''}), signal: controller.signal,
    sleep: async () => { if (++minute >= until) controller.abort(); }, ...options,
  });
  const rows = entries.slice(seeded).map(e => ({...e, minute: Date.parse(e.t) / MINUTE}));
  const of = (id, resolved) => rows.filter(e => e.kind === 'alert' && e.id === id && Boolean(e.resolved) === resolved)
    .map(e => e.minute);
  return {rows, sent, resumes, cycles, opened: id => of(id, false), closed: id => of(id, true)};
}
const deaths = run => run.rows.filter(e => e.kind === 'alert' && String(e.id).startsWith('death:'));
const UNREADABLE = 'sessions:unreadable';

for (const [name, failure] of Object.entries(FAIL)) {
  test(`세션 목록 조회 한 번 실패(${name})는 종료 의심도 해소 알림도 만들지 않는다`, async () => {
    const run = await watch({list: minute => (minute === 3 ? failure : ok)});
    assert.deepEqual(deaths(run), []);
    assert.deepEqual(run.sent, [], '아무에게도 알리지 않는다');
  });

  test(`예약한 429 재개는 조회 실패 순회(${name})에 취소되지 않고 다음 순회에 나간다`, async () => {
    const run = await watch({list: minute => (minute === 1 ? failure : ok),
      screen: session => (session === `kadan-${WORKERS[0]}` ? SCREEN_429 : '작업 중')});
    const retries = run.rows.filter(e => e.kind === 'rate-limit-retry').map(e => [e.minute, e.action]);
    assert.deepEqual(retries, [[0, 'scheduled'], [2, 'attempt']]);
    assert.deepEqual(run.resumes.map(r => [r.minute, r.args[0]]), [[2, WORKERS[0]]]);
  });
}

test('tmux 서버가 정말 없으면 예전처럼 그 순회에 종료 의심을 알린다', async () => {
  const run = await watch({list: minute => (minute >= 3 ? ABSENT : ok)});
  assert.deepEqual(WORKERS.map(role => run.opened(`death:kadan-${role}`)), [[3], [3]]);
  assert.deepEqual(run.opened(UNREADABLE), []);
});

test('조회 실패 순회는 이미 열린 종료 의심을 닫지 않는다', async () => {
  const gone = {...ok, stdout: ok.stdout.split('\n').slice(0, 2).join('\n')};
  const id = `death:kadan-${WORKERS[1]}`;
  const run = await watch({until: 8, list: minute => (minute < 2 ? ok : minute === 4 ? FAIL['권한 오류'] : gone)});
  assert.deepEqual([run.opened(id), run.closed(id)], [[2], []]);
});

test('조회 실패가 3순회 이어지면 모름 경보가 한 번 나고, 읽히면 한 번 해소된다', async () => {
  const run = await watch({until: 9, list: minute => (minute >= 2 && minute <= 6 ? FAIL['권한 오류'] : ok)});
  assert.deepEqual([run.opened(UNREADABLE), run.closed(UNREADABLE)], [[4], [7]]);
  assert.deepEqual(deaths(run), []);
  const [alert] = run.sent;
  assert.equal(alert.role, BOSS);
  assert.match(alert.message, /모름 세션 목록 \(연속 조회 실패: error connecting to \/tmp\/fixture \(Permission denied\)\)/);
  const two = await watch({until: 7, list: minute => (minute === 2 || minute === 3 ? FAIL['권한 오류'] : ok)});
  assert.deepEqual(two.opened(UNREADABLE), [], '2순회까지는 조용하다');
});

test('조회 실패가 이어지는 중에 원장까지 못 읽은 순회는 세션 목록 경보를 닫지 않는다', async () => {
  const run = await watch({until: 10, list: minute => (minute >= 1 && minute <= 7 ? FAIL['권한 오류'] : ok),
    ledger: minute => minute !== 5});
  assert.deepEqual([run.opened(UNREADABLE), run.closed(UNREADABLE)], [[3], [8]]);
});

test('감시기를 다시 켠 뒤에도 조회 실패가 이어지면 열린 세션 목록 경보를 닫았다 다시 울리지 않는다', async () => {
  const before = [{kind: 'alert', id: UNREADABLE, alertKind: '모름', level: 'AMBER', delivered: true, recipient: BOSS,
    t: iso(0)}];
  const run = await watch({until: 7, before, list: minute => (minute < 5 ? FAIL['권한 오류'] : ok)});
  assert.deepEqual([run.opened(UNREADABLE), run.closed(UNREADABLE)], [[], [5]]);
});

test('조회 실패 순회에는 놀고 있음을 새로 판정하지 않는다', async () => {
  const run = await watch({until: 12, idleMs: 3 * MINUTE, list: minute => (minute >= 2 ? FAIL['권한 오류'] : ok)});
  assert.deepEqual(run.rows.filter(e => e.kind === 'alert' && e.alertKind === '놀고 있음'), []);
});

test('조회 실패 순회에는 시작 보고 누락도 미확인 우편 안내도 내지 않고, 읽히면 그때 낸다', async () => {
  const letter = {kind: 'send', transport: 'mailbox', role: WORKERS[0], by: BOSS, mailId: 'letter', expectReply: true,
    body: '질문', t: iso(2)};
  for (const failing of [false, true]) {
    const mails = [];
    const run = await watch({until: 14, before: [letter], list: minute => (failing && minute >= 1 && minute < 5 ? FAIL['권한 오류'] : ok),
      options: {startReportGraceMs: 2 * MINUTE, mailUnreadGraceMs: 2 * MINUTE,
        readCards: () => WORKERS.map(role => ({id: `task-${role}`, key: `fixture/task-${role}`, role, status: 'assigned',
          workType: 'execution', at: iso(0)})),
        sendMailReminder: role => { mails.push(role);return {}; }}});
    const reports = run.rows.filter(e => e.kind === 'alert' && e.alertKind === '시작보고누락' && !e.resolved);
    assert.ok(reports.length > 0, `읽히는 순회에는 시작 보고 누락이 나간다 (실패 구간 ${failing})`);
    assert.ok(mails.length > 0, '읽히는 순회에는 우편 안내가 나간다');
    if (failing) {
      assert.ok(reports.every(e => e.minute >= 5), '실패 순회에는 내지 않는다');
      assert.ok(run.rows.filter(e => e.kind.startsWith('watch-mail')).every(e => e.minute >= 5));
      assert.deepEqual([...new Set(run.sent.filter(e => e.minute < 5).map(e => /모름 세션 목록/.test(e.message)))], [true],
        '실패 순회에 나간 것은 세션 목록 경보뿐이다');
    }
  }
});

test('세션 목록 경보는 원장 읽기 실패와 같은 받는 사람에게 간다', () => {
  const to = (id, live) => explainAlertRoute({id, kind: '모름', level: 'AMBER'}, new Map(), live, BOSS, new Map());
  for (const live of [null, new Set([`kadan-${BOSS}`]), new Set()]) {
    assert.deepEqual(to(UNREADABLE, live), to('ledger:unreadable', live));
  }
});
