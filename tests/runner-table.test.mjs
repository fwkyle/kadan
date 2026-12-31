import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runnerTemplate, fillTemplate, resumeTail, rebuildResumeCommand, findConversation, checkConversationSpec,
  conversationStored, globPaths, existsWithGlob, existsWithGlobStrict} from '../src/runner-table.mjs';
import {conversationOf} from '../src/conversation-ref.mjs';
import {launchIdentityOf, commandWords} from '../src/ai-identity.mjs';
import {restoreCommand} from '../src/server-restore-command.mjs';
import {adoptCommand} from '../src/adopt.mjs';
import {readConversationPermissions} from '../src/adopt-permissions.mjs';
import {TABLE, settingsWith} from './helpers/runner-table.mjs';
import {chmodDenies} from './helpers/chmod-denied.mjs';

const ID = '0197aaaa-1111-4222-8333-444455556666';
const NEW = '0197bbbb-1111-4222-8333-444455556666';
const settings = settingsWith();

test('틀 채우기: 빈 칸은 미지원으로 거절하고, 값이 없는 자리는 만들지 않는다', () => {
  assert.throws(() => runnerTemplate(settings, 'devin', 'exec'), /devin\)는 exec 미지원/);
  assert.throws(() => runnerTemplate(settings, 'zzz', 'resume'), /zzz\)는 resume 미지원/);
  assert.equal(fillTemplate('agy --model {model} --print {prompt}', {model: 'm', prompt: 'hi'}), 'agy --model m --print hi');
  assert.throws(() => fillTemplate('x --resume {conversation}', {}), /\{conversation\}/);
  assert.equal(fillTemplate('a {effort}', {}), 'a ');
});

test('resume 꼬리: spawn 뒤에 붙은 대화 인자만 돌려주고, 다른 모양은 거절한다', () => {
  assert.deepEqual(resumeTail(settings, 'claude'), ['--resume', 'KADANCONVERSATION']);
  assert.deepEqual(resumeTail(settings, 'codex'), ['resume', 'KADANCONVERSATION']);
  assert.deepEqual(resumeTail(settings, 'agy'), ['--conversation', 'KADANCONVERSATION']);
  const bad = settingsWith({x: {spawn: 'x --model {model}', resume: 'y --model {model} --resume {conversation}'}});
  assert.throws(() => resumeTail(bad, 'x'), /spawn 틀 뒤에/);
});

test('명령 재조립: 모델·강도·권한 옵션은 그대로, 대화 인자만 바뀐다(실행기 셋)', () => {
  const claude = 'claude --model claude-haiku-5-5 --effort low --dangerously-skip-permissions';
  assert.equal(rebuildResumeCommand(settings, 'claude', claude, ID), `${claude} --resume ${ID}`);
  const codex = 'codex -p lite --model "gpt-6-sol" -c model_reasoning_effort="low"';
  const rebuilt = rebuildResumeCommand(settings, 'codex', codex, ID);
  assert.equal(rebuilt, `codex -p lite --model gpt-6-sol -c model_reasoning_effort=low resume ${ID}`);
  assert.equal(rebuildResumeCommand(settings, 'agy', 'agy --model gemini-3.8-flash-low --dangerously-skip-permissions', ID),
    `agy --model gemini-3.8-flash-low --dangerously-skip-permissions --conversation ${ID}`);
  // 두 번째 restart: 이전 대화 인자를 떼고 새 ID로 바꾼다.
  const again = rebuildResumeCommand(settings, 'claude', `${claude} --resume old-id`, ID);
  assert.equal(again, `${claude} --resume ${ID}`);
  for (const [name, cmd] of [['claude', `${claude} --resume ${ID}`], ['codex', rebuilt]]) {
    assert.equal(conversationOf(cmd).conversationMode, 'resume', name);
    assert.equal(conversationOf(cmd).conversationRef, ID, name);
  }
  assert.deepEqual([launchIdentityOf(rebuilt).harness, launchIdentityOf(rebuilt).model], ['codex', 'gpt-6-sol']);
});

test('명령 재조립: 갈라 연(fork) 명령은 표의 fork 꼬리를 떼고 살아 있는 대화로 resume한다', () => {
  const adopted = 'claude --model claude-haiku-5-5 --effort low --dangerously-skip-permissions --resume origin --fork-session';
  assert.equal(rebuildResumeCommand(settings, 'claude', adopted, ID),
    `claude --model claude-haiku-5-5 --effort low --dangerously-skip-permissions --resume ${ID}`);
  const codexFork = 'codex -p lite --model gpt-6-sol -c model_reasoning_effort=low fork origin';
  assert.match(rebuildResumeCommand(settings, 'codex', codexFork, ID), / resume 0197aaaa/);
});

test('명령 재조립: 대화를 다른 방식으로 지정했거나 읽을 수 없으면 거절한다', () => {
  const noFork = settingsWith({claude: {...TABLE.claude, fork: undefined}});
  assert.throws(() => rebuildResumeCommand(noFork, 'claude', 'claude --model m --effort low --dangerously-skip-permissions --resume o --fork-session', ID), /대화 지정/);
  assert.throws(() => rebuildResumeCommand(settings, 'claude', 'claude --model m --continue', ID), /대화 지정/);
  assert.throws(() => rebuildResumeCommand(settings, 'claude', 'claude --model m && rm x', ID), /읽을 수 없다/);
  assert.throws(() => rebuildResumeCommand(settings, 'claude', 'claude --model m', 'a b; rm'), /안전하지/);
  assert.throws(() => rebuildResumeCommand(settings, 'zzz', 'zzz --model m', ID), /미지원|resume/);
});

test('conversationOf: agy --conversation·devin --resume은 같은 대화(resume), 지정이 없으면 새 대화', () => {
  assert.deepEqual(conversationOf(`agy --model m --conversation ${ID}`), {conversationMode: 'resume', conversationRef: ID});
  assert.deepEqual(conversationOf(`agy --model m --conversation=${ID}`), {conversationMode: 'resume', conversationRef: ID});
  assert.deepEqual(conversationOf('agy --model m --continue'), {conversationMode: 'resume'});
  assert.deepEqual(conversationOf('devin --model m --resume tangy-rise'), {conversationMode: 'resume', conversationRef: 'tangy-rise'});
  assert.equal(conversationOf('agy --model m').conversationMode, 'new');
  assert.equal(conversationOf('devin --model m --resume').conversationMode, 'new'); // ID 없이 고르는 화면은 대화를 정하지 않는다
  assert.equal(conversationOf("agy --model m '--conversation x'").conversationMode, 'new');
  assert.equal(launchIdentityOf('agy --model gemini-3.8-flash-low').ok, true);
});

