// Why: 오늘 패널의 업무 라운드 창구(GET /api/dashboard/today-work)를 기대값 표로 고정한다(약속: docs/today-panel-api.md 2절).
// 표의 줄 이름을 시험 이름에 적는다: 짝-1~6(실행 줄의 result·endedAt·durationMs), 감독 기록 맞춤, showNotes,
// 문서 예시 전체 응답, 목록 창구와 같은 값. 자료는 격리 홈의 진짜 카드·업무 저장소와 원장에 가짜 시계로 저장한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, readStream, writeStorageMarker} from '../src/storage.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {CardStore} from '../src/card-store.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {readLedgerIncremental} from '../src/ledger-incremental.mjs';
import {createDashboardStoreReader} from '../src/dashboard-store-reader.mjs';
import {createWallServer} from '../src/wall.mjs';
import {createDashboardReaders} from '../src/commands/tree-wall.mjs';
import {createDashboardTodayReader, durationOf, matchNote, notesOf} from '../src/dashboard-today.mjs';
import {executionEndedAt} from '../src/today-stage.mjs';
import {TEAM, AUD, EMAIL, HOST, makeKey, sign} from './helpers/access-jwt-fixture.mjs';

const SUP = 'app-감독', WORKER = 'app-작업자', WORKER2 = 'app-작업자-2', REVIEWER = 'app-검수자', REVIEWER2 = 'app-검수자-2';
const day = (clock, date = '2026-12-01') => `${date}T${clock}:00.000Z`;
const tmp = name => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `kadan-work-${name}-`)));
const urlOf = (name, key, value) => {
  const url = new URL(`http://localhost/api/dashboard/${name}`);
  url.searchParams.append(key, value);
  return url;
};
const bodyOf = value => { const {collectedAt, ...rest} = JSON.parse(JSON.stringify(value));return rest; };

// 격리 홈 하나. clock을 주면 그 시각으로 저장하고(가짜 시계), 안 주면 지금 시각이다.
function rig(t = null) {
  if (t) t.mock.timers.enable({apis: ['Date'], now: Date.parse(day('00:00'))});
  const home = tmp('home'), repo = tmp('repo');
  createDatabase(home);writeStorageMarker(home, 'sqlite');
  const works = new WorkStore(home), cards = new CardStore(home);
  const at = stamp => { if (t && stamp) t.mock.timers.setTime(Date.parse(stamp)); };
  const stampOf = stamp => stamp ?? new Date().toISOString();
  const changeCard = (key, patch, by = SUP) => cards.update(key, patch,
    {revision: cards.get(key).revision, by, note: '시험', ...(patch.activity ? {noteKind: 'progress'} : {})});
  const changeWork = (key, action, fields) => works.change(key, action, fields,
    {revision: works.get(key).revision, by: SUP, note: '시험'});
  const api = {
    home, repo, works, cards,
    work(stamp, id, title = `업무 ${id}`) {
      at(stamp);
      return works.create({key: `app/${id}`, title, goal: '목표', scope: '범위', acceptance: '조건', owner: SUP,
        repoPath: repo}).key;
    },
    // 실행 카드를 만들어 역할에 배정한다. 업무에 연결하는 것은 link가 따로 한다.
    card(stamp, id, phase, round, role) {
      at(stamp);
      const card = cards.create({repo: 'app', id, repoPath: repo, title: id, body: '# 실행\n\n## 목표\n시험', by: '사람'});
      if (role) {
        changeCard(card.key, {status: 'assigned', scope: '범위', board: 'board', role, rallyId: `rally-${id}`,
          rallyTitle: '묶음', rallyRound: String(round), rallyStep: phase});
      }
      return card.key;
    },
    link(stamp, work, key, phase, round) { at(stamp);changeWork(work, 'link', {execution: key, phase, round}); },
    // 만들고 배정하고 연결하기까지 같은 시각에 한다.
    execution(stamp, work, id, phase, round, role) {
      const key = api.card(stamp, id, phase, round, role);
      api.link(stamp, work, key, phase, round);
      return key;
    },
    send: (stamp, key, role) => appendLedger({kind: 'send', role, by: SUP, taskId: key, t: stampOf(stamp)}, home),
    done: (stamp, key, role, result = 'ok') =>
      appendLedger({kind: 'done', role, by: role, taskId: key, result, t: stampOf(stamp)}, home),
    report(stamp, key, role, outcome) {
      at(stamp);
      const card = cards.get(key);
      fs.writeFileSync(card.resultPath, '결과');
      cards.report(key, {revision: card.revision, outcome, by: role});
    },
    // 발령 → 판정 등록 → 완료 표시를 한 번에.
    finish(key, role, sentAt, reportedAt, doneAt, outcome) {
      api.send(sentAt, key, role);
      api.report(reportedAt, key, role, outcome);
      api.done(doneAt, key, role);
    },
    status(stamp, key, status, extra = {}) { at(stamp);changeCard(key, {status, ...extra}); },
    activity(stamp, key, role) { at(stamp);changeCard(key, {activity: 'running'}, role); },
    progress(stamp, work, text, extra = {}) { at(stamp);changeWork(work, 'update', {progress: text, ...extra}); },
    update(stamp, work, fields) { at(stamp);changeWork(work, 'update', fields); },
    close(stamp, work, action) { at(stamp);changeWork(work, action, {result: '끝냄'}); },
    reader(options = {}) {
      return createDashboardTodayReader(home, {listSessions: () => [], ...options});
    },
    observe(stamp, key, options) { at(stamp);return api.reader(options).work(urlOf('today-work', 'work', key)); },
  };
  return api;
}
const stepOf = (body, key) => body.rounds.flatMap(round => round.steps).find(step => step.executionKey === key);
const pick = (step, ...names) => names.map(name => step[name]);

