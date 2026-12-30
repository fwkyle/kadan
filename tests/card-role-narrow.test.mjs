// Why: 진행 보고·메모·결과 등록·다시 읽기는 카드의 지금 담당만 알면 되는데 원장 전체를 본문째 읽었다(KDN-TODO-058).
// 이제 인계 줄만 본문째 받되 손상 검사는 전체 읽기와 같게 한다. 여기서는 여러 상태와 손상에서 두 길의 결과·오류가 완전히 같은지 본다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {StatementSync} from 'node:sqlite';
import {appendLedger, readHandoverLedger, readLedger} from '../src/ledger.mjs';
import {appendStream, openDatabase} from '../src/storage.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';

const BOSS = 'a-감독', WORKER = 'a-작업자', HEIR = 'a-후임', LAST = 'a-후임2', KEY = 'r/card';

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-role-narrow-'));
  const cards = new CardStore(home), say = entry => appendLedger(entry, home);
  const source = path.join(home, 'source.md');
  fs.writeFileSync(source, '# 원본');
  cards.create({repo: 'r', id: 'card', repoPath: home, sourcePath: source});
  cards.create({repo: 'r', id: 'draft', repoPath: home, sourcePath: source});
  fs.writeFileSync(source, '# 고친 원본');
  for (const role of [BOSS, WORKER, HEIR]) say({kind: 'start', role, session: `kadan-${role}`, panePid: 1});
  const update = (patch, by = BOSS) => cards.update(KEY, patch, {revision: cards.get(KEY).revision, by, note: '변경'});
  update({status: 'assigned', scope: '범위', board: 'p', role: WORKER, rallyId: 'g', rallyTitle: '묶음', rallyRound: '1',
    rallyStep: 'implementation'});
  const send = (role = WORKER, extra = {}) => say({kind: 'send', by: BOSS, role, taskId: 'card', executionKey: KEY,
    digest: `d-${role}`, ...extra});
  const handover = (from, to, extra = {}) => say({kind: 'handover', phase: 'transferred', handoverId: `${from}-${to}`,
    from, to, taskIds: [KEY], by: BOSS, ...extra});
  const done = (role = WORKER) => say({kind: 'done', role, by: role, taskId: 'card', executionKey: KEY, result: 'ok'});
  // 저장 함수로는 만들 수 없는 손상 줄을 다음 순번(skip이면 하나 건너뛰어)으로 직접 붙인다.
  const raw = (stream, row, skip = 0) => {
    const db = openDatabase(home);
    const last = db.prepare("SELECT max(json_extract(payload,'$._ledgerOrder')) AS n FROM heads").get().n ?? 0;
    db.close();
    appendStream(home, `${stream}/events.jsonl`, {t: new Date().toISOString(), ...row, _ledgerOrder: last + 1 + skip});
  };
  return {home, cards, say, update, send, handover, done, raw};
}
const completion = {kind: 'send', transport: 'mailbox', replyFinal: true, completion: true, systemGenerated: 'task-completion',
  by: WORKER, role: BOSS, result: 'ok', completionTaskId: 'card'};
