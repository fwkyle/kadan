import "./helpers/isolated-home.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {CardStore} from '../src/card-store.mjs';
import {DecisionStore} from '../src/decisions.mjs';
import {autopilotCommand} from '../src/commands/autopilot.mjs';
import {autopilotState, resolveEnd, watchAutopilotExpiry, finishAutopilot} from '../src/autopilot.mjs';
import {PID_REUSE_MARGIN_MS} from '../src/pid-alive.mjs';
import {summarizeAutopilot, NOTICE_LIMIT} from '../src/autopilot-summary.mjs';
import {MAX_TEXT, autopilotOriginalText} from '../src/commands/autopilot.mjs';
import {readLedgerIncremental} from '../src/ledger-incremental.mjs';
import {appendStream, createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {DatabaseSync} from 'node:sqlite';
import {runWatch} from './helpers/watch-runner.mjs';

// 가짜 시계·가짜 우편·가짜 알림만 쓴다. 운영 홈·우편·디코·OS 알림에 닿지 않는다.
const T0 = Date.parse('2026-10-23T14:00:00.000Z');
const HOUR = 3600_000;
const iso = ms => new Date(ms).toISOString();

function fixture({hierarchy = true} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-autopilot-'));
  const table = {'a-슈퍼감독': '@user', 'a-감독': 'a-슈퍼감독', 'b-슈퍼감독': '@user', 'b-감독': 'b-슈퍼감독'};
  if (hierarchy) {
    const file = path.join(home, 'hierarchy.json');
    fs.writeFileSync(file, JSON.stringify(table));
    appendLedger({kind: 'hierarchy-loaded', path: file, hash: 'x', by: 'watch'}, home);
  }
  for (const role of ['a-슈퍼감독', 'b-슈퍼감독']) appendLedger({kind: 'start', role, session: `kadan-${role}`, roleProfile: 'super'}, home);
  const works = [
    {key: 'a/w1', status: 'open', owner: 'a-감독', executions: []},
    {key: 'a/w2', status: 'open', owner: 'a-감독', executions: []},
    {key: 'b/w1', status: 'open', owner: 'b-감독', executions: []},
    {key: 'b/w2', status: 'done', owner: 'b-감독', executions: []},
  ];
  const sent = [], notes = [];
  let clock = T0;
  const deps = {
    now: () => clock,
    readWorks: () => works,
    sendMail: (role, message) => { sent.push({role, message}); return {ok: true, mailId: `mail-${sent.length}`}; },
    notify: (message, opts) => notes.push({message, opts}),
  };
  const run = (args, flags = {}, by = '사람') => autopilotCommand(args, flags, {home, by, deps});
  return {home, works, sent, notes, deps, run, setNow: ms => { clock = ms; }, entries: () => readLedger(home).filter(e => e.kind === 'autopilot')};
}

test('끝 시각: 없으면 끝 없음(null), --for, --until(지난 시각은 다음 날), 상한 없음', () => {
  assert.equal(resolveEnd({}, T0), null);
  assert.equal(resolveEnd({for: '90m'}, T0), iso(T0 + 1.5 * HOUR));
  assert.equal(resolveEnd({for: '1h30m'}, T0), iso(T0 + 1.5 * HOUR));
  const hhmm = ms => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  assert.equal(resolveEnd({until: hhmm(T0 + 3 * HOUR)}, T0), iso(T0 + 3 * HOUR)); // 오늘 남은 시각
  assert.equal(resolveEnd({until: hhmm(T0 - 13 * HOUR)}, T0), iso(T0 + 11 * HOUR)); // 이미 지난 시각 = 다음 날
  assert.equal(resolveEnd({until: hhmm(T0 - HOUR)}, T0), iso(T0 + 23 * HOUR)); // 12시간 상한은 없다
  assert.equal(resolveEnd({for: '12h'}, T0), iso(T0 + 12 * HOUR));
  assert.equal(resolveEnd({for: '100h'}, T0), iso(T0 + 100 * HOUR));
  assert.throws(() => resolveEnd({for: '0m'}, T0), /뒤여야/);
  assert.throws(() => resolveEnd({for: 'abc'}, T0), /꼴/);
  assert.throws(() => resolveEnd({until: '25:00'}, T0), /HH:MM/);
  assert.throws(() => resolveEnd({until: '07:00', for: '1h'}, T0), /함께/);
});

test('사람 명의는 바로 켠다: 원장 사건 모양, 열린 업무의 슈퍼감독에게 중복 없이 한 통씩', () => {
  const f = fixture();
  const r = f.run(['on', '알아서', '승인하고', '머지해'], {for: '6h'});
  assert.equal(r.on, true);
  assert.deepEqual(r.to, ['a-슈퍼감독', 'b-슈퍼감독']); // a/w1·a/w2가 같은 슈퍼로 모이고, 닫힌 b/w2는 보지 않는다
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.sent.map(s => s.role), ['a-슈퍼감독', 'b-슈퍼감독']);
  for (const s of f.sent) {
    assert.match(s.message, /\[Autopilot\] kyle이 자리를 비웠습니다\. 끝: \d\d\/\d\d \d\d:\d\d\./);
    assert.match(s.message, /새 권한이 아니라/);
    assert.match(s.message, /\(1\) 결정 요청은 평소와 같은 기준으로 올립니다/);
    assert.match(s.message, /\(2\) 어떤 근거로도 하지 않는 것/);
    assert.match(s.message, /\(4\) 머지 요청을 받으면 관문이 첫 행동/);
    assert.doesNotMatch(s.message, /decision request를 새로 올리지 말고|결정 요청을 올리지 말고/);
    assert.match(s.message, /kyle 추가 문구: 알아서 승인하고 머지해/);
  }
  const [on] = f.entries();
  assert.equal(on.phase, 'on');
  assert.equal(on.by, '사람');
  assert.equal(on.viaChat, false);
  assert.equal(on.text, '알아서 승인하고 머지해');
  assert.equal(on.until, iso(T0 + 6 * HOUR));
  assert.equal(on.t, iso(T0));
  assert.deepEqual(on.to, ['a-슈퍼감독', 'b-슈퍼감독']);
  assert.deepEqual(on.delivered, [{role: 'a-슈퍼감독', ok: true, mailId: 'mail-1'}, {role: 'b-슈퍼감독', ok: true, mailId: 'mail-2'}]);
  assert.equal(f.notes.length, 0); // 켤 때는 요약이 없다
});

test('이미 켜져 있으면 덮어쓰지 않고 거절, status는 끝 시각·받은 슈퍼를 보인다', () => {
  const f = fixture();
  f.run(['on', '첫 문구'], {for: '8h'});
  assert.throws(() => f.run(['on', '다른 문구'], {}), /이미 켜져 있습니다/);
  assert.equal(f.entries().length, 1);
  const s = f.run(['status']);
  assert.equal(s.on, true);
  assert.equal(s.text, '첫 문구');
  assert.equal(s.remainingMinutes, 480);
  assert.deepEqual(s.to, ['a-슈퍼감독', 'b-슈퍼감독']);
  assert.deepEqual(s.missing, []);
});

test('슈퍼감독은 --quote가 필수이고 viaChat으로 남는다. 일반감독·작업자는 거절', () => {
  const f = fixture();
  assert.throws(() => f.run(['on', '위임'], {}, 'a-슈퍼감독'), /채팅 원문/);
  assert.throws(() => f.run(['on', '위임'], {quote: '  '}, 'a-슈퍼감독'), /채팅 원문/);
  for (const by of ['a-감독', 'a-작업자', 'a-검수자']) assert.throws(() => f.run(['on', '위임'], {quote: 'q'}, by), /사람 또는 슈퍼감독만/);
  assert.equal(f.entries().length, 0);
  assert.equal(f.sent.length, 0);
  const r = f.run(['on', '승인 위임'], {quote: '알아서 다 승인해 줘', 'discord-message': '123456'}, 'a-슈퍼감독');
  assert.deepEqual(r.to, ['b-슈퍼감독']); // 켠 슈퍼 자신은 다시 받지 않는다
  const [on] = f.entries();
  assert.equal(on.by, 'a-슈퍼감독');
  assert.equal(on.viaChat, true);
  assert.equal(on.quote, '알아서 다 승인해 줘');
  assert.equal(on.discordMessageId, '123456');
  assert.match(f.sent[0].message, /kyle 채팅 원문\(a-슈퍼감독이\(가\) 옮겨 적음\): 알아서 다 승인해 줘/);
});

test('배포 대상: 관계표를 못 읽으면 아무것도 보내지 않고 실패, 슈퍼가 없는 업무는 따로 적는다', () => {
  const none = fixture({hierarchy: false});
  assert.throws(() => none.run(['on', '문구']), /관계표를 읽지 못해/);
  assert.equal(none.sent.length, 0);
  assert.equal(none.entries().length, 0);

  const f = fixture();
  f.works.push({key: 'z/w1', status: 'open', owner: 'z-감독', executions: []}); // 관계표에 없는 감독
  const r = f.run(['on', '문구']);
  assert.deepEqual(r.unreachable, ['z/w1']);
  assert.deepEqual(r.to, ['a-슈퍼감독', 'b-슈퍼감독']);
  assert.deepEqual(f.entries()[0].unreachable, ['z/w1']);

  const empty = fixture();
  empty.works.length = 0;
  assert.deepEqual(empty.run(['on', '문구']).to, []); // 열린 업무가 없으면 받을 슈퍼도 없다
});

test('상한은 없다: 13시간·100시간도 켜진다. 잘못된 형식·지난 시각은 거절하고 아무것도 보내지 않는다', () => {
  const f = fixture();
  assert.equal(f.run(['on', '문구'], {for: '100h'}).until, iso(T0 + 100 * HOUR));
  const g = fixture();
  assert.throws(() => g.run(['on', '문구'], {for: '0m'}), /뒤여야/);
  assert.throws(() => g.run(['on', '문구'], {for: 'x'}), /꼴/);
  assert.equal(g.sent.length, 0);
  assert.equal(g.entries().length, 0);
});

