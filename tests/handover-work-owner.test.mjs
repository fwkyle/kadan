// 감독을 인계한 뒤 업무 책임을 읽는 곳(발견 F29·F19·F03·F15·F12)이 모두 지금 책임 감독을 가리키는지 한 표로 본다.
// 확정 전(진행 중·중단)에는 선임, 확정 뒤에는 후임, 연쇄 인계면 마지막 후임이다. 저장된 owner는 어느 상태에서도 그대로다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {appendStream, createDatabase, storageSnapshot, writeStorageMarker} from '../src/storage.mjs';
import {workFactsFromHistory} from '../src/work-list-facts.mjs';
import {createSendSnapshot} from '../src/send-snapshot.mjs';
import {composeRoleInstructions} from '../src/role-instructions.mjs';
import {noticeRecipient, planStaleNotices} from '../src/watch-stale-notice.mjs';
import {operationsFlowDetail, operationsFlowIndex, operationsFlowSummaries,
  readOperationsFlowInputs} from '../src/operations-flow.mjs';
import {buildWorkStatus} from '../src/work-status-message.mjs';
import {workCommand} from '../src/work-command.mjs';
import {createWallSnapshotLoader} from '../src/commands/tree-wall.mjs';
import {readSnapshotData} from '../src/wall.mjs';
import {dashboardData} from '../src/dashboard-api.mjs';
import {createCenterHandler} from '../src/center-wall.mjs';
import {wallCache} from '../src/wall-snapshot-cache.mjs';
import {resetIncremental} from '../src/ledger-incremental.mjs';
import {resetSlimInputs} from '../src/dashboard-ledger-inputs.mjs';
import {floor} from '../src/floor.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {createWatchLedgerHandle, isWatchLedgerHandle} from '../src/watch-ledger-handle.mjs';
import {DatabaseSync} from 'node:sqlite';
import {createDashboardTodayReader} from '../src/dashboard-today.mjs';

const A = 'hw-감독', B = 'hw-감독-2', C = 'hw-감독-3', WORKER = 'hw-작업자', SUPER = 'hw-상위', WORK = 'demo/work';
const START = Date.parse('2026-12-24T00:00:00Z'), MIN = 60_000;

// 업무 하나·실행 하나·선임이 받은 경보 하나. 시계는 가짜이고 사건마다 1분씩 간다. done: 그 실행의 완료 확정 기록까지 남길지.
function stage(t, {done = true} = {}) {
  t.mock.timers.enable({apis: ['Date'], now: START});
  resetIncremental();resetSlimInputs();wallCache.clear();
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-work-owner-')));
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  const step = () => t.mock.timers.setTime(Date.now() + MIN);
  const put = entry => { step();appendLedger({t: new Date().toISOString(), ...entry}, home); };
  const works = new WorkStore(home), cards = new CardStore(home), graph = path.join(home, 'parents.json');
  const change = (action, fields, by = A) => {
    step();return works.change(WORK, action, fields, {revision: works.get(WORK).revision, by, note: '시험'});
  };
  put({kind: 'start', role: SUPER, session: `kadan-${SUPER}`, roleProfile: 'super', cmd: 'claude', panePid: 1});
  works.create({key: WORK, title: '인계 표', goal: '목표', scope: '범위', acceptance: '조건', owner: A, repoPath: home,
    board: 'demo'});
  const execution = change('execute', {title: '구현', body: '# 지시', phase: 'implementation', round: 1}).executions[0].key;
  step();
  cards.update(execution, {status: 'assigned', role: WORKER, scope: '범위', board: 'demo', rallyId: 'work',
    rallyTitle: '묶음',
    rallyRound: '1', rallyStep: 'implementation'}, {revision: 1, by: A, note: '배정'});
  const id = execution.split('/')[1];
  put({kind: 'send', role: WORKER, by: A, taskId: id, executionKey: execution, workKey: WORK});
  if (done) put({kind: 'done', role: WORKER, by: A, taskId: id, executionKey: execution, result: 'ok'});
  put({kind: 'alert', id: 'al-1', alertKind: '멈춤', by: 'watch', level: 'AMBER', role: WORKER, recipient: A});
  const handover = (from, to, ...phases) => {
    for (const phase of phases) put({kind: 'handover', phase, handoverId: `h-${from}-${to}`, from, to, taskIds: []});
  };
  // 관계표에는 지금 살아 있는 감독만 있다(실제 swap이 확정 때 선임 이름을 뺀다).
  const table = owner => {
    fs.writeFileSync(graph, JSON.stringify({[WORKER]: owner, [owner]: SUPER, [SUPER]: '@user'}));
    put({kind: 'hierarchy-loaded', path: graph, pid: 1});
  };
  const list = floor.list;
  floor.list = () => [];
  const savedHome = process.env.KADAN_HOME;
  process.env.KADAN_HOME = home;
  t.after(() => { floor.list = list;process.env.KADAN_HOME = savedHome; });
  return {home, works, cards, execution, id, put, step, change, handover, table};
}