test('today-work 짝-1~6 실행 줄의 result·endedAt·durationMs (메모 §2 짝 표), 끝난 뒤 연결한 실행', t => {
  const r = rig(t), work = r.work(day('00:30'), 'work-pairs');
  const made = id => r.execution(day('01:00'), work, id, 'implementation', 1, WORKER);
  const both = key => { r.send(day('01:05'), key, WORKER);r.send(day('01:05'), key, WORKER2); };
  const all = made('exec-aaaa0001'), mixed = made('exec-aaaa0002'), oneFailed = made('exec-aaaa0003');
  const oneOk = made('exec-aaaa0004'), closed = made('exec-aaaa0005'), cancelled = made('exec-aaaa0006');
  const superseded = made('exec-aaaa0007');
  both(all);r.done(day('01:30'), all, WORKER);r.done(day('01:40'), all, WORKER2);
  both(mixed);r.done(day('01:30'), mixed, WORKER);r.done(day('01:40'), mixed, WORKER2, 'failed');
  both(oneFailed);r.done(day('01:30'), oneFailed, WORKER, 'failed');
  both(oneOk);r.done(day('01:30'), oneOk, WORKER);
  r.send(day('01:05'), closed, WORKER);r.status(day('02:00'), closed, 'done');
  r.send(day('01:05'), cancelled, WORKER);r.done(day('01:30'), cancelled, WORKER);
  r.status(day('02:00'), cancelled, 'cancelled');
  r.send(day('01:05'), superseded, WORKER);
  r.status(day('02:00'), superseded, 'superseded', {replacedByText: '다른 실행이 이어받음'});
  // 끝난 뒤에 업무에 연결한 실행: 01:30에 끝났고 02:00에 연결했다.
  const late = r.card(day('01:00'), 'exec-aaaa0008', 'implementation', 1, WORKER);
  r.send(day('01:05'), late, WORKER);r.done(day('01:30'), late, WORKER);
  r.link(day('02:00'), work, late, 'implementation', 1);
  const body = r.observe(day('03:00'), work);
  const row = key => pick(stepOf(body, key), 'state', 'result', 'endedAt', 'durationMs');
  assert.deepEqual(row(all), ['done', 'ok', day('01:40'), 2_400_000], '짝-1 모든 담당 ok');
  assert.deepEqual(row(mixed), ['failed', 'failed', day('01:40'), 2_400_000], '짝-2 모두 냈고 하나 failed');
  assert.deepEqual(row(oneFailed), ['failed', 'failed', null, null], '짝-3 하나만 failed, 다른 담당 아직');
  assert.deepEqual(row(oneOk), ['orphaned', null, null, null], '짝-4 하나만 ok, 다른 담당 아직');
  assert.deepEqual(row(closed), ['done', null, null, null], '짝-5 상태만 완료로 닫음');
  assert.deepEqual(row(cancelled), ['cancelled', 'ok', day('02:00'), 3_600_000], '짝-6a 취소(완료 표시 뒤)');
  assert.deepEqual(row(superseded), ['superseded', null, day('02:00'), 3_600_000], '짝-6b 대체(완료 표시 없음)');
  assert.deepEqual(row(late), ['done', 'ok', day('01:30'), null], '끝난 뒤 연결: endedAt은 있고 durationMs는 null');
  assert.equal(stepOf(body, late).registeredAt, day('02:00'));
  // registeredAt 못 찾음·음수 길이.
  assert.equal(durationOf(null, day('01:30')), null);
  assert.equal(durationOf(day('01:00'), null), null);
  assert.equal(durationOf(day('02:00'), day('01:30')), null);
  assert.equal(durationOf(day('01:00'), day('01:00')), 0);
  // 세션 목록을 못 읽으면 짝-4의 상태는 unconfirmed다(값은 그대로).
  const unknown = r.observe(day('03:00'), work, {listSessions: () => { throw new Error('tmux 조회 실패'); }});
  assert.deepEqual(pick(stepOf(unknown, oneOk), 'state', 'result', 'endedAt'), ['unconfirmed', null, null]);
  assert.equal(body.work.executionCount, 8);
  assert.equal(body.rounds.flatMap(round => round.steps).length, 8, 'executionCount는 steps를 모두 더한 수');
});

const NOTE_EXECUTIONS = [
  ['exec-2222bbbb-0000-4000-8000-000000000002', 1], ['exec-3333aaaa-0000-4000-8000-000000000001', 2],
  ['exec-3333aaaa-0000-4000-8000-000000000002', 2], ['exec-4444dddd-0000-4000-8000-000000000004', 3]];
const NOTE_ROWS = [
  ['전체 주소·같은 저장소', '검수 app/exec-2222bbbb-0000-4000-8000-000000000002 changes',
    'matched', 'app/exec-2222bbbb-0000-4000-8000-000000000002', 1],
  ['전체 주소·다른 저장소', 'other/exec-2222bbbb-0000-4000-8000-000000000002 참고', 'none', null, null],
  ['짧은 토막 하나', '검수 exec-2222bbbb changes(중요 1)', 'matched', 'app/exec-2222bbbb-0000-4000-8000-000000000002', 1],
  ['모호한 토막 건너뛰기', 'exec-3333aaaa 두 장과 exec-4444dddd 재검수',
    'matched', 'app/exec-4444dddd-0000-4000-8000-000000000004', 3],
  ['모호한 토막뿐', 'exec-3333aaaa 두 장 판정', 'none', null, null],
  ['토막 없음', '검수보조 두 곳 지적 판정: 3건 받아들임', 'none', null, null],
  ['8자 미만 토막', 'exec-2222 참고', 'none', null, null],
];