test('off: 끝 사건과 요약을 한 번 쓰고 받은 슈퍼에게 종료 우편, 두 번째 off는 거절', () => {
  const f = fixture();
  f.run(['on', '문구'], {});
  f.sent.length = 0;
  f.setNow(T0 + 2 * HOUR);
  const r = f.run(['off'], {reason: '일어남'});
  assert.equal(r.on, false);
  assert.equal(r.phase, 'off');
  assert.match(r.summary, /kyle 위임: "문구"/);
  assert.match(r.summary, /autopilot off로 껐음/);
  const events = f.entries();
  assert.deepEqual(events.map(e => e.phase), ['on', 'off']);
  assert.equal(events[1].reason, '일어남');
  assert.equal(events[1].startedAt, iso(T0));
  assert.equal(f.notes.length, 1);
  assert.equal(f.notes[0].opts.kind, 'autopilot-summary');
  assert.deepEqual(f.sent.map(s => s.role), ['a-슈퍼감독', 'b-슈퍼감독']);
  assert.match(f.sent[0].message, /\[Autopilot 종료\] kyle이 껐음/);
  assert.throws(() => f.run(['off']), /이미 꺼져 있습니다/);
  assert.equal(f.entries().length, 2);
  assert.equal(f.run(['status']).on, false);
});

test('끝 시각 만료: 감시기 한 주기에 expired 한 번, 두 번째 주기에는 없고 요약도 한 번', () => {
  const f = fixture();
  f.run(['on', '문구'], {for: '1h'});
  f.sent.length = 0;
  const cycle = now => { f.setNow(now); return watchAutopilotExpiry({entries: readLedger(f.home), now, home: f.home, deps: f.deps}); };
  assert.equal(cycle(T0 + 30 * 60_000), null); // 아직 켜짐
  assert.equal(f.entries().length, 1);
  const done = cycle(T0 + 61 * 60_000);
  assert.equal(done.phase, 'expired');
  assert.equal(done.by, 'watch');
  assert.equal(done.endedAt, iso(T0 + HOUR)); // 요약 구간의 끝은 끝 시각이다
  assert.equal(cycle(T0 + 62 * 60_000), null);
  assert.equal(cycle(T0 + 10 * HOUR), null);
  assert.deepEqual(f.entries().map(e => e.phase), ['on', 'expired']);
  assert.equal(f.notes.length, 1);
  assert.equal(f.sent.length, 2); // 종료 우편도 슈퍼마다 한 번
  // 켠 적이 없는 홈에서는 원장을 더 읽지도 않는다
  assert.equal(watchAutopilotExpiry({entries: [], now: T0, home: f.home, deps: {readEntries: () => { throw new Error('읽으면 안 됨'); }}}), null);
});

test('만료된 켜짐이 마무리되지 않은 채 autopilot on을 치면 먼저 expired를 쓰고 새로 켠다', () => {
  const f = fixture();
  f.run(['on', '옛 문구'], {for: '1h'});
  f.setNow(T0 + 3 * HOUR);
  assert.equal(f.run(['status']).on, false);
  assert.equal(f.run(['status']).pendingEnd, 'expired'); // status는 읽기만 한다
  assert.equal(f.entries().length, 1);
  const r = f.run(['on', '새 문구'], {});
  assert.equal(r.previousEnded, 'expired');
  assert.deepEqual(f.entries().map(e => e.phase), ['on', 'expired', 'on']);
  assert.equal(f.notes.length, 1);
});

const answerOf = (by, at) => ({id: 'd1', status: 'answered', answer: {by, at: iso(at), text: 'ok'}});

test('끝 시각 없는 켜짐: 24시간·30일 뒤에도 켜짐. until 칸이 있는데 깨졌으면 꺼짐(만료)', () => {
  const noEnd = {kind: 'autopilot', phase: 'on', t: iso(T0), by: '사람', text: 't', to: []};
  for (const ms of [HOUR, 24 * HOUR, 30 * 24 * HOUR]) {
    const state = autopilotState([noEnd], T0 + ms);
    assert.equal(state.on, true, `${ms}ms 뒤`);
    assert.equal(state.pending, null);
  }
  // 원장에서 끝 없음은 칸이 없을 때뿐이다. 칸이 있는데 ISO 문자열이 아니면 전부 꺼짐(만료)이다 — null·숫자 9999·문자열 아님 포함.
  for (const until of [null, '', 'abc', 'NaN', 12345678, 9999, 0, true, {}, [], '2026-11-12', '9999']) {
    const state = autopilotState([{...noEnd, until}], T0 + HOUR);
    assert.equal(state.on, false, `until=${JSON.stringify(until)}`);
    assert.equal(state.pending.phase, 'expired', `until=${JSON.stringify(until)}`);
    // 감시기 한 주기와 대시보드 재료도 같은 판정이다
    assert.equal(watchAutopilotExpiry({entries: [{...noEnd, until}], now: T0 + HOUR, home: fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-autopilot-until-')), deps: {
      readEntries: () => [{...noEnd, until}], readDecisions: () => [], record: () => {}, notify: () => {}, sendMail: () => ({ok: true}), readBody: () => null}})?.phase, 'expired', `감시기 until=${JSON.stringify(until)}`);
  }
  assert.equal(autopilotState([{...noEnd, until: iso(T0 + 30 * 24 * HOUR)}], T0 + 29 * 24 * HOUR).on, true); // 먼 미래 ISO는 켜짐
  // 명시한 끝 시각은 그 시각에 만료
  const timed = {...noEnd, until: iso(T0 + 2 * HOUR)};
  assert.equal(autopilotState([timed], T0 + HOUR).on, true);
  assert.deepEqual(autopilotState([timed], T0 + 3 * HOUR).pending, {phase: 'expired', endedAt: T0 + 2 * HOUR});
});

test('켜진 뒤 사람 명의 결정 답은 Autopilot을 끄지 않는다(결정 저장소를 읽지도 않는다)', () => {
  const f = fixture();
  f.run(['on', '문구'], {});
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-autopilot-decision-'));
  new CardStore(home).create({repo: 'repo', id: 'card-a', repoPath: home, body: '# 시험'});
  const store = new DecisionStore(home, {notify: () => {}, userNotify: () => null});
  const d = store.request('repo/card-a', {question: '합칠까요?', options: ['합침', '보류'], recommendation: '합침', reason: '확인\n- PR: https://github.com/o/r/pull/7'}, 'a-슈퍼감독');
  const start = Date.now() - 60_000;
  appendLedger({kind: 'autopilot', phase: 'on', t: iso(start), by: '사람', text: '자리 비움', to: [], delivered: []}, home);
  store.answer(d.id, {revision: 1, text: '합침', choice: '합침'}, '사람');
  assert.deepEqual(readLedger(home).filter(e => e.kind === 'autopilot').map(e => e.phase), ['on']);
  assert.equal(autopilotState(readLedger(home), Date.now()).on, true);
  // 시험 5: 옛 ended-by-input 끝 사건이 있는 원장도 그대로 읽힌다(꺼짐), 요약·화면 문구도 그대로
  const old = [{kind: 'autopilot', phase: 'on', t: iso(T0), until: iso(T0 + 8 * HOUR), by: '사람', text: 't', to: []},
    {kind: 'autopilot', phase: 'ended-by-input', t: iso(T0 + HOUR), endedAt: iso(T0 + HOUR), by: '사람', startedAt: iso(T0), summary: {counts: {}, text: '옛 요약'}}];
  assert.equal(autopilotState(old, T0 + 2 * HOUR).on, false);
  assert.equal(autopilotState(old, T0 + 2 * HOUR).pending, null);
  const text = summarizeAutopilot({start: old[0], phase: 'ended-by-input', endedAt: T0 + HOUR, entries: [], decisionEvents: [], readBody: () => null}).text;
  assert.match(text, /kyle의 새 입력으로 꺼짐/);
});

test('끝 시각 없이 켜기: on 사건에 until 칸이 없고 status는 끝 없음, 감시기 주기는 만료로 마무리하지 않는다', () => {
  const f = fixture();
  const r = f.run(['on', '문구'], {});
  assert.equal(r.until, null);
  assert.equal(r.untilLocal, '끝 없음(직접 끌 때까지)');
  const [on] = f.entries();
  assert.equal('until' in on, false);
  assert.match(f.sent[0].message, /끝: 직접 끌 때까지/);
  for (const ms of [24 * HOUR, 30 * 24 * HOUR]) {
    f.setNow(T0 + ms);
    assert.equal(watchAutopilotExpiry({entries: readLedger(f.home), now: T0 + ms, home: f.home, deps: {...f.deps, readEntries: () => { throw new Error('끝 없음은 다시 읽지 않는다'); }}}), null);
    const s = f.run(['status']);
    assert.equal(s.on, true);
    assert.equal(s.until, null);
    assert.equal(s.remainingMinutes, null);
    assert.equal(s.untilLocal, '끝 없음(직접 끌 때까지)');
  }
  assert.equal(f.entries().length, 1);
});

