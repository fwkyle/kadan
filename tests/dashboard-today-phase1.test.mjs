import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {DecisionStore} from '../src/decisions.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {createWallServer} from '../src/wall.mjs';
import {createDashboardTodayReader} from '../src/dashboard-today.mjs';
import {createMergeInfoBuilder} from '../src/today-details.mjs';
import {CYCLE_STALE_MS} from '../src/watch-cycle.mjs';
import {TEAM, AUD, EMAIL, HOST, makeKey, sign} from './helpers/access-jwt-fixture.mjs';

const tmp = name => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `kadan-today-p1-${name}-`)));
function makeHome() {
  const home = tmp('home');
  createDatabase(home);
  writeStorageMarker(home, 'sqlite');
  return home;
}

function addWork(home, repo, repoName, id, fields = {}) {
  const works = new WorkStore(home);
  const work = works.create({
    key: `${repoName}/${id}`,
    title: `업무 ${id}`,
    goal: '목표',
    scope: '범위',
    acceptance: '조건',
    owner: `${repoName}-감독`,
    repoPath: repo,
    ...fields,
  });
  return work.key;
}

function patchWork(home, key, action, fields, by = 'demo-감독') {
  const works = new WorkStore(home);
  return works.change(key, action, fields, {revision: works.get(key).revision, by, note: '시험'});
}

function addExecution(home, repo, repoName, workKey, id, phase, round, {
  role = `${repoName}-작업자`, done = null, outcome = null, sha = null,
} = {}) {
  const cards = new CardStore(home);
  const card = cards.create({repo: repoName, id, repoPath: repo, title: `실행 ${id}`, body: '# 실행\n\n## 목표\n시험', by: '사람'});
  cards.update(card.key, {
    status: 'assigned', scope: '범위', board: 'board', role,
    rallyId: `rally-${id}`, rallyTitle: '묶음', rallyRound: String(round), rallyStep: phase,
  }, {revision: card.revision, by: `${repoName}-감독`, note: '배정'});
  if (workKey) patchWork(home, workKey, 'link', {execution: card.key, phase, round}, `${repoName}-감독`);
  appendLedger({kind: 'send', role, by: `${repoName}-감독`, taskId: card.key, t: new Date().toISOString()}, home);
  if (outcome) {
    const current = cards.get(card.key);
    fs.writeFileSync(current.resultPath, '결과');
    cards.report(card.key, {revision: current.revision, outcome, ...(sha ? {sha} : {}), by: role});
  }
  if (done) {
    appendLedger({kind: 'done', role, by: role, taskId: card.key, result: done, t: new Date().toISOString()}, home);
  }
  return card.key;
}

async function startServer(home, options = {}) {
  const server = createWallServer(() => ({}), {home, ...options});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  const call = (reqPath, {method = 'GET', headers = {}} = {}) => new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: reqPath, method, headers}, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end();
  });
  return {call, close: () => server.close()};
}

