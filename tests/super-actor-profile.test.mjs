import "./helpers/isolated-home.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {isSupervisorActor} from '../src/actors.mjs';
import {superProfiles, homeSuperProfiles} from '../src/super-role.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {CardStore} from '../src/card-store.mjs';
import {DecisionStore} from '../src/decisions.mjs';
import {mayProceed} from '../src/decision-proceed.mjs';
import {autopilotCommand} from '../src/commands/autopilot.mjs';
import {setDefaultWingman} from '../src/autopilot-wingman.mjs';
import {summarizeAutopilot} from '../src/autopilot-summary.mjs';
import {readDecisionEvents} from '../src/autopilot.mjs';

// 슈퍼감독 행위자 = 이름 규칙 또는 최신 프로필 기록 start가 super. 시험용 이름만 쓴다(운영 역할명 금지).
// 이름 꼴: A …슈퍼감독(-N) / B …-슈퍼 / C 기타.
const A = ['x-슈퍼감독', 'x-슈퍼감독-2'], B = ['x-슈퍼'], C = ['x-감독', '총괄'];
const start = (role, roleProfile, extra = {}) => ({kind: 'start', role, session: `kadan-${role}`, ...(roleProfile ? {roleProfile} : {}), ...extra});
const names = [...A, ...B, ...C];
const verdicts = profiles => Object.fromEntries(names.map(n => [n, isSupervisorActor(n, superProfiles(profiles))]));
// 모든 이름에 같은 start 프로필 기록을 깐다.
const allWith = (...profiles) => names.flatMap(n => profiles.map(p => start(n, p)));
const expectA = {'x-슈퍼감독': true, 'x-슈퍼감독-2': true};
const only = (aValue, bcValue) => ({...Object.fromEntries(A.map(n => [n, aValue])), ...Object.fromEntries([...B, ...C].map(n => [n, bcValue]))});

// ---- 1. 기대값 표 P1~P10 (행위자 판정 함수) ----
test('P1 최신 프로필 super: A 인정, B·C도 새로 인정', () => {
  assert.deepEqual(verdicts(allWith('super')), only(true, true));
});

test('P2 conductor: A 인정(불변), B·C 거절', () => {
  assert.deepEqual(verdicts(allWith('conductor')), only(true, false));
});

test('P3 worker·reviewer·secretary: A 인정(불변), B·C 거절', () => {
  for (const profile of ['worker', 'reviewer', 'secretary']) assert.deepEqual(verdicts(allWith(profile)), only(true, false), profile);
});

test('P4 프로필 기록 있는 start가 없는 옛 역할: A 인정, B·C 거절(상위 @user 폴백 없음)', () => {
  assert.deepEqual(verdicts(allWith(undefined)), only(true, false));
  assert.deepEqual(verdicts([]), only(true, false));
});

test('P5 원장을 못 읽음·원장 없는 호출처: A 인정, B·C 거절', () => {
  for (const profiles of [null, undefined, () => null]) {
    for (const n of names) assert.equal(isSupervisorActor(n, profiles), A.includes(n), `${n} ${String(profiles)}`);
  }
  assert.equal(isSupervisorActor('x-슈퍼'), false, '인자 없이 부르는 옛 호출');
  // 홈에 원장이 없으면 빈 표다: B는 거절, A는 이름으로 인정.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-super-actor-empty-'));
  assert.equal(isSupervisorActor('x-슈퍼', () => homeSuperProfiles(empty)), false);
  assert.equal(isSupervisorActor('x-슈퍼감독', () => homeSuperProfiles(empty)), true);
});

test('P6 super → conductor로 다시 start: 최신 conductor를 따른다(B·C 거절)', () => {
  assert.deepEqual(verdicts([...allWith('super'), ...allWith('conductor')]), only(true, false));
});

test('P7 conductor → super로 다시 start: B·C 인정', () => {
  assert.deepEqual(verdicts([...allWith('conductor'), ...allWith('super')]), only(true, true));
});