const CASES = [
  ['인계 없음', () => {}, A],
  ['진행 중(prepared)', f => f.handover(A, B, 'prepared'), A],
  ['진행 중(accepted)', f => f.handover(A, B, 'prepared', 'accepted'), A],
  ['진행 중(routes-pending)', f => f.handover(A, B, 'prepared', 'accepted', 'routes-pending'), A],
  // 실제 되돌림(swap abort)은 어느 단계에서든 aborted 한 줄만 남긴다(src/handover.mjs abort).
  ['되돌림(aborted)', f => f.handover(A, B, 'prepared', 'accepted', 'aborted'), A],
  ['되돌린 뒤 다른 후임에게 확정', f => {
    f.handover(A, B, 'prepared', 'accepted', 'aborted');f.handover(A, C, 'transferred');
  }, C],
  ['확정(transferred)', f => f.handover(A, B, 'prepared', 'accepted', 'transferred'), B],
  ['확정 뒤 닫힘(complete)', f => f.handover(A, B, 'prepared', 'accepted', 'transferred', 'stopped', 'complete'), B],
  ['확정 뒤 후임이 업무를 고침', f => { f.handover(A, B, 'transferred', 'complete');f.change('update', {progress: '이어받음'},
    B); }, B],
  ['연쇄 A→B→C', f => { f.handover(A, B, 'transferred', 'complete');f.handover(B, C, 'transferred', 'complete'); }, C],
  ['연쇄 뒤 업무를 고침', f => {
    f.handover(A, B, 'transferred');f.change('update', {progress: '중간'}, B);f.handover(B, C,
      'transferred');f.change('update', {progress: '끝'}, C);
  }, C],
  ['다시 선임에게 A→B→A', f => { f.handover(A, B, 'transferred');f.handover(B, A, 'transferred'); }, A],
];

// 새 경로(상태표 사실 — 운영 대시보드)와 옛 경로(원장 배열)로 같은 홈을 수집한다.
function snapshots(home) {
  const loader = createWallSnapshotLoader(null, {summaryBodies: true}), plain = createWallSnapshotLoader(null,
    {summaryBodies: true});
  const slim = loader.build(readSnapshotData(loader, home)), full = plain.build(storageSnapshot(home,
    () => plain.read()));
  slim.home = full.home = home;
  assert.ok(slim.ledger && !slim.entries, '상태표 사실 경로');
  assert.ok(!full.ledger && Array.isArray(full.entries), '원장 배열 경로');
  return [['상태표', slim], ['원장 배열', full]];
}
const get = (snapshot, route) => JSON.parse(JSON.stringify(dashboardData(snapshot,
  new URL(`http://x/api/dashboard/${route}`))));