const rollout = `/h/.codex/sessions/2026/10/14/rollout-2026-10-14T16-35-00-${ID}.jsonl`;
const lock = `/h/.codex/thread-writer-locks/${ID}.lock`;

test('open-file: 열린 대화 파일이 0개(첫 입력 전 lock만)·여러 개면 거절, 같은 ID 중복은 하나로 센다', () => {
  const spec = TABLE.codex.conversation;
  assert.throws(() => findConversation(spec, {openFiles: () => [lock, '/x/y']}), /대화 파일이 없다/);
  assert.equal(findConversation(spec, {openFiles: () => [rollout, lock, rollout]}), ID);
  const other = rollout.replace(ID, '0197bbbb-1111-4222-8333-444455556666');
  assert.throws(() => findConversation(spec, {openFiles: () => [rollout, other]}), /서로 다른 대화 2개/);
  // 저장된 대화는 하나여도 다른 ID의 lock이 보이면 거절한다.
  assert.throws(() => findConversation(spec, {openFiles: () => [rollout, lock.replace(ID, '0197bbbb-1111-4222-8333-444455556666')]}), /서로 다른 대화 2개/);
});

test('open-file: 하나로 정하지 못한 거절은 그때 본 대화 번호 묶음을 함께 준다(문구와 거절은 그대로)', () => {
  const spec = TABLE.codex.conversation, OTHER = '0197bbbb-1111-4222-8333-444455556666';
  const seenOf = files => { try { findConversation(spec, {openFiles: () => files}); } catch (error) { return error; } return null; };
  const split = seenOf([rollout, lock.replace(ID, OTHER)]);
  assert.match(split.message, /서로 다른 대화 2개의 흔적을 열고 있어 하나로 확정할 수 없다/);
  assert.deepEqual(split.seenConversations, [ID, OTHER]);
  assert.equal(split.conversationAbsent, undefined);
  const lockOnly = seenOf([lock, '/x/y']);
  assert.equal(lockOnly.conversationAbsent, true);
  assert.deepEqual(lockOnly.seenConversations, [ID], '대화 파일은 없어도 보조 흔적의 번호는 준다');
  assert.deepEqual(seenOf(['/x/y']).seenConversations, []);
  assert.deepEqual(seenOf([rollout, rollout.replace(ID, OTHER)]).seenConversations, [ID, OTHER]);
});

// 쉬는 agy는 대화 .db를 열어 두지 않고 presence 잠금만 쥔다(2026-12-02 운영 실측). 표의 pattern이 둘 다 ID 출처로 보고 stored가 저장 파일을 확인한다.
// 코드에는 agy 전용 분기가 없다: 아래 판정은 모두 open-file의 일반 규칙(서로 다른 ID 0개·2개 이상 거절)과 stored에서 나온다.
test('open-file(agy 표): 잠금만 열려 있어도 찾고, .db와 잠금이 다르거나 잠금이 둘이거나 저장 파일이 없으면 거절한다', () => {
  const spec = TABLE.agy.conversation;
  const base = '/h/.gemini/antigravity-cli';
  const db = id => `${base}/conversations/${id}.db`, lockOf = id => `${base}/presence/${id}.lock`;
  const OTHER = '0197bbbb-1111-4222-8333-444455556666';
  const stored = [];
  const find = (files, exists = true) => findConversation(spec, {openFiles: () => files, homeDir: '/h',
    exists: file => { stored.push(file); return exists; }});
  // 쉬는 agy: 잠금 하나(+ 자기 로그·남의 로그·설정 파일). 로그 파일 이름은 ID 출처가 아니다.
  assert.equal(find([lockOf(ID), `${base}/log/cli-20300305_170000.log`, `${base}/log/cli-20300305_090000.log`, `${base}/settings.json`]), ID);
  assert.deepEqual(stored, [`/h/.gemini/antigravity-cli/conversations/${ID}.db`], '저장 파일은 글롭 없는 정확한 경로 하나만 본다');
  // 글 쓰는 순간: 같은 대화의 .db(-wal·-shm 포함)와 잠금이 함께 열려 있다 → 한 대화.
  assert.equal(find([db(ID), `${db(ID)}-wal`, `${db(ID)}-shm`, lockOf(ID)]), ID);
  assert.equal(find([db(ID)]), ID, '열린 .db만 있어도 지금까지처럼 찾는다');
  // 서로 다른 ID: .db와 잠금이 다름 / 잠금이 둘 / .db가 둘 → 추측하지 않고 거절.
  for (const files of [[db(ID), lockOf(OTHER)], [lockOf(ID), lockOf(OTHER)], [db(ID), db(OTHER)]]) {
    assert.throws(() => find(files), /서로 다른 대화 2개의 흔적을 열고 있어 하나로 확정할 수 없다/);
  }
  // 아무것도 없음(첫 입력 전): '아직 없음' 표시와 함께 거절.
  assert.throws(() => find([`${base}/log/cli-20300305_170000.log`, `${base}/conversations/summary.db`, `${base}/presence/readme.lock`]),
    error => error.conversationAbsent === true && /열어 둔 대화 파일이 없다/.test(error.message));
  // 잠금은 쥐고 있는데 저장된 .db가 없음 → 다시 열 수 없는 대화라 거절.
  assert.throws(() => find([lockOf(ID)], false), error => error.conversationAbsent === true && /아직 저장되지 않았다/.test(error.message));
  // 비슷한 이름은 ID 출처가 아니다: 다른 폴더의 잠금, 잠금 폴더의 다른 확장자, .db-wal만.
  for (const file of [`/h/other/presence/${ID}.lock`, `${base}/presence/${ID}.lock.tmp`, `${base}/presence/${ID}.json`, `${db(ID)}-wal`, `${base}/brain/${ID}`]) {
    assert.throws(() => find([file]), /열어 둔 대화 파일이 없다/, file);
  }
  assert.equal(conversationStored(spec, ID, {homeDir: '/h', exists: file => file === `/h/.gemini/antigravity-cli/conversations/${ID}.db`}), true);
  assert.equal(conversationStored(spec, ID, {homeDir: '/h', exists: () => false}), false);
});