test('P8 프로필 없는 resume start가 super 기록 뒤에 와도 프로필을 기록한 가장 최근 start(super)를 따른다', () => {
  assert.deepEqual(verdicts([...allWith('super'), ...allWith(undefined)]), only(true, true));
  assert.deepEqual(verdicts([...allWith('conductor'), ...allWith('super'), ...allWith(undefined)]), only(true, true));
  assert.deepEqual(verdicts([...allWith('super'), ...allWith('conductor'), ...allWith(undefined)]), only(true, false));
});

test('P9 사용자 행위자는 프로필 기록이 있어도 슈퍼감독이 아니다(KADAN_USER_NAMES 포함)', () => {
  const before = process.env.KADAN_USER_NAMES;
  process.env.KADAN_USER_NAMES = '시험사용자';
  try {
    const profiles = superProfiles(['사람', '사용자', '@user', '시험사용자'].map(n => start(n, 'super')));
    for (const n of ['사람', '사용자', '@user', '시험사용자']) assert.equal(isSupervisorActor(n, profiles), false, n);
    assert.equal(isSupervisorActor(undefined, profiles), false);
    assert.equal(isSupervisorActor(42, profiles), false);
  } finally {
    if (before === undefined) delete process.env.KADAN_USER_NAMES; else process.env.KADAN_USER_NAMES = before;
  }
});

test('P10 session만 있거나 kadan- 접두 session으로 기록된 start도 super-role의 roleOf와 같은 역할 이름으로 맞춘다', () => {
  const profiles = superProfiles([
    {kind: 'start', session: 'kadan-x-슈퍼', roleProfile: 'super'},
    {kind: 'start', session: 'kadan-y-슈퍼', roleProfile: 'conductor'},
    {kind: 'start', session: 'z-슈퍼', roleProfile: 'super'},
  ]);
  assert.equal(isSupervisorActor('x-슈퍼', profiles), true);
  assert.equal(isSupervisorActor('kadan-x-슈퍼', profiles), false, '행위자 이름에는 접두가 없다');
  assert.equal(isSupervisorActor('y-슈퍼', profiles), false);
  assert.equal(isSupervisorActor('z-슈퍼', profiles), true, 'kadan- 접두가 없는 session은 그대로가 역할 이름');
});

// ---- 2. 호출처 ----
function home() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-super-actor-'));
  const profile = {'b-슈퍼': 'super', 'c-슈퍼': 'conductor', 'w-슈퍼': 'worker'};
  for (const [role, roleProfile] of Object.entries(profile)) appendLedger(start(role, roleProfile), dir);
  appendLedger(start('n-슈퍼'), dir); // 프로필 기록 없는 옛 역할
  return dir;
}

const input = {question: '서비스를 제품과 분리할까요?', options: ['분리', '유지'], recommendation: '분리',
  reason: '기존 결정으로 해결할 수 없는 표시 정책\n- 결과 파일: /repo/card-a/result.md'};

function decisionFixture() {
  const dir = home();
  new CardStore(dir).create({repo: 'repo', id: 'card-a', repoPath: dir, body: '# 테스트'});
  return {dir, store: new DecisionStore(dir, {notify: () => ({}), userNotify: () => ({})})};
}

test('결정 요청·취소: B 이름 + 프로필 super는 통과, 같은 이름의 conductor·worker·프로필 없음·작업자는 거절', () => {
  const f = decisionFixture();
  for (const by of ['c-슈퍼', 'w-슈퍼', 'n-슈퍼', '작업자', '없는-슈퍼', '사람'])
    assert.throws(() => f.store.request('repo/card-a', input, by), /슈퍼감독만/, by);
  const d = f.store.request('repo/card-a', input, 'b-슈퍼');
  assert.equal(d.requestedBy, 'b-슈퍼');
  assert.equal(d.requestedProfile, 'super', '프로필로 인정된 요청은 행에 남긴다');
  assert.equal(f.store.list().length, 1, '이력 검사가 이 행을 손상으로 읽지 않는다');
  assert.equal(f.store.request('repo/card-a', input, 'b-슈퍼').id, d.id, '같은 요청자·질문은 중복 없이 같은 결정');
  assert.throws(() => f.store.cancel(d.id, {revision: 1, reason: '시험'}, 'c-슈퍼'), /요청자 또는 사용자만/);
  const cancelled = f.store.cancel(d.id, {revision: 1, reason: '시험'}, 'b-슈퍼');
  assert.equal(cancelled.status, 'cancelled');
});