test('today 1단계: scope=all은 여러 저장소와 업무 없는 채팅 결정을 함께 모으고 repos 요약·mergeInfo를 싣는다', async () => {
  const home = makeHome(), repoA = tmp('alpha'), repoB = tmp('beta');
  const workA = addWork(home, repoA, 'alpha', 'work-a');
  const workB = addWork(home, repoB, 'beta', 'work-b');
  const heldB = addWork(home, repoB, 'beta', 'work-held');
  patchWork(home, heldB, 'update', {status: 'hold', nextAction: 'PR 머지 대기'}, 'beta-감독');

  const sha = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
  addExecution(home, repoA, 'alpha', workA, 'exec-impl', 'implementation', 1, {done: 'ok', outcome: 'implemented'});
  const reviewA = addExecution(home, repoA, 'alpha', workA, 'exec-rev', 'review', 1,
    {role: 'alpha-검수자', done: 'ok', outcome: 'pass', sha});
  addExecution(home, repoB, 'beta', workB, 'exec-stuck', 'implementation', 1);

  const decisions = new DecisionStore(home, {notify: () => ({delivered: true})});
  const mergeDec = decisions.request(reviewA, {
    work: workA,
    question: `PR #12 머지할까요?\n- PR: https://github.com/example/alpha/pull/12\n- head: ${sha}\n- CI: 모두 통과`,
    options: ['합치기', '보류'],
    recommendation: '합치기',
    reason: '검수 pass 완료\n- 확인 경로 없음: 시험',
  }, 'alpha-슈퍼감독');
  const chatDec = decisions.request(null, {
    chat: true,
    question: '외부 공유 링크를 발행할까요?',
    options: ['승인', '보류'],
    recommendation: '승인',
    reason: '업무 없는 채팅 결정',
  }, 'alpha-슈퍼감독');

  appendLedger({kind: 'alert', id: 'al-1', alertKind: '멈춤', role: 'beta-작업자', recipient: 'beta-감독',
    by: 'watch', t: new Date().toISOString()}, home);

  const loadToday = createDashboardTodayReader(home, {
    listSessions: () => [{session: 'kadan-비서', alive: true, pid: 10}, {session: 'kadan-watch', alive: true, pid: 11}],
  });
  const server = await startServer(home, {loadToday});
  try {
    // 잘못된 쿼리
    assert.equal((await server.call('/api/dashboard/today?scope=other')).status, 400);
    assert.equal((await server.call(`/api/dashboard/today?scope=all&project=${encodeURIComponent(repoA)}`)).status, 400);

    const res = await server.call('/api/dashboard/today?scope=all');
    assert.equal(res.status, 200);
    const body = JSON.parse(res.text);
    assert.deepEqual(body.scope, {mode: 'all', projects: []});
    assert.equal(body.mine.decisions.count, 2);
    assert.equal(body.mine.merges.count, 1);

    const m = body.mine.decisions.items.find(item => item.id === mergeDec.id);
    assert.equal(m.repo, 'alpha');
    assert.equal(m.revision, 1);
    assert.deepEqual(m.options, ['합치기', '보류']);
    assert.equal(m.recommendation, '합치기');
    assert.equal(m.merge, true);
    assert.equal(m.mergeInfo.review, 'pass');
    assert.equal(m.mergeInfo.match, 'same');
    assert.deepEqual(m.mergeInfo.prs, [12]);
    assert.equal(m.mergeInfo.reviewSha, sha);
    assert.match(m.mergeInfo.ci, /CI: 모두 통과/);

    const c = body.mine.decisions.items.find(item => item.id === chatDec.id);
    assert.equal(c.chat, true);
    assert.equal(c.repo, null);
    assert.equal(c.workKey, null);

    // 막힘·경보·보류 목록
    assert.equal(body.attention.alerts.count, 1);
    assert.equal(body.attention.alerts.items[0].session, 'kadan-beta-작업자');
    assert.equal(body.attention.alerts.items[0].repo, 'beta');
    assert.equal(body.attention.stuck.count, 1);
    assert.equal(body.attention.stuck.items[0].executionKey, 'beta/exec-stuck');
    assert.equal(body.attention.stuck.items[0].session, 'kadan-beta-작업자');
    assert.equal(body.paused.count, 1);
    assert.equal(body.paused.items[0].key, heldB);
    assert.equal(body.paused.items[0].reason, 'PR 머지 대기');

    // repos 요약 정렬: 긴급도 높은 beta(alert 1 + stuck 1 = 2) 먼저, alpha(decision 1), 채팅(repo: null) 맨 뒤
    assert.deepEqual(body.repos.map(r => r.repo), ['beta', 'alpha', null]);
    assert.equal(body.repos[0].stuck, 1);
    assert.equal(body.repos[0].alerts, 1);
    assert.equal(body.repos[0].paused, 1);
    assert.equal(body.repos[1].merges, 1);
    assert.equal(body.repos[2].decisions, 1);

    // 304 ETag
    const again = await server.call('/api/dashboard/today?scope=all', {
      headers: {'if-none-match': res.headers.etag},
    });
    assert.equal(again.status, 304);
  } finally {
    server.close();
  }
});

test('today mergeInfo.match: 같은 커밋에 changes가 남았으면 changes, 짧은 head가 여러 커밋과 맞으면 ambiguous, head를 모르면 null', () => {
  const home = makeHome(), repo = tmp('match'), work = addWork(home, repo, 'alpha', 'work-match');
  const shaA = `a1b2c3d${'0'.repeat(33)}`, shaB = `a1b2c3d${'1'.repeat(33)}`, other = 'f'.repeat(40);
  const review = (id, role, outcome, sha) => addExecution(home, repo, 'alpha', work, id, 'review', 1,
    {role, done: 'ok', outcome, sha});
  review('rev-a', 'alpha-검수자', 'pass', shaA);
  review('rev-b', 'alpha-검수자-2', 'changes', shaA);
  const key = review('rev-c', 'alpha-검수자-3', 'pass', shaB);
  const decisions = new DecisionStore(home, {notify: () => ({delivered: true})});
  const ask = (pr, head) => decisions.request(key, {work,
    question: `PR #${pr} 머지할까요?\n- PR: https://github.com/example/alpha/pull/${pr}${head ? `\n- head: ${head}` : ''}`,
    options: ['합치기', '보류'], recommendation: '합치기', reason: '검수 결과\n- 확인 경로 없음: 시험'}, 'alpha-슈퍼감독').id;
  const asked = {changes: ask(1, shaA), ambiguous: ask(2, 'a1b2c3d'), same: ask(3, shaB), different: ask(4, other), none: ask(5, null)};
  const read = createDashboardTodayReader(home, {listSessions: () => []});
  const items = read(new URL('http://localhost/api/dashboard/today?scope=all')).mine.decisions.items;
  const info = id => items.find(item => item.id === id).mergeInfo;
  assert.deepEqual(Object.fromEntries(Object.entries(asked).map(([name, id]) => [name, info(id).match])),
    {changes: 'changes', ambiguous: 'ambiguous', same: 'same', different: 'different', none: null});
  assert.equal(info(asked.changes).review, 'pass', 'review 칸의 뜻은 그대로다(통과한 검수가 있음)');
});