test('today-work 감독 기록 맞춤(메모 §3): 전체 주소·짧은 토막·모호한 토막 건너뛰기·토막 없음, 감독 기록이 되는 줄', t => {
  const r = rig(t), work = r.work(day('00:30'), 'work-notes');
  for (const [id, round] of NOTE_EXECUTIONS) r.execution(day('01:00'), work, id, 'review', round, REVIEWER);
  NOTE_ROWS.forEach(([, text], i) => r.progress(day(`02:${String(i).padStart(2, '0')}`), work, text));
  // 감독 기록이 되지 않는 줄: 글이 그대로인 수정, 글을 지운 줄, 실행을 연결하기만 한 줄.
  r.update(day('02:30'), work, {nextAction: '다음 행동만 바꿈'});
  r.progress(day('02:31'), work, '');
  r.execution(day('02:32'), work, 'exec-5555eeee-0000-4000-8000-000000000005', 'fix', 4, WORKER);
  // 지웠다가 같은 글을 다시 적으면 새 기록이다.
  r.progress(day('02:33'), work, '토막 없는 마지막 기록');
  const body = r.observe(day('03:00'), work);
  assert.deepEqual(body.notes.map(note => [note.text, note.link, note.executionKey, note.round]),
    [...NOTE_ROWS.map(([, ...rest]) => rest), ['토막 없는 마지막 기록', 'none', null, null]]);
  assert.equal(body.notesTotal, NOTE_ROWS.length + 1);
  assert.deepEqual(body.notes.map(note => [note.at, note.by]).slice(0, 2), [[day('02:00'), SUP], [day('02:01'), SUP]]);
  assert.deepEqual(Object.keys(body.notes[0]), ['at', 'by', 'text', 'link', 'executionKey', 'round']);
  // 계산 함수에 직접: 줄 이름마다.
  const executions = NOTE_EXECUTIONS.map(([id, round]) => ({key: `app/${id}`, round}));
  for (const [name, text, link, executionKey, round] of NOTE_ROWS) {
    assert.deepEqual(matchNote(text, executions), {link, executionKey, round}, name);
  }
  // 전체 주소가 후보 없음으로 끝나면 저장소를 떼고 다시 맞추지 않지만, 뒤의 다른 토막은 본다.
  assert.equal(matchNote('other/exec-2222bbbb-0000 말고 exec-4444dddd', executions).executionKey,
    'app/exec-4444dddd-0000-4000-8000-000000000004');
  // 글은 자르지 않는다.
  const long = `${'가'.repeat(500)} exec-2222bbbb`;
  assert.equal(notesOf([{at: day('01:00'), by: SUP, progress: long}], executions)[0].text, long);
});

test('today-work 감독 기록은 최근 100개까지 싣고 notesTotal은 전체 수다. at이 같으면 이력 순서다', t => {
  const r = rig(t), work = r.work(day('00:30'), 'work-many');
  for (let i = 0; i < 103; i++) r.progress(day('02:00'), work, `기록 ${i}`);
  const body = r.observe(day('03:00'), work);
  assert.equal(body.notesTotal, 103);
  assert.equal(body.notes.length, 100);
  assert.deepEqual([body.notes[0].text, body.notes.at(-1).text], ['기록 3', '기록 102']);
  assert.deepEqual([body.rounds, body.work.round, body.work.stage, body.showNotes, body.work.executionCount],
    [[], null, null, false, 0], '실행이 없는 업무');
});

test('today-work showNotes: 3라운드 업무는 false, 4라운드 업무는 true, 4라운드가 초안뿐이면 round 3·false', t => {
  const r = rig(t);
  const three = r.work(day('00:30'), 'work-three'), four = r.work(day('00:30'), 'work-four');
  const draft = r.work(day('00:30'), 'work-draft');
  for (const [work, tag] of [[three, 'a'], [four, 'b'], [draft, 'c']]) {
    const impl = r.execution(day('01:00'), work, `exec-${tag}0000001`, 'implementation', 3, WORKER);
    r.finish(impl, WORKER, day('01:05'), day('01:20'), day('01:30'), 'implemented');
  }
  const fix = r.execution(day('02:00'), four, 'exec-b0000002', 'fix', 4, WORKER);
  r.send(day('02:05'), fix, WORKER);
  r.execution(day('02:00'), draft, 'exec-c0000002', 'fix', 4, null);
  for (const work of [three, four, draft]) r.progress(day('02:10'), work, '왜 기록');
  const seen = work => {
    const body = r.observe(day('03:00'), work);
    return [body.work.round, body.work.stage?.label, body.showNotes, body.rounds.map(round => round.number),
      body.notesTotal];
  };
  assert.deepEqual(seen(three), [3, '검수 대기', false, [3], 1], '3라운드 업무(기록이 있어도 showNotes는 false)');
  assert.deepEqual(seen(four), [4, '수정 진행 중', true, [3, 4], 1], '4라운드 업무');
  assert.deepEqual(seen(draft), [3, '검수 대기', false, [3, 4], 1], '4라운드가 초안뿐: rounds에는 보이고 round는 3');
  assert.equal(stepOf(r.observe(day('03:00'), draft), 'app/exec-c0000002').state, 'draft');
  assert.equal(stepOf(r.observe(day('03:00'), draft), 'app/exec-c0000002').role, null);
});

