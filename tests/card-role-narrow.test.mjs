// Why: 진행 보고·메모·결과 등록·다시 읽기는 카드의 지금 담당만 알면 된다. 인계 줄만 받는 좁은 읽기로 바꿔 봤지만(KDN-TODO-058)
// 전체 읽기만 거절하는 손상이 남아 되돌렸다. 여기서는 담당 판정과, 좁은 읽기가 놓치기 쉬운 손상에서 저장하지 않는지를 본다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {appendLedger, readHandoverLedger} from '../src/ledger.mjs';
import {appendStream, openDatabase, readStream} from '../src/storage.mjs';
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
  // 저장 함수로는 만들 수 없는 손상 줄을 다음 순번(skip이면 하나 건너뛰어)으로 직접 붙인다.
  const raw = (stream, row, skip = 0) => {
    const db = openDatabase(home);
    const last = db.prepare("SELECT max(json_extract(payload,'$._ledgerOrder')) AS n FROM heads").get().n ?? 0;
    db.close();
    appendStream(home, `${stream}/events.jsonl`, {t: new Date().toISOString(), ...row, _ledgerOrder: last + 1 + skip});
  };
  return {home, cards, say, update, send, handover, raw};
}
const completion = {kind: 'send', transport: 'mailbox', replyFinal: true, completion: true, systemGenerated: 'task-completion',
  by: WORKER, role: BOSS, result: 'ok', completionTaskId: 'card'};
const STATES = {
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
  '옛 원장의 인계': f => appendStream(f.home, 'ledger.jsonl', {kind: 'handover', phase: 'transferred', from: WORKER, to: HEIR,
    taskIds: [KEY], t: new Date().toISOString()}),
  // 지금은 설계완료로 바꾸면 담당을 비우지만, 담당이 남은 옛 줄에 메모만 남겨도 담당이 비워진다.
  '담당이 남은 설계완료 검수': f => {
    f.update({rallyStep: 'review'}); f.send();
    const {history, body, path: file, resultPath, evidenceDir, ...row} = f.cards.get(KEY);
    appendStream(f.home, `cards/${KEY}/events.jsonl`, {...row, status: 'ready', revision: row.revision + 1});
  },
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
const DAMAGED_TRANSFER = {kind: 'handover', phase: 'transferred', handoverId: 'h', from: 'b-갑', to: 'b-을', taskIds: ['r/draft'],
  rawTaskIds: 42, t: new Date().toISOString()};
Object.assign(DAMAGE, {
  '다른 실행의 확정 인계 주소가 깨짐': [f => f.say(DAMAGED_TRANSFER), /number 42 is not iterable/],
  '옛 원장의 확정 인계 주소가 깨짐': [f => appendStream(f.home, 'ledger.jsonl', DAMAGED_TRANSFER), /number 42 is not iterable/],
});
const prepared = state => {
  const f = fixture();
  state(f);
  fs.writeFileSync(f.cards.get(KEY, {body: false}).resultPath, '결과');
  return f;
};
const attempt = (f, label) => { try { COMMANDS[label](f.cards, f); return '저장'; } catch (error) { return error.message; } };

const NOT_MINE = '진행 보고는 배정된 역할에서만 가능';
for (const [name, worker, heir] of [
  ['발령함', '저장', NOT_MINE], ['인계', NOT_MINE, '저장'], ['연쇄 인계', NOT_MINE, NOT_MINE], ['되받은 인계', '저장', NOT_MINE],
  ['짧은 주소로 적은 인계', NOT_MINE, '저장'], ['다른 저장소의 같은 짧은 ID와 인계', '저장', NOT_MINE],
  ['확정하지 않은 인계', '저장', NOT_MINE], ['다른 카드의 인계', '저장', NOT_MINE], ['인계 뒤 다시 배정', NOT_MINE, NOT_MINE],
  ['옛 원장의 인계', NOT_MINE, '저장'],
]) test(`진행 보고는 지금 담당만 남긴다: ${name}`, () => {
  assert.deepEqual(['작업자', '후임'].map(who => attempt(prepared(STATES[name]), `진행 보고(${who})`)), [worker, heir]);
});
test('담당이 남은 옛 설계완료 검수에는 메모만 남겨도 맡긴 검수라고 거절한다', () => {
  assert.match(attempt(prepared(STATES['담당이 남은 설계완료 검수']), '메모'), /이미 맡겼거나 결과가 있는 검수라 담당을 바꿀 수 없다/);
});
for (const [name, [damage, pattern]] of Object.entries(DAMAGE)) {
  test(`원장·카드가 손상되면 담당만 보는 명령도 거절하고 아무것도 저장하지 않는다: ${name}`, () => {
    const f = prepared(damage);
    for (const label of Object.keys(COMMANDS)) {
      const before = ['r/card', 'r/draft'].map(key => readStream(f.home, `cards/${key}/events.jsonl`).length);
      assert.match(attempt(f, label), pattern, label);
      assert.deepEqual(['r/card', 'r/draft'].map(key => readStream(f.home, `cards/${key}/events.jsonl`).length), before, label);
    }
  });
}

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
