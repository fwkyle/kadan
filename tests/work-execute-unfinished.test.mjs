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
  const execute = () => {
    try {
      return {out: workCommand(['execute', KEY], {revision: String(new WorkStore(home).get(KEY).revision),
        phase: 'implementation', round: '2', title: '구현', 'body-file': body, note: '2라운드 발령', assign: '작업자'}, context)};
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