// 문서 2절 예시와 같은 자료. 반환: 업무 키와 세션 목록(진행 중인 수정의 담당 세션이 살아 있다).
function docExample(r) {
  const D2 = '2026-12-02';
  const work = r.work(day('00:08'), 'work-login', '로그인 개편');
  const run = (linkedAt, id, phase, round, role) => r.execution(linkedAt, work, id, phase, round, role);
  const e1 = run(day('00:08'), 'exec-1111aaaa-0000-4000-8000-000000000001', 'implementation', 1, WORKER);
  r.finish(e1, WORKER, day('00:09'), day('02:25'), day('02:26'), 'implemented');
  const e2 = run(day('02:27'), 'exec-2222bbbb-0000-4000-8000-000000000002', 'review', 1, REVIEWER);
  r.finish(e2, REVIEWER, day('02:28'), day('02:32'), day('02:33'), 'changes');
  r.progress(day('02:35'), work, '검수 exec-2222bbbb changes(중요 1)');
  const e3 = run(day('02:40'), 'exec-3333cccc-0000-4000-8000-000000000003', 'fix', 2, WORKER);
  r.finish(e3, WORKER, day('02:41'), day('03:09'), day('03:10'), 'implemented');
  const e4 = run(day('03:11'), 'exec-4444dddd-0000-4000-8000-000000000004', 'review', 2, REVIEWER);
  r.finish(e4, REVIEWER, day('03:12'), day('03:15'), day('03:16'), 'changes');
  r.progress(day('03:18'), work, '재검수 exec-4444dddd changes(사소 2)');
  const e5 = run(day('03:30'), 'exec-5555eeee-0000-4000-8000-000000000005', 'fix', 3, WORKER);
  r.finish(e5, WORKER, day('03:31'), day('03:59'), day('04:00'), 'implemented');
  // 검수 두 장을 같은 시각에 연결한다(실행 키 순서와 반대로 만들어 정렬을 시험한다).
  const e7 = run(day('04:01'), 'exec-7777aaaa-0000-4000-8000-000000000007', 'review', 3, REVIEWER2);
  const e6 = run(day('04:01'), 'exec-6666ffff-0000-4000-8000-000000000006', 'review', 3, REVIEWER);
  r.finish(e6, REVIEWER, day('04:02'), day('04:06'), day('04:07'), 'ok');
  r.finish(e7, REVIEWER2, day('04:02'), day('04:11'), day('04:12'), 'ok');
  r.progress(day('04:15'), work, '검수보조 두 곳 지적 판정: 3건 받아들임');
  const e8 = run(day('04:10', D2), 'exec-88881111-0000-4000-8000-000000000008', 'fix', 4, WORKER);
  appendLedger({kind: 'start', role: WORKER, session: `kadan-${WORKER}`, panePid: 4242, t: day('00:01')}, r.home);
  r.send(day('04:10', D2), e8, WORKER);
  r.activity(day('04:10', D2), e8, WORKER);
  r.progress(day('04:11', D2), work, '수정 exec-88881111 발령, 범위는 판정표 3건', {nextAction: '수정 완료 통지 뒤 재검수 연결'});
  return {work, listSessions: () => [{session: `kadan-${WORKER}`, pid: 4242, alive: true}], now: day('04:17', D2)};
}
// 문서 예시의 열린 결정 한 건(목록 예시의 d-0001). 이 업무에 걸려 있어 waiting은 user-answer다.
const docDecisions = () => [{id: 'd-0001', work: 'app/work-login', card: null, status: 'open', to: '@user',
  question: '로그인 문구 A/B', requestedBy: SUP, at: day('03:50', '2026-12-02')}];
// 문서 2절의 예시 JSON 블록(업무 라운드 창구 절 아래 첫 json 블록).
function docJson() {
  const text = fs.readFileSync(new URL('../docs/today-panel-api.md', import.meta.url), 'utf8');
  const section = text.slice(text.indexOf('## 2. 업무 라운드 창구'));
  const start = section.indexOf('```json') + 7;
  return JSON.parse(section.slice(start, section.indexOf('```', start)));
}

test('today-work 문서 2절 예시: 같은 자료의 전체 응답이 문서의 예시 JSON과 통째로 같다', t => {
  const r = rig(t), {work, listSessions, now} = docExample(r);
  const body = r.observe(now, work, {listSessions, readDecisions: docDecisions});
  assert.deepEqual(JSON.parse(JSON.stringify(body)), docJson());
  assert.deepEqual(Object.keys(body), ['collectedAt', 'work', 'showNotes', 'rounds', 'notes', 'notesTotal']);
  assert.deepEqual(Object.keys(body.work),
    ['key', 'title', 'state', 'owner', 'openedAt', 'closedAt', 'round', 'stage', 'executionCount', 'roles',
     'waiting']);
  assert.deepEqual(Object.keys(body.rounds[0].steps[0]), ['executionKey', 'phase', 'phaseLabel', 'role', 'state',
    'result', 'outcome', 'registeredAt', 'endedAt', 'durationMs']);
});

test('today-work 목록 창구와 같은 값: 같은 업무의 key·title·state·owner·openedAt·round·stage·roles (메모 §6-10)', t => {
  const r = rig(t), {work, listSessions, now} = docExample(r);
  t.mock.timers.setTime(Date.parse(now));
  const read = r.reader({listSessions, readDecisions: docDecisions});
  const item = read(urlOf('today', 'project', r.repo)).open.items.find(entry => entry.key === work);
  const detail = read.work(urlOf('today-work', 'work', work));
  const common = ['key', 'title', 'state', 'owner', 'openedAt', 'round', 'stage', 'roles', 'waiting'];
  assert.deepEqual(pick(detail.work, ...common), pick(item, ...common));
  assert.deepEqual(pick(item, 'round', 'state', 'owner'), [4, 'running', SUP]);
  assert.deepEqual(item.waiting, {kind: 'user-answer', label: '로그인 문구 A/B', since: day('03:50', '2026-12-02')});
  // 목록의 note는 감독 기록의 마지막 줄과 같은 기록이다.
  assert.deepEqual([item.note.text, item.note.at, item.note.by], pick(detail.notes.at(-1), 'text', 'at', 'by'));
});

test('today-work 끝난·멈춘·취소한 업무도 조회한다: state·closedAt, 마지막 모습의 round·stage', t => {
  const r = rig(t);
  const made = id => {
    const work = r.work(day('00:30'), id);
    const impl = r.execution(day('01:00'), work, `exec-${id.slice(-4)}0001`, 'implementation', 1, WORKER);
    r.finish(impl, WORKER, day('01:05'), day('01:20'), day('01:30'), 'implemented');
    return work;
  };
  const done = made('work-aaaa'), cancelled = made('work-bbbb'), held = made('work-cccc'), open = made('work-dddd');
  r.close(day('02:00'), done, 'complete');r.close(day('02:10'), cancelled, 'cancel');
  r.update(day('02:20'), held, {status: 'hold'});
  const seen = work => pick(r.observe(day('03:00'), work).work, 'state', 'openedAt', 'closedAt', 'round');
  assert.deepEqual(seen(done), ['done', day('00:30'), day('02:00'), 1]);
  assert.deepEqual(seen(cancelled), ['cancelled', day('00:30'), day('02:10'), 1]);
  assert.deepEqual(seen(held), ['hold', day('00:30'), null, 1]);
  assert.deepEqual(seen(open), ['running', day('00:30'), null, 1]);
  assert.deepEqual(r.observe(day('03:00'), done).work.stage, {verdict: 'pending', label: '검수 대기'});
});