test('결정 요청: A 이름은 프로필 기록과 상관없이 인정되고 행에 requestedProfile을 남기지 않는다(불변)', () => {
  const f = decisionFixture();
  appendLedger(start('x-슈퍼감독', 'conductor'), f.dir);
  const d = f.store.request('repo/card-a', input, 'x-슈퍼감독');
  assert.equal('requestedProfile' in d, false);
  assert.equal(f.store.request('repo/card-a', {...input, question: '다른 질문'}, 'q-슈퍼감독-3').requestedProfile, undefined);
});

test('P6 뒤 이력: 요청한 뒤 프로필이 conductor로 바뀌어도 기록은 읽히고 요청자는 취소할 수 있다', () => {
  const f = decisionFixture();
  const d = f.store.request('repo/card-a', input, 'b-슈퍼');
  appendLedger(start('b-슈퍼', 'conductor'), f.dir);
  assert.equal(f.store.list().length, 1);
  assert.throws(() => f.store.request('repo/card-a', {...input, question: '새 질문'}, 'b-슈퍼'), /슈퍼감독만/, '새 요청은 최신 프로필을 따른다');
  assert.equal(f.store.cancel(d.id, {revision: 1, reason: '시험'}, 'b-슈퍼').status, 'cancelled');
});

test('손상 검사: 슈퍼감독 이름도 requestedProfile도 없는 행, 알 수 없는 requestedProfile 값은 손상이다', async () => {
  const {appendStream} = await import('../src/storage.mjs');
  const f = decisionFixture();
  const d = f.store.request('repo/card-a', input, 'b-슈퍼');
  const bad = {...d, id: 'bad-1', revision: 1, requestedBy: 'c-슈퍼'};
  delete bad.requestedProfile;
  appendStream(f.dir, 'decisions/events.jsonl', bad);
  assert.throws(() => f.store.list(), /결정 이력 손상/);
  const g = decisionFixture();
  const e = g.store.request('repo/card-a', input, 'b-슈퍼');
  appendStream(g.dir, 'decisions/events.jsonl', {...e, id: 'bad-2', revision: 1, requestedProfile: 'conductor'});
  assert.throws(() => g.store.list(), /결정 이력 손상/);
});

test('추천대로 진행 권한: 프로필 super 요청자는 본인만, 요청자 위의 가장 가까운 슈퍼는 프로필로도 알아본다', () => {
  const d = {requestedBy: 'b-슈퍼', requestedProfile: 'super'};
  const parents = new Map([['b-슈퍼', '@user'], ['e-감독', 'p-슈퍼'], ['p-슈퍼', '@user']]);
  assert.equal(mayProceed('b-슈퍼', d, parents), true);
  assert.equal(mayProceed('x-슈퍼감독', d, parents), false, '요청자가 슈퍼면 본인뿐');
  assert.equal(mayProceed('p-슈퍼', {requestedBy: 'e-감독'}, parents), false, '프로필 표가 없으면 이름 규칙만');
  assert.equal(mayProceed('p-슈퍼', {requestedBy: 'e-감독'}, parents, superProfiles([start('p-슈퍼', 'super')])), true);
  assert.equal(mayProceed('p-슈퍼', {requestedBy: 'e-감독'}, parents, superProfiles([start('p-슈퍼', 'conductor')])), false);
});

function autopilotFixture() {
  const dir = home();
  const sent = [];
  // 관계표: b-슈퍼가 프로필 super라 e-감독의 가장 가까운 슈퍼감독이다(이 업무를 받는 쪽).
  const file = path.join(dir, 'hierarchy.json');
  fs.writeFileSync(file, JSON.stringify({'b-슈퍼': '@user', 'e-감독': 'b-슈퍼'}));
  appendLedger({kind: 'hierarchy-loaded', path: file, hash: 'x', by: 'watch'}, dir);
  const works = [{key: 'r/w1', status: 'open', owner: 'e-감독', executions: []}];
  const deps = {now: () => Date.parse('2026-12-04T00:00:00.000Z'), readWorks: () => works, notify: () => {},
    sendMail: (role, message) => { sent.push({role, message}); return {ok: true, mailId: `m-${sent.length}`}; }};
  const run = (args, flags = {}, by = '사람') => autopilotCommand(args, flags, {home: dir, by, deps});
  return {dir, sent, run};
}

