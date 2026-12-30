// Why: 역할마다 따로 대화를 고르면 두 역할이 같은 대화 번호의 복구 명령을 받는다. 그대로 치면 한 대화를 두 창이 이어 연다.
// 실제 스크립트를 격리 홈·가짜 tmux로 돌린다. 운영 원장·운영 tmux에는 닿지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';

const script = fileURLToPath(new URL('../scripts/recover-sessions.mjs', import.meta.url));
const ID = '00000000-0000-4000-8000-000000000001', OTHER = '00000000-0000-4000-8000-000000000002';
const NEW = 'codex --model fixture-model', RESUME = `codex resume ${ID} --model fixture-model`;

function run({starts, metas, alive = []}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-recover-duplicate-'));
  const home = path.join(root, 'home'), kadan = path.join(root, 'kadan'), bin = path.join(root, 'bin');
  const sessions = path.join(home, '.codex', 'sessions');
  for (const dir of [sessions, kadan, bin]) fs.mkdirSync(dir, {recursive: true});
  const db = new DatabaseSync(path.join(kadan, 'kadan.sqlite'));
  try {
    db.exec('CREATE TABLE events (payload TEXT NOT NULL)');
    for (const [role, cmd, second, cwd = '/fixture'] of starts) {
      db.prepare('INSERT INTO events (payload) VALUES (?)').run(JSON.stringify({kind: 'start', role, cwd, cmd,
        t: `2026-10-15T00:00:${String(second).padStart(2, '0')}Z`}));
    }
  } finally { db.close(); }
  metas.forEach(([id, second, cwd = '/fixture'], index) => fs.writeFileSync(path.join(sessions, `${index}.jsonl`),
    `${JSON.stringify({type: 'session_meta', payload: {id, cwd, timestamp: `2026-10-15T00:00:${String(second).padStart(2, '0')}Z`}})}\n`));
  fs.writeFileSync(path.join(bin, 'tmux'), `#!${process.execPath}\nconsole.log(${JSON.stringify(alive.join('\n'))});\n`, {mode: 0o700});
  const result = spawnSync(process.execPath, [script, '--show-commands'], {cwd: root, encoding: 'utf8', timeout: 10000,
    env: {...process.env, HOME: home, KADAN_HOME: kadan, KADAN_LITE_HOME: kadan, KADAN_WINDOW: 'none', KADAN_NOTIFY: 'off',
      PATH: `${bin}:${process.env.PATH}`}});
  assert.equal(result.status, 0, result.stderr);
  const block = role => result.stdout.split('\n\n').find(part => part.includes(`] ${role}  (`)) ?? '';
  return {out: result.stdout, block};
}
const held = text => {
  assert.doesNotMatch(text, /복구>/);
  assert.match(text, /복구 명령 보류:/);
  assert.match(text, new RegExp(`후보 ${ID}`));
  assert.match(text, /같은 대화를 다른 역할도/);
};

test('유일 후보끼리 같은 대화: 두 역할 모두 보류하고 후보로만 보인다', () => {
  const {out, block} = run({starts: [['qa-a', NEW, 0], ['qa-b', NEW, 3]], metas: [[ID, 4]]});
  held(block('qa-a')); held(block('qa-b'));
  assert.match(out, /되살릴 수 있음 0 \/ 후보 여럿 2 /);
});

test('한쪽은 명령에 있는 resume, 다른 쪽은 폴더+시각: 둘 다 보류한다', () => {
  const {out, block} = run({starts: [['qa-a', RESUME, 0], ['qa-b', NEW, 3]], metas: [[ID, 4]]});
  held(block('qa-a')); held(block('qa-b'));
  assert.match(out, /되살릴 수 있음 0 /);
});

test('살아 있어 건너뛴 역할의 대화도 겹침으로 센다', () => {
  const {out, block} = run({starts: [['qa-a', NEW, 0], ['qa-b', NEW, 3]], metas: [[ID, 4]], alive: ['kadan-qa-a']});
  held(block('qa-b'));
  assert.equal(block('qa-a'), '');
  assert.match(out, /살아있어 건너뜀 1/);
});

test('대화가 서로 다르면 지금처럼 둘 다 복구 명령을 준다', () => {
  const {out, block} = run({starts: [['qa-a', RESUME, 0], ['qa-b', NEW, 3, '/other']], metas: [[OTHER, 4, '/other']]});
  assert.match(block('qa-a'), new RegExp(`복구>.*${ID}`));
  assert.match(block('qa-b'), new RegExp(`복구>.*${OTHER}`));
  assert.match(out, /되살릴 수 있음 2 /);
});

test('후보가 여럿인 역할의 후보도 겹침으로 센다: 다른 역할의 유일 후보와 겹치면 보류한다', () => {
  for (const alive of [[], ['kadan-qa-a']]) {
    // qa-a(10초)의 후보는 ID(20초)·OTHER(11초) 둘, qa-b(20초)의 후보는 ID 하나다.
    const {out, block} = run({starts: [['qa-a', NEW, 10], ['qa-b', NEW, 20]], metas: [[ID, 20], [OTHER, 11]], alive});
    held(block('qa-b'));
    assert.match(out, /되살릴 수 있음 0 /, `살아 있는 역할 ${alive.length}`);
    if (!alive.length) assert.match(block('qa-a'), new RegExp(`후보 ${OTHER}[\\s\\S]*후보 ${ID}`));
  }
});

test('화면에 보이는 3개 밖의 후보도 겹침으로 센다', () => {
  const extra = n => `00000000-0000-4000-8000-0000000000${n}`;
  const {block} = run({starts: [['qa-a', NEW, 10], ['qa-b', NEW, 30]],
    metas: [[extra(11), 11], [extra(12), 12], [extra(13), 13], [ID, 40]]});
  assert.doesNotMatch(block('qa-a'), new RegExp(ID), 'qa-a 화면에는 가까운 3개만 보인다');
  held(block('qa-b'));
});

test('대화 번호가 없는 깨진 대화 파일: `후보 undefined`를 보이지 않고, 그 때문에 겹침으로 세지도 않는다', () => {
  // 두 역할 모두 번호 없는 파일 하나만 걸린다.
  const lone = run({starts: [['qa-a', NEW, 0], ['qa-b', NEW, 3]], metas: [[undefined, 4]]});
  assert.doesNotMatch(lone.out, /undefined|같은 대화를 다른 역할도|복구>/);
  // 번호 있는 후보와 섞이면 번호 있는 것만 보이고, 어느 것인지 모르므로 여전히 보류한다.
  const mixed = run({starts: [['qa-a', NEW, 0]], metas: [[undefined, 1], [ID, 4]]});
  assert.doesNotMatch(mixed.out, /undefined|복구>/);
  assert.match(mixed.block('qa-a'), new RegExp(`후보 ${ID}`));
});