// Why: PR head를 통과한 검수가 있는데 커밋 없는 changes가 막는 경우를 'head 모름'·'통과 검수의 커밋 누락'과 구분한다(TODO:KDN-TODO-1026).
test('today mergeInfo: SHA 없는 changes가 막으면 changes-no-sha와 전용 문구, 그 밖에는 matchLabel이 null', () => {
  const H = 'a'.repeat(40), LABEL = 'SHA 없는 changes가 막는 중';
  const rows = [
    ['pass(H) 뒤 changes(null)', [['pass', H], ['changes', null]], H, 'changes-no-sha', LABEL],
    ['pass(H)·pass(null) 뒤 changes(null)', [['pass', H], ['pass', null], ['changes', null]], H, 'changes-no-sha', LABEL],
    ['pass(null)·pass(H) 뒤 changes(null)', [['pass', null], ['pass', H], ['changes', null]], H, 'changes-no-sha', LABEL],
    ['같은 막힘이지만 결정 글에 head 없음', [['pass', H], ['changes', null]], null, null, null],
    ['pass(null) 단독', [['pass', null]], H, null, null],
    ['pass(null) 뒤 changes(null)', [['pass', null], ['changes', null]], H, null, null],
    ['pass(H) 단독', [['pass', H]], H, 'same', null],
    ['pass(H) 뒤 changes(H)', [['pass', H], ['changes', H]], H, 'changes', null],
  ];
  for (const [name, reviews, head, match, matchLabel] of rows) {
    const home = makeHome(), repo = tmp('nosha'), work = addWork(home, repo, 'alpha', 'work-nosha');
    const keys = reviews.map(([outcome, sha], i) => addExecution(home, repo, 'alpha', work, `rev-${i}`, 'review', 1,
      {role: `alpha-검수자-${i}`, done: 'ok', outcome, sha}));
    new DecisionStore(home, {notify: () => ({delivered: true})}).request(keys[0], {work,
      question: `PR #1 머지할까요?\n- PR: https://github.com/example/alpha/pull/1${head ? `\n- head: ${head}` : ''}`,
      options: ['합치기', '보류'], recommendation: '합치기', reason: '검수 결과\n- 확인 경로 없음: 시험'}, 'alpha-슈퍼감독');
    const [item] = createDashboardTodayReader(home, {listSessions: () => []})(
      new URL('http://localhost/api/dashboard/today?scope=all')).mine.decisions.items;
    assert.deepEqual([item.mergeInfo.match, item.mergeInfo.matchLabel], [match, matchLabel], name);
  }
});

test('today mergeInfo: 연결 업무를 모르면 match·matchLabel 모두 null로 늘 실린다', () => {
  const info = createMergeInfoBuilder(null, new Map())({question: `PR head: ${'a'.repeat(40)}`}, null);
  assert.deepEqual([info.review, info.match, info.matchLabel], ['unknown', null, null]);
});