// 검수 발견(2026-12-02): 루트 경계와 폴더-확장자 짝이 없으면 다른 폴더의 같은 이름이 근거가 되어 다른 대화로 열린다.
test('open-file(agy 표): 사용자 홈의 agy 폴더 밖 파일과 뒤바뀐 확장자는 근거가 아니다', () => {
  const spec = TABLE.agy.conversation;
  const OTHER = '0197bbbb-1111-4222-8333-444455556666';
  for (const homeDir of ['/h', '/home/a.b (c)+[d]', '/h/']) {
    const home = homeDir.replace(/\/$/, ''), root = `${home}/.gemini/antigravity-cli`;
    const find = files => findConversation(spec, {openFiles: () => files, homeDir, exists: () => true}); // 저장 파일은 어느 ID든 있다고 친다
    const absent = (files, label) => assert.throws(() => find(files), error => error.conversationAbsent === true, `${label} @ ${homeDir}`);
    const lock = id => `${root}/presence/${id}.lock`, db = id => `${root}/conversations/${id}.db`;
    assert.equal(find([lock(ID)]), ID, homeDir);
    assert.equal(find([db(ID)]), ID, homeDir);
    // 다른 루트의 같은 이름: 단독이면 근거 없음, 정상 잠금과 함께면 없는 것으로 보고 정상 것만 읽는다.
    const foreign = [`${home}/scratch/antigravity-cli/presence/${OTHER}.lock`, `${home}/scratch/.gemini/antigravity-cli/presence/${OTHER}.lock`,
      `/elsewhere${root}/presence/${OTHER}.lock`, `/elsewhere/.gemini/antigravity-cli/conversations/${OTHER}.db`, `${home}x/.gemini/antigravity-cli/presence/${OTHER}.lock`];
    for (const file of foreign) {
      absent([file], '다른 루트 단독');
      assert.equal(find([lock(ID), file]), ID, `정상 잠금 + ${file}`);
    }
    // 뒤바뀐 확장자·폴더 안 하위 경로·덧붙은 이름.
    for (const file of [`${root}/presence/${OTHER}.db`, `${root}/conversations/${OTHER}.lock`, `${root}/presence/sub/${OTHER}.lock`,
      `${root}/conversations/${OTHER}.db.lock`, `${root}/presence/${OTHER}.lock.db`, `${root}/conversations/x${OTHER}.db`]) {
      absent([file], '뒤바뀐 짝');
      assert.equal(find([db(ID), file]), ID, `정상 .db + ${file}`);
    }
    // 정상 짝끼리 서로 다른 ID면 지금까지처럼 거절한다.
    assert.throws(() => find([lock(ID), db(OTHER)]), /하나로 확정할 수 없다/);
  }
  // 정규식에서 뜻이 있는 글자가 든 홈 이름은 글자 그대로만 맞는다(`.`이 아무 글자로 읽히지 않는다).
  assert.throws(() => findConversation(spec, {openFiles: () => [`/home/aXb/.gemini/antigravity-cli/presence/${ID}.lock`], homeDir: '/home/a.b', exists: () => true}),
    error => error.conversationAbsent === true);
});

test('pattern·evidence의 `^~/`만 홈 폴더로 바뀐다: 그렇게 시작하지 않는 표 값(codex·claude)은 홈과 무관하게 지금과 같다', () => {
  // codex 표 값(홈 자리표시 없음): 홈이 무엇이든, 경로가 어디든 지금처럼 찾고 evidence도 그대로 본다.
  for (const homeDir of ['/h', '/somewhere/else', '/home/a.b (c)']) {
    assert.equal(findConversation(TABLE.codex.conversation, {openFiles: () => [rollout, lock], homeDir}), ID);
    assert.throws(() => findConversation(TABLE.codex.conversation, {openFiles: () => [rollout, lock.replace(ID, NEW)], homeDir}), /서로 다른 대화 2개/);
  }
  assert.equal(TABLE.codex.conversation.pattern.startsWith('^~/'), false);
  assert.equal(TABLE.claude.conversation.kind, 'pid-json', 'claude는 정규식을 쓰지 않는다');
  // 가운데의 `~/`·`^~`로 시작하지만 `/`가 없는 것은 바꾸지 않는다(글자 그대로의 정규식이다).
  assert.equal(findConversation({kind: 'open-file', pattern: '/x/~/(a+)$'}, {openFiles: () => ['/x/~/aa'], homeDir: '/h'}), 'aa');
  assert.throws(() => findConversation({kind: 'open-file', pattern: '^~x/(a+)$'}, {openFiles: () => ['/h/x/aa'], homeDir: '/h'}), /열어 둔 대화 파일이 없다/);
  // evidence도 같은 규칙: 홈 아래의 다른 ID 흔적만 잡는다.
  const spec = {kind: 'open-file', pattern: '^~/d/(a+)\\.db$', evidence: ['^~/l/(a+)\\.lock$']};
  assert.equal(checkConversationSpec(spec), spec, '저장 검사는 `^~/`가 든 정규식을 그대로 받는다(캡처 그룹 하나)');
  assert.equal(findConversation(spec, {openFiles: () => ['/h/d/aa.db', '/other/l/aaa.lock'], homeDir: '/h'}), 'aa');
  assert.throws(() => findConversation(spec, {openFiles: () => ['/h/d/aa.db', '/h/l/aaa.lock'], homeDir: '/h'}), /서로 다른 대화 2개/);
});

function jsonFixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-pid-json-'));
  fs.mkdirSync(path.join(dir, '.claude/sessions'), {recursive: true});
  for (const [pid, value] of Object.entries(files)) fs.writeFileSync(path.join(dir, `.claude/sessions/${pid}.json`), JSON.stringify(value));
  return dir;
}
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const claude = TABLE.claude.conversation;