test('Autopilot 명령: B 이름 + 프로필 super는 켜고 끄고 전달할 수 있고, 같은 이름의 conductor·worker는 거절', () => {
  const f = autopilotFixture();
  for (const by of ['c-슈퍼', 'w-슈퍼', 'n-슈퍼'])
    assert.throws(() => f.run(['on', '밤'], {quote: '원문'}, by), /사람 또는 슈퍼감독만/, by);
  const on = f.run(['on', '밤'], {quote: '원문'}, 'b-슈퍼');
  assert.equal(on.on, true);
  assert.equal(readLedger(f.dir).filter(e => e.kind === 'autopilot').length, 1);
  assert.throws(() => f.run(['deliver'], {}, 'c-슈퍼'), /사람 또는 슈퍼감독만/);
  assert.deepEqual(f.run(['deliver'], {}, 'b-슈퍼').on, true);
  assert.throws(() => f.run(['deliver', 'c-슈퍼'], {}, 'b-슈퍼'), /슈퍼감독 이름이 아닙니다: c-슈퍼/);
  assert.equal(f.run(['deliver', 'b-슈퍼'], {}, 'b-슈퍼').on, true, 'deliver <이름>: 프로필 super 이름을 받는다');
  assert.equal(f.run(['off'], {}, 'b-슈퍼').on, false);
});

test('Autopilot --wingman: 프로필 super B 이름은 이름 검사를 통과하고, conductor 프로필은 "슈퍼감독 이름이 아님"으로 막힌다', () => {
  const f = autopilotFixture();
  assert.throws(() => f.run(['on', '밤'], {level: 'autopilot', wingman: 'c-슈퍼'}), /슈퍼감독 이름이 아님/);
  assert.equal(f.run(['on', '밤'], {level: 'autopilot', wingman: 'b-슈퍼'}).wingman, 'b-슈퍼');
});

test('기본 Wingman 저장: 프로필 super B 이름은 저장되고 conductor·worker·프로필 없음은 거절', () => {
  const f = autopilotFixture();
  for (const wingman of ['c-슈퍼', 'w-슈퍼', 'n-슈퍼'])
    assert.throws(() => setDefaultWingman(f.dir, {wingman, by: '사람'}), /슈퍼감독 역할 이름이어야/, wingman);
  assert.equal(setDefaultWingman(f.dir, {wingman: 'b-슈퍼', by: '사람'}).wingman, 'b-슈퍼');
  assert.equal(f.run(['wingman'], {}, '사람').includes('b-슈퍼'), true);
  assert.equal(setDefaultWingman(f.dir, {wingman: 'a-슈퍼감독', by: '사람'}).wingman, 'a-슈퍼감독', 'A 이름은 그대로');
});

// ---- 3. 끝난 Autopilot 구간 집계는 뒤에 온 start로 바뀌지 않는다(1라운드 F1~F5) ----
// 취소 한 건의 분류는 취소 때 행에 남긴 cancelledProfile로 정한다(requestedProfile과 같은 방식: 원장 시각 재계산보다 단순하고,
// 요약 경로가 원장을 다시 읽지 않는다). 칸이 없는 옛 행은 이름 규칙으로 가른다.
const summarize = f => {
  const t = Date.now();
  const s = summarizeAutopilot({start: {t: new Date(t - 3600_000).toISOString(), text: '밤'}, phase: 'off',
    endedAt: t + 3600_000, entries: readLedger(f.dir), decisionEvents: readDecisionEvents(f.dir),
    readBody: () => null});
  return [s.counts.cancelledByHuman, s.counts.cancelledBySuper];
};
const ask = (f, by, question) => f.store.request('repo/card-a', {...input, question}, by);
const close = (f, d, by) => f.store.cancel(d.id, {revision: d.revision, reason: '시험'}, by);