test('today 1단계: system(autopilot·비서·감시기) 상태 판정과 감시 주기 ok→ok의 ETag·집계 불변', () => {
  const home = makeHome(), repo = tmp('sys');
  addWork(home, repo, 'demo', 'w1');
  // 판독기의 '지금'은 내일 한국 시각 정오에서 시작한다(적힌 기록보다 늘 뒤). 본문에 '오늘'의 시작 시각이 들어 있어, 실제 시각에서
  // 시작하면 23:54~자정에 돌 때 아래 5분 건너뛰기가 날짜를 넘겨 본문이 바뀐다(2026-12-23 23:57 CI 실패).
  const HOUR = 3_600_000, DAY = 24 * HOUR;
  let nowMs = (Math.floor((Date.now() + 9 * HOUR) / DAY) + 1) * DAY - 9 * HOUR + 12 * HOUR;
  let sessions = [{session: 'kadan-비서', alive: true, pid: 1}, {session: 'kadan-watch', alive: true, pid: 2}];
  const read = createDashboardTodayReader(home, {listSessions: () => sessions, now: () => nowMs});
  const url = new URL('http://localhost/api/dashboard/today?scope=all');

  // 시작 직후: watch-cycle 없음 + watch 세션 있음 → starting
  const s0 = read(url);
  assert.deepEqual(s0.system.secretary, {alive: true, session: 'kadan-비서'});
  assert.equal(s0.system.autopilot.on, false);
  assert.equal(s0.system.watch.state, 'starting');

  // autopilot 켜짐 + 첫 watch-cycle(ok)
  appendLedger({kind: 'autopilot', phase: 'on', level: 'autopilot', t: new Date(nowMs).toISOString()}, home);
  appendLedger({kind: 'watch-cycle', by: 'watch', pid: 2, ok: true, t: new Date(nowMs).toISOString()}, home);
  const beforeAgg = read.info().aggregates;
  const s1 = read(url);
  assert.equal(s1.system.autopilot.on, true);
  assert.equal(s1.system.autopilot.level, 'autopilot');
  assert.equal(s1.system.watch.state, 'ok');
  assert.equal(read.info().aggregates, beforeAgg, 'system 변경은 범위 집계를 다시 계산하지 않는다');

  // 5분 뒤 정상 watch-cycle 추가: ok → ok라 본문(collectedAt 제외)과 집계 모두 불변
  nowMs += 5 * 60_000;
  appendLedger({kind: 'watch-cycle', by: 'watch', pid: 2, ok: true, t: new Date(nowMs).toISOString()}, home);
  const s2 = read(url);
  const strip = v => { const {collectedAt, ...rest} = v; return rest; };
  assert.deepEqual(strip(s2), strip(s1));
  assert.equal(read.info().aggregates, beforeAgg);

  // CYCLE_STALE_MS 초과 → stale
  nowMs += CYCLE_STALE_MS + 1000;
  assert.equal(read(url).system.watch.state, 'stale');

  // 비서·감시기 세션 꺼짐 → secretary.alive=false, watch.state=absent
  sessions = [];
  const s3 = read(url);
  assert.equal(s3.system.secretary.alive, false);
  assert.equal(s3.system.watch.state, 'absent');
});

test('today-decision: 원문 단건 조회 200/304/404/400/403/405와 세션 조회 0회', async () => {
  const home = makeHome(), bodyFile = path.join(tmp('body'), 'question.md');
  fs.writeFileSync(bodyFile, '긴 결정 질문 원문입니다.\n둘째 줄.');
  const decisions = new DecisionStore(home, {notify: () => ({delivered: true})});
  const created = decisions.request(null, {
    chat: true,
    question: '원문 첨부 질문?',
    options: ['예', '아니오'],
    recommendation: '예',
    reason: '원문 확인 필요',
    bodyFile,
  }, 'demo-슈퍼감독');

  let sessionCalls = 0;
  const loadToday = createDashboardTodayReader(home, {
    listSessions: () => { sessionCalls++; return []; },
  });
  const key = makeKey();
  const remote = {host: HOST, team: TEAM, aud: AUD, email: EMAIL};
  const server = await startServer(home, {loadToday, remote, remoteOptions: {fetchKeys: async () => [key.jwk]}});
  try {
    const ok = await server.call(`/api/dashboard/today-decision?id=${encodeURIComponent(created.id)}`);
    assert.equal(ok.status, 200);
    assert.equal(sessionCalls, 0, '결정 원문 단건은 세션 목록을 부르지 않는다');
    const parsed = JSON.parse(ok.text);
    assert.equal(parsed.decision.id, created.id);
    assert.equal(parsed.decision.bodyText, '긴 결정 질문 원문입니다.\n둘째 줄.');
    assert.equal(parsed.decision.bodyError, null);
    assert.deepEqual(parsed.decision.options, ['예', '아니오']);

    const notMod = await server.call(`/api/dashboard/today-decision?id=${encodeURIComponent(created.id)}`, {
      headers: {'if-none-match': ok.headers.etag},
    });
    assert.equal(notMod.status, 304);
    assert.equal((await server.call('/api/dashboard/today-decision?id=missing-id')).status, 404);
    assert.equal((await server.call('/api/dashboard/today-decision')).status, 400);
    assert.equal((await server.call('/api/dashboard/today-decision?id=-bad')).status, 400);
    assert.equal((await server.call(`/api/dashboard/today-decision?id=${created.id}`, {method: 'POST'})).status, 405);
    assert.equal((await server.call(`/api/dashboard/today-decision?id=${created.id}`, {
      headers: {'sec-fetch-site': 'cross-site'},
    })).status, 403);
    const jwt = sign(key, {iss: `https://${TEAM}.cloudflareaccess.com`, aud: [AUD], email: EMAIL});
    assert.equal((await server.call(`/api/dashboard/today-decision?id=${created.id}`, {
      headers: {host: HOST, 'cf-access-jwt-assertion': jwt},
    })).status, 403);
  } finally {
    server.close();
  }
});