test('today-work 정렬: rounds는 연결한 순서가 아니라 번호 오름차순, notes는 이력 순서가 아니라 at 오름차순이다', t => {
  const r = rig(t), work = r.work(day('00:30'), 'work-order');
  // 10라운드를 2라운드보다 먼저 연결한다. 판정 대상이 아닌 단계(배포·연결, 기타)도 rounds에는 그대로 싣는다.
  // 이 두 단계는 묶음에 들어가지 않아 카드를 배정하지 않은 채(초안) 연결한다.
  const release = r.execution(day('01:00'), work, 'exec-aaaa0010', 'release', 10, null);
  const other = r.execution(day('01:10'), work, 'exec-aaaa0002', 'other', 2, null);
  const body = r.observe(day('03:00'), work);
  assert.deepEqual(body.rounds.map(round => round.number), [2, 10]);
  assert.deepEqual(pick(stepOf(body, release), 'phase', 'phaseLabel'), ['release', '배포·연결']);
  assert.deepEqual(pick(stepOf(body, other), 'phase', 'phaseLabel', 'state', 'role'),
    ['other', '기타', 'draft', null]);
  assert.deepEqual([body.work.round, body.work.stage, body.showNotes], [null, null, false],
    '판정 대상 실행이 없으면 라운드 없음');
  // 뒤에 적힌 이력 줄의 시각이 더 이르면 앞에 놓는다. 시각이 같으면 이력 순서다.
  const rows = [{at: day('02:00'), by: SUP, progress: '나중 시각'},
    {at: day('01:00'), by: SUP, progress: '이른 시각'}, {at: day('01:00'), by: SUP, progress: '이른 시각 둘째'}];
  assert.deepEqual(notesOf(rows, []).map(note => note.text), ['이른 시각', '이른 시각 둘째', '나중 시각']);
});

// ── HTTP ──
async function serve(home, options = {}) {
  let collected = 0;
  const loader = () => { collected++;throw new Error('오늘 창구가 화면 수집을 불렀음'); };
  const server = createWallServer(loader, {home, warmAfterMs: 0, ...options});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const call = (target, {method = 'GET', headers = {}} = {}) => new Promise((resolve, reject) => {
    const request = http.request({host: '127.0.0.1', port, method, path: target,
      headers: {host: `127.0.0.1:${port}`, ...headers}}, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({status: response.statusCode, headers: response.headers,
        text: Buffer.concat(chunks).toString('utf8')}));
    });
    request.on('error', reject);
    request.end();
  });
  return {call, collected: () => collected, close: () => server.close()};
}
const pathOf = key => `/api/dashboard/today-work?work=${encodeURIComponent(key)}`;
// 진짜 시각으로 만든 작은 업무: 끝난 구현 하나, 발령만 한 검수 하나, 감독 기록 한 줄.
function small(r) {
  const work = r.work(null, 'work-login', '로그인 개편');
  const impl = r.execution(null, work, 'exec-1111aaaa-0000-4000-8000-000000000001', 'implementation', 1, WORKER);
  r.finish(impl, WORKER, null, null, null, 'implemented');
  const review = r.execution(null, work, 'exec-2222bbbb-0000-4000-8000-000000000002', 'review', 1, REVIEWER);
  r.send(null, review, REVIEWER);
  r.progress(null, work, '검수 exec-2222bbbb 발령');
  return {work, impl, review};
}

test('today-work §6-4 §6-13 같은 요청은 같은 본문·ETag·304, fresh는 200, 두 번 조회한 바이트가 같다', async () => {
  const r = rig(), {work} = small(r);
  const loadToday = r.reader();
  const server = await serve(r.home, {loadToday});
  try {
    const first = await server.call(pathOf(work));
    assert.equal(first.status, 200);
    assert.match(first.headers.etag, /^W\/"[0-9a-f]{64}"$/);
    const {'cache-control': cache, 'content-type': type, 'x-content-type-options': sniff} = first.headers;
    assert.deepEqual([cache, type, sniff],
      ['private, no-cache', 'application/json; charset=utf-8', 'nosniff']);
    await new Promise(resolve => setTimeout(resolve, 5));
    const again = await server.call(pathOf(work));
    assert.equal(again.headers.etag, first.headers.etag);
    assert.equal(JSON.stringify(bodyOf(JSON.parse(again.text))), JSON.stringify(bodyOf(JSON.parse(first.text))));
    assert.notEqual(JSON.parse(again.text).collectedAt, JSON.parse(first.text).collectedAt);
    const cached = await server.call(pathOf(work), {headers: {'if-none-match': first.headers.etag}});
    assert.deepEqual([cached.status, cached.text], [304, '']);
    const fresh = await server.call(`${pathOf(work)}&fresh`, {headers: {'if-none-match': first.headers.etag}});
    assert.equal(fresh.status, 200);
    // 인코딩하지 않은 /도 받는다.
    const raw = await server.call(`/api/dashboard/today-work?work=${work}`);
    assert.equal(raw.headers.etag, first.headers.etag);
    // 감독 기록이 바뀌면 본문과 ETag가 바뀐다.
    r.progress(null, work, '검수 exec-2222bbbb changes');
    const changed = await server.call(pathOf(work), {headers: {'if-none-match': first.headers.etag}});
    assert.equal(changed.status, 200);
    assert.equal(JSON.parse(changed.text).notesTotal, 2);
    assert.equal(server.collected(), 0, '화면 수집을 부르지 않는다');
    assert.ok(!first.text.includes(r.repo), '응답에 저장소 경로를 싣지 않는다');
  } finally { server.close(); }
});