const READERS = {
  // F29: 업무 키로, 실행 키로만(이력 없는 업무 목록에서 찾는 길), 넘겨받은 전송 snapshot으로, 저장 우편 다시 읽기.
  F29: (f, owner) => {
    const compose = options => composeRoleInstructions({home: f.home, message: '원문', ...options});
    const contexts = {업무키: {mailContext: {workKey: WORK}, profile: 'worker'},
      실행키: {mailContext: {executionKey: f.execution}},
      발령: {taskId: f.id, mailContext: {executionKey: f.execution, workKey: WORK}, profile: 'worker'},
      snapshot: {mailContext: {executionKey: f.execution}, snapshot: createSendSnapshot(f.home)},
      '저장 우편': {mailContext: {workKey: WORK}, profile: 'worker', historical: true}};
    for (const [name, options] of Object.entries(contexts)) {
      const {instructions} = compose({role: WORKER, ...options});
      assert.match(instructions ?? '', new RegExp(`확인된 직속 회신 대상: ${owner} \\(근거: 연결 업무 owner\\)`), name);
      assert.match(instructions, new RegExp(`책임 owner: ${owner};`), name);
    }
    for (const role of [A, B, C]) {
      const {metadata} = compose({role});
      assert.equal(metadata.source === 'work-owner', role === owner,
        `${role} 프로필 근거 ${metadata.source ?? metadata.reason}`);
    }
  },
  // F19: 발령자가 있으면 발령 시각 뒤의 인계를, 없으면 업무 책임을 따라간다.
  F19: (f, owner) => {
    const entries = readLedger(f.home), works = f.works.list(),
      run = entries.find(e => e.kind === 'send' && e.executionKey === f.execution);
    const card = by => ({key: f.execution, role: WORKER, runs: [{role: WORKER, by, sentAt: run.t}]});
    assert.equal(noticeRecipient(card(A), works, entries), owner, '발령자');
    assert.equal(noticeRecipient(card('모름'), works, entries), owner, '업무 책임');
  },
  F03: (f, owner) => {
    f.table(owner);
    for (const [name, snapshot] of snapshots(f.home)) {
      const all = get(snapshot, 'status'), mine = get(snapshot, `status?super=${encodeURIComponent(SUPER)}`);
      assert.equal(all.alerts.count, 1, name);
      assert.equal(all.supervisors.items.find(s => s.super === SUPER).alerts, 1, `${name} 슈퍼감독 줄`);
      assert.equal(mine.alerts.count, 1, `${name} ?super=`);
      assert.equal(get(snapshot, 'status?repo=demo').alerts.count, 1, `${name} ?repo=`);
    }
  },
  F15: (f, owner) => {
    const followup = operationsFlowSummaries(f.home, [f.works.get(WORK)]).get(WORK).followup;
    assert.equal(followup.owner, owner, '후속 담당');
    const context = {home: f.home, by: '사람'};
    assert.equal(workCommand(['show', WORK], {}, context).followup.owner, owner, 'work show');
    assert.equal(workCommand(['list'], {}, context)[0].followup.owner, owner, 'work list');
    const row = operationsFlowIndex(f.home).works[0], detail = operationsFlowDetail(f.home, WORK);
    assert.deepEqual([row.owner, row.followup.owner], [owner, owner], '운영 흐름 목록');
    assert.deepEqual([detail.work.owner, detail.followup.owner], [owner, owner], '운영 흐름 상세');
    assert.match(buildWorkStatus(f.home, WORK).content, new RegExp(`^책임 감독: ${owner}$`, 'm'));
  },
  F12: (f, owner) => {
    f.table(owner);
    for (const [name, snapshot] of snapshots(f.home)) {
      const row = get(snapshot, 'workspace?collection=work').rows.find(r => r.key === `work:${WORK}`);
      const detail = get(snapshot, `detail?card=${encodeURIComponent(`work:${WORK}`)}`);
      assert.deepEqual([row.owner, row.turnLabel], [owner, owner], `${name} 목록`);
      assert.equal(new Map(detail.facts).get('책임 감독'), owner, `${name} 상세`);
    }
  },
};

for (const [finding, check] of Object.entries(READERS)) for (const [name, act, owner] of CASES) {
  test(`${finding} ${name} → ${owner}`, t => {
    const f = stage(t, {done: finding !== 'F29'}); // F29는 진행 중인 실행의 담당이 받는 지침을 본다
    act(f);
    check(f, owner);
    assert.equal(f.works.get(WORK).owner, A, '저장된 owner는 그대로다');
  });
}