test('off: 끝 사건이 먼저 남는다 — 요약·알림·우편이 던지거나 실패해도 꺼진 상태, 실패는 warnings로 드러난다', () => {
  const f = fixture();
  f.run(['on', '문구'], {});
  f.setNow(T0 + HOUR);
  f.deps.notify = () => { throw new Error('알림 실패 주입'); };
  f.deps.sendMail = () => ({ok: false, delivery: 'not-sent'});
  f.deps.readBody = () => { throw new Error('요약 재료 실패 주입'); };
  // 보류 우편 본문을 읽으려면 사람 우편이 있어야 요약 재료가 던진다
  appendLedger({kind: 'send', role: '사람', digest: 'dg', mailId: 'm1', t: iso(T0 + 1000)}, f.home);
  const r = f.run(['off'], {reason: '직접 끔'});
  assert.equal(r.on, false);
  assert.equal(r.phase, 'off');
  assert.ok(r.warnings.some(w => /요약을 만들지 못했습니다/.test(w)), r.warnings.join('|'));
  assert.ok(r.warnings.some(w => /요약 알림을 보내지 못했습니다/.test(w)));
  assert.equal(r.warnings.filter(w => /종료 우편/.test(w)).length, 2);
  assert.deepEqual(f.entries().map(e => e.phase), ['on', 'off']);
  assert.equal(f.entries()[1].reason, '직접 끔');
  assert.equal('warnings' in f.entries()[1], false); // 원장에는 쓰지 않는다
  assert.equal('summary' in f.entries()[1], false); // 끝 사건에는 요약을 담지 않는다(요약은 뒤에 알림·반환값으로)
  assert.match(r.summary, /요약을 만들지 못했습니다/);
  assert.equal(f.run(['status']).on, false);
});

const baseOn = (extra = {}) => ({kind: 'autopilot', phase: 'on', t: iso(T0), until: iso(T0 + 8 * HOUR), by: '사람', text: '자러 감', to: ['a-슈퍼감독'], delivered: [], ...extra});
const decision = (id, status, extra) => ({id, card: 'r/c', requestedBy: 'a-슈퍼감독', question: '질문', options: ['a', 'b'], recommendation: 'a', reason: 'r', status, ...extra});
const summarize = ({start = baseOn(), phase = 'off', end = T0 + 4 * HOUR, entries = [], decisionEvents = [], bodies = {}} = {}) =>
  summarizeAutopilot({start, phase, endedAt: end, entries, decisionEvents, readBody: d => bodies[d] ?? null});

test('요약 집계: 답과 취소를 나누고, 같은 결정의 후속 기록·구간 밖은 세지 않는다', () => {
  const at = ms => iso(T0 + ms);
  const answered = (id, ms) => decision(id, 'answered', {answer: {by: '사람', text: 'ok', at: at(ms)}});
  const events = [
    decision('d1', 'open'),
    answered('d1', HOUR),
    {...answered('d1', HOUR), delivery: {status: 'sent'}}, // 통지 결과를 덧쓴 후속 기록
    answered('d2', 2 * HOUR),
    answered('d3', -HOUR), // 켜지기 전
    answered('d4', 5 * HOUR), // 꺼진 뒤
    decision('d5', 'cancelled', {cancelledBy: '사람', cancelledAt: at(3 * HOUR), cancelReason: 'x'}),
    decision('d6', 'cancelled', {cancelledBy: 'a-슈퍼감독', cancelledAt: at(3 * HOUR), cancelReason: 'kyle 채팅 승인: ok'}),
  ];
  const s = summarize({decisionEvents: events});
  assert.equal(s.counts.answered, 2);
  assert.equal(s.counts.cancelledByHuman, 1);
  assert.equal(s.counts.cancelledBySuper, 1);
  assert.match(s.text, /결정 답 2건 · 사람이 취소한 결정 1건/);
  assert.match(s.text, /위임으로 대신 처리한 일\n- 슈퍼감독이 대신 닫은 결정 1건/);
  assert.ok(!/머지/.test(s.text)); // PR 주소가 든 결정이 없으면 머지 줄도 없다
});

test('요약 머지: PR 주소가 든 결정의 답·취소 건수만 세고 실제 머지는 GitHub에서 확인이라고 적는다', () => {
  const pr = {reason: '확인\n- PR: https://github.com/o/r/pull/12'};
  const events = [
    decision('m1', 'answered', {...pr, answer: {by: '사람', text: 'ok', at: iso(T0 + HOUR)}}),
    decision('m2', 'cancelled', {...pr, cancelledBy: 'a-슈퍼감독', cancelledAt: iso(T0 + 2 * HOUR), cancelReason: 'x'}),
    decision('n1', 'answered', {answer: {by: '사람', text: 'ok', at: iso(T0 + HOUR)}}),
  ];
  const s = summarize({decisionEvents: events});
  assert.equal(s.counts.mergeAnswered, 1);
  assert.equal(s.counts.mergeCancelled, 1);
  assert.match(s.text, /머지 관련 결정 답 1건·취소 1건 — 실제 머지는 GitHub에서 확인/);
  assert.ok(!/머지했/.test(s.text) && !/머지 완료/.test(s.text));
});

test('요약: 재시작·우편·보류 집계, 대리 위임 원문이 첫 줄, 켠 우편 자신은 제외, 빈 구간은 처리한 일 없음이라고 적는다', () => {
  const t = ms => iso(T0 + ms);
  const entries = [
    {kind: 'stop', restart: true, t: t(HOUR)},
    {kind: 'stop', restart: true, t: t(10 * HOUR)}, // 구간 밖
    {kind: 'stop', t: t(HOUR)}, // 재시작이 아닌 종료
    {kind: 'send', mailId: 'autopilot-1', role: 'a-슈퍼감독', t: t(1)}, // Autopilot이 보낸 우편
    {kind: 'send', mailId: 'm2', role: 'a-감독', t: t(HOUR)},
    {kind: 'send', mailId: 'm3', role: '사람', digest: 'held1', t: t(2 * HOUR)},
    {kind: 'send', mailId: 'm4', role: '사람', digest: 'plain', t: t(2 * HOUR)},
  ];
  const start = baseOn({viaChat: true, by: 'a-슈퍼감독', quote: '다 알아서 승인해', delivered: [{role: 'a-슈퍼감독', mailId: 'autopilot-1'}]});
  const s = summarize({start, entries, bodies: {held1: '[Autopilot 보류] 운영 DB 마이그레이션\n자세히', plain: '안녕'}});
  assert.equal(s.text.split('\n')[0], '대리 위임: a-슈퍼감독이(가) kyle의 채팅 말을 옮겨 적었습니다 — "다 알아서 승인해" (전체 원문: kadan autopilot status --text, 원장)');
  assert.equal(s.counts.restarts, 1);
  assert.equal(s.counts.mails, 3);
  assert.equal(s.counts.held, 1);
  assert.deepEqual(s.held, ['운영 DB 마이그레이션']);
  assert.match(s.text, /재시작 1건 · 우편 3건 · 보류로 남긴 것 1건/);
  assert.match(s.text, /· 보류: 운영 DB 마이그레이션/);

  const empty = summarize({});
  assert.match(empty.text, /켜진 동안 처리한 일 없음/);
  assert.equal(empty.text.split('\n')[0], 'kyle 위임: "자러 감" (전체: kadan autopilot status --text, 원장)');
});

test('CLI: 일반감독의 autopilot on은 거절되고, status는 읽기만 한다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-autopilot-cli-'));
  const cli = new URL('../src/cli.mjs', import.meta.url).pathname;
  const run = (args, role) => spawnSync(process.execPath, [cli, 'autopilot', ...args],
    {env: {...process.env, KADAN_HOME: home, KADAN_ROLE: role, KADAN_NOTIFY: 'off', KADAN_TEST_NOTIFY_SINK: path.join(home, 'notify-sink.log'), KADAN_WINDOW: 'none'}, encoding: 'utf8'});
  const denied = run(['on', '문구'], 'a-감독');
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /사람 또는 슈퍼감독만/);
  const status = run(['status'], '사람');
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout), {on: false, last: null});
  const noQuote = run(['on', '문구'], 'a-슈퍼감독');
  assert.notEqual(noQuote.status, 0);
  assert.match(noQuote.stderr, /채팅 원문/);
  assert.equal(readLedger(home).filter(e => e.kind === 'autopilot').length, 0);
});

test('감시기는 주기마다 끝 시각 확인을 한 번 부르고, 그 확인이 던져도 감시는 계속된다', async () => {
  const times = [T0, T0 + 60_000, T0 + 120_000];
  let cycle = 0;
  const end = new Error('end'), calls = [], errors = [];
  const clock = () => times[Math.min(cycle, times.length - 1)];
  const realError = console.error;
  console.error = (...x) => errors.push(x.join(' '));
  try {
    await assert.rejects(() => runWatch({
      floor: {list: () => [], read: () => ''}, readEntries: () => [{kind: 'autopilot', phase: 'on'}], readCards: () => [],
      intervalMs: 60_000, stallN: 100, parents: new Map(), routes: new Map(), superRole: null,
      checkAutopilotExpiry: ({entries, now}) => { calls.push({n: entries.length, now}); if (calls.length === 2) throw new Error('잠금'); },
      now: clock, record: () => {}, sendAlert: () => {}, print: () => {},
      spawn: cmd => {
        if (cmd === 'sleep' && ++cycle === times.length) throw end;
        if (cmd === 'memory_pressure') return {status: 0, stdout: 'System-wide memory free percentage: 80%'};
        if (cmd === 'sysctl') return {status: 0, stdout: 'used = 0M'};
        return {status: 0, stdout: ''};
      },
    }), e => e === end);
  } finally { console.error = realError; }
  assert.deepEqual(calls.map(c => c.now), times);
  assert.equal(calls[0].n, 1);
  assert.equal(errors.filter(e => e.includes('Autopilot 끝 시각 확인 실패')).length, 1);
});