test('F1·F2 프로필 super B 이름과 이름 규칙 슈퍼의 취소는 슈퍼로 세고, 뒤에 온 conductor start로 구간 숫자가 바뀌지 않는다', () => {
  const f = decisionFixture();
  appendLedger(start('y-슈퍼감독', 'conductor'), f.dir);
  const x = ask(f, 'b-슈퍼', '질문 1'), y = ask(f, 'y-슈퍼감독', '질문 2');
  assert.equal(close(f, x, 'b-슈퍼').cancelledProfile, 'super');
  assert.equal('cancelledProfile' in close(f, y, 'y-슈퍼감독'), false, '이름 규칙이면 표시 필요 없음');
  assert.deepEqual(summarize(f), [0, 2], 'F1: 사람 0 · 슈퍼 2');
  appendLedger(start('b-슈퍼', 'conductor'), f.dir);
  assert.deepEqual(summarize(f), [0, 2], 'F2: 같은 구간 다시 요약해도 불변');
});

test('F3 취소 시점 프로필을 따른다: conductor인 동안의 취소는 슈퍼로 세지 않고, 뒤에 super로 돌아와도 그대로', () => {
  const f = decisionFixture();
  const d = ask(f, 'b-슈퍼', '질문 3');
  appendLedger(start('b-슈퍼', 'conductor'), f.dir);
  assert.equal('cancelledProfile' in close(f, d, 'b-슈퍼'), false);
  appendLedger(start('b-슈퍼', 'super'), f.dir);
  assert.deepEqual(summarize(f), [1, 0]);
});

test('F4 칸이 없는 옛 취소 행은 이름 규칙으로 가른다(사람·B 이름은 사람 쪽)', () => {
  const T = Date.now();
  const row = cancelledBy => ({id: cancelledBy, status: 'cancelled', cancelledBy,
    cancelledAt: new Date(T).toISOString(), question: 'q', reason: 'r', recommendation: 'x', options: ['a', 'b']});
  const s = summarizeAutopilot({start: {t: new Date(T - 1000).toISOString(), text: '밤'}, phase: 'off',
    endedAt: T + 1000, entries: [start('b-슈퍼', 'super')], readBody: () => null,
    decisionEvents: [row('b-슈퍼'), row('x-슈퍼감독'), row('사람')]});
  assert.equal(s.counts.cancelledBySuper, 1, '이름 규칙의 x-슈퍼감독만(원장의 b-슈퍼 프로필은 보지 않는다)');
  assert.equal(s.counts.cancelledByHuman, 2);
});

test('F5 requestedProfile·cancelledProfile이 있는 행은 짝 이름이 비지 않은 문자열이어야 하고 아니면 결정 이력 손상', async () => {
  const {appendStream} = await import('../src/storage.mjs');
  const bad = (n, patch, drop = []) => {
    const f = decisionFixture();
    const d = ask(f, 'b-슈퍼', `질문 ${n}`);
    const row = {...d, id: `bad-${n}`, revision: 1, ...patch};
    for (const key of drop) delete row[key];
    appendStream(f.dir, 'decisions/events.jsonl', row);
    assert.throws(() => f.store.list(), /결정 이력 손상/, JSON.stringify(patch));
  };
  bad(1, {requestedProfile: 'super'}, ['requestedBy']);
  bad(2, {requestedProfile: 'super', requestedBy: ''});
  bad(3, {requestedProfile: 'super', requestedBy: 7});
  bad(4, {requestedProfile: 'super', requestedBy: null});
  const f = decisionFixture();
  const d = close(f, ask(f, 'b-슈퍼', '질문 5'), 'b-슈퍼');
  assert.equal(f.store.list().length, 1, '정상 행은 읽힌다');
  const g = decisionFixture();
  const e = ask(g, 'b-슈퍼', '질문 6');
  appendStream(g.dir, 'decisions/events.jsonl',
    {...e, revision: 2, status: 'cancelled', cancelReason: 'r', cancelledAt: e.at, cancelledProfile: 'super'});
  assert.throws(() => g.store.list(), /결정 이력 손상/, 'cancelledProfile인데 cancelledBy 없음');
  assert.equal(d.cancelledProfile, 'super');
});
