// 문서(docs/runner-settings.md "비서 자리를 지금 비서의 실행기에 맞추기")에 적힌 운영 반영 명령을 글자 그대로 격리 홈에서 실행한다.
// 실행 전(자리 = codex, 비서 = agy)은 저장된 명령 그대로 + 안내, 실행 뒤(자리 = agy)는 자리 값이 쓰이는 것까지 본다.
// 모델 이름은 문서의 명령에서 읽는다(이 파일에 실제 모델 이름을 적지 않는다). 실제 실행기·tmux는 쓰지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {commandWords} from '../src/ai-identity.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {readSettings, DEFAULT_FAMILIES} from '../src/runner-settings.mjs';
import {secretaryCommandFromSettings} from '../src/secretary-settings.mjs';
import {TABLE} from './helpers/runner-table.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const DOC = fs.readFileSync(new URL('../docs/runner-settings.md', import.meta.url), 'utf8');
const ID = '0197aaaa-1111-4222-8333-444455556666';
const QUOTE = '비서 자리를 지금 비서에 맞춰 줘';

// 문서의 명령 한 줄. 셸이 읽는 것과 같은 규칙(commandWords)으로 낱말을 나눈다.
const documented = DOC.split('\n').find(line => line.startsWith('kadan runners set secretary --runner agy --model '));
const words = commandWords(documented ?? '');
const MODEL = words[7];
// 머지 직후 운영과 같은 꼴: 비서 자리는 codex 값, 실제 비서는 agy(체크포인트 version 2의 저장된 명령).
const CODEX_SLOT = {runner: 'codex', model: 'gpt-test', effort: 'medium'};
const savedCommand = model => `agy --model ${model} --dangerously-skip-permissions --conversation ${ID}`;

function makeHome({autopilot = false} = {}) {
  const home = fs.mkdtempSync(path.join(process.env.KADAN_HOME, 'secretary-doc-'));
  const runners = {...TABLE,
    codex: {...TABLE.codex, models: [{model: 'gpt-test', efforts: ['medium', 'high']}]},
    agy: {...TABLE.agy, models: [{model: MODEL, efforts: []}, {model: 'gemini-test-other', efforts: []}]}};
  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify({version: 1, revision: 120, activePreset: 'B',
    families: DEFAULT_FAMILIES, blocked: [], runners,
    presets: {B: {label: '시험', roles: {worker: {runner: 'codex', model: 'gpt-test', effort: 'high'}, secretary: CODEX_SLOT}}}}));
  if (autopilot) {
    appendLedger({kind: 'autopilot', phase: 'on', by: '사람', text: 'cli', viaChat: false,
      until: new Date(Date.now() + 3600_000).toISOString(), to: [], delivered: [], t: new Date().toISOString()}, home);
  }
  return home;
}
// 문서 줄 그대로(N만 지금 버전으로). extra는 줄 끝에 덧붙이는 낱말이다(--quote "<kyle 원문>").
const run = (home, {role = '', extra = [], revision = '120'} = {}) =>
  spawnSync(process.execPath, [CLI, ...words.slice(1).map(word => word === 'N' ? revision : word), ...extra],
    {env: {...process.env, KADAN_HOME: home, KADAN_WINDOW: 'none', KADAN_ROLE: role}, encoding: 'utf8', timeout: 30000});

test('문서의 운영 반영 명령은 한 줄이고 강도 옵션이 없으며, 바로 다음 줄이 kadan doctor다', () => {
  assert.ok(documented, '문서에 명령 줄이 있다');
  assert.deepEqual(words.slice(0, 7), ['kadan', 'runners', 'set', 'secretary', '--runner', 'agy', '--model']);
  assert.deepEqual(words.slice(8, 11), ['--revision', 'N', '--reason']);
  assert.equal(words.length, 12);
  assert.equal(words.includes('--effort'), false, 'agy는 강도가 모델 이름에 들어 있다');
  const lines = DOC.split('\n');
  assert.equal(lines[lines.indexOf(documented) + 1], 'kadan doctor');
});

test('격리 홈에서 문서의 명령 그대로 실행: 비서 자리만 agy 값으로 바뀌고, 그 뒤 agy 비서에 자리 값이 쓰인다', () => {
  const home = makeHome();
  const before = readSettings(home);
  // 실행 전(운영과 같은 상태): 자리의 실행기가 달라 저장된 명령 그대로이고 안내뿐이다.
  const mixed = secretaryCommandFromSettings({home, command: savedCommand(MODEL)});
  assert.equal(mixed.command, savedCommand(MODEL));
  assert.deepEqual([mixed.skipped, mixed.applied, mixed.extra], [null, null, {}]);
  assert.deepEqual(mixed.notice, {kind: 'runner-differs', slotRunner: 'codex', commandRunner: 'agy'});

  const done = run(home);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  const saved = readSettings(home);
  assert.equal(saved.revision, 121);
  assert.deepEqual(saved.presets.B.roles.secretary, {runner: 'agy', model: MODEL});
  assert.deepEqual(saved.presets.B.roles.worker, before.presets.B.roles.worker, '다른 역할은 그대로다');
  assert.deepEqual(saved.runners, before.runners, '실행기 표는 그대로다');
  assert.equal(saved.presets.B.fallback?.secretary, undefined);

  // 실행 뒤: 같은 모델이면 명령은 글자 그대로이고 설정 칸이 남는다. 저장된 명령의 모델이 다르면 모델 값만 바뀐다.
  const same = secretaryCommandFromSettings({home, command: savedCommand(MODEL)});
  assert.equal(same.command, savedCommand(MODEL));
  assert.deepEqual([same.skipped, same.notice, same.applied.changed], [null, null, false]);
  assert.deepEqual(same.extra, {modelFromSettings: true, settingsRevision: 121, settingsPreset: 'B', runnerChoice: {runner: 'agy', model: MODEL}});
  const other = secretaryCommandFromSettings({home, command: savedCommand('gemini-test-other')});
  assert.equal(other.command, savedCommand(MODEL));
  assert.equal(other.extra.previousModel, 'gemini-test-other');
  // 되풀이해도 같다.
  assert.equal(secretaryCommandFromSettings({home, command: other.command}).command, other.command);

  // 같은 줄을 낡은 revision으로 다시 치면 거절되고 값은 그대로다. --effort를 붙이면 거절된다.
  assert.notEqual(run(home).status, 0);
  const withEffort = run(home, {revision: '121', extra: ['--effort', 'high']});
  assert.notEqual(withEffort.status, 0);
  assert.match(withEffort.stderr, /강도를 받지 않는다/);
  assert.equal(readSettings(home).revision, 121);
});

test('Autopilot이 켜진 동안 역할 세션은 줄 끝에 --quote "<kyle 원문>"을 붙여야 쓸 수 있다(사람은 그대로)', () => {
  const home = makeHome({autopilot: true});
  const refused = run(home, {role: 'a-작업'});
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /--quote "<kyle 원문>"/);
  assert.equal(readSettings(home).revision, 120);
  const quoted = run(home, {role: 'a-작업', extra: ['--quote', QUOTE]});
  assert.equal(quoted.status, 0, quoted.stdout + quoted.stderr);
  assert.deepEqual(readSettings(home).presets.B.roles.secretary, {runner: 'agy', model: MODEL});
  const event = readLedger(home).filter(entry => entry.kind === 'runner-settings').at(-1);
  assert.deepEqual([event.by, event.quote, event.viaChat], ['a-작업', QUOTE, true]);
  // 사람은 Autopilot 중에도 문서 줄 그대로 친다.
  const human = makeHome({autopilot: true});
  assert.equal(run(human).status, 0);
});