test('today-work §6-5 §6-11 오류: 400(work 없음·둘·키 꼴 아님)·404·405·403(다른 출처·인증된 원격)·503(원장 손상)', async () => {
  const key = makeKey();
  const certs = http.createServer((request, response) => {
    response.writeHead(200, {'content-type': 'application/json'});response.end(JSON.stringify({keys: [key.jwk]}));
  });
  await new Promise(resolve => certs.listen(0, '127.0.0.1', resolve));
  const r = rig(), {work} = small(r);
  let broken = false;
  const loadToday = r.reader({
    readEntries: () => (broken
      ? [...readLedgerIncremental(r.home), {broken: true, line: 3}] : readLedgerIncremental(r.home))});
  const server = await serve(r.home, {loadToday, remote: {host: HOST, team: TEAM, aud: AUD, email: EMAIL},
    remoteOptions: {certsUrl: `http://127.0.0.1:${certs.address().port}/cdn-cgi/access/certs`}});
  const plain = response => [response.headers['content-type'], response.headers['cache-control']];
  try {
    const target = pathOf(work);
    assert.equal((await server.call(target)).status, 200);
    for (const query of ['', '?work=', '?work=work-login', '?work=app%2Fwork-login%2Fextra', '?work=app%2Fwork%20login',
      `?work=${encodeURIComponent(work)}&work=${encodeURIComponent(work)}`]) {
      const bad = await server.call(`/api/dashboard/today-work${query}`);
      assert.deepEqual([bad.status, bad.text, ...plain(bad)],
        [400, 'work는 업무 키(저장소/업무ID) 하나여야 합니다', 'text/plain; charset=utf-8', 'no-store'], query);
    }
    assert.equal((await server.call('/api/dashboard/today-work?work=&fresh')).status, 400, 'fresh는 오류를 바꾸지 않는다');
    const missing = await server.call(pathOf('app/work-없는'));
    assert.deepEqual([missing.status, missing.text, ...plain(missing)],
      [404, '없는 업무: app/work-없는', 'text/plain; charset=utf-8', 'no-store']);
    assert.equal((await server.call(`${pathOf('app/work-없는')}&fresh`)).status, 404);
    const post = await server.call(target, {method: 'POST'});
    assert.deepEqual([post.status, post.headers.allow], [405, 'GET']);
    assert.equal((await server.call(target, {headers: {'sec-fetch-site': 'cross-site'}})).status, 403);
    assert.equal((await server.call(target, {headers: {origin: 'https://evil.example.com'}})).status, 403);
    const remote = {host: HOST, 'cf-access-jwt-assertion': sign(key)};
    assert.equal((await server.call('/api/dashboard/presets', {headers: remote})).status, 200, '대조: 프리셋 창구는 원격을 받는다');
    const denied = await server.call(target, {headers: remote});
    assert.deepEqual([denied.status, denied.text, ...plain(denied)],
      [403, '이 창구는 이 기계에서만 조회할 수 있습니다', 'text/plain; charset=utf-8', 'no-store']);
    assert.equal((await server.call(target, {headers: {host: HOST}})).status, 403, '인증 없는 외부 주소');
    // 원장에 손상 줄이 있으면 503이고, 사라지면 다시 읽는다.
    broken = true;
    appendLedger({kind: 'watch-cycle', by: 'watch', pid: 7, ok: true}, r.home);
    const bad = await server.call(target);
    assert.equal(bad.status, 503);
    assert.match(bad.text, /^저장소 확인 불가: 원장 손상/);
    assert.deepEqual(plain(bad), ['text/plain; charset=utf-8', 'no-store']);
    assert.equal((await server.call(`${target}&fresh`)).status, 503);
    broken = false;
    assert.equal((await server.call(target)).status, 200);
  } finally { server.close();certs.close(); }
});

test('today-work §6-6 세션 목록을 못 읽어도 200이고, 살아 있는지에 달린 상태만 unconfirmed다(round·stage는 같다)', t => {
  const r = rig(t), {work, listSessions, now} = docExample(r);
  const known = r.observe(now, work, {listSessions});
  const unknown = r.observe(now, work, {listSessions: () => { throw new Error('tmux 조회 실패'); }});
  const running = 'app/exec-88881111-0000-4000-8000-000000000008';
  assert.equal(stepOf(known, running).state, 'running');
  assert.equal(stepOf(unknown, running).state, 'unconfirmed');
  assert.deepEqual(pick(unknown.work, 'round', 'stage', 'roles'), pick(known.work, 'round', 'stage', 'roles'));
  // 세션 목록에 담당이 없으면(세션 없음이 확인됨) orphaned다.
  assert.equal(stepOf(r.observe(now, work), running).state, 'orphaned');
  const others = body => body.rounds.flatMap(round => round.steps).filter(step => step.executionKey !== running);
  assert.deepEqual(others(unknown), others(known));
});