test('F19 발령보다 앞선 인계는 따라가지 않고, 옛 시도 기록이 남은 실행은 소급해서 다시 보내지 않는다', t => {
  const f = stage(t, {done: false});
  f.handover(A, B, 'transferred');
  const entries = readLedger(f.home);
  const later = {key: f.execution, role: WORKER, runs: [{role: WORKER, by: A,
    sentAt: new Date(Date.now() + MIN).toISOString()}]};
  assert.equal(noticeRecipient(later, [], entries), A, '같은 이름을 다시 쓴 새 감독의 발령');
  const next = f.cards.create({repo: 'demo', id: 'next', repoPath: f.home, body: '# 다음'});
  f.cards.update(next.key, {status: 'assigned', role: WORKER, scope: '범위', board: 'demo', rallyId: 'other',
    rallyTitle: '묶음', rallyRound: '1',
    rallyStep: 'implementation'}, {revision: 1, by: B, note: '배정'});
  f.put({kind: 'done', role: WORKER, by: WORKER, taskId: f.id, executionKey: f.execution, result: 'failed'});
  f.put({kind: 'send', role: WORKER, by: B, taskId: 'next', executionKey: next.key});
  const plan = () => planStaleNotices({cards: f.cards.list(), entries: readLedger(f.home),
    works: f.works.list(), now: Date.now()});
  assert.deepEqual(plan().map(p => [p.recipient, p.keys]), [[B, [f.execution]]]);
  f.put({kind: 'alert', by: 'watch', alertKind: '오래된미확정', recipient: A, executionKeys: [f.execution],
    resolved: true, delivered: false, attempt: true});
  assert.deepEqual(plan(), []);
});

test('F03 이미 계산한 경보 목록이 있어도 뒤에 붙은 인계를 반영하고, 경보에 적힌 받는 이는 그대로 보인다', t => {
  const f = stage(t);
  const count = () => snapshots(f.home).map(([, s]) => get(s,
    `status?super=${encodeURIComponent(SUPER)}`).alerts.count);
  f.table(A);
  assert.deepEqual(count(), [1, 1]);
  f.handover(A, B, 'transferred');f.table(B);
  assert.deepEqual(count(), [1, 1]);
  assert.deepEqual(snapshots(f.home).map(([, s]) => get(s, 'status').alerts.items[0].recipient), [A, A]);
});

test('F03 사용자에게 간 경보와 받는 이 없는 경보는 인계와 상관없이 슈퍼감독 몫이 아니다', t => {
  const f = stage(t);
  f.put({kind: 'alert', id: 'al-user', alertKind: '멈춤', by: 'watch', role: WORKER, recipient: '@user'});
  f.put({kind: 'alert', id: 'al-none', alertKind: '멈춤', by: 'watch', role: WORKER});
  f.handover(A, B, 'transferred');f.table(B);
  for (const [name, snapshot] of snapshots(f.home)) {
    assert.equal(get(snapshot, 'status').alerts.count, 3, name);
    assert.equal(get(snapshot, 'status').supervisors.items.find(s => s.super === SUPER).alerts, 1, name);
  }
});

test('F15 자동 전달이 끝난 뒤 첫 처리 시각은 그때 책임이던 감독의 기록으로 잰다', t => {
  for (const [name, order] of Object.entries({'인계 전 선임이 처리': 'before', '인계 뒤 후임이 처리': 'after'})) {
    t.mock.timers.reset();
    const f = stage(t);
    f.step();
    appendStream(f.home, `automatic-review/${WORK}/events.jsonl`, {key: WORK, status: 'pass',
      current: {key: f.execution}, at: new Date().toISOString()});
    if (order === 'before') { f.change('update', {progress: '확인'}, A);f.handover(A, B, 'transferred'); }
    else { f.handover(A, B, 'transferred');f.change('update', {progress: '남의 기록'}, A);f.change('update',
      {progress: '확인'}, B); }
    const expected = order === 'before' ? MIN : 3 * MIN;
    assert.equal(operationsFlowSummaries(f.home, [f.works.get(WORK)]).get(WORK).timing.supervisorFollowupMs,
      expected, name);
    assert.equal(operationsFlowDetail(f.home, WORK).timing.supervisorFollowupMs, expected, `${name} 상세`);
  }
});

// 자동 전달이 끝나고 인계가 확정된 뒤 후임이 업무를 처리한 홈. 원장이 온전하면 후속 담당은 후임, 첫 처리는 2분이다.
function handled(t) {
  const f = stage(t);
  f.step();
  appendStream(f.home, `automatic-review/${WORK}/events.jsonl`, {key: WORK, status: 'pass',
    current: {key: f.execution}, at: new Date().toISOString()});
  f.handover(A, B, 'transferred');f.change('update', {progress: '확인'}, B);
  const owners = () => {
    const row = operationsFlowIndex(f.home).works[0], detail = operationsFlowDetail(f.home, WORK);
    return [row.owner, row.followup.owner, detail.work.owner, detail.followup.owner];
  };
  const followupMs = () => [operationsFlowSummaries(f.home, [f.works.get(WORK)]).get(WORK),
    operationsFlowDetail(f.home, WORK)].map(x => x.timing.supervisorFollowupMs);
  return {...f, owners, followupMs};
}