test('pid-json: #348 뒤 tmux 없는 파일도 새 프로세스가 썼으면 받아들인다', () => {
  const homeDir = jsonFixture({200: {
    pid: 200, sessionId: ID, cwd: '/work', startedAt: 'ignored', procStart: 'ignored', status: 'idle',
  }});
  const file = path.join(homeDir, '.claude/sessions/200.json');
  fs.utimesSync(file, 2000, 2000);
  assert.equal(findConversation(claude, {
    pids: ['200'], readJson: read, homeDir, exists: () => true,
    processStartedAt: () => 1999000,
  }), ID);
});

test('pid-json: 재사용 PID의 낡은 파일은 tmux 유무와 무관하게 거절한다', () => {
  for (const extra of [{}, {tmux: 'a:@1.%1'}]) {
    const homeDir = jsonFixture({200: {sessionId: ID, ...extra}});
    fs.utimesSync(path.join(homeDir, '.claude/sessions/200.json'), 1000, 1000);
    assert.throws(() => findConversation(claude, {
      pids: ['200'], readJson: read, homeDir, tmuxLocation: 'a:@1.%1', exists: () => true,
      processStartedAt: () => 2000000,
    }), /낡은 대화 정보 파일/);
  }
});

test('pid-json: 있는 tmux 자리는 같아야 하고, 다르거나 PID 파일이 없으면 거절한다', () => {
  const homeDir = jsonFixture({200: {sessionId: ID, tmux: 'kadan-w:@3.%3'}});
  fs.mkdirSync(path.join(homeDir, '.claude/projects/-tmp'), {recursive: true});
  fs.writeFileSync(path.join(homeDir, `.claude/projects/-tmp/${ID}.jsonl`), '{}');
  const deps = {pids: ['100', '200'], readJson: read, tmuxLocation: 'kadan-w:@3.%3', homeDir,
    processStartedAt: () => 1000};
  assert.equal(findConversation(claude, deps), ID);
  assert.throws(() => findConversation(claude, {...deps, tmuxLocation: 'kadan-other:@9.%9'}), /다른 세션의 대화/);
  assert.throws(() => findConversation(claude, {...deps, pids: ['100']}), /파일이 없다/);
});

test('pid-json: #348의 없는 tmux는 건너뛰되 저장 여부·파일 개수·ID 검사는 유지한다', () => {
  const base = {pids: ['200'], readJson: read, tmuxLocation: 'a:@1.%1', processStartedAt: () => 1000};
  const noTmux = jsonFixture({200: {sessionId: ID}});
  assert.throws(() => findConversation(claude, {...base, homeDir: noTmux}), /저장되지 않았다/);
  const two = jsonFixture({200: {sessionId: ID, tmux: 'a:@1.%1'}, 201: {sessionId: ID, tmux: 'a:@1.%1'}});
  assert.throws(() => findConversation(claude, {pids: ['200', '201'], readJson: read, tmuxLocation: 'a:@1.%1', homeDir: two}), /2개라/);
  const unsaved = jsonFixture({200: {sessionId: ID, tmux: 'a:@1.%1'}});
  assert.throws(() => findConversation(claude, {...base, homeDir: unsaved}), /저장되지 않았다/);
  const badId = jsonFixture({200: {sessionId: 'a b', tmux: 'a:@1.%1'}});
  assert.throws(() => findConversation(claude, {...base, homeDir: badId}), /안전하지/);
});

test('pid-json: 시작 시각 불명은 거절하고 초 단위 경계는 보존한다', () => {
  const homeDir = jsonFixture({200: {sessionId: ID}});
  const file = path.join(homeDir, '.claude/sessions/200.json');
  const deps = {pids: ['200'], readJson: read, homeDir, exists: () => true};
  for (const value of [undefined, null, NaN, 0, Infinity, '2000000']) {
    assert.throws(() => findConversation(claude, {...deps, processStartedAt: () => value}), /시작 시각/);
  }
  assert.throws(() => findConversation(claude, deps), /시작 시각/);
  assert.throws(() => findConversation(claude, {
    ...deps, processStartedAt: () => { throw new Error('ps failed'); },
  }), /시작 시각/);
  fs.utimesSync(file, 2000, 2000);
  assert.equal(findConversation(claude, {...deps, processStartedAt: () => 2000999}), ID);
  fs.utimesSync(file, 1999.999, 1999.999);
  assert.throws(() => findConversation(claude, {...deps, processStartedAt: () => 2000000}), /낡은/);
});

test('표 검증: 모양이 틀린 conversation 칸은 저장 전에 거절한다', () => {
  assert.throws(() => checkConversationSpec({kind: 'magic'}), /kind/);
  assert.throws(() => checkConversationSpec({kind: 'open-file', pattern: 'no-group'}), /캡처 그룹/);
  assert.throws(() => checkConversationSpec({kind: 'pid-json', path: '/x/y.json', field: 'id'}), /\{pid\}/);
  assert.throws(() => checkConversationSpec({kind: 'open-file', pattern: '(a)', stored: '/x'}), /\{conversation\}/);
});