test('today-work 상시 경로: 변경 없는 재조회는 업무·카드·원장·이력 읽기 0, 감시 주기 한 줄은 새 줄만, 그 업무가 바뀔 때만 이력을 읽는다', () => {
  const r = rig(), {work} = small(r);
  for (let i = 0; i < 20; i++) {
    const other = r.work(null, `work-other-${i}`);
    r.execution(null, other, `exec-other-${String(i).padStart(4, '0')}`, 'implementation', 1, WORKER);
  }
  const works = createDashboardStoreReader(r.home, 'works', {facts: true});
  const cards = createDashboardStoreReader(r.home, 'cards', {facts: true});
  // calls는 이 시험이 판독기 바깥에서 직접 센 호출 수다(구현이 스스로 센 stats와 따로 견준다).
  const calls = {works: 0, cards: 0, ledger: 0, sessions: 0, history: 0};
  const read = createDashboardTodayReader(r.home, {
    readWorks: () => { calls.works++;return works.readRows(); },
    readCards: () => { calls.cards++;return cards.readRows(); },
    readEntries: () => { calls.ledger++;return readLedgerIncremental(r.home); },
    readHistory: key => { calls.history++;return readStream(r.home, `works/${key}/events.jsonl`); },
    listSessions: () => { calls.sessions++;return []; }});
  const url = urlOf('today-work', 'work', work);
  const measure = () => {
    const before = {calls: {...calls}, stats: read.info()}, value = read.work(url), stats = read.info();
    const delta = (after, start, names) => Object.fromEntries(names.map(name => [name, after[name] - start[name]]));
    return {value, calls: delta(calls, before.calls, Object.keys(calls)),
      stats: delta(stats, before.stats,
        ['gate', 'events', 'full', 'works', 'cards', 'ledger', 'centers', 'histories'])};
  };
  const quietCalls = {works: 0, cards: 0, ledger: 0, sessions: 1, history: 0};
  const quietStats = {gate: 1, events: 0, full: 0, works: 0, cards: 0, ledger: 0, centers: 0, histories: 0};
  const first = measure();
  assert.deepEqual([first.stats.full, first.stats.histories, first.calls.works, first.calls.cards, first.calls.history],
    [1, 1, 1, 1, 1]);
  for (let i = 0; i < 3; i++) {
    const again = measure();
    assert.deepEqual([again.calls, again.stats], [quietCalls, quietStats], `변경 없는 재조회 ${i + 1}`);
    assert.deepEqual(bodyOf(again.value), bodyOf(first.value));
  }
  appendLedger({kind: 'watch-cycle', by: 'watch', pid: 7, ok: true}, r.home);
  const cycle = measure();
  assert.deepEqual([cycle.calls, cycle.stats], [{...quietCalls, ledger: 1}, {...quietStats, events: 1, ledger: 1}]);
  // 다른 업무가 바뀌면 업무 판독기는 부르지만 이 업무의 이력은 다시 읽지 않는다.
  r.progress(null, 'app/work-other-0', '다른 업무 기록');
  const other = measure();
  assert.deepEqual([other.calls, other.stats], [{...quietCalls, works: 1}, {...quietStats, events: 1, works: 1}]);
  // 이 업무가 바뀌면 그 이력 흐름 하나만 다시 읽는다.
  r.progress(null, work, '검수 exec-2222bbbb changes');
  const changed = measure();
  assert.deepEqual([changed.calls, changed.stats],
    [{...quietCalls, works: 1, history: 1}, {...quietStats, events: 1, works: 1, histories: 1}]);
  assert.equal(changed.value.notesTotal, 2);
  assert.deepEqual([measure().calls, measure().stats], [quietCalls, quietStats]);
});

test('today-work 요청마다 하위 프로세스는 세션 목록 1회뿐이고 git은 0회다', async () => {
  const r = rig(), {work} = small(r);
  const dir = tmp('bin'), log = path.join(dir, 'calls.log');
  fs.writeFileSync(path.join(dir, 'tmux'), '#!/bin/sh\necho "tmux $*" >> "$FAKE_BIN_LOG"\nexit 0\n', {mode: 0o755});
  fs.writeFileSync(path.join(dir, 'git'), '#!/bin/sh\necho "git $*" >> "$FAKE_BIN_LOG"\nexit 0\n', {mode: 0o755});
  const count = name => fs.readFileSync(log, 'utf8').split('\n').filter(line => line.startsWith(`${name} `)).length;
  const saved = {PATH: process.env.PATH, log: process.env.FAKE_BIN_LOG};
  process.env.PATH = `${dir}${path.delimiter}${saved.PATH}`;
  process.env.FAKE_BIN_LOG = log;
  try {
    // 세션 목록 조회를 바꿔 넣지 않는다: 대시보드 서버가 쓰는 실제 연결 그대로다.
    // 대기 한도를 보는 시험이 아니다: 가짜 tmux가 처음 뜨는 데만 1초 안팎이 걸려 기본 한도(1.5초)를 넘길 수 있다.
    const {loadToday} = createDashboardReaders(r.home, {sessionWaitMs: 10_000});
    for (let i = 0; i < 3; i++) {
      fs.writeFileSync(log, '');
      assert.equal((await loadToday.work(urlOf('today-work', 'work', work))).work.key, work);
      assert.deepEqual([count('tmux'), count('git')], [1, 0], `조회 ${i + 1}`);
    }
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.log === undefined) delete process.env.FAKE_BIN_LOG; else process.env.FAKE_BIN_LOG = saved.log;
  }
});

// ── 13라운드 판정표 ──
// 같은 업무 키·같은 revision(3)의 격리 홈: 4라운드 수정이 진행 중이고, 세 번째 줄만 다르다.
function swapHome(title, third) {
  const r = rig();
  const work = r.work(null, 'work-swap', title);
  const fix = r.execution(null, work, 'exec-aaaa0001', 'fix', 4, WORKER);
  r.send(null, fix, WORKER);
  r.update(null, work, third);
  assert.equal(r.works.get(work).revision, 3);
  return r;
}
// DB 파일을 다른 홈의 것으로 바꾼다(옛 파일은 지우지 않고 옆으로 옮긴다).
function swapDatabase(home, from, tag) {
  for (const suffix of ['', '-wal', '-shm']) {
    const target = path.join(home, `kadan.sqlite${suffix}`), source = path.join(from, `kadan.sqlite${suffix}`);
    if (fs.existsSync(target)) fs.renameSync(target, `${target}.replaced-${tag}`);
    if (fs.existsSync(source)) fs.copyFileSync(source, target);
  }
}