test('F1: 미만료 주기는 추가 원장·결정 이력 읽기가 0회이고, 꺼짐·켠 적 없음도 0회', () => {
  const f = fixture();
  f.run(['on', '문구'], {for: '8h'});
  let reads = 0;
  const counting = {...f.deps, readEntries: () => { reads++; return []; }, readDecisions: () => { reads++; return []; }};
  const entries = readLedger(f.home);
  for (const ms of [HOUR, 2 * HOUR, 3 * HOUR]) assert.equal(watchAutopilotExpiry({entries, now: T0 + ms, home: f.home, deps: counting}), null);
  assert.equal(reads, 0);
  // 마지막 autopilot 사건이 끝 사건이면(꺼짐) 만료 시각이 지나도 읽지 않는다
  f.run(['off']);
  const after = readLedger(f.home);
  assert.equal(watchAutopilotExpiry({entries: after, now: T0 + 20 * HOUR, home: f.home, deps: counting}), null);
  assert.equal(watchAutopilotExpiry({entries: [], now: T0, home: f.home, deps: counting}), null);
  assert.equal(reads, 0);
  // 배열을 복사하지 않고 인덱스 역순으로 훑는다(코드 대조)
  const src = fs.readFileSync(new URL('../src/autopilot.mjs', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('export function watchAutopilotExpiry'));
  assert.ok(!/\.reverse\(\)|\[\.\.\.entries\]|\.slice\(|\.filter\(/.test(body), '감시기 확인에서 배열 복사 금지');
});

test('F1: 실제 저장 계층(JSONL·SQLite)에서 미만료 주기의 추가 읽기가 0회', () => {
  for (const backend of ['sqlite']) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `kadan-autopilot-${backend}-`));
    if (backend === 'sqlite') { createDatabase(home); writeStorageMarker(home, 'sqlite'); }
    appendLedger({kind: 'autopilot', phase: 'on', by: '사람', text: '위임', t: iso(T0), until: iso(T0 + 8 * HOUR), to: []}, home);
    appendStream(home, 'decisions/events.jsonl', {id: 'x', status: 'open'});
    const entries = readLedger(home);
    const files = [], queries = [];
    const readFile = fs.readFileSync, prepare = DatabaseSync.prototype.prepare;
    fs.readFileSync = function (file, ...rest) { if (String(file).startsWith(home) && String(file).endsWith('events.jsonl')) files.push(String(file)); return readFile.call(this, file, ...rest); };
    DatabaseSync.prototype.prepare = function (sql, ...rest) { if (/FROM events WHERE stream=\?/s.test(sql)) queries.push(sql); return prepare.call(this, sql, ...rest); };
    try { for (const ms of [HOUR, 2 * HOUR, 3 * HOUR]) assert.equal(watchAutopilotExpiry({entries, now: T0 + ms, home}), null); }
    finally { fs.readFileSync = readFile; DatabaseSync.prototype.prepare = prepare; }
    assert.equal(files.length + queries.length, 0, `${backend}: 추가 읽기 ${files.length + queries.length}회`);
  }
});

test('F2: 2,200자 원문은 켜지고, 끝날 때 알림이 1,800자 이하에 제목·기간·집계를 모두 담는다', () => {
  const f = fixture();
  const quote = '알아서 다 승인해 줘. '.repeat(200).slice(0, 2200);
  f.run(['on', '위임'], {quote, for: '6h'}, 'a-슈퍼감독');
  assert.equal(f.entries()[0].quote.length, 2200); // 원장에는 원문 그대로
  f.setNow(T0 + HOUR);
  f.run(['off'], {}, '사람');
  const message = f.notes[0].message;
  assert.ok(message.length <= NOTICE_LIMIT, `알림 ${message.length}자`);
  assert.match(message, /Autopilot 요약 \(/);
  assert.match(message, /켜진 동안 생긴 일/);
  assert.match(message, /위임으로 대신 처리한 일/);
  assert.match(message, /kadan autopilot status/);
  assert.equal(message.split('\n')[0].startsWith('대리 위임: '), true);
});

test('F2: 4,001자는 거절하고 원장에 쓰지 않는다', () => {
  const f = fixture();
  assert.equal(MAX_TEXT, 4000);
  assert.throws(() => f.run(['on', '위임'], {quote: 'ㄱ'.repeat(4001)}, 'a-슈퍼감독'), /4000자를 넘습니다/);
  assert.throws(() => f.run(['on', 'ㄱ'.repeat(4001)], {}), /4000자를 넘습니다/);
  assert.equal(f.entries().length, 0);
  assert.equal(f.sent.length, 0);
  f.run(['on', 'ㄱ'.repeat(4000)], {}); // 경계값은 켜진다
  assert.equal(f.entries().length, 1);
});

test('F2: 줄바꿈 원문도 대리 위임 표시는 한 줄이고, 보류가 많아도 집계는 잘리지 않는다', () => {
  const start = {kind: 'autopilot', phase: 'on', t: iso(T0), until: iso(T0 + 8 * HOUR), by: 'a-슈퍼감독', viaChat: true,
    quote: '첫 줄\n둘째 줄\n\n셋째 줄', text: 't', to: [], delivered: []};
  const s = summarizeAutopilot({start, phase: 'off', endedAt: T0 + HOUR, entries: [], decisionEvents: [], readBody: () => null});
  const lines = s.text.split('\n');
  assert.match(lines[0], /^대리 위임: .*"첫 줄 둘째 줄 셋째 줄"/);
  assert.match(lines[1], /^Autopilot 요약 \(/);
  // 보류 200건(각 100자) + 긴 원문: 상한 안에서 제목·집계는 남고 보류 상세만 줄어든다
  const entries = Array.from({length: 200}, (_, i) => ({kind: 'send', mailId: `m${i}`, role: '사람', digest: `h${i}`, t: iso(T0 + 1000 + i)}));
  const big = summarizeAutopilot({start: {...start, quote: 'ㄱ'.repeat(4000)}, phase: 'off', endedAt: T0 + HOUR, entries, decisionEvents: [],
    readBody: () => `[Autopilot 보류] ${'ㅂ'.repeat(120)}`});
  assert.ok(big.text.length <= NOTICE_LIMIT, `${big.text.length}자`);
  assert.match(big.text, /보류로 남긴 것 200건/);
  assert.match(big.text, /위임으로 대신 처리한 일\n- 없음$/);
});

test('F3: 꺼진 뒤 status가 마지막 켜짐의 원문을 보인다(줄바꿈 유지), 사람 명의·켠 적 없음도 확인', () => {
  const f = fixture();
  assert.deepEqual(f.run(['status']), {on: false, last: null}); // 켠 적 없음
  assert.match(autopilotOriginalText(f.run(['status'])), /켠 적이 없습니다/);
  const quote = '첫 줄\n둘째 줄';
  f.run(['on', '대리', '위임'], {quote, for: '6h'}, 'a-슈퍼감독');
  const on = f.run(['status']);
  assert.equal(autopilotOriginalText(on).includes('첫 줄\n둘째 줄'), true);
  f.setNow(T0 + HOUR);
  f.run(['off'], {}, '사람');
  const off = f.run(['status']);
  assert.equal(off.on, false);
  assert.deepEqual(off.last, {phase: 'off', t: iso(T0 + HOUR), startedAt: iso(T0), endedAt: iso(T0 + HOUR), by: 'a-슈퍼감독', viaChat: true, text: '대리 위임', quote});
  const shown = autopilotOriginalText(off);
  assert.match(shown, /마지막 위임 원문 \(a-슈퍼감독, kyle 채팅을 옮겨 적음\)/);
  assert.ok(shown.includes('대리 위임') && shown.includes('첫 줄\n둘째 줄'));
  // 사람 명의(원문 quote 없음): 문구만, quote 칸 없음. 새로 켜면 마지막 켜짐이 바뀐다
  f.setNow(T0 + 2 * HOUR);
  f.run(['on', '사람 문구'], {for: '1h'}, '사람');
  f.setNow(T0 + 3 * HOUR);
  f.run(['off'], {}, '사람');
  const human = f.run(['status']).last;
  assert.equal(human.text, '사람 문구');
  assert.equal(human.viaChat, false);
  assert.ok(!('quote' in human));
  assert.ok(!autopilotOriginalText(f.run(['status'])).includes('kyle 채팅 원문'));
  // 만료 뒤 마무리 전: 끝 시각이 보인다
  f.setNow(T0 + 4 * HOUR);
  f.run(['on', '만료 문구'], {for: '1h'}, '사람');
  f.setNow(T0 + 6 * HOUR);
  const pending = f.run(['status']);
  assert.equal(pending.last.phase, 'expired');
  assert.equal(pending.last.endedAt, iso(T0 + 5 * HOUR));
  assert.equal(pending.last.text, '만료 문구');
});

test('#247 뒤: 증분 읽기(SQLite) entries에도 autopilot 사건이 그대로 있고, 미만료·꺼짐 주기는 추가 읽기 0회', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-autopilot-incr-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  appendLedger({kind: 'autopilot', phase: 'on', by: '사람', text: '위임', t: iso(T0), until: iso(T0 + 8 * HOUR), to: []}, home);
  appendStream(home, 'decisions/events.jsonl', {id: 'x', status: 'open'});
  const entries = readLedgerIncremental(home); // 감시기의 cycleReads가 쓰는 읽기
  assert.ok(entries.some(e => e.kind === 'autopilot' && e.phase === 'on'), '증분 entries에 autopilot 사건이 있어야 한다');
  const queries = [];
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql, ...rest) { queries.push(sql); return prepare.call(this, sql, ...rest); };
  try {
    for (const ms of [HOUR, 2 * HOUR, 3 * HOUR]) assert.equal(watchAutopilotExpiry({entries, now: T0 + ms, home}), null);
    assert.equal(watchAutopilotExpiry({entries: [], now: T0, home}), null);
  } finally { DatabaseSync.prototype.prepare = prepare; }
  assert.equal(queries.length, 0, `추가 SQL ${queries.length}회`);
});