test('F15 과거 원장이 손상되면 목록·후속·상세가 함께 저장된 책임으로 닫힌다', t => {
  for (const bad of [{t: null, broken: '손상된 줄'}, {t: null}]) {
    t.mock.timers.reset();
    const f = handled(t);
    assert.deepEqual([f.owners(), f.followupMs()], [[B, B, B, B], [2 * MIN, 2 * MIN]], '손상 전');
    appendStream(f.home, 'ledger.jsonl', bad);
    assert.deepEqual([f.owners(), f.followupMs()], [[A, A, A, A], [null, null]], JSON.stringify(bad));
  }
});

test('F15 결정 기록만 못 읽은 화면 수집은 원장이 온전하므로 후속 담당이 그대로이고, 이력이 있으면 첫 처리 시각도 그대로다', t => {
  const f = handled(t), {history, ...rest} = f.works.get(WORK);
  // 대시보드 수집처럼 이력 대신 사실만 든 업무와 수집 때 읽은 재료를 넘긴다(tree-wall.mjs).
  const works = [{...rest, workFacts: workFactsFromHistory(history)}];
  for (const decisionError of [undefined, '결정 이력 손상']) {
    const inputs = readOperationsFlowInputs(f.home, works, {decisionError});
    const {followup, timing} = operationsFlowSummaries(f.home, works, {inputs}).get(WORK);
    // 첫 처리 시각은 이력을 든 업무에서만 잰다(KDN-TODO-1183).
    assert.deepEqual([followup.owner, timing.supervisorFollowupMs], [B, null], String(decisionError));
    const full = [{...rest, history}], read = readOperationsFlowInputs(f.home, full, {decisionError});
    const measured = operationsFlowSummaries(f.home, full, {inputs: read}).get(WORK);
    assert.deepEqual([measured.followup.owner, measured.timing.supervisorFollowupMs], [B, 2 * MIN],
      String(decisionError));
  }
});