test('today-work e2bbdeb3-1 75393446-1 원장 교체 뒤 감독 기록은 새 원장의 것이다(일반·fresh 조회), 목록의 note와도 같다', async () => {
  const first = swapHome('옛 제목', {progress: '옛 원장의 기록'});
  const empty = swapHome('기록 없는 새 제목', {nextAction: '진행 기록 없이 다음 행동만'});
  const other = swapHome('기록 있는 새 제목', {progress: '새 원장의 기록'});
  const key = 'app/work-swap';
  const server = await serve(first.home, {loadToday: first.reader()});
  const detail = async (suffix = '') => JSON.parse((await server.call(`${pathOf(key)}${suffix}`)).text);
  const listed = async repo => JSON.parse((await server.call(
    `/api/dashboard/today?project=${encodeURIComponent(repo)}`)).text).open.items.find(item => item.key === key);
  const seen = body => [body.work.title, body.notesTotal, body.notes.map(note => note.text)];
  try {
    assert.deepEqual(seen(await detail()), ['옛 제목', 1, ['옛 원장의 기록']]);
    assert.equal((await listed(first.repo)).note.text, '옛 원장의 기록');
    // 감독 기록 1건인 원장 → 0건인 원장으로 교체(같은 업무 키·같은 revision).
    swapDatabase(first.home, empty.home, 'a');
    assert.deepEqual(seen(await detail()), ['기록 없는 새 제목', 0, []], '일반 조회');
    assert.deepEqual(seen(await detail('&fresh')), ['기록 없는 새 제목', 0, []], 'fresh 조회');
    assert.equal((await listed(empty.repo)).note, null, '목록의 note도 없다');
    // 다른 기록이 있는 원장으로 교체: 상세의 마지막 기록과 목록의 note가 같은 새 기록이다.
    swapDatabase(first.home, other.home, 'b');
    const body = await detail(), item = await listed(other.repo);
    assert.deepEqual(seen(body), ['기록 있는 새 제목', 1, ['새 원장의 기록']]);
    assert.deepEqual([item.note.text, item.note.at, item.note.by], pick(body.notes.at(-1), 'text', 'at', 'by'));
    assert.deepEqual(pick(item, 'title', 'round', 'stage'), pick(body.work, 'title', 'round', 'stage'));
  } finally { server.close(); }
});

test('today-work e2bbdeb3-1 전체를 다시 읽는 10분 안전망에서도 감독 기록을 다시 읽는다(그 사이에는 읽지 않는다)', () => {
  const r = rig(), {work} = small(r);
  let time = Date.now() + 1000, history = 0;
  const read = r.reader({now: () => time,
    readHistory: key => { history++;return readStream(r.home, `works/${key}/events.jsonl`); }});
  const url = urlOf('today-work', 'work', work);
  const first = read.work(url);
  time += 9 * 60_000;
  read.work(url);
  assert.equal(history, 1, '10분 전에는 기억한 기록을 쓴다');
  time += 60_000;
  assert.deepEqual(bodyOf(read.work(url)), bodyOf(first));
  assert.deepEqual([history, read.info().full], [2, 2], '전체를 다시 읽을 때 기록도 다시 읽는다');
});

test('today-work e2bbdeb3-2 75393446-2 읽을 수 없는 완료 시각: 200이고 endedAt·durationMs만 null이다(result는 그대로)', async () => {
  const r = rig(), work = r.work(null, 'work-broken-time');
  const closed = r.execution(null, work, 'exec-aaaa0001', 'implementation', 1, WORKER);
  const open = r.execution(null, work, 'exec-aaaa0002', 'implementation', 1, WORKER);
  const sound = r.execution(null, work, 'exec-aaaa0003', 'implementation', 1, WORKER);
  for (const key of [closed, open, sound]) r.send(null, key, WORKER);
  // 정상 발령 뒤의 완료 줄에 읽을 수 없는 시각. closed는 카드 저장 상태를 done으로 닫고, open은 배정 그대로 둔다.
  r.done('not-a-timestamp', closed, WORKER);
  r.status(null, closed, 'done');
  r.done('not-a-timestamp', open, WORKER);
  r.done(null, sound, WORKER);
  const server = await serve(r.home, {loadToday: r.reader()});
  try {
    const response = await server.call(pathOf(work));
    assert.equal(response.status, 200);
    const body = JSON.parse(response.text);
    const row = key => pick(stepOf(body, key), 'state', 'result', 'endedAt', 'durationMs');
    assert.deepEqual(row(closed), ['done', 'ok', null, null], '저장 상태 done + 손상된 완료 시각');
    // 카드 표시 상태는 완료 시각을 모르는 완료 줄을 배정보다 앞선 것으로 보아 assigned로 둔다(기존 계산 그대로).
    assert.deepEqual(row(open), ['assigned', null, null, null], '대조: 저장 상태 assigned');
    const [state, result, endedAt, durationMs] = row(sound);
    assert.deepEqual([state, result, typeof endedAt, typeof durationMs], ['done', 'ok', 'string', 'number'],
      '대조: 같은 업무의 정상 시각 실행');
    // 목록 창구도 같은 자료에서 200이다.
    assert.equal((await server.call(`/api/dashboard/today?project=${encodeURIComponent(r.repo)}`)).status, 200);
  } finally { server.close(); }
  // 담당 둘 중 한쪽의 완료 시각만 손상돼도 끝난 시각은 모름이다(나머지 한쪽 시각을 쓰지 않는다).
  const run = (role, at) => ({role, state: 'done', sentAt: day('01:00'), at});
  const card = runs => ({status: 'done', role: WORKER, result: null, runs});
  assert.equal(executionEndedAt(card([run(WORKER, day('02:00')), run(WORKER2, 'not-a-timestamp')])), null);
  assert.equal(executionEndedAt(card([run(WORKER, day('02:00')), run(WORKER2, undefined)])), null);
  assert.equal(executionEndedAt(card([run(WORKER, day('02:00')), run(WORKER2, day('02:10'))])),
    Date.parse(day('02:10')));
});

test('today-work 75393446-3 시각을 읽을 수 없는 감독 기록(at: null)은 맨 뒤이고, 같으면 이력 순서다', () => {
  const row = (at, progress) => ({at, by: SUP, progress});
  const notes = notesOf(
    [row(day('03:00'), '셋(03:00)'), row('invalid-time', '둘(null)'), row(day('01:00'), '하나(01:00)')], []);
  assert.deepEqual(notes.map(note => [note.text, note.at]),
    [['하나(01:00)', day('01:00')], ['셋(03:00)', day('03:00')], ['둘(null)', null]]);
  const many = notesOf([row('invalid-time', 'null 첫째'), row(day('03:00'), '03:00'), row(undefined, 'null 둘째'),
    row(day('01:00'), '01:00 첫째'), row(day('01:00'), '01:00 둘째')], []);
  assert.deepEqual(many.map(note => note.text), ['01:00 첫째', '01:00 둘째', '03:00', 'null 첫째', 'null 둘째']);
});
