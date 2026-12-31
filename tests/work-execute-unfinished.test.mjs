import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readLedger} from '../src/ledger.mjs';
import {openDatabase} from '../src/storage.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {workCommand} from '../src/work-command.mjs';

// KDN-TODO-124: 실행 등록 뒤 배정·plan 저장이 실패하면 무엇이 남았는지와 이어 갈 명령 한 줄을 낸다.
// 전송까지 이어지는 길은 tests/work-execute-allow-old-runner.test.mjs(실제 CLI+격리 tmux)가 본다.
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const KEY = 'repo-a/work-unfinished';
const SCOPE = "첫 줄 '따옴표' $HOME\n둘째 줄 \\n 그대로 `x`";

function fixture(t, scope = SCOPE) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-work-unfinished-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const context = {home, by: '감독'}, body = path.join(home, 'body.md');
  workCommand(['create', KEY], {title: "업무 '하나'", goal: '결과', scope, acceptance: '조건', owner: '감독',
    'repo-path': home, board: '시험판'}, context);
  fs.writeFileSync(body, '# 구현\n\n## 읽고 시작할 것\n- /abs/AGENTS.md — 규칙\n');
  const execute = (extra = {}, send) => {
    try {
      return {out: workCommand(['execute', KEY], {revision: String(new WorkStore(home).get(KEY).revision),
        phase: 'implementation', round: '2', title: '구현', 'body-file': body, note: '2라운드 발령', assign: '작업자', ...extra},
        {...context, send})};
    } catch (error) { return {error}; }
  };
  // 안내한 줄을 붙여 넣은 그대로 셸에서 친다.
  const paste = line => spawnSync('bash', ['-c', line.replaceAll('kadan ', `'${process.execPath}' '${cli}' `)],
    {cwd: os.tmpdir(), encoding: 'utf8', timeout: 15000,
      env: {...process.env, KADAN_HOME: home, KADAN_ROLE: '감독', KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off'}});
  const plans = key => readLedger(home).filter(e => e.kind === 'plan' && e.executionKey === key).length;
  return {home, execute, paste, plans, cards: new CardStore(home)};
}
const lastLine = error => error.message.split('\n').at(-1);
const next = error => lastLine(error).split('이어가기: ')[1];

test('다른 쓰기가 잠금을 쥐어 배정이 database is locked로 실패하면 초안과 이어 갈 한 줄을 알리고, 그 줄로 배정이 끝난다', t => {
  const f = fixture(t), {update} = CardStore.prototype, wait = process.env.KADAN_BUSY_TIMEOUT_MS;
  process.env.KADAN_BUSY_TIMEOUT_MS = '50';
  t.after(() => {
    if (wait === undefined) delete process.env.KADAN_BUSY_TIMEOUT_MS;
    else process.env.KADAN_BUSY_TIMEOUT_MS = wait;
  });
  t.mock.method(CardStore.prototype, 'update', function (...args) {
    const other = openDatabase(f.home);
    other.exec('BEGIN IMMEDIATE');
    try { return update.apply(this, args); } finally { other.exec('ROLLBACK'); other.close(); }
  });
  const {error} = f.execute();
  t.mock.restoreAll();
  assert.match(error?.message ?? '', /database is locked/);
  const [draft] = f.cards.list();
  assert.deepEqual([draft.status, f.plans(draft.key)], ['draft', 0]);
  assert.ok(lastLine(error).startsWith(
    `오류: 배정 안 됨 — 카드 ${draft.key}는 초안(draft)으로 남음(작업자 일을 받지 못함). 이어가기: kadan card update `), lastLine(error));
  assert.match(error.message, /같은 명령을 다시 치면 실행이 하나 더 생긴다/);
  assert.doesNotMatch(next(error), /kadan dispatch/, '--dispatch를 주지 않았으면 전송은 권하지 않는다');
  const pasted = f.paste(next(error));
  assert.equal(pasted.status, 0, pasted.stderr);
  assert.equal(f.cards.list().length, 1, '실행이 늘지 않는다');
  // 한 번에 성공한 배정과 같은 칸이 남는다(줄바꿈·따옴표가 든 범위도 글자 그대로).
  const resumed = f.cards.get(draft.key), {out} = f.execute();
  const fields = c => ['status', 'scope', 'board', 'role', 'rallyId', 'rallyTitle', 'rallyRound', 'rallyStep',
    'note', 'by', 'revision'].map(k => c[k]);
  assert.deepEqual(fields(resumed), fields(out.card));
  assert.equal(resumed.scope, SCOPE);
  assert.equal(f.plans(draft.key), 1);
});

test('배정은 됐고 plan 기록만 실패하면 assigned로 남았다고 알리고 plan 한 줄만 권한다', t => {
  const f = fixture(t), db = openDatabase(f.home);
  db.exec(`CREATE TRIGGER fail_plan BEFORE INSERT ON events WHEN NEW.stream='tasks/events.jsonl'
    AND json_extract(NEW.payload,'$.kind')='plan' BEGIN SELECT RAISE(ABORT, '가짜 plan 실패'); END`);
  const {error} = f.execute();
  db.exec('DROP TRIGGER fail_plan');
  db.close();
  const [card] = f.cards.list();
  assert.deepEqual([card.status, f.plans(card.key)], ['assigned', 0]);
  assert.equal(lastLine(error), `오류: plan 기록 안 됨 — 카드 ${card.key}는 assigned로 남음. 이어가기: kadan plan '시험판' '${card.key}'`);
  const pasted = f.paste(next(error));
  assert.equal(pasted.status, 0, pasted.stderr);
  assert.equal(f.plans(card.key), 1);
});

// 특정 쓰기 하나만 실패시킨다. 돌려준 함수를 부르면 다시 쓸 수 있다.
const ASSIGN = "NEW.stream LIKE 'cards/%' AND json_extract(NEW.payload,'$.role')='작업자'";
const PLAN = "NEW.stream='tasks/events.jsonl' AND json_extract(NEW.payload,'$.kind')='plan'";
function failWrite(home, when) {
  const run = sql => { const db = openDatabase(home); try { db.exec(sql); } finally { db.close(); } };
  run(`CREATE TRIGGER fail_write BEFORE INSERT ON events WHEN ${when} BEGIN SELECT RAISE(ABORT, '가짜 쓰기 실패'); END`);
  return () => run('DROP TRIGGER fail_write');
}
const OTHER = {status: 'assigned', scope: 'A만', board: '다른판', role: '다른작업자', rallyId: 'other', rallyTitle: '다른 일',
  rallyRound: '1', rallyStep: 'implementation'};
// 짐작한 명령 대신 지금 카드를 먼저 보라는 줄인지, 그 줄을 쳐도 카드와 plan이 그대로인지 본다.
function assertShowOnly(f, error, head) {
  const [card] = f.cards.list(), line = lastLine(error), plans = f.plans(card.key);
  assert.ok(line.startsWith(`오류: ${head} — 카드 ${card.key}`), line);
  assert.ok(line.endsWith(`먼저 확인: kadan card show '${card.key}'`), line);
  // 정리(cancelled)도 권하지 않는다. 그사이 다른 담당의 카드가 됐을 수 있다.
  assert.doesNotMatch(error.message, /card update|kadan plan|dispatch/);
  assert.match(error.message, /같은 명령을 다시 치면 실행이 하나 더 생긴다/);
  const shown = f.paste(line.split('먼저 확인: ')[1]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).revision, card.revision);
  assert.deepEqual([f.cards.get(card.key).revision, f.plans(card.key)], [card.revision, plans]);
  return card;
}

for (const [name, patch] of [['범위를 줄임', {scope: 'A만'}], ['다른 담당에게 배정', OTHER], ['취소', {status: 'cancelled'}]]) {
  test(`배정 도중 다른 사람이 초안을 바꾸면(${name}) 옛 값으로 덮어쓰는 명령을 내지 않는다`, t => {
    const f = fixture(t), {update} = CardStore.prototype;
    t.mock.method(CardStore.prototype, 'update', function (key, ...args) {
      update.call(this, key, patch, {revision: 1, by: '다른감독', note: '먼저 바꿈'});
      return update.call(this, key, ...args);
    });
    const {error} = f.execute({dispatch: '지시'}, () => assert.fail('전송하지 않는다'));
    t.mock.restoreAll();
    const card = assertShowOnly(f, error, '배정 안 됨');
    assert.equal(card.revision, 2);
    for (const [field, value] of Object.entries(patch)) assert.equal(card[field], value, field);
  });
}

test('등록과 배정 사이에 초안이 바뀌고 배정도 실패하면, 옛 값으로 덮어쓰는 명령을 내지 않는다', t => {
  const f = fixture(t), {change} = WorkStore.prototype, restore = failWrite(f.home, ASSIGN);
  t.mock.method(WorkStore.prototype, 'change', function (...args) {
    const work = change.apply(this, args);
    new CardStore(f.home).update(work.executions.at(-1).key, {scope: 'A만'}, {revision: 1, by: '다른감독', note: '범위 줄임'});
    return work;
  });
  const {error} = f.execute();
  t.mock.restoreAll();
  restore();
  const card = assertShowOnly(f, error, '배정 안 됨');
  assert.deepEqual([card.status, card.scope, card.revision], ['draft', 'A만', 2]);
});

// KDN-TODO-1151(early-edit): 배정이 실패하지 않아도, 등록과 배정 사이에 바뀐 초안은 덮어쓰지 않는다.
for (const [name, patch] of [['범위를 줄임', {scope: 'A만'}], ['다른 담당에게 배정', OTHER], ['취소', {status: 'cancelled'}]]) {
  test(`등록과 배정 사이에 다른 사람이 초안을 바꾸면(${name}) 배정하지 않고 거절한다`, t => {
    const f = fixture(t), {change} = WorkStore.prototype;
    t.mock.method(WorkStore.prototype, 'change', function (...args) {
      const work = change.apply(this, args);
      new CardStore(f.home).update(work.executions.at(-1).key, patch, {revision: 1, by: '다른감독', note: '먼저 바꿈'});
      return work;
    });
    const {error} = f.execute({dispatch: '지시'}, () => assert.fail('전송하지 않는다'));
    t.mock.restoreAll();
    assert.ok(error, '덮어쓰지 않고 거절한다');
    assert.match(error.message, /카드가 변경됨/);
    const card = assertShowOnly(f, error, '배정 안 됨');
    assert.deepEqual([card.revision, f.plans(card.key)], [2, 0]);
    for (const [field, value] of Object.entries(patch)) assert.equal(card[field], value, field);
  });
}

// KDN-TODO-1151(late-send): plan까지 남긴 뒤 전송이 안 됐을 때도 지금 카드를 보고 안내한다.
const refuse = delivery => Object.assign(new Error('가짜 전송 거절'), delivery ? {delivery} : {});
for (const delivery of ['not-sent', undefined]) {
  test(`plan 뒤 전송 실패(${delivery ?? '표시 없음'}) 사이에 담당이 바뀌면 옛 역할로 다시 보내라고 하지 않는다`, t => {
    const f = fixture(t);
    const {error} = f.execute({dispatch: '지시'}, ({executionKey}) => {
      f.cards.update(executionKey, OTHER, {revision: 2, by: '다른감독', note: '담당 바꿈'});
      throw refuse(delivery);
    });
    const card = assertShowOnly(f, error, '전달 안 됨');
    assert.deepEqual([card.role, card.board, f.plans(card.key)], ['다른작업자', '다른판', 1]);
  });
}

test('대조군: 카드가 그대로면 다시 보낼 명령을, 창에 들어갔을 수 있으면 창 확인만 안내한다', t => {
  const f = fixture(t), {error} = f.execute({dispatch: '지시'}, () => { throw refuse('not-sent'); });
  assert.match(lastLine(error), /^오류: 전달 안 됨 — 카드 \S+는 assigned로 남음\(작업자 일을 받지 못함\)\. 다시 보내기: kadan dispatch '작업자' /);
  for (const delivery of ['sent', 'unknown']) {
    const again = f.execute({dispatch: '지시'}, ({executionKey}) => {
      f.cards.update(executionKey, OTHER, {revision: 2, by: '다른감독', note: '담당 바꿈'});
      throw refuse(delivery);
    }).error;
    assert.match(again.message, /지시를 다시 보내지 말고 kadan read 작업자/);
    assert.doesNotMatch(again.message, /전달 안 됨|다시 보내기/);
  }
});

// 배정은 저장됐고, 그 뒤 실패를 알리기 전에 다른 사람이 담당과 판을 바꾼 경우.
for (const [name, head, extra] of [
  ['plan 실패', 'plan 기록 안 됨', {}],
  ['plan 실패(--dispatch)', '전달 안 됨', {dispatch: '지시'}],
]) {
  test(`배정 뒤 ${name} 사이에 담당이 바뀌면 옛 판·역할의 명령을 내지 않는다`, t => {
    const f = fixture(t), {list} = CardStore.prototype, restore = failWrite(f.home, PLAN);
    t.mock.method(CardStore.prototype, 'list', function () {
      const cards = list.call(this);
      f.cards.update(cards[0].key, OTHER, {revision: cards[0].revision, by: '다른감독', note: '담당 바꿈'});
      return cards;
    });
    const {error} = f.execute(extra, () => assert.fail('전송하지 않는다'));
    t.mock.restoreAll();
    restore();
    const card = assertShowOnly(f, error, head);
    assert.deepEqual([card.status, card.role, card.board], ['assigned', '다른작업자', '다른판']);
  });
}

// CLI는 --로 시작하는 값을 따옴표로 감싸도 옵션으로 읽는다. --help면 배정 없이 종료 0이 되어 plan만 남았다.
for (const [name, scope, extra] of [
  ['범위 --help', ' --help', {}], ['범위 --status …', ' --status 옵션 점검', {}],
  ['이유 -h', '범위', {note: '-h'}], ['이유 --note', '범위', {note: '--note'}],
]) {
  test(`옵션처럼 읽히는 값(${name})이 있으면 실행 명령을 내지 않는다`, t => {
    const f = fixture(t, scope), restore = failWrite(f.home, ASSIGN);
    const {error} = f.execute(extra);
    restore();
    const card = assertShowOnly(f, error, '배정 안 됨');
    assert.deepEqual([card.status, card.revision, f.plans(card.key)], ['draft', 1, 0]);
    assert.match(lastLine(error), /--로 시작/);
  });
}

test('대조군: --가 앞이 아닌 값은 지금처럼 한 줄로 배정과 plan이 끝난다', t => {
  const f = fixture(t, '옵션 --help 점검 -h'), restore = failWrite(f.home, ASSIGN);
  const {error} = f.execute();
  restore();
  const pasted = f.paste(next(error));
  assert.equal(pasted.status, 0, pasted.stderr);
  const [card] = f.cards.list();
  assert.deepEqual([card.status, card.revision, card.scope, f.plans(card.key)], ['assigned', 2, '옵션 --help 점검 -h', 1]);
});