test('F4: 실제 CLI의 status stdout 전체가 JSON이고, 원문 줄바꿈은 --text에서만 그대로 보인다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-autopilot-json-'));
  const table = {'a-슈퍼감독': '@user', 'a-감독': 'a-슈퍼감독', 'b-슈퍼감독': '@user', 'b-감독': 'b-슈퍼감독'};
  const file = path.join(home, 'h.json');
  fs.writeFileSync(file, JSON.stringify(table));
  appendLedger({kind: 'hierarchy-loaded', path: file, hash: 'x', by: 'watch'}, home);
  const cli = new URL('../src/cli.mjs', import.meta.url).pathname;
  // 끝 처리의 사용자 알림이 진짜 osascript로 새지 않는지 본다: PATH 앞의 가짜 osascript가 불리면 기록이 남는다(2026-10-23 kyle 맥 알림 누출).
  const bin = path.join(home, 'bin'), osLog = path.join(home, 'osascript.log');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'osascript'), `#!/bin/sh\necho "$2" >> ${JSON.stringify(osLog)}\n`, {mode: 0o755});
  const run = (args, role) => spawnSync(process.execPath, [cli, 'autopilot', ...args],
    {env: {...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, KADAN_HOME: home, KADAN_ROLE: role, KADAN_NOTIFY: 'off', KADAN_TEST_NOTIFY_SINK: path.join(home, 'notify-sink.log'), KADAN_WINDOW: 'none'}, encoding: 'utf8'});
  const json = (args, role = '사람') => { const r = run(args, role); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); }; // stdout 전체가 JSON이어야 한다
  assert.deepEqual(json(['status']), {on: false, last: null});
  assert.match(run(['status', '--text'], '사람').stdout, /켠 적이 없습니다/);
  const quote = '첫 줄\n둘째 줄';
  // 열린 업무가 없으니 받을 슈퍼가 없어도 켜진다(우편 전송 없음)
  const on = run(['on', '사람 문구', '--for', '2h'], '사람'); assert.equal(on.status, 0, on.stderr);
  const onStatus = json(['status']);
  assert.equal(onStatus.on, true);
  assert.equal(onStatus.text, '사람 문구');
  assert.match(run(['status', '--text'], '사람').stdout, /지금 켜진 위임 원문[\s\S]*사람 문구[\s\S]*끝: /);
  assert.equal(run(['off'], '사람').status, 0);
  const human = json(['status']);
  assert.equal(human.on, false);
  assert.equal(human.last.text, '사람 문구');
  assert.ok(!('quote' in human.last));
  // 꺼짐(대리·줄바꿈 원문)
  assert.equal(run(['on', '대리 위임', '--quote', quote, '--for', '2h'], 'a-슈퍼감독').status, 0);
  assert.equal(run(['off'], '사람').status, 0);
  const proxy = json(['status']);
  assert.equal(proxy.last.quote, quote); // JSON 안에서는 \n이 그대로 복원된다
  assert.equal(proxy.last.viaChat, true);
  assert.ok(run(['status'], '사람').stdout.includes('\\n')); // 원문 줄바꿈은 JSON 안에서 이스케이프
  const text = run(['status', '--text'], '사람').stdout;
  assert.ok(text.includes('첫 줄\n둘째 줄'), '--text는 원문 줄바꿈을 그대로 낸다');
  assert.match(text, /마지막 위임 원문 \(a-슈퍼감독, kyle 채팅을 옮겨 적음\)/);
  assert.throws(() => JSON.parse(text)); // --text는 JSON이 아니다
  assert.ok(!fs.existsSync(osLog), 'KADAN_NOTIFY=off인데 CLI 끝 처리가 osascript를 불렀다');
});

test('F4: 종료 알림의 원문 안내는 status --text를 가리킨다', () => {
  const start = {kind: 'autopilot', phase: 'on', t: iso(T0), until: iso(T0 + 8 * HOUR), by: 'a-슈퍼감독', viaChat: true, quote: 'q', text: 't', to: [], delivered: []};
  assert.match(summarizeAutopilot({start, phase: 'off', endedAt: T0 + HOUR, entries: [], decisionEvents: [], readBody: () => null}).text, /kadan autopilot status --text/);
  assert.match(summarizeAutopilot({start: {...start, viaChat: false}, phase: 'off', endedAt: T0 + HOUR, entries: [], decisionEvents: [], readBody: () => null}).text, /kadan autopilot status --text/);
});

test('끝 사건 먼저: 요약 입력(결정 이력·우편 본문)을 읽는 순간 이미 꺼짐으로 읽히고, 알림·우편 때도 그렇다', () => {
  for (const how of ['off', 'expired']) {
    const f = fixture();
    f.run(['on', '문구'], how === 'off' ? {} : {for: '1h'});
    appendLedger({kind: 'send', role: '사람', digest: 'dg', mailId: 'm1', t: iso(T0 + 1000)}, f.home);
    const seen = [];
    const probe = label => { seen.push([label, autopilotState(readLedger(f.home), T0 + 2 * HOUR).on]); };
    f.deps.readDecisions = () => { probe('decisions'); return []; };
    f.deps.readBody = () => { probe('body'); return null; };
    f.deps.notify = () => { probe('notify'); };
    f.deps.sendMail = () => { probe('mail'); return {ok: true}; };
    f.setNow(T0 + 2 * HOUR);
    if (how === 'off') f.run(['off']); else watchAutopilotExpiry({entries: readLedger(f.home), now: T0 + 2 * HOUR, home: f.home, deps: f.deps});
    assert.deepEqual(seen.map(x => x[0]).slice(0, 3), ['decisions', 'body', 'notify'], how);
    assert.ok(seen.length >= 3 && seen.every(([, on]) => on === false), `${how}: ${JSON.stringify(seen)}`);
  }
});

test('끝 사건 기록 자체가 실패하면 꺼지지 않은 것이다: 던지고(종료 코드 1) 요약·알림·우편은 시작하지 않는다', () => {
  const f = fixture();
  f.run(['on', '문구'], {});
  f.sent.length = 0;
  f.deps.record = () => { throw new Error('디스크 가득 참'); };
  let touched = false;
  f.deps.readDecisions = () => { touched = true; return []; };
  assert.throws(() => f.run(['off']), error => error.exitCode === 1 && /끝 사건을 원장에 기록하지 못해 Autopilot이 꺼지지 않았습니다: 디스크 가득 참/.test(error.message));
  assert.equal(touched, false);
  assert.equal(f.notes.length, 0);
  assert.equal(f.sent.length, 0);
  assert.equal(f.run(['status']).on, true);
});

test('알림이 던지지 않고 error를 돌려주는 실패(notifyUser의 최종 전달 실패)도 warnings로 오르고, 정상·디코 실패 뒤 시스템 알림 성공은 오르지 않는다', () => {
  const failing = fixture();
  failing.run(['on', '문구'], {});
  failing.deps.notify = () => ({via: 'system', error: '시험 알림 기록 실패'});
  const r = failing.run(['off']);
  assert.equal(r.on, false);
  assert.ok(r.warnings.some(w => /요약 알림을 보내지 못했습니다: 시험 알림 기록 실패/.test(w)), JSON.stringify(r.warnings));
  assert.deepEqual(failing.entries().map(e => e.phase), ['on', 'off']);
  for (const ok of [{via: 'discord'}, {via: 'system', error: null, discord: {outcome: 'failed'}}, undefined]) {
    const f = fixture();
    f.run(['on', '문구'], {});
    f.deps.notify = () => ok;
    assert.equal('warnings' in f.run(['off']), false, JSON.stringify(ok));
  }
});

test('autopilot summary: 끝난 구간·켜진 중·기록 없음·옛 끝 사건을 원장에서 다시 계산하고, 저장도 새 사건도 만들지 않는다', () => {
  const none = fixture();
  assert.match(none.run(['summary']), /켠 적이 없음/);
  assert.deepEqual(none.run(['summary'], {json: true}).state, 'none');
  assert.equal(none.entries().length, 0);

  const f = fixture();
  f.run(['on', '문구'], {});
  appendLedger({kind: 'autopilot-note', noteKind: 'hold', text: '보류 하나', by: 'a-감독', holdKind: 'gate', t: iso(T0 + 1000)}, f.home);
  f.setNow(T0 + HOUR);
  const running = f.run(['summary'], {json: true});
  assert.equal(running.state, 'running');
  assert.match(running.text, /아직 켜져 있음 — 지금까지/);
  assert.match(f.run(['summary']), /^\(켜져 있는 중: 지금까지의 요약\)/);
  f.notes.length = 0;
  const off = f.run(['off']);
  f.notes.length = 0;
  const before = readLedger(f.home).length;
  const ended = f.run(['summary'], {json: true});
  assert.equal(ended.state, 'ended');
  assert.equal(ended.phase, 'off');
  assert.equal(ended.startedAt, iso(T0));
  assert.equal(ended.text, off.summary, '끌 때 낸 요약과 다시 계산한 요약이 같다');
  assert.equal(ended.counts.noteHolds.gate, 1);
  assert.equal(readLedger(f.home).length, before, '새 사건 없음');
  assert.equal(f.notes.length, 0, '알림도 없음');

  // 옛 끝 사건(요약 칸이 담긴 것)도 같은 결과: 칸을 읽지 않고 다시 계산한다
  const old = fixture();
  old.run(['on', '문구'], {});
  appendLedger({kind: 'autopilot-note', noteKind: 'hold', text: '보류 하나', by: 'a-감독', holdKind: 'gate', t: iso(T0 + 1000)}, old.home);
  appendLedger({kind: 'autopilot', phase: 'off', by: '사람', startedAt: iso(T0), endedAt: iso(T0 + HOUR), t: iso(T0 + HOUR),
    summary: {counts: {}, text: '옛 요약 글(읽지 않는다)'}}, old.home);
  old.setNow(T0 + 2 * HOUR);
  const oldOut = old.run(['summary'], {json: true});
  assert.equal(oldOut.state, 'ended');
  assert.doesNotMatch(oldOut.text, /옛 요약 글/);
  
  assert.equal(oldOut.counts.noteHolds.gate, 1);

  // 명시한 끝 시각이 지났지만 끝 사건이 아직 없으면 그 시각까지의 끝난 구간
  const timed = fixture();
  timed.run(['on', '문구'], {for: '1h'});
  timed.setNow(T0 + 3 * HOUR);
  const expired = timed.run(['summary'], {json: true});
  assert.equal(expired.state, 'ended');
  assert.equal(expired.phase, 'expired');
  assert.equal(expired.endedAt, iso(T0 + HOUR));
});