const STATES = {
  '발령 전': () => {},
  '발령함': f => f.send(),
  '인계': f => { f.send(); f.handover(WORKER, HEIR); },
  '연쇄 인계': f => { f.send(); f.handover(WORKER, HEIR); f.handover(HEIR, LAST); },
  '되받은 인계': f => { f.send(); f.handover(WORKER, HEIR); f.handover(HEIR, WORKER); },
  '짧은 주소로 적은 인계': f => f.handover(WORKER, HEIR, {taskIds: ['card']}),
  '다른 저장소의 같은 짧은 ID와 인계': f => {
    f.cards.create({repo: 'q', id: 'card', repoPath: f.home, body: '# 겹침'}); f.handover(WORKER, HEIR, {taskIds: ['card']});
  },
  '확정하지 않은 인계': f => f.handover(WORKER, HEIR, {phase: 'prepared'}),
  '다른 카드의 인계': f => f.handover(WORKER, HEIR, {taskIds: ['r/draft']}),
  '인계 뒤 다시 배정': f => { f.handover(WORKER, HEIR); f.update({role: LAST}); },
  '묶음이 다름': f => f.update({rallyId: 'g2', rallyTitle: '다른 묶음', rallyRound: '2', rallyStep: 'fix'}),
  '답 대기': f => { f.send(); f.say({kind: 'send', by: WORKER, role: BOSS, digest: 'q', mailId: 'q', expectReply: true, executionKey: KEY}); },
  '이전 세대': f => { f.send(); f.say({kind: 'stop', role: WORKER, session: `kadan-${WORKER}`});
    f.say({kind: 'start', role: WORKER, session: `kadan-${WORKER}`, panePid: 9}); },
  '완료': f => { f.send(); f.done(); },
  '인계 뒤 후임이 완료': f => { f.send(); f.handover(WORKER, HEIR); f.done(HEIR); },
  '취소': f => f.update({status: 'cancelled'}),
  // 지금은 설계완료로 바꾸면 담당을 비우지만, 담당이 남은 옛 줄에 메모만 남겨도 담당이 비워진다(맡긴 검수면 거절해야 한다).
  '담당이 남은 설계완료 검수': f => {
    f.update({rallyStep: 'review'}); f.send();
    const {history, body, path: file, resultPath, evidenceDir, ...row} = f.cards.get(KEY);
    appendStream(f.home, `cards/${KEY}/events.jsonl`, {...row, status: 'ready', revision: row.revision + 1});
  },
  '옛 원장의 인계': f => appendStream(f.home, 'ledger.jsonl', {kind: 'handover', phase: 'transferred', from: WORKER, to: HEIR,
    taskIds: [KEY], t: new Date().toISOString()}),
  '옛 원장의 손상 줄': f => { appendStream(f.home, 'ledger.jsonl', {broken: '손상'}); f.handover(WORKER, HEIR); },
};
const DAMAGE = {
  '완료가 가리키는 우편이 없음': [f => f.raw('tasks', {kind: 'done', role: WORKER, taskId: 'card', result: 'ok', completionMailId: '없음'}),
    /완료 우편 연결 손상/],
  '완료 없는 완료 우편': [f => f.raw('mail', {...completion, mailId: 'm', replyTo: 'x', digest: 'm'}), /완료 사건 없는 우편/],
  '완료 우편이 다른 발령에 답함': [f => {
    f.send(WORKER, {mailId: 'one'}); f.send(WORKER, {mailId: 'two', digest: 'two'});
    f.raw('tasks', {kind: 'done', role: WORKER, taskId: 'card', executionKey: KEY, result: 'ok', completionMailId: 'm'});
    f.raw('mail', {...completion, mailId: 'm', replyTo: 'one', digest: 'm', executionKey: KEY});
  }, /완료 우편 연결 손상/],
  '완료와 우편의 판정이 다름': [f => {
    f.send(WORKER, {mailId: 'one'});
    f.raw('tasks', {kind: 'done', role: WORKER, taskId: 'card', executionKey: KEY, result: 'failed', completionMailId: 'm'});
    f.raw('mail', {...completion, mailId: 'm', replyTo: 'one', digest: 'm', executionKey: KEY});
  }, /완료 우편 연결 손상/],
  '발령 짝이 없음': [f => f.raw('mail', {kind: 'send', by: BOSS, role: WORKER, taskId: 'card', mailId: 'm', digest: 'm'}),
    /dispatch 연결 손상/],
  '우편 ID 중복': [f => { for (let i = 0; i < 2; i++) f.raw('mail', {kind: 'send', by: BOSS, role: WORKER, mailId: 'm', digest: 'm'}); },
    /중복 mailId/],
  '순번 빠짐': [f => f.raw('system', {kind: 'alert'}, 1), /순번 누락/],
  '종류가 영역과 다름': [f => f.raw('system', {kind: 'done', role: WORKER, taskId: 'card', result: 'ok'}), /./],
  '무관한 카드 이력 손상': [f => appendStream(f.home, 'cards/r/draft/events.jsonl', {key: 'r/draft', revision: 9}), /카드 이력 손상/],
};
const latest = f => f.cards.get(KEY).revision;
const COMMANDS = {
  '진행 보고(작업자)': (store, f) => store.update(KEY, {activity: 'running'}, {revision: latest(f), by: WORKER, noteKind: 'progress', note: '시작'}),
  '진행 보고(후임)': (store, f) => store.update(KEY, {activity: 'waiting'}, {revision: latest(f), by: HEIR, noteKind: 'progress', note: '대기'}),
  '메모': (store, f) => store.update(KEY, {}, {revision: latest(f), by: BOSS, note: '메모'}),
  '차례 넘기기': (store, f) => store.update(KEY, {turnOwner: BOSS}, {revision: latest(f), by: BOSS, note: '차례'}),
  '결과 등록': (store, f) => store.report(KEY, {revision: latest(f), outcome: 'implemented', by: HEIR}),
  '원본 다시 읽기': store => store.refresh('r/draft', {by: BOSS}),
};
const plain = (f, value) => JSON.parse(JSON.stringify(value).replaceAll(f.home, '<홈>')
  .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<시각>'));
function run(prepare, command, whole) {
  const f = fixture();
  prepare(f);
  fs.writeFileSync(f.cards.get(KEY, {body: false}).resultPath, '결과');
  // 예전 길: 담당을 구할 때마다 원장 전체와 카드 요약을 처음부터 읽는다.
  const readers = whole ? {readEntries: () => readLedger(f.home), readCards: () => f.cards.listSummaries()} : null;
  let out;
  try { out = {value: command(new CardStore(f.home, {readers}), f)}; } catch (error) { out = {error: error.message}; }
  const {history} = f.cards.get(KEY, {body: false});
  return plain(f, {...out, history});
}

for (const [name, prepare] of Object.entries(STATES)) {
  test(`담당만 보는 카드 명령은 원장 전체를 읽은 것과 결과가 같다: ${name}`, () => {
    for (const [label, command] of Object.entries(COMMANDS)) {
      assert.deepEqual(run(prepare, command, false), run(prepare, command, true), label);
    }
  });
}
test('위 비교가 담당을 실제로 가른다: 인계 전에는 작업자만, 뒤에는 후임만 진행 보고를 남긴다', () => {
  const report = (state, who) => run(STATES[state], COMMANDS[`진행 보고(${who})`], false).error ?? '저장';
  assert.deepEqual(['작업자', '후임'].map(who => report('발령함', who)), ['저장', '진행 보고는 배정된 역할에서만 가능']);
  assert.deepEqual(['작업자', '후임'].map(who => report('인계', who)), ['진행 보고는 배정된 역할에서만 가능', '저장']);
});
for (const [name, [damage, pattern]] of Object.entries(DAMAGE)) {
  test(`원장·카드가 손상되면 예전과 같은 오류로 거절하고 아무것도 저장하지 않는다: ${name}`, () => {
    for (const [label, command] of Object.entries(COMMANDS)) {
      const now = run(damage, command, false);
      assert.match(now.error ?? '(저장함)', pattern, label);
      assert.deepEqual(now, run(damage, command, true), label);
    }
  });
}

test('담당만 보는 명령은 인계가 아닌 원장 줄의 본문을 받지 않고, 상태를 바꾸는 명령은 예전처럼 전체를 읽는다', t => {
  const f = fixture();
  f.send(); f.say({kind: 'alert', by: 'watch', message: '무관한-본문'});
  let bodies = 0;
  for (const method of ['all', 'iterate', 'get']) {
    const original = StatementSync.prototype[method];
    t.mock.method(StatementSync.prototype, method, function (...args) {
      const found = original.apply(this, args), rows = method === 'get' ? [found] : [...found];
      bodies += rows.filter(row => String(row?.payload ?? '').includes('무관한-본문')).length;
      return method === 'get' ? found : method === 'all' ? rows : rows[Symbol.iterator]();
    });
  }
  COMMANDS['메모'](f.cards, f);
  assert.equal(bodies, 0);
  f.update({status: 'hold'});
  assert.ok(bodies > 0);
});

// KDN-TODO-768: 다시 열기의 원장 읽기는 인계만 읽는 길(readHandoverLedger)로 바꾸지 않는다. 두 가지 판정이 빠진다.
test('업무 다시 열기는 완료 우편 연결 손상과 자유 세션 책임자를 거절한다(인계만 읽는 길에는 둘 다 보이지 않는다)', () => {
  const closed = () => {
    const f = fixture(), works = new WorkStore(f.home);
    works.create({key: 'r/w', title: 'w', goal: 'g', scope: 's', acceptance: 'a', owner: BOSS, repoPath: f.home, board: 'p'});
    works.change('r/w', 'cancel', {result: '근거'}, {revision: 1, by: BOSS, note: '취소'});
    return {f, reopen: () => works.change('r/w', 'reopen', {}, {revision: 2, by: BOSS, note: '다시'})};
  };
  const damaged = closed();
  DAMAGE['완료가 가리키는 우편이 없음'][0](damaged.f);
  assert.throws(damaged.reopen, /완료 우편 연결 손상/);
  assert.deepEqual(readHandoverLedger(damaged.f.home), []);
  const solo = closed();
  solo.f.say({kind: 'start', role: BOSS, session: `kadan-${BOSS}`, roleProfile: 'solo'});
  assert.throws(solo.reopen, /자유 세션\(solo\)/);
  assert.equal(readHandoverLedger(solo.f.home).some(e => e.kind === 'start'), false);
  assert.equal(closed().reopen().status, 'open');
});
