// 역할 우편 지침 축소 시험(5개 프로필 전체 요약, 시간 주기 제거). 운영 이름 대신 가짜 역할 이름과 격리 홈만 쓴다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import * as roleInstructions from '../src/role-instructions.mjs';
import {composeRoleInstructions,ROLE_PROFILES,SUMMARY_PROFILES} from '../src/role-instructions.mjs';
import {guardedSend} from '../src/cli.mjs';
import {readLedger,readMailLedger,readTaskLedger,findMailBySourceKeyAny,appendLedger} from '../src/ledger.mjs';
import {CardStore} from '../src/card-store.mjs';
import {Mailbox} from '../src/mailbox.mjs';
import {createDatabase,writeStorageMarker} from '../src/storage.mjs';
import {createMailGenerations} from '../src/mail-generation.mjs';

const KADAN_ROLE_NAME = 'kadan-시험판-감독', OTHER_ROLE_NAME = '타레포-시험-감독';
const NOW = Date.parse('2026-10-16T12:00:00Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const iso = ms => new Date(ms).toISOString();
const home = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-slim-'));
const start = (role, t = NOW - 9 * HOUR, extra = {}) => ({kind: 'start', role, session: `kadan-${role}`, panePid: '100', cmd: 'x', cwd: '/x/Dev/kadan', t: iso(t), ...extra});
const fullSend = (role, f, extra = {}) => ({kind: 'send', role, keyDelivery: 'sent', t: iso(NOW - 600_000),
  instructions: {mode: 'full', reason: 'x', profile: 'conductor', templateDigest: f.digest, generation: 0}, ...extra});
function compose(role, {entries = [], profile = 'conductor', home: h = home(), ...rest} = {}) {
  return composeRoleInstructions({home: h, role, message: '본문', profile, entries, slim: true, now: NOW, ...rest});
}
const digestOf = (role, h, profile = 'conductor') => composeRoleInstructions({home: h, role, profile, entries: [start(role)], slim: true, now: NOW}).metadata.templateDigest;
function setup(role = KADAN_ROLE_NAME, profile = 'conductor') {
  const h = home(), f = {digest: digestOf(role, h, profile)};
  const entries = [start(role), {...fullSend(role, f), instructions: {mode: 'full', reason: 'x', profile, templateDigest: f.digest, generation: 0}}];
  return {h, f, entries};
}
const meta = r => [r.metadata.instructionsMode, r.metadata.instructionsReason];

test('0 설정 상수: 5개 프로필 전부 요약 대상이며 FULL_INTERVAL_MS는 제거됐다', () => {
  assert.deepEqual([...SUMMARY_PROFILES].sort(), [...ROLE_PROFILES].sort());
  assert.equal('FULL_INTERVAL_MS' in roleInstructions, false);
});

test('1 세대에 full 없음 → full/generation-first', () => {
  const r = compose(KADAN_ROLE_NAME, {entries: [start(KADAN_ROLE_NAME)]});
  assert.deepEqual(meta(r), ['full', 'generation-first']);
  assert.match(r.message, /kadan:receiver-instructions/);
});

test('2 전달 성공 full 뒤 일반 우편 → summary/same-generation(금지선·전문·상세 경로)', () => {
  const s = setup(), r = compose(KADAN_ROLE_NAME, {home: s.h, entries: s.entries});
  assert.deepEqual(meta(r), ['summary', 'same-generation']);
  assert.match(r.instructions, /수신 역할: kadan-시험판-감독/);
  assert.match(r.instructions, /최신 사용자 지시·승인 범위·보류를 지킨다/);
  assert.match(r.instructions, /확대하지 않는다/);
  assert.match(r.instructions, /role-templates\/common\.md/);
  assert.match(r.instructions, /role-templates\/conductor\.md/);
  assert.match(r.instructions, /role-templates\/reference\/common-details\.md/);
  assert.match(r.instructions, /role-templates\/reference\/conductor-details\.md/);
  assert.doesNotMatch(r.instructions, /herdr 화면 확인/); // 템플릿 전문은 빠진다
  assert.doesNotMatch(r.instructions, /3시간/);
  assert.ok(r.metadata.templateDigest);
});

test('3 현재 발령 → full/dispatch', () => {
  const s = setup(), h = s.h;
  const store = new CardStore(h), c = store.create({repo: 'kadan', id: 'cur', repoPath: h, body: '# 시험'});
  const a = store.update(c.key, {status: 'assigned', role: KADAN_ROLE_NAME, board: 'kadan-시험판', scope: 's', rallyId: 'r', rallyTitle: 't', rallyRound: '1', rallyStep: 'implementation'}, {revision: c.revision, note: '배정'});
  const r = compose(KADAN_ROLE_NAME, {home: h, entries: s.entries, taskId: a.id, mailContext: {executionKey: a.key}});
  assert.deepEqual(meta(r), ['full', 'dispatch']);
});

test('4 직전 full이 not-sent·unknown → full/delivery-unclear', () => {
  for (const keyDelivery of ['not-sent', 'unknown']) {
    const s = setup(), entries = [start(KADAN_ROLE_NAME), fullSend(KADAN_ROLE_NAME, s.f, {keyDelivery})];
    assert.deepEqual(meta(compose(KADAN_ROLE_NAME, {home: s.h, entries})), ['full', 'delivery-unclear']);
  }
});

test('5 5개 프로필 모두 3시간·24시간·7일 뒤에도 일반 우편은 summary/same-generation', () => {
  for (const profile of ROLE_PROFILES) {
    const role = `시험-${profile}`;
    const s = setup(role, profile);
    for (const elapsed of [3 * HOUR, 3 * HOUR + 1000, DAY, 7 * DAY]) {
      const old = {...s.entries[1], t: iso(NOW - elapsed)};
      const r = compose(role, {home: s.h, profile, entries: [start(role, NOW - 10 * DAY), old]});
      assert.deepEqual(meta(r), ['summary', 'same-generation'], `${profile} elapsed=${elapsed}`);
      assert.match(r.instructions, new RegExp(`common\\.md · ${profile}\\.md`));
      assert.doesNotMatch(r.instructions, /herdr 화면 확인/);
      assert.doesNotMatch(r.instructions, /3시간/);
    }
  }
});

test('6 템플릿 수정 → full/template-changed', () => {
  const s = setup(), custom = path.join(s.h, 'conductor.md');
  fs.writeFileSync(custom, '# 격리 conductor 지침 v2');
  fs.writeFileSync(path.join(s.h, 'role-instructions.json'), JSON.stringify({version: 1, templates: {conductor: custom}}));
  assert.deepEqual(meta(compose(KADAN_ROLE_NAME, {home: s.h, entries: s.entries})), ['full', 'template-changed']);
});

test('7 프로필 변경 → full/profile-changed', () => {
  const s = setup(), entries = [start(KADAN_ROLE_NAME), fullSend(KADAN_ROLE_NAME, s.f, {instructions: {mode: 'full', reason: 'x', profile: 'super', templateDigest: s.f.digest, generation: 0}})];
  assert.deepEqual(meta(compose(KADAN_ROLE_NAME, {home: s.h, entries})), ['full', 'profile-changed']);
});

test('8 같은 역할 새 start(새 대화) → full/generation-first', () => {
  const s = setup(), restarted = start(KADAN_ROLE_NAME, NOW - 300_000, {panePid: '200', conversationMode: 'new'});
  const r = compose(KADAN_ROLE_NAME, {home: s.h, entries: [...s.entries, restarted]});
  assert.deepEqual(meta(r), ['full', 'generation-first']);
  assert.equal(r.metadata.generation, 1);
});

test('9 5개 프로필 전체: 첫 우편 full/generation-first, 이후 일반 우편 summary/same-generation, 활성 발령 full/dispatch', () => {
  for (const profile of ROLE_PROFILES) {
    const role = 'kadan-시험판-' + profile;
    const h = home();
    const first = compose(role, {home: h, entries: [start(role)], profile});
    assert.deepEqual(meta(first), ['full', 'generation-first'], profile);
    assert.match(first.instructions, /herdr 화면 확인/);
    const entries = [start(role), {kind: 'send', role, keyDelivery: 'sent', t: iso(NOW - 2 * DAY),
      instructions: {mode: 'full', reason: 'generation-first', profile, templateDigest: first.metadata.templateDigest, generation: 0}}];
    const next = compose(role, {home: h, entries, profile});
    assert.deepEqual(meta(next), ['summary', 'same-generation'], profile);
    assert.match(next.instructions, new RegExp(`role-templates/${profile}\\.md`));
    assert.match(next.instructions, new RegExp(`role-templates/reference/${profile}-details\\.md`));
    assert.match(next.instructions, /상세 문서 변경은 지문에 미포함, 행동 전 직접 열람/);
    assert.doesNotMatch(next.instructions, /herdr 화면 확인/);
    if (['worker', 'reviewer'].includes(profile)) {
      assert.doesNotMatch(next.instructions, /conductor-details\.md|super-details\.md|dispatch-wait\.md|operating-contract\.md|handover\.md|SKILL\.md/);
    }
    const store = new CardStore(h);
    const c = store.create({repo: 'kadan', id: `cur-${profile}`, repoPath: h, body: '# 시험'});
    const a = store.update(c.key, {status: 'assigned', role, board: 'kadan-시험판', scope: 's', rallyId: 'r', rallyTitle: 't', rallyRound: '1', rallyStep: profile === 'reviewer' ? 'review' : 'implementation'}, {revision: c.revision, note: '배정'});
    const dispatched = compose(role, {home: h, entries, profile, taskId: a.id, mailContext: {executionKey: a.key}});
    assert.deepEqual(meta(dispatched), ['full', 'dispatch'], profile);
  }
});

test('10 raw 전송 → instructions 없음, 이력 영향 없음', () => {
  const s = setup(), raw = compose(KADAN_ROLE_NAME, {home: s.h, entries: s.entries, raw: true});
  assert.equal(raw.metadata.status, 'not-applied');
  assert.equal(raw.metadata.instructionsMode, undefined);
  const rawEntry = {kind: 'send', role: KADAN_ROLE_NAME, keyDelivery: 'sent', t: iso(NOW - 1000), roleInstructions: raw.metadata};
  assert.deepEqual(meta(compose(KADAN_ROLE_NAME, {home: s.h, entries: [...s.entries, rawEntry]})), ['summary', 'same-generation']);
});

test('11 context.unavailable(원장 손상) → full/facts-unavailable', () => {
  const s = setup();
  assert.deepEqual(meta(compose(KADAN_ROLE_NAME, {home: s.h, entries: [...s.entries, {broken: '손상'}]})), ['full', 'facts-unavailable']);
});

test('12 guardedSend 원장 줄에 instructions 객체와 keyDelivery', () => {
  const h = home(), env = {KADAN_HOME: h};
  const floor = {name: 'fake', alive: () => true, pid: () => '100', send: () => ({keyDelivery: 'sent', inputAcceptance: 'accepted'})};
  const send = () => guardedSend({floor, session: `kadan-${KADAN_ROLE_NAME}`, role: KADAN_ROLE_NAME, message: '안녕', roleProfile: 'conductor', recordedPid: '100', env,
    readEntries: () => readLedger(h), record: e => appendLedger(e, h), saveBody: () => {}});
  const prior = {kind: 'start', role: KADAN_ROLE_NAME, session: `kadan-${KADAN_ROLE_NAME}`, panePid: '100', cmd: 'x', cwd: '/x/Dev/kadan'};
  fs.mkdirSync(h, {recursive: true});
  appendLedger(prior, h);
  const first = send(), second = send();
  assert.equal(first.keyDelivery, 'sent');
  assert.deepEqual(Object.keys(first.instructions).sort(), ['generation', 'mode', 'profile', 'reason', 'templateDigest']);
  assert.deepEqual([first.instructions.mode, first.instructions.reason], ['full', 'generation-first']);
  assert.deepEqual([second.instructions.mode, second.instructions.reason], ['summary', 'same-generation']);
  assert.ok(second.bytes < first.bytes);
  const stored = readLedger(h).filter(e => e.kind === 'send');
  assert.equal(stored.at(-1).instructions.mode, 'summary');
  assert.equal(stored.at(-1).keyDelivery, 'sent');
});

test('14 다른 레포 판 conductor도 일반 우편이면 summary(conductor-summary)', () => {
  const h = home(), f = {digest: digestOf(OTHER_ROLE_NAME, h)};
  const entries = [start(OTHER_ROLE_NAME, undefined, {cwd: '/x/Dev/other-repo'}), fullSend(OTHER_ROLE_NAME, f)];
  const r = compose(OTHER_ROLE_NAME, {home: h, entries});
  assert.deepEqual(meta(r), ['summary', 'same-generation']);
  assert.match(r.instructions, /common\.md · conductor\.md/);
  assert.doesNotMatch(r.instructions, /herdr 화면 확인/);
});

test('15 판 조건이 없다: 레포 근거 없음·이름과 레포 어긋남·감독 아닌 이름도 프로필만 보고 summary', () => {
  const s = setup();
  const noRepo = [start(KADAN_ROLE_NAME, undefined, {cwd: '/x/_worktrees/kadan-foo'}), fullSend(KADAN_ROLE_NAME, s.f)];
  assert.deepEqual(meta(compose(KADAN_ROLE_NAME, {home: s.h, entries: noRepo})), ['summary', 'same-generation']);
  const mismatch = [start(KADAN_ROLE_NAME, undefined, {cwd: '/x/Dev/other-repo'}), fullSend(KADAN_ROLE_NAME, s.f)];
  assert.deepEqual(meta(compose(KADAN_ROLE_NAME, {home: s.h, entries: mismatch})), ['summary', 'same-generation']);
});

test('15b 프로필을 못 정한 역할은 지침 자체가 붙지 않고 요약도 아니다(null → 전문 경로 유지)', () => {
  const r = composeRoleInstructions({home: home(), role: '프로필모름-역할', message: '본문', entries: [], slim: true, now: NOW});
  assert.equal(r.metadata.status, 'not-applied');
  assert.equal(r.instructions, null);
  assert.throws(() => composeRoleInstructions({home: home(), role: '프로필모름-역할', profile: 'nope', entries: [], slim: true, now: NOW}));
});

function throwingFixture() {
  const h = home(), role = KADAN_ROLE_NAME, session = `kadan-${role}`;
  appendLedger({kind: 'start', role, session, panePid: '100', cmd: 'x', cwd: '/x/Dev/kadan'}, h);
  const state = {fail: null, messages: []};
  const floor = {name: 'fake', alive: () => true, pid: () => '100', send: (_s, m) => {
    state.messages.push(m);
    if (state.fail) { const e = new Error('바닥 전달 실패'); e.delivery = state.fail; throw e; }
    return {keyDelivery: 'sent', inputAcceptance: 'accepted'};
  }};
  const send = (extra = {}) => guardedSend({floor, session, role, message: '본문', roleProfile: 'conductor', recordedPid: '100',
    env: {KADAN_HOME: h}, readEntries: () => readLedger(h), record: e => appendLedger(e, h), saveBody: () => {}, ...extra});
  return {h, role, state, send};
}

test('16 던져진 not-sent·unknown 전문 실패 → 다음 일반 우편 full/delivery-unclear, 성공하면 요약으로 복귀', () => {
  for (const delivery of ['not-sent', 'unknown']) {
    const t = throwingFixture();
    assert.equal(t.send().instructions.mode, 'full');
    t.state.fail = delivery;
    const custom = path.join(t.h, 'conductor.md');
    fs.writeFileSync(custom, '# 격리 conductor 지침');
    fs.writeFileSync(path.join(t.h, 'role-instructions.json'), JSON.stringify({version: 1, templates: {conductor: custom}}));
    assert.throws(() => t.send(), e => e.delivery === delivery);
    const failed = readLedger(t.h).filter(e => e.kind === 'send-failed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].keyDelivery, delivery);
    assert.equal(failed[0].instructions.mode, 'full');
    t.state.fail = null;
    const next = t.send();
    assert.deepEqual([next.instructions.mode, next.instructions.reason], ['full', 'delivery-unclear']);
    assert.deepEqual([t.send().instructions.mode, t.send().instructions.reason], ['summary', 'same-generation']);
  }
});

test('17 실패 기록 뒤에도 template-changed는 마지막 성공 전문 기준으로 동작, 시간 경과는 요약 유지', () => {
  const t = throwingFixture();
  t.send(); t.state.fail = 'unknown';
  fs.writeFileSync(path.join(t.h, 'c.md'), '# v2');
  fs.writeFileSync(path.join(t.h, 'role-instructions.json'), JSON.stringify({version: 1, templates: {conductor: path.join(t.h, 'c.md')}}));
  assert.throws(() => t.send());
  t.state.fail = null; assert.equal(t.send().instructions.reason, 'delivery-unclear');
  fs.writeFileSync(path.join(t.h, 'c.md'), '# v3');
  assert.equal(t.send().instructions.reason, 'template-changed');
  const s = setup(), old = fullSend(KADAN_ROLE_NAME, s.f, {t: iso(NOW - 7 * DAY)});
  const failedLine = {kind: 'send-failed', role: KADAN_ROLE_NAME, keyDelivery: 'unknown', t: iso(NOW - 1000), instructions: {mode: 'full', reason: 'x', profile: 'conductor', templateDigest: s.f.digest, generation: 0}};
  assert.deepEqual(meta(compose(KADAN_ROLE_NAME, {home: s.h, entries: [start(KADAN_ROLE_NAME, NOW - 8 * DAY), old, failedLine, {...old, t: iso(NOW - 7 * DAY + 1000)}]})), ['summary', 'same-generation']);
});

test('18 raw·요약 실패는 기록하지 않고, 기록 실패는 원래 오류를 가리지 않는다', () => {
  const t = throwingFixture();
  t.send(); t.state.fail = 'not-sent';
  assert.throws(() => t.send({raw: true}), e => e.delivery === 'not-sent');
  assert.throws(() => t.send(), e => e.delivery === 'not-sent'); // 요약 시도
  assert.equal(readLedger(t.h).filter(e => e.kind === 'send-failed').length, 0);
  fs.writeFileSync(path.join(t.h, 'c.md'), '# v2');
  fs.writeFileSync(path.join(t.h, 'role-instructions.json'), JSON.stringify({version: 1, templates: {conductor: path.join(t.h, 'c.md')}}));
  assert.throws(() => t.send({record: () => { throw new Error('기록 실패'); }}), e => e.delivery === 'not-sent' && e.message === '바닥 전달 실패');
});

test('19 소비자 감사: send-failed는 우편함·발령·중복 방지·메일 영역에 잡히지 않는다', () => {
  const t = throwingFixture();
  t.state.fail = 'unknown';
  assert.throws(() => t.send());
  const all = readLedger(t.h);
  assert.equal(all.filter(e => e.kind === 'send').length, 0);
  assert.equal(all.filter(e => e.kind === 'send-failed').length, 1);
  assert.ok(!all.find(e => e.kind === 'send-failed').mailId);
  assert.equal(readMailLedger(t.h).filter(e => e.kind === 'send-failed').length, 0);
  assert.equal(readTaskLedger(t.h).filter(e => e.kind === 'send-failed').length, 0);
  assert.equal(new Mailbox(t.h, t.role).list({all: true, view: 'sent'}).length, 0);
  assert.equal(new Mailbox(t.h, t.role).list({all: true}).length, 0);
  assert.equal(findMailBySourceKeyAny(t.h, 'x'), null);
});

test('19b send-failed는 구조화된 오류 코드가 있을 때만 reason에 남기고 오류 문장은 넣지 않는다', () => {
  const t = throwingFixture();
  const coded = {name: 'fake', alive: () => true, pid: () => '100', send: () => {
    const e = new Error('전송 보류: 사람이 이 창에서 최근 입력함'); e.code = 'KADAN_HUMAN_ACTIVE'; e.delivery = 'not-sent'; throw e; }};
  assert.throws(() => t.send({floor: coded}), e => e.code === 'KADAN_HUMAN_ACTIVE');
  t.state.fail = 'unknown';
  assert.throws(() => t.send(), e => e.delivery === 'unknown' && e.code === undefined);
  const [withCode, withoutCode] = readLedger(t.h).filter(e => e.kind === 'send-failed');
  assert.equal(withCode.reason, 'KADAN_HUMAN_ACTIVE');
  assert.equal(withCode.keyDelivery, 'not-sent');
  assert.ok(!JSON.stringify(withCode).includes('최근 입력함'), '오류 문장은 남기지 않는다');
  assert.equal(Object.hasOwn(withoutCode, 'reason'), false, '코드가 없으면 칸을 만들지 않는다');
});

const RESUME_KINDS = {restartOf: {restartOf: 'x', panePid: '200'}, resume: {conversationMode: 'resume', panePid: '200'},
  inheritMail: {inheritMail: true, panePid: '200'}, restoredFrom: {restoredFrom: 'x', panePid: '200'}, secretaryResumeSource: {secretaryResumeSource: 'x', panePid: '200'}};
const generationOfRole = (entries, role) => { const g = createMailGenerations(); entries.forEach((e, i) => g.apply(e, i)); return g.generationOf(role); };

test('21 이어 연 start 다섯 종류 → 다음 일반 우편 full/resumed-generation, 세대 수 불변', () => {
  for (const [name, extra] of Object.entries(RESUME_KINDS)) {
    const s = setup(), entries = [...s.entries, start(KADAN_ROLE_NAME, NOW - 300_000, extra)];
    assert.deepEqual(meta(compose(KADAN_ROLE_NAME, {home: s.h, entries})), ['full', 'resumed-generation'], name);
    assert.equal(generationOfRole(entries, KADAN_ROLE_NAME), generationOfRole(s.entries, KADAN_ROLE_NAME), name);
  }
});

test('22 이어 열고 전문이 sent로 간 뒤 → summary/same-generation', () => {
  for (const [name, extra] of Object.entries(RESUME_KINDS)) {
    const s = setup(), entries = [...s.entries, start(KADAN_ROLE_NAME, NOW - 300_000, extra), fullSend(KADAN_ROLE_NAME, s.f, {t: iso(NOW - 60_000)})];
    assert.deepEqual(meta(compose(KADAN_ROLE_NAME, {home: s.h, entries})), ['summary', 'same-generation'], name);
  }
});

test('23 sameProcess 재사용 start → 요약 그대로, 세대 불변', () => {
  // 살아 있는 세션을 다시 연 start에는 명령이 없다(commands/start.mjs). 명령이 있으면 PID가 같아도 새 세대다.
  const s = setup(), entries = [...s.entries, start(KADAN_ROLE_NAME, NOW - 300_000, {cmd: undefined})];
  assert.deepEqual(meta(compose(KADAN_ROLE_NAME, {home: s.h, entries})), ['summary', 'same-generation']);
  assert.equal(generationOfRole(entries, KADAN_ROLE_NAME), 0);
  const relaunched = [...s.entries, start(KADAN_ROLE_NAME, NOW - 300_000)];
  assert.deepEqual(meta(compose(KADAN_ROLE_NAME, {home: s.h, entries: relaunched})), ['full', 'generation-first']);
  const both = [...s.entries, start(KADAN_ROLE_NAME, NOW - 300_000, {cmd: undefined, restartOf: 'x'})];
  assert.deepEqual(meta(compose(KADAN_ROLE_NAME, {home: s.h, entries: both})), ['summary', 'same-generation']);
});

test('24 new·fork start → generation-first(resumed-generation 아님)', () => {
  for (const mode of ['new', 'fork']) {
    const s = setup(), entries = [...s.entries, start(KADAN_ROLE_NAME, NOW - 300_000, {panePid: '200', conversationMode: mode})];
    const r = compose(KADAN_ROLE_NAME, {home: s.h, entries});
    assert.deepEqual(meta(r), ['full', 'generation-first'], mode);
    assert.equal(r.metadata.generation, 1);
  }
});

test('25 restart(첫 안내 없음) → 다음 일반 우편 full/resumed-generation, 전문 실패면 delivery-unclear', () => {
  const t = throwingFixture();
  assert.equal(t.send().instructions.mode, 'full');
  assert.equal(t.send().instructions.mode, 'summary');
  appendLedger(start(t.role, Date.now(), {restartOf: 'x', panePid: '200', cwd: '/x/Dev/kadan'}), t.h);
  const floorPid = {name: 'fake', alive: () => true, pid: () => '200', send: () => ({keyDelivery: 'sent', inputAcceptance: 'accepted'})};
  const sendAfter = (extra = {}) => guardedSend({floor: floorPid, session: `kadan-${t.role}`, role: t.role, message: '본문', roleProfile: 'conductor', recordedPid: '200',
    env: {KADAN_HOME: t.h}, readEntries: () => readLedger(t.h), record: e => appendLedger(e, t.h), saveBody: () => {}, ...extra});
  const failing = {...floorPid, send: () => { const e = new Error('바닥 전달 실패'); e.delivery = 'unknown'; throw e; }};
  assert.throws(() => sendAfter({floor: failing}), e => e.delivery === 'unknown');
  const failed = readLedger(t.h).filter(e => e.kind === 'send-failed').at(-1);
  assert.equal(failed.instructions.reason, 'resumed-generation');
  const next = sendAfter();
  assert.deepEqual([next.instructions.mode, next.instructions.reason], ['full', 'delivery-unclear']);
  assert.equal(sendAfter().instructions.mode, 'summary');
});

const SUPER_ROLE = '시험판-슈퍼';
function superSetup(role = SUPER_ROLE) { return setup(role, 'super'); }

test('26 super: 일반 우편 → summary/same-generation(super-summary 내용·super.md·상세 경로)', () => {
  const s = superSetup(), r = compose(SUPER_ROLE, {home: s.h, entries: s.entries, profile: 'super'});
  assert.deepEqual(meta(r), ['summary', 'same-generation']);
  assert.match(r.instructions, /common\.md · super\.md/);
  assert.match(r.instructions, /role-templates\/super\.md/);
  assert.match(r.instructions, /role-templates\/reference\/super-details\.md/);
  assert.doesNotMatch(r.instructions, /herdr 화면 확인/);
});

test('27 super: 첫 우편·전달 불명확·템플릿 변경 → full, 3시간·7일 경과 → summary/same-generation', () => {
  const s = superSetup();
  assert.deepEqual(meta(compose(SUPER_ROLE, {entries: [start(SUPER_ROLE)], profile: 'super'})), ['full', 'generation-first']);
  const unclear = [start(SUPER_ROLE), {...s.entries[1], keyDelivery: 'unknown'}];
  assert.deepEqual(meta(compose(SUPER_ROLE, {home: s.h, entries: unclear, profile: 'super'})), ['full', 'delivery-unclear']);
  const old = [start(SUPER_ROLE, NOW - 8 * DAY), {...s.entries[1], t: iso(NOW - 7 * DAY)}];
  assert.deepEqual(meta(compose(SUPER_ROLE, {home: s.h, entries: old, profile: 'super'})), ['summary', 'same-generation']);
  const custom = path.join(s.h, 'super.md');
  fs.writeFileSync(custom, '# 격리 super 지침 v2');
  fs.writeFileSync(path.join(s.h, 'role-instructions.json'), JSON.stringify({version: 1, templates: {super: custom}}));
  assert.deepEqual(meta(compose(SUPER_ROLE, {home: s.h, entries: s.entries, profile: 'super'})), ['full', 'template-changed']);
});

test('28 다른 판 super 역할도 summary/same-generation, 이름 특례 없음', () => {
  for (const role of ['다른판-슈퍼', '임시-슈퍼']) {
    const s = superSetup(role), r = compose(role, {home: s.h, entries: s.entries, profile: 'super'});
    assert.deepEqual(meta(r), ['summary', 'same-generation']);
    assert.match(r.instructions, /common\.md · super\.md/);
  }
});

test('29 templateDigest는 핵심 본문 2개만 해시(요약·상세 미포함) · 실제 Mailbox.read()는 같은 세대 full 뒤에도 항상 full/not-slim', () => {
  const h = home();
  createDatabase(h);
  writeStorageMarker(h, 'sqlite');
  const first = composeRoleInstructions({home: h, role: SUPER_ROLE, profile: 'super', entries: [start(SUPER_ROLE)], slim: true, now: NOW});
  const a = first.metadata;
  assert.deepEqual(a.templates.map(t => t.name), ['common', 'super']);
  const expectedDigest = createHash('sha256').update(JSON.stringify(a.templates.map(t => [t.name, createHash('sha256').update(fs.readFileSync(t.path)).digest('hex')]))).digest('hex');
  assert.equal(a.templateDigest, expectedDigest);
  assert.ok(a.templates.every(t => !t.path.includes('/reference/') && !t.path.endsWith('-summary.md')));
  // 같은 세대에 이미 full 전송 기록이 있어 일반 우편(slim:true)은 summary가 되는 상태에서도 실제 Mailbox.read()는 full/not-slim을 반환한다.
  appendLedger({...start(SUPER_ROLE), roleProfile: 'super'}, h);
  appendLedger({kind: 'send', role: SUPER_ROLE, keyDelivery: 'sent', t: iso(NOW - 1000),
    instructions: {mode: 'full', reason: 'generation-first', profile: 'super', templateDigest: a.templateDigest, generation: 0}}, h);
  const slimCheck = composeRoleInstructions({home: h, role: SUPER_ROLE, profile: 'super', entries: readLedger(h), slim: true, now: NOW});
  assert.deepEqual(meta(slimCheck), ['summary', 'same-generation']);
  const mailbox = new Mailbox(h, SUPER_ROLE);
  const stored = mailbox.send({by: '발신', message: '보관 편지'});
  const read = mailbox.read(stored.mailId);
  assert.equal(read.roleInstructions.instructionsMode, 'full');
  assert.equal(read.roleInstructions.instructionsReason, 'not-slim');
  assert.match(read.receiverInstructions, /herdr 화면 확인/);
});