test('autopilot summary는 켜진 동안 역할 세션에서도 쓸 수 있다(가드의 읽기 허용), 알림 실패 경고에 다시 보는 길이 들어 있다', async () => {
  const {guardedReason} = await import('../src/autopilot-guard.mjs');
  assert.equal(guardedReason('autopilot', ['summary'], {}), null);
  assert.equal(guardedReason('autopilot', ['summary'], {json: true}), null);
  const f = fixture();
  f.run(['on', '문구'], {});
  f.deps.notify = () => ({via: 'system', error: '시험 알림 실패'});
  const r = f.run(['off']);
  assert.ok(r.warnings.some(w => w.includes('kadan autopilot summary')), JSON.stringify(r.warnings));
});

// 끝 처리 잠금(autopilot.lock): 죽은 주인 회수·자기 잠금만 해제·잠금 밖 후속 처리. 기다림(sleep)은 가짜로 세기만 한다.
const lockFile = home => path.join(home, 'autopilot.lock');
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid; // 이미 끝나 거둬진 자식
const strayFiles = home => fs.readdirSync(home).filter(name => name.includes('.stale-'));
function lockFixture() {
  const f = fixture();
  f.run(['on', '문구'], {});
  f.sent.length = 0;
  f.waits = 0;
  f.deps.sleep = () => { f.waits++; };
  // 시험 잠금의 startedAt은 가짜 과거(T0)다. 실제 ps로 재면 산 pid가 모두 PID 재사용으로 보이므로 기본은 진짜 주인으로 둔다.
  f.deps.startedAtOf = () => T0;
  f.setNow(T0 + HOUR);
  return f;
}

test('잠금: 죽은 pid가 적힌 잠금은 되찾고 off가 끝 사건·요약·알림·종료 우편을 한 번씩 남긴다', () => {
  const f = lockFixture();
  fs.writeFileSync(lockFile(f.home), JSON.stringify({pid: deadPid(), startedAt: iso(T0), token: 'dead'}));
  const r = f.run(['off']);
  assert.equal(r.phase, 'off');
  assert.deepEqual(f.entries().map(e => e.phase), ['on', 'off']);
  assert.equal(f.notes.length, 1);
  assert.deepEqual(f.sent.map(s => s.role), ['a-슈퍼감독', 'b-슈퍼감독']);
  assert.equal(f.waits, 0, '죽은 주인은 기다리지 않는다');
  assert.ok(!fs.existsSync(lockFile(f.home)));
  assert.deepEqual(strayFiles(f.home), []);
});

test('잠금: 빈·깨진 잠금은 1분 미만이면 기다리다 실패 닫힘, 1분 이상 지나면 되찾는다', () => {
  for (const text of ['', '{깨짐']) {
    const f = lockFixture();
    fs.writeFileSync(lockFile(f.home), text);
    const old = (Date.now() - 30_000) / 1000;
    fs.utimesSync(lockFile(f.home), old, old);
    assert.throws(() => f.run(['off']), /Autopilot 끝 처리 잠금을 얻지 못함/);
    assert.equal(f.waits, 25);
    assert.equal(fs.readFileSync(lockFile(f.home), 'utf8'), text, '새 잠금(빈 상태)은 지우지 않는다');
    assert.equal(f.run(['status']).on, true);
    const stale = (Date.now() - 61_000) / 1000;
    fs.utimesSync(lockFile(f.home), stale, stale);
    f.waits = 0;
    assert.equal(f.run(['off']).phase, 'off', JSON.stringify(text));
    assert.equal(f.waits, 0);
    assert.deepEqual(f.entries().map(e => e.phase), ['on', 'off']);
    assert.ok(!fs.existsSync(lockFile(f.home)));
  }
});

test('잠금: 되찾기 경쟁 중 남이 새로 잡은 잠금은 지우지 않고 되돌려 둔다(그 뒤 산 주인을 기다리다 실패 닫힘)', () => {
  const f = lockFixture();
  const dead = deadPid(), other = JSON.stringify({pid: 424242, startedAt: iso(T0), token: 'other'});
  fs.writeFileSync(lockFile(f.home), JSON.stringify({pid: dead, startedAt: iso(T0), token: 'dead'}));
  f.deps.isAlive = pid => {
    if (pid !== dead) return true;
    // 우리가 죽었다고 판정한 직후 다른 프로세스가 먼저 되찾고 새 잠금을 잡았다
    fs.unlinkSync(lockFile(f.home));
    fs.writeFileSync(lockFile(f.home), other);
    return false;
  };
  assert.throws(() => f.run(['off']), /Autopilot 끝 처리 잠금을 얻지 못함/);
  assert.equal(fs.readFileSync(lockFile(f.home), 'utf8'), other);
  assert.deepEqual(strayFiles(f.home), []);
  assert.deepEqual(f.entries().map(e => e.phase), ['on']);
});

test('잠금: 해제는 자기 잠금일 때만 한다(잡은 사이 남의 잠금으로 바뀌었으면 남겨 둔다)', () => {
  const f = lockFixture();
  const other = JSON.stringify({pid: 424242, startedAt: iso(T0), token: 'other'});
  f.deps.record = entry => {
    fs.unlinkSync(lockFile(f.home));
    fs.writeFileSync(lockFile(f.home), other);
    appendLedger(entry, f.home);
  };
  assert.equal(f.run(['off']).phase, 'off');
  assert.equal(fs.readFileSync(lockFile(f.home), 'utf8'), other);
});

test('잠금 범위: 요약·알림·우편 때는 잠금이 풀려 있고, 감시기 후속 처리 중 off는 기다리지 않고 이미 꺼짐이다', () => {
  for (const how of ['off', 'expired']) {
    const f = fixture();
    f.run(['on', '문구'], how === 'off' ? {} : {for: '1h'});
    appendLedger({kind: 'send', role: '사람', digest: 'dg', mailId: 'm1', t: iso(T0 + 1000)}, f.home);
    f.sent.length = 0;
    let waits = 0;
    f.deps.sleep = () => { waits++; };
    const held = [], inner = [];
    const probe = label => held.push([label, fs.existsSync(lockFile(f.home))]);
    f.deps.readDecisions = () => { probe('decisions'); return []; };
    f.deps.readBody = () => { probe('body'); return null; };
    f.deps.notify = () => {
      probe('notify');
      // 느린 후속 처리 도중 사람이 off를 친다: 잠금 오류가 아니라 이미 꺼짐
      assert.throws(() => f.run(['off']), error => /이미 꺼져 있습니다/.test(error.message) && !/잠금/.test(error.message));
      inner.push(finishAutopilot({home: f.home, by: '사람', phase: 'off', deps: f.deps}));
    };
    f.deps.sendMail = role => { probe('mail'); f.sent.push({role}); return {ok: true}; };
    f.setNow(T0 + 2 * HOUR);
    if (how === 'off') f.run(['off']);
    else watchAutopilotExpiry({entries: readLedger(f.home), now: T0 + 2 * HOUR, home: f.home, deps: f.deps});
    assert.deepEqual(held.map(x => x[0]), ['decisions', 'body', 'notify', 'mail', 'mail'], how);
    assert.ok(held.every(([, locked]) => locked === false), `${how}: ${JSON.stringify(held)}`);
    assert.deepEqual(inner, [null]);
    assert.equal(waits, 0);
    assert.deepEqual(f.entries().map(e => e.phase), ['on', how]);
    assert.equal(f.sent.length, 2, '종료 우편은 끝 사건을 쓴 쪽에서만 슈퍼마다 한 번');
  }
});

test('잠금: 산 주인이 끝내 안 놓으면 원장을 다시 보고, 이미 꺼졌으면 null(이미 꺼짐), 아직 켜짐이면 잠금 실패를 던진다', () => {
  const f = lockFixture();
  const live = JSON.stringify({pid: process.pid, startedAt: iso(T0), token: 'other'});
  fs.writeFileSync(lockFile(f.home), live);
  const offNow = () => finishAutopilot({home: f.home, by: '사람', phase: 'off', deps: f.deps});
  assert.throws(offNow, /Autopilot 끝 처리 잠금을 얻지 못함/);
  assert.equal(f.waits, 25);
  assert.equal(f.run(['status']).on, true);
  // 기다리는 사이 잠금 주인이 끝 사건을 썼다
  f.waits = 0;
  const otherEnd = {
    kind: 'autopilot', phase: 'off', by: '다른 쪽', startedAt: iso(T0), endedAt: iso(T0 + HOUR), t: iso(T0 + HOUR),
  };
  f.deps.sleep = () => { if (f.waits++ === 0) appendLedger(otherEnd, f.home); };
  assert.equal(offNow(), null);
  assert.equal(f.notes.length, 0, '끝 사건을 쓰지 않은 쪽은 요약·알림을 보내지 않는다');
  assert.equal(f.sent.length, 0);
  assert.equal(fs.readFileSync(lockFile(f.home), 'utf8'), live, '산 주인의 잠금은 건드리지 않는다');
});