test('코드에 실행기 이름으로 갈라지는 분기가 없다(표 모듈·restart 본체)', () => {
  for (const file of ['../src/runner-table.mjs', '../src/restart.mjs', '../src/process-tree.mjs']) {
    const code = fs.readFileSync(new URL(file, import.meta.url), 'utf8').split('\n').filter(line => !line.trim().startsWith('//')).join('\n');
    assert.doesNotMatch(code, /['"`](claude|codex|agy|devin|omo)['"`]/, file);
  }
});

import {initSettings, readSettings, setRunner} from '../src/runner-settings.mjs';

test('설정: 옛 설정(spawn만)은 그대로 읽히고, 표 칸은 선택이며 검증을 거쳐 저장된다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-table-settings-'));
  const records = [], record = e => records.push(e);
  fs.writeFileSync(path.join(home, 'agent-runners.json'), JSON.stringify({runners: [
    {id: 'codex', spawn: 'codex --model {model} -c e={effort}'},
    {id: 'claude-code', spawn: TABLE.claude.spawn, resume: TABLE.claude.resume, conversation: TABLE.claude.conversation},
  ]}));
  const value = initSettings(home, {by: 'kyle', reason: '표 옮기기', record});
  assert.equal(value.runners.codex.resume, undefined); // 옛 모양 그대로
  assert.equal(value.runners.claude.resume, TABLE.claude.resume);
  assert.deepEqual(value.runners.claude.conversation, TABLE.claude.conversation);
  const meta = revision => ({by: 'kyle', reason: '칸 채우기', revision, record});
  assert.throws(() => setRunner(home, {runner: 'codex', table: {resume: 'other --model {model} --resume {conversation}'}, ...meta(1)}), /spawn 틀 뒤에/);
  assert.throws(() => setRunner(home, {runner: 'codex', table: {resume: 'codex --model {model} -c e={effort} resume'}, ...meta(1)}), /\{conversation\}/);
  assert.throws(() => setRunner(home, {runner: 'codex', table: {exec: 'codex {bogus}'}, ...meta(1)}), /모르는 자리/);
  assert.throws(() => setRunner(home, {runner: 'codex', table: {magic: 'x'}, ...meta(1)}), /알 수 없는 칸/);
  const next = setRunner(home, {runner: 'codex', table: {resume: 'codex --model {model} -c e={effort} resume {conversation}', conversation: TABLE.codex.conversation}, ...meta(1)});
  assert.equal(next.revision, 2);
  assert.equal(readSettings(home).runners.codex.spawn, 'codex --model {model} -c e={effort}');
  // fork 틀도 저장 전에 같은 검사를 거친다(spawn 뒤에 대화 인자를 붙인 모양, {conversation} 한 번).
  assert.throws(() => setRunner(home, {runner: 'codex', table: {fork: 'other --model {model} fork {conversation}'}, ...meta(2)}), /fork 틀은 spawn 틀 뒤에/);
  assert.throws(() => setRunner(home, {runner: 'codex', table: {fork: 'codex --model {model} -c e={effort} fork'}, ...meta(2)}), /\{conversation\}/);
  const cleared = setRunner(home, {runner: 'codex', table: {resume: null}, ...meta(2)});
  assert.equal(cleared.runners.codex.resume, undefined);
  assert.throws(() => resumeTail(readSettings(home), 'codex'), /미지원/);
});

const MID = `/opt/x/bin/claude --settings '/opt/x/claude-settings.json' --resume old-id --dangerously-skip-permissions --model claude-opus-5-5 --effort medium`;
const MID_FIXED = `/opt/x/bin/claude --settings /opt/x/claude-settings.json --dangerously-skip-permissions --model claude-opus-5-5 --effort medium --resume ${ID}`;

test('명령 재조립: 명령 중간의 resume 꼬리도 떼고 끝에 새 대화로 붙인다(실제 cmd 꼴)', () => {
  const fromMid = rebuildResumeCommand(settings, 'claude', MID, ID);
  assert.equal(fromMid, MID_FIXED);
  const atEnd = `/opt/x/bin/claude --settings '/opt/x/claude-settings.json' --dangerously-skip-permissions --model claude-opus-5-5 --effort medium --resume old-id`;
  assert.equal(rebuildResumeCommand(settings, 'claude', atEnd, ID), fromMid);
  assert.equal(rebuildResumeCommand(settings, 'claude', fromMid, ID), fromMid);
  const codexMid = `codex resume old-id -p lite --model gpt-6-sol`;
  assert.equal(rebuildResumeCommand(settings, 'codex', codexMid, ID), `codex -p lite --model gpt-6-sol resume ${ID}`);
});

test('명령 재조립: 등호로 풀리는 자리만 감싸고 평범한 낱말의 글자는 그대로 둔다', () => {
  const option = "claude --model m --append-system-prompt '@' --resume old-id";
  for (const [value, text] of [['=kt-none', "'=kt-none'"], ['==', "'=='"], ['=a=b', "'=a=b'"],
    ['=', '='], ['a=', 'a='], ['key=value', 'key=value'], ['a==x', 'a==x'], ['a:=x', 'a:=x'], ['/a:b@c%d+e,f', '/a:b@c%d+e,f']]) {
    assert.equal(rebuildResumeCommand(settings, 'claude', option.replace('@', value), ID),
      `claude --model m --append-system-prompt ${text} --resume ${ID}`, value);
  }
  for (const [value, text] of [['=kt-none', "'=kt-none'"], ['==', "'=='"], ['a:=x', "'a:=x'"], ['a:b:=x:c', "'a:b:=x:c'"],
    ['=', '='], ['a:=', 'a:='], ['a=x', 'a=x'], ['a==x', 'a==x'], ['/a:/b', '/a:/b'], ['', '']]) {
    assert.equal(rebuildResumeCommand(settings, 'claude', `KT_A=1 KT_VALUE='${value}' claude --model=x`, ID),
      `KT_A=1 KT_VALUE=${text} claude --model=x --resume ${ID}`, value);
  }
});

test('명령 재조립: #351 복원 출력(restoreCommand)을 그대로 다시 열 수 있다', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-restore-cwd-'));
  for (const [cmd, tailed] of [
    [`claude --model claude-opus-5-5 --effort low --resume ${ID}`, `--resume ${NEW}`],
    [`codex resume ${ID} --model gpt-6-sol`, `resume ${NEW}`]]) {
    const {command} = restoreCommand({start: {cwd, cmd, role: 'test-lead', t: new Date().toISOString()}, projectsDir: cwd});
    const rebuilt = rebuildResumeCommand(settings, cmd.startsWith('codex') ? 'codex' : 'claude', command, NEW);
    assert.ok(rebuilt.endsWith(tailed), rebuilt);
    assert.equal(rebuilt.split(' ').filter(word => word === 'resume' || word === '--resume').length, 1, rebuilt);
    assert.equal(conversationOf(rebuilt).conversationRef, NEW);
  }
});

test('명령 재조립: 중간 resume이어도 모호한 대화 지정은 거절한다', () => {
  const rejects = cmd => assert.throws(() => rebuildResumeCommand(settings, 'claude', cmd, ID), /대화 지정/, cmd);
  rejects('claude --resume a --model m --resume b');
  rejects('claude --resume=abc --model m');
  rejects('claude -r abc --model m');
  rejects('claude --resume a --continue --model m');
  // 떨어진 fork 표시(쌍과 fork 사이에 다른 옵션). 붙어 있는 한 벌(`--resume a --fork-session --model m`)은 아래 adopt 꼴 시험에서 받는다.
  rejects('claude --resume a --model m --fork-session');
  rejects('claude --resume --dangerously-skip-permissions --model m');
});

