// 문서(docs/runner-settings.md "agy 대화 찾기")에 적힌 운영 반영 명령을 글자 그대로 격리 홈에서 실행하고,
// 저장된 표 값으로 쉬는 agy(대화 .db는 안 열고 presence 잠금만 엶)의 대화를 찾는지 본다. 실제 agy는 쓰지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {commandWords} from '../src/ai-identity.mjs';
import {findConversation, conversationStored} from '../src/runner-table.mjs';
import {readSettings, DEFAULT_FAMILIES} from '../src/runner-settings.mjs';
import {guardedReason} from '../src/autopilot-guard.mjs';
import {AGY_CONVERSATION_PATTERN, AGY_CONVERSATION_STORED, UUID} from './helpers/runner-table.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const DOC = fs.readFileSync(new URL('../docs/runner-settings.md', import.meta.url), 'utf8');
const ID = '0197aaaa-1111-4222-8333-444455556666';
const OTHER = '0197bbbb-1111-4222-8333-444455556666';

// 문서의 명령 한 줄. 셸이 읽는 것과 같은 규칙(commandWords)으로 낱말을 나눈다.
const documented = DOC.split('\n').find(line => line.startsWith(`kadan runners runner agy --table '{"conversation"`));
// 지금 운영 표와 같은 꼴의 옛 값: 열린 .db만 보고 stored가 없다.
const OLD = {kind: 'open-file', pattern: `/antigravity-cli/conversations/(${UUID})\\.db$`};
const AGY_ROW = {spawn: 'agy --model {model} --dangerously-skip-permissions',
  resume: 'agy --model {model} --dangerously-skip-permissions --conversation {conversation}',
  version: 'agy --version', models: [{model: 'gemini-test-high', efforts: []}], conversation: OLD};

function homeWithOldTable() {
  const home = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'agy-table-'));
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify({version: 1, revision: 119, activePreset: 'A',
    families: DEFAULT_FAMILIES, blocked: [], presets: {A: {label: '시험', roles: {}}},
    runners: {codex: {spawn: 'codex --model {model} -c model_reasoning_effort="{effort}"', models: []}, agy: AGY_ROW}}));
  return home;
}
const env = home => { const next = {...process.env, KADAN_HOME: home}; delete next.KADAN_ROLE; return next; };

test('문서의 운영 반영 명령은 한 줄이고, 표 JSON이 시험용 표(helpers/runner-table.mjs)의 agy 값과 같다', () => {
  assert.ok(documented, '문서에 명령 줄이 있다');
  const words = commandWords(documented);
  assert.deepEqual(words.slice(0, 5), ['kadan', 'runners', 'runner', 'agy', '--table']);
  assert.deepEqual(words.slice(6, 9), ['--revision', 'N', '--reason']);
  assert.equal(words.length, 10);
  assert.deepEqual(JSON.parse(words[5]), {conversation: {kind: 'open-file', pattern: AGY_CONVERSATION_PATTERN, stored: AGY_CONVERSATION_STORED}});
  assert.equal(AGY_CONVERSATION_STORED.includes('*'), false, '저장 파일은 글롭 없는 정확한 경로다');
});

test('격리 홈에서 문서의 명령 그대로 실행: conversation 칸만 바뀌고, 저장된 값으로 쉬는 agy의 대화를 찾는다', () => {
  const home = homeWithOldTable();
  const lock = id => `/h/.gemini/antigravity-cli/presence/${id}.lock`, db = id => `/h/.gemini/antigravity-cli/conversations/${id}.db`;
  const idle = [lock(ID), '/h/.gemini/antigravity-cli/log/cli-20300305_170000.log'];
  const find = (spec, files, exists = () => true) => findConversation(spec, {openFiles: () => files, homeDir: '/h', exists});
  // 바꾸기 전(지금 운영과 같은 값): 쉬는 agy의 대화를 찾지 못한다 — 고치려는 결함.
  assert.throws(() => find(readSettings(home).runners.agy.conversation, idle), /열어 둔 대화 파일이 없다/);

  const words = commandWords(documented).map(word => word === 'N' ? '119' : word);
  const run = spawnSync(process.execPath, [CLI, ...words.slice(1)], {env: env(home), encoding: 'utf8', timeout: 30000});
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const saved = readSettings(home);
  assert.equal(saved.revision, 120);
  const {conversation, ...rest} = saved.runners.agy;
  const {conversation: _old, ...before} = AGY_ROW;
  assert.deepEqual(rest, before, '다른 칸(spawn·resume·version·모델 목록)은 그대로다');
  assert.deepEqual(conversation, {kind: 'open-file', pattern: AGY_CONVERSATION_PATTERN, stored: AGY_CONVERSATION_STORED});
  assert.deepEqual(saved.runners.codex, readSettings(homeWithOldTable()).runners.codex, '다른 실행기 행은 그대로다');

  // 저장된 값으로: 잠금만 → 찾음, .db와 잠금이 다름·잠금 둘 → 거절, 잠금은 있는데 저장 파일 없음 → 거절.
  const checked = [];
  assert.equal(find(conversation, idle, file => { checked.push(file); return true; }), ID);
  assert.deepEqual(checked, [`/h/.gemini/antigravity-cli/conversations/${ID}.db`]);
  assert.equal(find(conversation, [db(ID), lock(ID)]), ID);
  assert.throws(() => find(conversation, [db(ID), lock(OTHER)]), /하나로 확정할 수 없다/);
  assert.throws(() => find(conversation, [lock(ID), lock(OTHER)]), /하나로 확정할 수 없다/);
  assert.throws(() => find(conversation, idle, () => false), /아직 저장되지 않았다/);
  assert.throws(() => find(conversation, ['/h/.gemini/antigravity-cli/log/cli-20300305_170000.log']), /열어 둔 대화 파일이 없다/);
  assert.equal(conversationStored(conversation, ID, {homeDir: '/h', exists: () => true}), true);
  // 검수 재현 입력(2026-12-02): 다른 루트의 잠금·뒤바뀐 확장자는 저장 파일이 있어도 근거가 아니다.
  for (const file of [`/h/scratch/antigravity-cli/presence/${OTHER}.lock`, `/h/scratch/.gemini/antigravity-cli/presence/${OTHER}.lock`,
    `/h/.gemini/antigravity-cli/presence/${OTHER}.db`, `/h/.gemini/antigravity-cli/conversations/${OTHER}.lock`]) {
    assert.throws(() => find(conversation, [file]), error => error.conversationAbsent === true, file);
    assert.equal(find(conversation, [lock(ID), file]), ID, `정상 잠금 + ${file}`);
  }

  // 같은 명령을 낡은 revision으로 다시 치면 거절되고 값은 그대로다.
  const again = spawnSync(process.execPath, [CLI, ...words.slice(1)], {env: env(home), encoding: 'utf8', timeout: 30000});
  assert.notEqual(again.status, 0);
  assert.equal(readSettings(home).revision, 120);
});

test('Autopilot이 켜진 동안 역할 세션이 이 명령을 치려면 --quote가 필요하다(사람은 그대로)', () => {
  const words = commandWords(documented);
  const flags = {table: words[5], revision: '119', reason: words[9]};
  assert.equal(guardedReason('runners', ['runner', 'agy'], flags), 'runners runner');
  assert.equal(guardedReason('runners', ['runner', 'agy'], {...flags, quote: 'agy 표 고쳐'}), null);
  assert.equal(guardedReason('runners', ['show'], {}), null);
});