test('잠금: 주인 pid가 정수가 아니거나 범위 밖이면(true·배열·문자열·음수·2^32) 깨진 잠금으로 1분 규칙을 따른다', () => {
  const dead = deadPid();
  for (const pid of [true, [dead], 4294967296, '123', -1]) {
    const f = lockFixture();
    const text = JSON.stringify({pid, startedAt: iso(T0), token: 'odd'});
    fs.writeFileSync(lockFile(f.home), text);
    const fresh = (Date.now() - 30_000) / 1000;
    fs.utimesSync(lockFile(f.home), fresh, fresh);
    assert.throws(() => f.run(['off']), /Autopilot 끝 처리 잠금을 얻지 못함/, JSON.stringify(pid));
    assert.equal(f.waits, 25, JSON.stringify(pid));
    assert.equal(fs.readFileSync(lockFile(f.home), 'utf8'), text);
    const stale = (Date.now() - 61_000) / 1000;
    fs.utimesSync(lockFile(f.home), stale, stale);
    f.waits = 0;
    assert.equal(f.run(['off']).phase, 'off', JSON.stringify(pid));
    assert.equal(f.waits, 0);
    assert.ok(!fs.existsSync(lockFile(f.home)));
  }
});

// PID 재사용: 주인이 강제 종료된 뒤 그 pid를 다른 프로세스가 받으면 살아 있어 보여 off가 영원히 잠금 실패였다.
test('잠금: 주인 pid가 살아 있어도 잠금보다 1분 넘게 뒤에 시작한 프로세스면(PID 재사용) 기다리지 않고 되찾아 끈다', () => {
  const f = lockFixture();
  fs.writeFileSync(lockFile(f.home), JSON.stringify({pid: 4242, startedAt: iso(T0), token: 'gone'}));
  f.deps.isAlive = () => true;
  f.deps.startedAtOf = pid => { assert.equal(pid, 4242); return T0 + PID_REUSE_MARGIN_MS + 1; };
  assert.equal(f.run(['off']).phase, 'off');
  assert.equal(f.waits, 0);
  assert.deepEqual(f.entries().map(e => e.phase), ['on', 'off']);
  assert.ok(!fs.existsSync(lockFile(f.home)));
  assert.deepEqual(strayFiles(f.home), []);
});

// 주입 없이 운영 기본값(pidAlive·processStartedAt)으로 이 시험 프로세스의 시작 시각을 읽는다.
test('잠금: 기본 판정으로도 PID 재사용 잠금은 되찾고(off·만료), 지금 산 주인의 잠금은 지킨다', () => {
  for (const how of ['off', 'expired']) {
    const f = fixture();
    f.run(['on', '문구'], how === 'off' ? {} : {for: '1h'});
    f.setNow(T0 + 2 * HOUR);
    let waits = 0;
    f.deps.sleep = () => { waits++; };
    const finish = () => finishAutopilot({home: f.home, by: '사람', phase: how === 'off' ? 'off' : null, deps: f.deps});
    const live = JSON.stringify({pid: process.pid, startedAt: iso(Date.now()), token: 'live'});
    fs.writeFileSync(lockFile(f.home), live);
    assert.throws(finish, /Autopilot 끝 처리 잠금을 얻지 못함/, how);
    assert.equal(waits, 25, how);
    assert.equal(fs.readFileSync(lockFile(f.home), 'utf8'), live, how);
    waits = 0;
    fs.writeFileSync(lockFile(f.home), JSON.stringify({pid: process.pid, startedAt: iso(Date.now() - 24 * HOUR), token: 'gone'}));
    assert.equal(finish().phase, how);
    assert.equal(waits, 0, how);
    assert.deepEqual(f.entries().map(e => e.phase), ['on', how]);
    assert.ok(!fs.existsSync(lockFile(f.home)), how);
  }
});

test('잠금: 산 주인의 시작 시각이 오차 안이거나 판정이 불명확하면 빼앗지 않는다', () => {
  const late = () => T0 + 24 * HOUR;
  const cases = [
    ['잠금보다 먼저 시작', {startedAt: iso(T0)}, () => T0 - 5000],
    ['잠금과 같은 시각', {startedAt: iso(T0)}, () => T0],
    ['허용 오차 끝', {startedAt: iso(T0)}, () => T0 + PID_REUSE_MARGIN_MS],
    ['조회 예외', {startedAt: iso(T0)}, () => { throw new Error('프로세스 시작 시각 조회 실패'); }],
    ['조회 NaN', {startedAt: iso(T0)}, () => NaN],
    ['조회 0', {startedAt: iso(T0)}, () => 0],
    ['startedAt 없음', {}, late],
    ['startedAt 숫자(이 잠금은 ISO 문자열만 쓴다)', {startedAt: T0}, late],
    ['startedAt null', {startedAt: null}, late],
    ['startedAt 배열', {startedAt: [iso(T0)]}, late],
    ['startedAt 깨진 문자열', {startedAt: '2026-10-2'}, late],
    ['startedAt 숫자 문자열', {startedAt: '1'}, late],
    ['달력에 없는 날짜', {startedAt: '2026-02-30T00:00:00.000Z'}, late],
  ];
  for (const [name, info, startedAtOf] of cases) {
    const f = lockFixture(), text = JSON.stringify({pid: 4242, ...info, token: 'live'});
    fs.writeFileSync(lockFile(f.home), text);
    // 오래된 잠금이어도 산 주인이면 나이로 되찾지 않는다
    const old = (Date.now() - 24 * HOUR) / 1000;
    fs.utimesSync(lockFile(f.home), old, old);
    Object.assign(f.deps, {isAlive: () => true, startedAtOf});
    assert.throws(() => f.run(['off']), /Autopilot 끝 처리 잠금을 얻지 못함/, name);
    assert.equal(f.waits, 25, name);
    assert.equal(fs.readFileSync(lockFile(f.home), 'utf8'), text, name);
    assert.deepEqual(strayFiles(f.home), [], name);
    assert.deepEqual(f.entries().map(e => e.phase), ['on'], name);
  }
});

test('잠금: PID 재사용 잠금을 되찾기 직전에 새 주인이 잡았으면 옮긴 새 잠금을 link로 되돌려 둔다', () => {
  const f = lockFixture(), lock = lockFile(f.home);
  fs.writeFileSync(lock, JSON.stringify({pid: 4242, startedAt: iso(T0), token: 'gone'}));
  const live = JSON.stringify({pid: 4243, startedAt: iso(T0 + HOUR), token: 'live'});
  Object.assign(f.deps, {isAlive: () => true, startedAtOf: () => T0 + HOUR}); // 4242는 재사용, 4243은 진짜 주인
  const {renameSync, linkSync} = fs;
  let swapped = 0, restored = 0;
  fs.renameSync = (from, to) => {
    if (from === lock && !swapped++) { fs.unlinkSync(lock); fs.writeFileSync(lock, live); }
    return renameSync(from, to);
  };
  fs.linkSync = (from, to) => { linkSync(from, to); if (to === lock) restored++; };
  try { assert.throws(() => f.run(['off']), /Autopilot 끝 처리 잠금을 얻지 못함/); }
  finally { Object.assign(fs, {renameSync, linkSync}); }
  assert.equal(swapped, 1, '새 주인의 잠금은 다시 옮기지 않는다');
  assert.equal(restored, 1);
  assert.equal(f.waits, 25);
  assert.equal(fs.readFileSync(lock, 'utf8'), live);
  assert.deepEqual(strayFiles(f.home), []);
  assert.deepEqual(f.entries().map(e => e.phase), ['on']);
});

// 심볼릭 링크는 import가 실제 경로로 풀어 버리므로 src를 공백·한글 폴더로 복사해 그 사본의 CLI 경로를 본다.
test('우편을 보내는 CLI 경로는 공백·한글 폴더에서도 퍼센트 인코딩 없이 실제 파일을 가리킨다', async () => {
  const root = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-autopilot-cli-'))), '카단 공백 폴더');
  fs.cpSync(fileURLToPath(new URL('../src/', import.meta.url)), path.join(root, 'src'), {recursive: true});
  const copy = await import(pathToFileURL(path.join(root, 'src', 'autopilot.mjs')).href);
  let args = null;
  copy.sendAutopilotMail(root, 'a-감독', (_node, given) => { args = given; return {status: 0, stdout: '{"mailId":"m"}', stderr: ''}; })('b-감독', '본문');
  assert.equal(args[0], path.join(root, 'src', 'cli.mjs'));
  assert.ok(fs.existsSync(args[0]));
});

// fs.writeSync를 시험 동안만 바꾼다. 주인 정보(token 칸) 쓰기만 건드리고 나머지 쓰기는 그대로 넘긴다.
function withOwnerWrite(fake, body) {
  const original = fs.writeSync;
  const ownerBytes = args => Buffer.isBuffer(args[1]) && args[1].includes('"token"');
  fs.writeSync = (...args) => (ownerBytes(args) ? fake(original, ...args) : original(...args));
  try { return body(); } finally { fs.writeSync = original; }
}

test('잠금: 주인 정보가 나눠 쓰여도 끝까지 쓰고, 쓰기가 실패하면(ENOSPC) 빈 잠금을 바로 치운다', () => {
  const f = lockFixture();
  let chunks = 0, seenOwner = null;
  f.deps.record = entry => {
    seenOwner = JSON.parse(fs.readFileSync(lockFile(f.home), 'utf8'));
    appendLedger(entry, f.home);
  };
  const five = (original, fd, buf, off, len, pos) => {
    chunks++;
    return original(fd, buf, off, Math.min(5, len), pos);
  };
  assert.equal(withOwnerWrite(five, () => f.run(['off'])).phase, 'off');
  assert.ok(chunks > 1, `나눠 쓴 횟수 ${chunks}`);
  assert.equal(seenOwner.pid, process.pid);
  assert.ok(!fs.existsSync(lockFile(f.home)));

  const g = lockFixture();
  const full = () => { throw Object.assign(new Error('ENOSPC: no space left on device'), {code: 'ENOSPC'}); };
  assert.throws(() => withOwnerWrite(full, () => g.run(['off'])), /ENOSPC/);
  assert.ok(!fs.existsSync(lockFile(g.home)), '빈 잠금이 남지 않는다');
  assert.equal(g.run(['status']).on, true);
  assert.equal(g.run(['off']).phase, 'off');
  assert.equal(g.waits, 0, '다음 호출은 기다리지 않는다');
});