// 대시보드 업무 저장 요청을 실제 처리기로 보내고 저장된 업무를 돌려준다.
function workFormPost(f) {
  const handler = createCenterHandler(f.home);
  return async fields => {
    const body = new URLSearchParams({key: `work:${WORK}`, revision: String(f.works.get(WORK).revision),
      note: '시험', token: handler.token, ...fields});
    const req = Readable.from([Buffer.from(body.toString())]);
    req.method = 'POST';req.headers = {accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded'};
    let status = null, text = '';
    await handler.handle(req, {writeHead(code) { status = code; }, end(part = '') { text += part; }},
      new URL('http://127.0.0.1/works/update'));
    assert.equal(status, 200, text);
    return f.works.get(WORK);
  };
}

test('대시보드 업무 폼: 인계된 업무의 진척만 저장하면 저장된 owner와 재지정 시각이 그대로이고, 다른 이름은 재지정이다', async t => {
  const f = stage(t);
  f.handover(A, B, 'transferred');f.step();
  const post = workFormPost(f);
  const [, snapshot] = snapshots(f.home)[0];
  const form = get(snapshot, `detail?card=${encodeURIComponent(`work:${WORK}`)}`).forms
    .find(x => x.action === '/works/update');
  assert.match(JSON.stringify(form), new RegExp(`"${B}"`), '폼의 기본값은 지금 책임 감독이다');
  for (const owner of [B, A, ` ${B} `, ` ${A} `]) {
    const saved = await post({owner, progress: `진척 ${owner.trim()}`});
    assert.deepEqual([saved.owner, saved.ownerAssignedAt ?? null, saved.progress],
      [A, null, `진척 ${owner.trim()}`], `"${owner}"`);
    assert.ok(saved.history.every(h => !h.ownerAssignedAt));
  }
  const moved = await post({owner: C, progress: '담당 바꿈'});
  assert.equal(moved.owner, C);assert.ok(moved.ownerAssignedAt);
});

// 폼은 차례도 매번 다시 보낸다. 화면에 보이는 차례(인계 반영)를 채우고, 그대로 돌아오면 차례를 새로 지정한 것이 아니다.
for (const [name, act, holder] of [
  ['인계 전', () => {}, A],
  ['미확정(accepted)', f => f.handover(A, B, 'prepared', 'accepted'), A],
  ['확정', f => f.handover(A, B, 'transferred'), B],
  ['연쇄 A→B→C', f => { f.handover(A, B, 'transferred');f.handover(B, C, 'transferred'); }, C],
  ['왕복 A→B→A', f => { f.handover(A, B, 'transferred');f.handover(B, A, 'transferred'); }, A],
]) test(`대시보드 업무 폼의 차례 ${name}: 연 그대로 저장하면 차례와 지정 시각이 그대로이고, 바꾸면 새로 적힌다`, async t => {
  const f = stage(t), post = workFormPost(f);
  f.change('update', {turnOwner: A});
  const before = f.works.get(WORK);
  act(f);
  for (const [path, snapshot] of snapshots(f.home)) {
    const detail = get(snapshot, `detail?card=${encodeURIComponent(`work:${WORK}`)}`);
    const row = get(snapshot, 'workspace?collection=work').rows.find(r => r.key === `work:${WORK}`);
    const fields = detail.forms.find(x => x.action === '/works/update').fields.filter(x => x.name !== 'note');
    const values = Object.fromEntries(fields.map(x => [x.name, x.value ?? '']));
    assert.deepEqual([values.turnOwner, row.turnLabel], [holder, holder], `${path}: 폼의 값과 화면의 차례`);
    f.step();
    const saved = await post(values);
    assert.deepEqual([saved.turnOwner, saved.turnAt, saved.turnBy],
      [before.turnOwner, before.turnAt, before.turnBy], path);
  }
  // 인계 전에 열어 둔 화면은 선임 이름을 보낸다. 앞뒤 공백은 저장할 때처럼 떼고 견준다.
  for (const turnOwner of [A, ` ${A} `, ` ${holder} `]) {
    f.step();
    const saved = await post({turnOwner, progress: `진척 "${turnOwner}"`});
    assert.deepEqual([saved.turnOwner, saved.turnAt, saved.progress], [A, before.turnAt, `진척 "${turnOwner}"`]);
  }
  f.step();
  const moved = await post({turnOwner: ` ${SUPER} `});
  assert.deepEqual([moved.turnOwner, moved.turnAt, moved.turnBy], [SUPER, moved.at, '사람']);
  f.step();
  const cleared = await post({turnOwner: ''});
  assert.deepEqual([cleared.turnOwner, cleared.turnAt], ['', cleared.at], '비우는 것도 바꾼 것이다');
  f.step();
  assert.equal((await post({turnOwner: ' ', progress: '차례 없음'})).turnAt, cleared.at, '빈 차례를 그대로 저장');
});

test('F19 운영 감시기의 원장 손잡이로도 후임에게 가고, 받는 이를 정하느라 원장을 다시 훑지 않는다', t => {
  const f = stage(t, {done: false});
  const next = f.cards.create({repo: 'demo', id: 'next', repoPath: f.home, body: '# 다음'});
  f.cards.update(next.key, {status: 'assigned', role: WORKER, scope: '범위', board: 'demo', rallyId: 'other',
    rallyTitle: '묶음', rallyRound: '1', rallyStep: 'implementation'}, {revision: 1, by: A, note: '배정'});
  f.put({kind: 'done', role: WORKER, by: WORKER, taskId: f.id, executionKey: f.execution, result: 'failed'});
  f.handover(A, B, 'transferred');
  f.put({kind: 'send', role: WORKER, by: B, taskId: 'next', executionKey: next.key});
  const cards = f.cards.list(), works = f.works.list();
  const real = createWatchMailReader(f.home, null, {readCards: () => cards}).readEntries();
  assert.ok(isWatchLedgerHandle(real), '운영 감시기와 같은 손잡이');
  let reads = 0;
  const counted = name => (...args) => { reads++;return real[name](...args); };
  const handle = createWatchLedgerHandle({...real, states: {get: name => real.fold(name)},
    query: {...real, scan: counted('scan'), kind: counted('kind')}});
  const card = {key: f.execution, role: WORKER, runs: [{role: WORKER, by: A, sentAt: new Date(START).toISOString()}]};
  assert.equal(noticeRecipient(card, works, handle), B);
  assert.equal(reads, 0, '접어 둔 확정 인계만 본다');
  const plan = planStaleNotices({cards, entries: real, works, now: Date.now()});
  assert.deepEqual(plan.map(p => [p.recipient, p.keys]), [[B, [f.execution]]]);
});

// ---- 오늘 패널(TODO-950) ----
// 운영과 같은 상태표 경로와 옛 원장 배열 경로. 판독기를 직접 불러 포트를 열지 않는다.
const todayReaders = home => [
  ['상태표', createDashboardTodayReader(home, {listSessions: () => []})],
  ['원장 배열', createDashboardTodayReader(home, {listSessions: () => [], readEntries: () => readLedger(home)})]];
const todayUrl = home => new URL(`http://x/api/dashboard/today?project=${encodeURIComponent(home)}`);
for (const [name, act, owner] of CASES) test(`오늘 패널 경보 ${name} → ${owner} 몫`, t => {
  const f = stage(t), readers = todayReaders(f.home);
  // 같은 판독기로 인계 앞뒤를 읽는다: 기억해 둔 집계가 인계를 놓치지 않아야 한다.
  const look = step => {
    for (const [route, read] of readers) {
      const {attention: {alerts}, repos} = read(todayUrl(f.home));
      assert.equal(alerts.count, 1, `${route} ${step}`);
      assert.deepEqual([alerts.items[0].recipient, alerts.items[0].workKey, alerts.items[0].repo], [A, WORK, 'demo'],
        `${route} ${step}: 받는 이는 받은 그대로, 업무·저장소는 지금 책임 감독의 것`);
      assert.equal(repos.find(r => r.repo === 'demo')?.alerts, 1, `${route} ${step} 저장소 요약`);
    }
  };
  look('인계 전');act(f);look('인계 뒤');
  f.table(owner);
  assert.equal(get(snapshots(f.home)[0][1], 'status?repo=demo').alerts.count, 1, '현황 화면과 같은 수');
});

test('오늘 패널: 인계 뒤에 온 같은 이름 앞 경보와 무관한 이름 앞 경보는 후임 몫이 아니고, 원장을 더 읽지 않는다', t => {
  const f = stage(t);
  f.handover(A, B, 'transferred');
  // 경보보다 앞선 인계는 따라가지 않는다(다시 쓴 이름). 경보 원문의 시각은 t다.
  f.put({kind: 'alert', id: 'al-reused', alertKind: '멈춤', by: 'watch', role: 'zz-작업자', recipient: A});
  f.put({kind: 'alert', id: 'al-other', alertKind: '멈춤', by: 'watch', role: 'zz-작업자', recipient: '다른-감독'});
  for (const [route, read] of todayReaders(f.home)) {
    assert.deepEqual(read(todayUrl(f.home)).attention.alerts.items.map(i => i.id), ['al-1'], route);
    const every = read(new URL('http://x/api/dashboard/today?scope=all')).attention.alerts.items;
    const other = every.find(i => i.id === 'al-other');
    assert.deepEqual([other.workKey, other.repo], [null, null], `${route}: 맥락 없는 경보의 빈 값은 null이다`);
    read(todayUrl(f.home));
    const before = read.info();
    read(todayUrl(f.home));
    assert.equal(read.info().ledger, before.ledger, `${route}: 바뀐 것이 없으면 원장을 다시 읽지 않는다`);
    assert.equal(before.ledger, 1, `${route}: 첫 조회의 원장 읽기는 한 번뿐이다`);
  }
});

// ---- 카드의 후속 담당·업무 차례(TODO-952), work show의 현재 책임(TODO-951) ----
const followups = f => {
  const show = workCommand(['show', WORK], {}, {home: f.home, by: '사람'});
  return {show, 'work show': show.followup,
    목록: operationsFlowSummaries(f.home, [f.works.get(WORK)]).get(WORK).followup,
    상세: operationsFlowDetail(f.home, WORK).followup};
};
// 실행은 보류(후속 담당 = resolutionOwner), 업무는 차례와 다음 행동을 적은 상태.
function handed(t, {resolutionOwner = A, turnOwner = A, status = 'open'} = {}) {
  const f = stage(t, {done: false});
  const card = (patch, by = A) => {
    f.step();f.cards.update(f.execution, patch, {revision: f.cards.get(f.execution).revision, by, note: '시험'});
  };
  card({status: 'hold', resolutionOwner, nextAction: '재개 판단'});
  f.change('update', {turnOwner, nextAction: '정리', ...(status === 'hold' ? {status} : {})});
  const expect = ([execution, work], why = '') => {
    const {show, ...views} = followups(f);
    for (const [view, followup] of Object.entries(views)) {
      assert.deepEqual([followup.executions[0].owner, followup.owner], [execution, work], `${view} ${why}`);
    }
    return show;
  };
  return {...f, card, expect};
}
for (const [name, act, owner] of CASES) for (const status of ['open', 'hold']) {
  test(`후속 담당·차례에 적힌 선임 이름(${status}) ${name} → ${owner}`, t => {
    const f = handed(t, {status});
    f.expect([A, A], '인계 전');
    act(f);
    f.expect([owner, owner], '인계 뒤');
    f.card({title: '제목만 고침'}, owner);
    f.expect([owner, owner], '카드의 다른 칸을 고친 뒤');
    assert.deepEqual([f.cards.get(f.execution).resolutionOwner, f.works.get(WORK).turnOwner], [A, A], '저장 원문');
  });
}

test('후속 담당을 읽을 때 카드 이력은 확정된 인계 뒤에 고친 카드만 한 번 읽는다', t => {
  const f = handed(t), {prepare} = DatabaseSync.prototype;
  let reads = 0;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...rest) {
    const statement = prepare.call(this, sql, ...rest);
    if (!/^SELECT payload AS payload FROM events WHERE stream=\? ORDER BY seq$/.test(sql)) return statement;
    const {iterate} = statement;
    statement.iterate = (...args) => { if (args.includes(`cards/${f.execution}/events.jsonl`)) reads++;return iterate.apply(statement, args); };
    return statement;
  });
  const count = () => { reads = 0;operationsFlowSummaries(f.home, [f.works.get(WORK)]);return reads; };
  const base = count(); // 요약이 원래 하던 읽기
  f.handover(A, B, 'prepared', 'accepted');f.card({title: '확정 전 고침'});
  assert.equal(count() - base, 0, '확정 전');
  f.handover(A, B, 'transferred');
  assert.equal(count() - base, 0, '확정 뒤, 카드를 고치지 않음');
  f.card({title: '확정 뒤 고침'}, B);
  assert.equal(count() - base, 1, '확정 뒤 고친 카드');
});