test('명령 재조립: 옵션 값 안의 resume 낱말은 대화 지정으로 세지 않는다(검수 F1)', () => {
  assert.equal(rebuildResumeCommand(settings, 'codex', 'codex --profile resume --model m', ID), `codex --profile resume --model m resume ${ID}`);
  assert.equal(rebuildResumeCommand(settings, 'claude', `claude --append-system-prompt '--resume' --model m`, ID),
    `claude --append-system-prompt --resume --model m --resume ${ID}`);
  assert.equal(rebuildResumeCommand(settings, 'claude', `claude --append-system-prompt resume --resume ${NEW} --model m`, ID),
    `claude --append-system-prompt resume --model m --resume ${ID}`);
});

test('명령 재조립: `--` 뒤 입력이나 값이 빠진 옵션이 있으면 거절한다(검수 F2)', () => {
  for (const [runner, cmd] of [['claude', 'claude --resume old -- hello'], ['codex', 'codex resume old -- hello'],
    ['agy', 'agy --conversation old -- hello'], ['claude', 'claude --resume old --append-system-prompt']]) {
    assert.throws(() => rebuildResumeCommand(settings, runner, cmd, ID), /대화 지정/, cmd);
  }
});

// adopt 꼴: 갈라 연(fork) 꼬리가 명령 앞·중간에 있고 그 뒤에 모델·강도·권한 옵션이 붙는다. 명령은 adoptCommand의 실제 출력이다.
const ORIGIN = '0197cccc-1111-4222-8333-444455556666';

test('명령 재조립: 실제 adopt 꼴(claude)의 중간 fork 꼬리를 떼고 살아 있는 대화로 resume한다', () => {
  const adopted = adoptCommand({harness: 'claude', id: ORIGIN, model: 'claude-opus-5-5[1m]', effort: 'high',
    permissionArgs: ['--permission-mode', 'bypassPermissions']});
  assert.equal(adopted,
    `claude --resume ${ORIGIN} --fork-session --model 'claude-opus-5-5[1m]' --effort high '--permission-mode' 'bypassPermissions'`);
  const rebuilt = rebuildResumeCommand(settings, 'claude', adopted, ID);
  // fork 꼬리만 사라지고 모델·강도·권한 옵션은 그대로다. 원본 대화가 아니라 살아 있는 대화로 이어 연다.
  assert.equal(rebuilt, `claude --model 'claude-opus-5-5[1m]' --effort high --permission-mode bypassPermissions --resume ${ID}`);
  assert.deepEqual(conversationOf(rebuilt), {conversationMode: 'resume', conversationRef: ID});
  assert.equal(launchIdentityOf(rebuilt).model, 'claude-opus-5-5[1m]');
  assert.equal(rebuildResumeCommand(settings, 'claude', rebuilt, ID), rebuilt);
  // 운영 기록의 꼴: 래퍼 경로와 정지 훅 설정이 앞에 있다.
  const live = `/opt/x/bin/claude --settings '/opt/x/claude-settings.json' --resume ${ORIGIN} --fork-session`
    + ` --model claude-opus-5-5 --effort max '--permission-mode' 'bypassPermissions'`;
  assert.equal(rebuildResumeCommand(settings, 'claude', live, ID),
    `/opt/x/bin/claude --settings /opt/x/claude-settings.json --model claude-opus-5-5 --effort max --permission-mode bypassPermissions --resume ${ID}`);
  // 권한 옵션이 없는 adopt 출력도 같다.
  assert.equal(rebuildResumeCommand(settings, 'claude', adoptCommand({harness: 'claude', id: ORIGIN, model: 'm'}), ID),
    `claude --model m --resume ${ID}`);
});

test('명령 재조립: 실제 adopt 꼴(codex)의 앞 fork 꼬리를 떼고 살아 있는 대화로 resume한다', () => {
  // 권한 인자는 adopt가 원본 대화에서 읽는 실제 꼴이다(src/adopt-permissions.mjs readConversationPermissions).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-adopt-fork-'));
  const transcript = path.join(dir, 'rollout.jsonl');
  const sandbox = {type: 'workspace-write', writable_roots: ['/tmp/a b'], network_access: false,
    exclude_tmpdir_env_var: true, exclude_slash_tmp: true};
  fs.writeFileSync(transcript, `${JSON.stringify({type: 'turn_context', payload: {approval_policy: 'on-request', sandbox_policy: sandbox}})}\n`);
  for (const args of [readConversationPermissions(transcript, 'codex').args,
    ['-c', 'approval_policy="never"', '-c', 'sandbox_mode="danger-full-access"'], []]) {
    const adopted = adoptCommand({harness: 'codex', id: ORIGIN, model: 'gpt-6-sol', effort: 'high', permissionArgs: args});
    assert.ok(adopted.startsWith(`codex fork ${ORIGIN} --model gpt-6-sol -c model_reasoning_effort=high`), adopted);
    const rebuilt = rebuildResumeCommand(settings, 'codex', adopted, ID);
    assert.deepEqual(commandWords(rebuilt),
      ['codex', '--model', 'gpt-6-sol', '-c', 'model_reasoning_effort=high', ...args, 'resume', ID], rebuilt);
    assert.deepEqual(conversationOf(rebuilt), {conversationMode: 'resume', conversationRef: ID});
    assert.equal(rebuildResumeCommand(settings, 'codex', rebuilt, ID), rebuilt);
  }
});