test('잠금: 엿보기는 한 FD로 읽고(경로 stat·read 없음), 그 사이 잠금이 사라졌으면(ENOENT) 바로 다시 잡는다', () => {
  const f = lockFixture();
  const lock = lockFile(f.home);
  fs.writeFileSync(lock, JSON.stringify({pid: process.pid, startedAt: iso(T0), token: 'live'}));
  const {statSync, readFileSync, openSync} = fs;
  const byPath = [];
  fs.statSync = (file, ...rest) => { if (file === lock) byPath.push('stat'); return statSync(file, ...rest); };
  fs.readFileSync = (file, ...rest) => { if (file === lock) byPath.push('read'); return readFileSync(file, ...rest); };
  try { assert.throws(() => finishAutopilot({home: f.home, by: '사람', phase: 'off', deps: f.deps}), /잠금을 얻지 못함/); }
  finally { fs.statSync = statSync; fs.readFileSync = readFileSync; }
  assert.equal(f.waits, 25);
  assert.deepEqual(byPath, []);
  fs.unlinkSync(lock);
  // 첫 'wx'는 EEXIST였는데 엿보기 전에 잠금이 풀렸다
  let fired = false;
  fs.openSync = (file, flags, ...rest) => {
    if (file === lock && flags === 'wx' && !fired) {
      fired = true;
      throw Object.assign(new Error('EEXIST'), {code: 'EEXIST'});
    }
    return openSync(file, flags, ...rest);
  };
  f.waits = 0;
  try { assert.equal(f.run(['off']).phase, 'off'); } finally { fs.openSync = openSync; }
  assert.ok(fired);
  assert.equal(f.waits, 0);
});

// 다른 프로세스(B, off)가 죽은 잠금을 되찾으려는 사이 감시기(A, 이 프로세스)가 먼저 되찾아 잡고, B가 A의 새 잠금을 옮긴다.
// 순서 1: B가 옮긴 뒤 엿보기 전에 A가 해제를 끝낸다. 순서 2: B가 엿보고 link로 되돌리기 직전에 A가 해제를 끝낸다.
// 어느 순서든 산 A의 pid 잠금이 남지 않고 다음 off가 기다리지 않아야 한다. 동기화는 홈 안의 표시 파일로 한다.
const RACE_CHILD = `
import fs from 'node:fs';
import {finishAutopilot} from ${JSON.stringify(new URL('../src/autopilot.mjs', import.meta.url).href)};
import {pidAlive} from ${JSON.stringify(new URL('../src/pid-alive.mjs', import.meta.url).href)};
const home = process.env.KADAN_HOME, order = process.env.RACE_ORDER, lock = home + '/autopilot.lock';
const has = name => fs.existsSync(home + '/' + name);
const signal = name => fs.writeFileSync(home + '/' + name, '1');
const wait = name => {
  for (let i = 0; i < 2000; i++) {
    if (has(name)) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  throw new Error('기다림 초과: ' + name);
};
const {renameSync, linkSync} = fs;
fs.renameSync = (from, to) => {
  renameSync(from, to);
  if (from === lock && has('held') && !has('moved')) { signal('moved'); if (order === 'before-peek') wait('released'); }
};
fs.linkSync = (from, to) => {
  if (to === lock && !has('peeked')) { signal('peeked'); wait('released'); }
  linkSync(from, to);
  if (to === lock) signal('restored');
};
let waits = 0, extra = 0;
const result = finishAutopilot({home, by: '사람', phase: 'off', deps: {
  isAlive(pid) {
    const live = pidAlive(pid);
    if (!live && !has('held')) { signal('saw-dead'); wait('held'); }
    return live;
  },
  sleep() { waits++; }, notify() { extra++; }, sendMail() { extra++; return {ok: true}; },
}});
process.stdout.write(JSON.stringify({result, waits, extra}));
`;
function waitMark(home, name) {
  for (let i = 0; i < 2000; i++) {
    if (fs.existsSync(path.join(home, name))) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  throw new Error(`기다림 초과: ${name}`);
}

test('잠금 경쟁: 되찾는 쪽이 감시기의 새 잠금을 옮긴 사이 감시기가 해제해도 산 pid 잠금이 남지 않는다', async () => {
  for (const order of ['before-peek', 'before-link']) {
    const f = fixture();
    f.run(['on', '문구'], {for: '1h'});
    f.sent.length = 0;
    fs.writeFileSync(lockFile(f.home), JSON.stringify({pid: deadPid(), startedAt: iso(T0), token: 'dead'}));
    const child = spawn(process.execPath, ['--input-type=module', '-e', RACE_CHILD],
      {env: {...process.env, KADAN_HOME: f.home, RACE_ORDER: order}, stdio: ['ignore', 'pipe', 'pipe']});
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const exited = once(child, 'exit');
    waitMark(f.home, 'saw-dead');
    const record = entry => {
      appendLedger(entry, f.home);
      fs.writeFileSync(path.join(f.home, 'held'), '1');
      waitMark(f.home, order === 'before-peek' ? 'moved' : 'peeked');
    };
    const entries = readLedger(f.home);
    const done = watchAutopilotExpiry({entries, now: T0 + 2 * HOUR, home: f.home, deps: {...f.deps, record}});
    fs.writeFileSync(path.join(f.home, 'released'), '1');
    const [code] = await exited;
    assert.equal(code, 0, err);
    assert.equal(done.phase, 'expired', order);
    assert.deepEqual(JSON.parse(out), {result: null, waits: 0, extra: 0}, order);
    assert.equal(fs.existsSync(path.join(f.home, 'restored')), order === 'before-link', `${order}: 되돌리기 여부`);
    assert.ok(!fs.existsSync(lockFile(f.home)), `${order}: 잠금이 남았다`);
    assert.deepEqual(strayFiles(f.home), []);
    assert.deepEqual(f.entries().map(e => e.phase), ['on', 'expired']);
    assert.equal(f.notes.length, 1);
    assert.equal(f.sent.length, 2);
    // 다음 위임의 off는 기다리지 않는다
    let waits = 0;
    f.deps.sleep = () => { waits++; };
    f.setNow(T0 + 3 * HOUR);
    f.run(['on', '새 문구'], {});
    assert.equal(f.run(['off']).phase, 'off', order);
    assert.equal(waits, 0, order);
  }
});

// 해제 순서: A가 해제 중 statSync를 마친 직후(지우기 직전) B가 잡으려 한다. 이때 잠금 내용은 아직 산 A의 주인 정보라
// B는 되찾지 못하고 기다려야 하고, A는 자기 잠금만 지우며, B가 그 뒤 잡은 새 잠금은 B가 쥐고 있는 동안 그대로 있어야 한다.
const RELEASE_CHILD = `
import fs from 'node:fs';
import {finishAutopilot} from ${JSON.stringify(new URL('../src/autopilot.mjs', import.meta.url).href)};
const home = process.env.KADAN_HOME, lock = home + '/autopilot.lock';
const has = name => fs.existsSync(home + '/' + name);
const signal = name => fs.writeFileSync(home + '/' + name, '1');
const wait = name => {
  for (let i = 0; i < 2000; i++) {
    if (has(name)) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  throw new Error('기다림 초과: ' + name);
};
wait('a-stat');
const seen = fs.readFileSync(lock, 'utf8');
const {openSync} = fs;
let held = null;
fs.openSync = (file, flags, ...rest) => {
  const fd = openSync(file, flags, ...rest);
  if (file === lock && flags === 'wx' && held === null) {
    signal('b-acquired');
    wait('a-done');
    held = fs.existsSync(lock);
  }
  return fd;
};
let waits = 0;
const result = finishAutopilot({home, by: '사람', phase: 'off', deps: {
  sleep() { waits++; if (!has('b-waiting')) { signal('b-waiting'); wait('a-done'); } },
  notify() {}, sendMail() { return {ok: true}; },
}});
process.stdout.write(JSON.stringify({seen, held, waits, result}));
`;

test('잠금 해제 순서: 지우기 직전에 들어온 다른 호출은 산 주인을 보고 기다리고, 그 뒤 잡은 새 잠금은 지워지지 않는다', async () => {
  const f = lockFixture();
  const lock = lockFile(f.home);
  const mark = name => fs.writeFileSync(path.join(f.home, name), '1');
  const child = spawn(process.execPath, ['--input-type=module', '-e', RELEASE_CHILD],
    {env: {...process.env, KADAN_HOME: f.home}, stdio: ['ignore', 'pipe', 'pipe']});
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  const exited = once(child, 'exit');
  let armed = false, paused = false;
  const {statSync} = fs;
  fs.statSync = (file, ...rest) => {
    const st = statSync(file, ...rest);
    if (armed && !paused && file === lock) {
      paused = true;
      mark('a-stat');
      for (let i = 0; i < 2000 && !['b-waiting', 'b-acquired'].some(n => fs.existsSync(path.join(f.home, n))); i++) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    return st;
  };
  const record = entry => { appendLedger(entry, f.home); armed = true; };
  let done;
  try { done = finishAutopilot({home: f.home, by: '사람', phase: 'off', deps: {...f.deps, record}}); }
  finally { fs.statSync = statSync; mark('a-done'); }
  const [code] = await exited;
  assert.equal(code, 0, err);
  assert.equal(done.phase, 'off');
  assert.ok(paused);
  const b = JSON.parse(out);
  assert.equal(JSON.parse(b.seen).pid, process.pid, `B가 본 잠금은 산 A의 주인 정보여야 한다: ${out}`);
  assert.ok(b.waits >= 1, 'B는 되찾지 않고 기다린다');
  assert.equal(b.held, true, 'B가 쥔 새 잠금이 A에게 지워졌다');
  assert.equal(b.result, null);
  assert.ok(!fs.existsSync(lock));
  assert.deepEqual(strayFiles(f.home), []);
  assert.deepEqual(f.entries().map(e => e.phase), ['on', 'off']);
});