test('목록을 읽은 뒤에 붙은 카드 갱신은 앞서 읽은 카드의 후속 담당을 뒤집지 않는다(a31cf522-2)', t => {
  const f = handed(t);
  f.handover(A, B, 'transferred');
  f.card({title: '제목만 고침'}, B);
  const work = f.works.get(WORK), inputs = storageSnapshot(f.home, () => readOperationsFlowInputs(f.home, [work]));
  const owner = (...given) => operationsFlowSummaries(f.home, [work], ...given).get(WORK).followup.executions[0].owner;
  assert.equal(owner({inputs}), B);
  f.card({resolutionOwner: '다른-감독'}, B);
  assert.equal(owner({inputs}), B, '앞서 읽은 카드는 그 시점의 이력으로만 판정한다');
  assert.equal(owner(), '다른-감독', '새로 읽으면 새 담당이다');
});

test('인계와 무관한 이름과 인계 뒤에 다시 적은 이름은 바꾸지 않는다', t => {
  for (const who of ['@user', WORKER, '다른-감독']) {
    t.mock.timers.reset();
    const f = handed(t, {resolutionOwner: who, turnOwner: who});
    f.handover(A, B, 'transferred');
    f.expect([who, who], who);
  }
  t.mock.timers.reset();
  const f = handed(t);
  f.handover(A, B, 'transferred');
  f.card({resolutionOwner: '다른-감독'}, B);f.card({resolutionOwner: A}, B);
  f.change('update', {turnOwner: A}, B);
  f.expect([A, A], '인계 뒤 선임 이름으로 다시 지정');
  f.card({title: '제목만 고침'}, B);
  f.expect([A, A], '다시 지정한 뒤 다른 칸을 고침');
});

for (const [name, act, owner] of CASES) test(`work show·list effectiveOwner ${name} → ${owner}, owner 원문은 그대로`, t => {
  const f = stage(t);
  act(f);
  const show = workCommand(['show', WORK], {}, {home: f.home, by: '사람'});
  assert.deepEqual([show.owner, show.effectiveOwner], [A, owner]);
  const [row] = workCommand(['list'], {}, {home: f.home, by: '사람'});
  assert.deepEqual([row.owner, row.effectiveOwner], [A, owner], 'work list');
});