test('명령 재조립: fork 꼬리 한 벌이 아니면(떨어짐·다른 지정 병존·표와 다른 꼴) 계속 거절한다', () => {
  const noFork = settingsWith({claude: {...TABLE.claude, fork: undefined}});
  const adopted = adoptCommand({harness: 'claude', id: ORIGIN, model: 'm', permissionArgs: ['--permission-mode', 'plan']});
  assert.throws(() => rebuildResumeCommand(noFork, 'claude', adopted, ID), /대화 지정/);
  for (const [runner, cmd] of [
    ['claude', `claude --resume ${ORIGIN} --model m --fork-session`], // 떨어진 fork 표시
    ['claude', `claude --resume ${ORIGIN} --fork-session --model m --resume ${NEW}`], // fork 한 벌 + resume 하나 더
    ['claude', `claude --resume ${NEW} --model m --resume ${ORIGIN} --fork-session`],
    ['claude', `claude --resume ${ORIGIN} --fork-session --continue --model m`],
    ['claude', `claude --continue --resume ${ORIGIN} --fork-session --model m`],
    ['claude', `claude --resume=${ORIGIN} --fork-session --model m`], // 표와 다른 꼴
    ['claude', `claude -r ${ORIGIN} --fork-session --model m`],
    ['claude', `claude --resume ${ORIGIN} --fork-session --model m --fork-session`], // 떠도는 fork 표시 하나 더
    ['claude', `claude --resume --model m --resume ${ORIGIN} --fork-session`], // 값 없는 --resume이 따로 있다
    ['claude', `claude --resume ${ORIGIN} --fork-session --model m -- hello`], // `--` 뒤 입력
    ['codex', `codex fork ${ORIGIN} --model m resume ${NEW}`],
    ['codex', `codex fork ${ORIGIN} --model m -- hello`],
    ['codex', 'codex fork --model m'],
  ]) assert.throws(() => rebuildResumeCommand(settings, runner, cmd, ID), /대화 지정/, cmd);
});

// 잠재우기 PR-3 2라운드(exec-1bef2edf) F2: "없음이 확정"과 "확인 못 함"을 가르는 엄격한 찾기. 실제 폴더 권한으로 본다.
test('[F2] globPaths strict: 없음이 확정일 때만 빈 배열, 권한 오류로 못 본 자리가 있으면 그 오류를 던진다 — 기본은 예전대로', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-glob-strict-')));
  const projects = path.join(root, 'projects'), a = path.join(projects, 'a'), b = path.join(projects, 'b');
  fs.mkdirSync(a, {recursive: true});
  fs.mkdirSync(b);
  if (!chmodDenies(a)) return t.skip('권한 000이 막지 않는 환경이다(root)');
  const ID = '0197aaaa-1111-4222-8333-444455556666', file = path.join(a, `${ID}.jsonl`);
  fs.writeFileSync(file, '{}\n');
  fs.writeFileSync(path.join(projects, 'note.txt'), '폴더가 아닌 항목');
  const pattern = path.join(projects, '*', `${ID}.jsonl`);
  const spec = {stored: path.join(projects, '*', '{conversation}.jsonl')};
  const strict = value => globPaths(value, {strict: true});
  const denied = error => error?.code === 'EACCES';
  try {
    assert.deepEqual([globPaths(pattern), strict(pattern)], [[file], [file]]);
    // 없음이 확정: 다른 번호, 없는 폴더, 폴더가 아닌 항목 아래(ENOTDIR) — 엄격해도 빈 배열이다.
    for (const absent of [path.join(projects, '*', 'other.jsonl'), path.join(root, 'none', '*', `${ID}.jsonl`),
      path.join(projects, 'note.txt', `${ID}.jsonl`)]) {
      assert.deepEqual([globPaths(absent), strict(absent)], [[], []], absent);
    }
    assert.equal(conversationStored(spec, 'other'), false);
    // 파일이 든 폴더에 권한이 없음: 기본은 없음, 엄격은 EACCES. 저장 확인의 기본값은 엄격이다.
    fs.chmodSync(a, 0);
    assert.deepEqual([globPaths(pattern), existsWithGlob(pattern)], [[], false]);
    assert.throws(() => strict(pattern), denied);
    assert.throws(() => existsWithGlobStrict(pattern), denied);
    assert.throws(() => conversationStored(spec, ID), denied);
    assert.equal(conversationStored(spec, ID, {exists: existsWithGlob}), false, '느슨한 확인을 넘기면 예전대로다');
    fs.chmodSync(a, 0o700);
    // 못 본 자리가 있어도 다른 자리에서 찾았으면 찾은 것이 이긴다.
    fs.chmodSync(b, 0);
    assert.deepEqual(strict(pattern), [file]);
    assert.equal(conversationStored(spec, ID), true);
    fs.chmodSync(b, 0o700);
    // 나열하는 폴더에 권한이 없음.
    fs.chmodSync(projects, 0);
    assert.deepEqual(globPaths(pattern), []);
    assert.throws(() => strict(pattern), denied);
    fs.chmodSync(projects, 0o700);
    assert.equal(conversationStored(spec, ID), true, '권한을 되돌리면 다시 찾는다');
  } finally { for (const dir of [projects, a, b]) fs.chmodSync(dir, 0o700); }
});

// KDN-TODO-120: 이어 여는 명령에 표 검사용 임시 값('P'·'/')이 인자로 새지 않게, 채울 수 없는 자리가 있는 틀은 거절한다.
import {fillQuoted, resumeCommandFromTable, swapModelSlots} from '../src/runner-table.mjs';
test('KDN-TODO-120: resumeCommandFromTable은 {model}·{effort}·{conversation} 밖의 자리를 거절한다', () => {
  const values = {model: 'm', effort: 'high', conversation: ID};
  const spawn = 'agy --model {model}';
  for (const extra of ['{prompt}', '--add-dir {cwd}', '{other}', '"{prompt}"']) {
    const table = settingsWith({agy: {spawn, resume: `${spawn} --conversation {conversation} ${extra}`}});
    assert.throws(() => resumeCommandFromTable(table, 'agy', values), /agy\.resume 틀에 쓸 수 없는 자리가 있다: \{/, extra);
  }
  const inSpawn = settingsWith({agy: {spawn: `${spawn} {prompt}`, resume: `${spawn} {prompt} --conversation {conversation}`}});
  assert.throws(() => resumeCommandFromTable(inSpawn, 'agy', values), /쓸 수 없는 자리가 있다: \{prompt\}/);
  assert.equal(resumeCommandFromTable(settings, 'agy', values),
    `agy --model m --dangerously-skip-permissions --conversation ${ID} --effort high`);
  assert.equal(resumeCommandFromTable(settings, 'claude', values),
    `claude --model m --effort high --dangerously-skip-permissions --resume ${ID}`);
  assert.throws(() => resumeCommandFromTable(settings, 'zzz', values), /미지원/, '틀이 없는 실행기는 지금처럼 미지원으로 거절한다');
});

test('KDN-TODO-120: 다시 시작 명령(rebuildResumeCommand·resumeTail·swapModelSlots)도 채울 수 없는 자리가 있는 resume 틀을 거절한다', () => {
  const spawn = 'agy --model {model}';
  for (const extra of ['{prompt}', '--add-dir {cwd}', '{other}']) {
    const table = settingsWith({agy: {spawn, resume: `${spawn} --conversation {conversation} ${extra}`}});
    const refused = /agy\.resume 틀에 쓸 수 없는 자리가 있다: \{/;
    assert.throws(() => rebuildResumeCommand(table, 'agy', 'agy --model m', ID), refused, extra);
    assert.throws(() => resumeTail(table, 'agy'), refused, extra);
    assert.throws(() => swapModelSlots(table, 'agy', `agy --model m --conversation ${ID}`, {model: 'n', expectModel: 'm'}), refused, extra);
  }
});

test('KDN-TODO-120: 자리가 아닌 중괄호(JSON 값 등)가 든 resume 틀은 지금처럼 다시 시작된다', () => {
  const spawn = `claude --model {model} --settings '{"hooks":{},"a":{"b":1}}'`;
  const table = settingsWith({claude: {spawn, resume: `${spawn} --resume {conversation}`}});
  const old = spawn.replace('{model}', 'm');
  assert.equal(rebuildResumeCommand(table, 'claude', old, ID), `${old} --resume ${ID}`);
  assert.equal(resumeCommandFromTable(table, 'claude', {model: 'm', conversation: ID}), `${old} --resume ${ID}`);
});

// 1라운드 검수 2639d641-4: 검사와 치환이 같은 자리 규칙을 쓴다. `${이름}`은 자리가 아니라 틀 작성자가 쓴 글자다.
test('KDN-TODO-120: 틀의 ${이름}은 치환하지 않고 그대로 두며, 임시 값이나 표식이 명령에 남지 않는다', () => {
  const values = {model: 'm', effort: 'high', conversation: ID, prompt: 'P', cwd: '/'};
  const spawn = 'agy --model {model}';
  for (const key of ['prompt', 'cwd', 'model', 'effort', 'conversation', 'VAR']) {
    const literal = '$' + `{${key}}`;
    assert.equal(fillTemplate(`x '${literal}' {model}`, values), `x '${literal}' m`, key);
    assert.equal(fillQuoted(`x '${literal}' {model}`, values), `x '${literal}' m`, key);
    const table = settingsWith({agy: {spawn, resume: `${spawn} --conversation {conversation} '${literal}'`}});
    assert.equal(rebuildResumeCommand(table, 'agy', 'agy --model old', ID), `agy --model old --conversation ${ID} '${literal}'`, key);
    assert.equal(resumeCommandFromTable(table, 'agy', {model: 'm', conversation: ID}), `agy --model m --conversation ${ID} '${literal}'`, key);
    // 따옴표가 없거나 큰따옴표면 셸이 푸는 변수라 틀을 읽지 못해 거절한다. 어느 쪽이든 임시 값이 든 명령은 나오지 않는다.
    for (const word of [literal, `"${literal}"`]) {
      const open = settingsWith({agy: {spawn, resume: `${spawn} --conversation {conversation} ${word}`}});
      assert.throws(() => rebuildResumeCommand(open, 'agy', 'agy --model old', ID), word);
      assert.throws(() => resumeCommandFromTable(open, 'agy', {model: 'm', conversation: ID}), word);
    }
  }
  // 대화 자리가 `${conversation}`뿐이면 자리가 없는 틀이다.
  const noSlot = settingsWith({agy: {spawn, resume: spawn + " --conversation '$" + "{conversation}'"}});
  assert.throws(() => rebuildResumeCommand(noSlot, 'agy', 'agy --model old', ID), /\{conversation\}이 정확히 한 번/);
});

test('TODO-047: 대화 폴더를 읽을 권한이 없으면 "아직 저장 안 됨"이 아니라 확인할 수 없다고 거절한다', t => {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-stored-denied-')));
  const project = path.join(homeDir, '.claude/projects/-x');
  fs.mkdirSync(project, {recursive: true});
  fs.mkdirSync(path.join(homeDir, '.claude/sessions'), {recursive: true});
  fs.writeFileSync(path.join(homeDir, '.claude/sessions/200.json'), JSON.stringify({sessionId: ID}));
  if (!chmodDenies(project)) return t.skip('권한 000이 막지 않는 환경이다(root)');
  const caught = () => { try { return findConversation(claude, {pids: ['200'], readJson: read, homeDir, processStartedAt: () => 1000}); } catch (error) { return error; } };
  const absent = caught();
  assert.match(absent.message, /아직 저장되지 않았다/);
  assert.equal(absent.conversationAbsent, true, '폴더를 읽었고 파일이 없으면 예전 그대로다');
  fs.writeFileSync(path.join(project, `${ID}.jsonl`), '{}');
  assert.equal(caught(), ID);
  try {
    fs.chmodSync(project, 0);
    const denied = caught();
    assert.equal(denied.message, '대화 폴더를 읽지 못해 확인할 수 없다 — 기존 세션을 끄지 않는다');
    assert.equal(denied.conversationAbsent, undefined);
    assert.deepEqual(denied.seenConversations, [ID], '그때 본 대화 번호는 계속 싣는다');
  } finally { fs.chmodSync(project, 0o700); }
});

test('TODO-235: pid-json은 수정 시각을 먼저 보고 내용을 읽는다 — 읽는 사이 바뀐 파일의 옛 내용을 새것으로 보지 않는다', () => {
  const homeDir = jsonFixture({200: {sessionId: ID}});
  const file = path.join(homeDir, '.claude/sessions/200.json');
  fs.utimesSync(file, 1000, 1000);
  const replacedAfterRead = target => {
    const old = read(target);
    fs.writeFileSync(target, JSON.stringify({sessionId: NEW}));
    fs.utimesSync(target, 3000, 3000);
    return old;
  };
  const deps = {pids: ['200'], homeDir, exists: () => true, processStartedAt: () => 2000000};
  assert.throws(() => findConversation(claude, {...deps, readJson: replacedAfterRead}), /낡은 대화 정보 파일/);
  assert.equal(findConversation(claude, {...deps, readJson: read}), NEW, '바뀐 뒤 다시 찾으면 새 대화다');
});
