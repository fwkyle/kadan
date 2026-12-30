// 자유 세션(solo) PR 4 — solo → 감독·슈퍼감독 승격(kadan take / kadan take --from <solo역할>).
// 원본 고정 다섯 값, 인수 뒤 끄기 직전 재대조, 쉬는지 확인(claude·codex 화면 표본), 결과 셋, 시작 전 거절을 본다.
// 실행기·모델·역할 이름은 모두 가짜다. 프로세스 조회와 화면은 주입한 값만 쓴다(실제 대화를 복제해 띄우지 않는다).
import './helpers/isolated-home.mjs';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ADOPT_USAGE, adoptPrompt, runAdopt} from '../src/adopt.mjs';
import {TAKE_FLAGS, TAKE_USAGE, planTake, resolveTake, takeNoticeRole} from '../src/take-plan.mjs';
import {PROMOTE_HARNESSES, fixSoloSource, promoteInherit, promoteModel, promoteRequest, soloSourceRecheck, soloUnreadCount, stopPromotedSolo}
  from '../src/solo-promote.mjs';
import {checkLaunchPermissions} from '../src/adopt-process.mjs';
import {readConversationPermissions} from '../src/adopt-permissions.mjs';
import {prepareTransfer} from '../src/adopt-transfer.mjs';
import {soloTakeConflict} from '../src/solo-guard.mjs';
import {stopRole} from '../src/role-stop.mjs';
import {confirmIdleScreen} from '../src/commands/restart.mjs';
import {startDigest} from '../src/secretary-resume.mjs';
import {appendLedger, ledgerHome, readLedger} from '../src/ledger.mjs';
import {ledgerStreams} from '../src/ledger-domains.mjs';
import {appendStream, createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {backgroundMarker, readStatusLine} from '../src/watch-status-line.mjs';
import {asSettings} from './helpers/start-as-fixture.mjs';

const SOLO = 'memo-free', OTHER = 'memo-free-2', LEAD = 'sample-repo-감독', CWD = '/w/sample-repo';
const A = '0197aaaa-1111-4222-8333-444455556666', B = '0197bbbb-1111-4222-8333-444455556666';
const CODEX = 'codex -p lite --model gpt-t-sol -c model_reasoning_effort="high"';
const CLAUDE = 'claude --model claude-t-opus --effort high --dangerously-skip-permissions';
const rollout = id => `/h/.codex/sessions/2026/11/10/rollout-2026-11-10T01-02-03-${id}.jsonl`;
const lock = id => `/h/.codex/thread-writer-locks/${id}.lock`;
const sessionName = role => `kadan-${role}`;
const soloStart = (extra = {}) => ({kind: 'start', floor: 'tmux', role: SOLO, session: sessionName(SOLO), panePid: '100',
  cwd: CWD, cmd: CODEX, roleProfile: 'solo', outputLog: '/h/out/gen-1/output.log', ...extra});
const usage = (fn, pattern) => assert.throws(fn, error => error.code === ADOPT_USAGE && pattern.test(error.message), String(pattern));

// 화면 표본(tests/watch-status-line.test.mjs와 같은 꼴): claude·codex의 쉬는 화면, 작업 중, 백그라운드 작업 표시.
const claudeIdle = ['✻ Cogitated for 3m 44s · done 1:16 PM', '',
  '────────────────────────────────────────', '❯ ', '────────────────────────────────────────',
  '  ~/Dev/sample[main]                                          ✔ Update installed',
  '  Opus 5.5 | effort:high | 0h 48m left | ctx:20%',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents'].join('\n');
const claudeWorking = ['  Bash(cd ~/Dev/<repo>; sleep 4; <명령>)', '  ⎿  Running… (4s)', '     (ctrl+b ctrl+b (twice) to run in background)', '',
  '✻ Grooving… (12s · ↓ 1.7k tokens)', '',
  '────────────────────────────────────────', '❯ ', '────────────────────────────────────────',
  '  ~/Dev/<repo>[main]                                          ✔ Update installed',
  '  Opus 5.5 | effort:high | 2h 33m left | ctx:76%',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents'].join('\n');
const claudeBackground = claudeIdle.replace('✻ Cogitated for 3m 44s · done 1:16 PM', '✻ Churned for 6m 29s · done 10:59 AM · 2 shells still running');
const codexIdle = ['────────────────────────────────────────', '', '› Ask Codex to do anything', '',
  '  gpt-6-astra medium · ~/Dev/sample · main · Context 63% used · 258K window'].join('\n');
const codexWorking = ['• Working (2m 13s • esc to interrupt)', '', '', '› Ask Codex to do anything', '',
  '  gpt-6-astra medium · ~/Dev/sample · main · Context 15% used · 996K window'].join('\n');
const codexBackground = ['─ Worked for 17m 42s ─────────────────', '', '  2 background terminals running · /ps to view · /stop to close', '', '',
  '› Ask Codex to do anything', '', '  gpt-6-astra medium · ~/Dev/sample · main · Context 63% used · 258K window'].join('\n');

// 살아 있는 solo 하나의 세계: pane PID 100, 그 아래 codex 본체 150이 held 파일을 열고 있다.
function world({held = [rollout(A), lock(A)], entries = [soloStart()], alive = true, pid = '100', paneOk = true, floorName = 'tmux',
  processArgs = CODEX, screen = codexIdle, humanIdle = true, settings = asSettings(), json = {}, lookupExtra = {}} = {}) {
  const calls = [], trees = [];
  const lookup = {
    paneInfo: () => ({panePid: paneOk ? '100' : '999', location: 'kadan-x:@1.%1'}),
    processTree: pid => { trees.push(pid); return [{pid: '100', ppid: '1', args: '-zsh'}, {pid: '150', ppid: '100', args: processArgs}]; },
    openFiles: () => held, processStartedAt: () => 1000, readJson: () => json, ...lookupExtra,
  };
  const floor = {name: floorName, alive: () => alive, pid: () => pid, read: () => screen, stop: session => calls.push(`stop:${session}`),
    assertHumanIdle: () => { if (!humanIdle) throw Object.assign(new Error('최근 입력'), {code: 'KADAN_HUMAN_ACTIVE'}); }};
  const fix = (extra = {}) => fixSoloSource({role: SOLO, entries, floor, sessionName, readSettings: () => settings, lookup,
    cwd: CWD, env: {}, realpath: p => p, ...extra});
  return {calls, trees, lookup, floor, fix, entries, settings};
}

test('옵션: --from을 받고, 원본을 두 가지로 가리키거나 solo 안에서 남을 가리키면 시작 전 거절', () => {
  assert.ok(TAKE_FLAGS.includes('from'));
  assert.match(TAKE_USAGE, /--from <solo역할>/u);
  const plan = {action: 'start', root: CWD, role: 'sample-repo-슈퍼감독'};
  assert.equal(planTake({flags: {from: SOLO}, plan}).profile, 'super', '--from은 take가 받는 옵션이다');
  const entries = [soloStart(), {kind: 'start', role: LEAD, session: sessionName(LEAD), roleProfile: 'conductor', cmd: CODEX}];
  const ask = (flags, caller) => promoteRequest({flags, caller, entries});
  assert.equal(ask({}, undefined), null, '평소의 take');
  assert.equal(ask({resume: A, harness: 'codex'}, LEAD), null, '감독 안에서 부른 평소의 take');
  assert.deepEqual(ask({}, SOLO), {role: SOLO, inside: true}, 'solo 창 안: --from 없이 자기 자신');
  assert.deepEqual(ask({from: SOLO}, SOLO), {role: SOLO, inside: true});
  assert.deepEqual(ask({from: SOLO}, undefined), {role: SOLO, inside: false}, '사람 터미널');
  assert.deepEqual(ask({from: SOLO}, LEAD), {role: SOLO, inside: false}, '다른 역할(비서·감독)');
  usage(() => ask({from: OTHER}, SOLO), /안에서는 자기 자신만 승격한다/u);
  usage(() => ask({resume: A}, SOLO), /--resume로 다른 대화를 함께 가리킬 수 없다/u);
  usage(() => ask({harness: 'codex'}, SOLO), /--harness로 다른 대화를 함께 가리킬 수 없다/u);
  usage(() => ask({from: SOLO, resume: A}, undefined), /--from과 --resume를 같이 줄 수 없다/u);
  usage(() => ask({from: SOLO, harness: 'codex'}, undefined), /--from과 --harness를 같이 줄 수 없다/u);
  usage(() => ask({from: SOLO, resume: A, harness: 'codex'}, undefined), /--resume·--harness/u);
  for (const bad of [true, '', ' ', ['a', 'b'], 'a b', '-x-']) usage(() => ask({from: bad}, undefined), /--from에는 승격할 자유 세션\(solo\) 역할 이름 하나/u);
});

test('원본 고정: 다섯 값(역할·세션, 시작 기록 지문, pane PID, 프로필 solo, 대화)과 원본 명령의 모델·강도', () => {
  const w = world();
  const fixed = w.fix();
  assert.deepEqual(fixed.soloSource, {role: SOLO, session: sessionName(SOLO), startDigest: startDigest(soloStart()), panePid: '100',
    roleProfile: 'solo', conversation: {harness: 'codex', id: A}});
  assert.deepEqual([fixed.model, fixed.effort, fixed.executorPid], ['gpt-t-sol', 'high', undefined]);
  assert.equal(w.trees.length, 1, 'codex는 프로세스 조회를 한 번만 한다(대화 확인). 권한 옵션 검사용 본체 PID는 claude에서만 구한다');
  assert.deepEqual(PROMOTE_HARNESSES, ['claude', 'codex']);
  // 살아 있는 세션을 다시 연 기록(명령 없음, 같은 PID)이 뒤에 있어도 그 세대를 띄운 시작 기록의 지문을 쓴다.
  const reopened = world({entries: [soloStart(), {kind: 'start', role: SOLO, session: sessionName(SOLO), panePid: '100', cwd: '/elsewhere', roleProfile: 'solo'}]});
  assert.equal(reopened.fix().soloSource.startDigest, startDigest(soloStart()));
  // solo 창 안: 환경변수의 대화 번호가 있으면 pane이 연 번호와 같아야 한다.
  assert.equal(world().fix({inside: true, env: {CODEX_THREAD_ID: A}}).soloSource.conversation.id, A);
  assert.equal(world().fix({inside: true, env: {}}).soloSource.conversation.id, A, '환경변수가 없으면 pane의 번호만으로');
  usage(() => world().fix({inside: true, env: {CODEX_THREAD_ID: B}}), /이 창이 밝힌 대화.*다르다/u);
});

test('원본 고정 거절: 카단 역할 아님·꺼짐·solo 아님·바닥·PID·실행기(agy·omo·devin·셸)·기준 폴더·대화 미확정', () => {
  usage(() => world({entries: []}).fix(), /카단이 띄운 역할이 아니다/u);
  usage(() => world({alive: false}).fix(), /살아 있지 않다.*kadan wake memo-free/u);
  // 꺼진 감독·작업자를 가리키면 "깨운 뒤 다시 쳐라"가 아니라 자유 세션이 아니라고 거절한다(2026-12-23 검수 ba544c54-3).
  for (const profile of ['conductor', 'worker', undefined]) {
    const dead = () => world({alive: false, entries: [soloStart({roleProfile: profile}), {kind: 'stop', role: SOLO, session: sessionName(SOLO)}]}).fix();
    usage(dead, /자유 세션\(solo\)이 아니다.*감독 교대는 kadan refresh·kadan swap을 쓰세요/u);
    assert.throws(dead, error => !/kadan wake/u.test(error.message));
  }
  usage(() => world({entries: [soloStart(), {kind: 'stop', role: SOLO, session: sessionName(SOLO)}]}).fix(), /시작 기록을 확인하지 못했다/u);
  for (const profile of ['conductor', 'worker', 'super', undefined])
    usage(() => world({entries: [soloStart({roleProfile: profile})]}).fix(), /자유 세션\(solo\)이 아니다.*감독 교대는 kadan refresh·kadan swap을 쓰세요/u);
  usage(() => world({floorName: 'herdr'}).fix(), /tmux 바닥에서만/u);
  usage(() => world({pid: '777'}).fix(), /pane PID가 시작 기록과 다르다/u);
  usage(() => world({entries: [soloStart({cmd: 'agy --model gem-t-high'})]}).fix(), /agy는 대화 복제가 없어.*kadan stop memo-free.*--harness agy/u);
  for (const cmd of ['omo --model omo-t-a', 'devin --model d-1', 'sh'])
    usage(() => world({entries: [soloStart({cmd})]}).fix(), /자동 승격을 지원하지 않는다 — claude·codex만/u);
  // 기준 폴더: 부른 폴더와 원본을 띄운 폴더가 실제 경로로 달라도, 확인할 수 없어도 거절하고 원본 폴더를 알려 준다.
  usage(() => world().fix({cwd: '/w/other'}), /띄운 폴더와 다르거나 확인할 수 없다 — \/w\/sample-repo 에서 다시 쳐라/u);
  usage(() => world().fix({realpath: () => { throw new Error('ENOENT'); }}), /띄운 폴더와 다르거나 확인할 수 없다/u);
  usage(() => world({entries: [soloStart({cwd: undefined})]}).fix(), /\(기록 없음\) 에서 다시 쳐라/u);
  assert.equal(world().fix({cwd: '/link/sample-repo', realpath: p => p.replace('/link/', '/w/')}).soloSource.role, SOLO, '심볼릭 링크는 실제 경로로 같으면 통과');
  // 대화가 하나로 확정되기 전에는 --from으로 와도 승격하지 않는다(충돌 표본·대화 파일 없음·pane 못 읽음).
  usage(() => world({held: [rollout(A), lock(B)]}).fix(), /하나로 확정하지 못했다/u);
  usage(() => world({held: [lock(A)]}).fix(), /하나로 확정하지 못했다/u);
  usage(() => world({held: []}).fix(), /하나로 확정하지 못했다/u);
  usage(() => world({paneOk: false}).fix(), /하나로 확정하지 못했다\(pane-changed\)/u);
  usage(() => world({settings: null}).fix(), /하나로 확정하지 못했다/u);
  usage(() => world().fix({readSettings: () => { throw new Error('깨짐'); }}), /실행 모델 설정을 읽지 못해/u);
});

test('도착 자리 모델: 원본 명령의 모델·강도가 기본, 도착 역할의 차단·등록·강도를 검사한다', () => {
  const settings = asSettings();
  const source = cmd => world({entries: [soloStart({cmd})], processArgs: cmd, settings}).fix();
  const model = (flags, from, extra = {}) => promoteModel({flags, source: from, profile: 'conductor', readSettings: () => settings,
    fallback: () => { throw new Error('기본값을 읽으면 안 됨'); }, ...extra});
  assert.deepEqual(model({}, source(CODEX)), {model: 'gpt-t-sol', effort: 'high'});
  assert.deepEqual(model({effort: 'low'}, source(CODEX)), {model: 'gpt-t-sol', effort: 'low'});
  assert.deepEqual(model({model: 'gpt-t-astra'}, source(CODEX)), {model: 'gpt-t-astra', effort: undefined}, '직접 준 모델에는 원본 강도를 잇지 않는다');
  // 원본 모델이 도착 역할에서 막혀 있으면 거절한다(직접 준 --model도 같다).
  usage(() => model({}, source('codex --model gpt-t-blocked -c model_reasoning_effort="high"')), /conductor 자리에서 막힌 모델이다: gpt-t-blocked\(시험 차단\)/u);
  usage(() => model({model: 'gpt-t-blocked'}, source(CODEX)), /막힌 모델이다/u);
  usage(() => model({model: 'gpt-t-unknown'}, source(CODEX)), /codex에서 고를 수 없는 모델: gpt-t-unknown/u);
  usage(() => model({effort: 'ultra'}, source(CODEX)), /지원하지 않는 강도: ultra/u);
  // 검수자만 막은 모델은 감독 자리에서 막히지 않는다.
  assert.equal(model({model: 'gpt-t-revblock', effort: 'high'}, source(CODEX)).model, 'gpt-t-revblock');
  // 원본 명령에 모델이 없으면 기존 take의 설정 기본값으로 내려간다.
  const bare = source('codex');
  assert.equal(bare.model, undefined);
  assert.deepEqual(model({}, bare, {fallback: () => ({model: 'gpt-t-astra', effort: 'medium'})}), {model: 'gpt-t-astra', effort: 'medium'});
  // 실행 모델 설정이 없으면 검사할 표가 없다. 읽다 실패하면 차단을 확인할 수 없어 거절한다.
  assert.deepEqual(model({}, source(CODEX), {readSettings: () => null}), {model: 'gpt-t-sol', effort: 'high'});
  usage(() => model({}, source(CODEX), {readSettings: () => { throw new Error('깨짐'); }}), /도착 역할의 차단을 확인할 수 없어/u);
});

test('resolveTake: 승격이면 대화는 원본 solo의 pane에서, 이름·상위는 take의 자동 결정 그대로', () => {
  const w = world();
  const plan = {action: 'attach', root: CWD, role: 'sample-repo-슈퍼감독', target: {role: '내-슈퍼', session: 'kadan-내-슈퍼', cwd: CWD}};
  const resolved = resolveTake({argv: [], flags: {from: SOLO}, plan, entries: w.entries, alive: () => false, sessionName,
    env: {}, detect: () => { throw new Error('감지를 쓰면 안 됨'); }, readSettings: () => w.settings,
    promote: {fix: w.fix, model: options => promoteModel({flags: {from: SOLO}, readSettings: () => w.settings, ...options})}});
  assert.deepEqual([resolved.role, resolved.flags.profile, resolved.flags.parent], ['sample-repo-감독', 'conductor', '내-슈퍼'], '부른 쪽을 상위로 삼지 않는다');
  assert.deepEqual(resolved.conversation, {harness: 'codex', id: A});
  assert.deepEqual([resolved.flags.model, resolved.flags.effort], ['gpt-t-sol', 'high']);
  assert.equal(resolved.source.soloSource.role, SOLO);
  // 옵션 오류는 원본을 고정하기(프로세스 조회) 전에 난다.
  usage(() => resolveTake({flags: {from: SOLO, bogus: true}, plan, promote: {fix: () => { throw new Error('조회하면 안 됨'); }}}), /쓸 수 없는 옵션: --bogus/u);
});

test('밖에서 --resume으로 살아 있는 solo의 대화를 주면 계속 거절하고 --from 승격 길을 안내한다', () => {
  const verdict = trace => soloTakeConflict({role: SOLO, harness: 'codex', requested: A, trace});
  assert.match(verdict({state: 'confirmed', id: A}), /복제하지 않는다.*kadan take --from memo-free을 쓰세요/u);
  assert.match(verdict({state: 'undetermined', seen: [B, A]}), /확정될 때까지 보류.*kadan take --from memo-free을 쓰세요\(대화가 하나로 확정된 뒤에만 된다\)/u);
  assert.equal(verdict({state: 'confirmed', id: B}), null);
  assert.equal(verdict({state: 'undetermined', seen: []}), null);
});

test('첫 안내·출력: 원래 창이 언제 꺼지는지 한 줄, 옛 이름 앞 미확인 우편은 건수만 알린다', () => {
  assert.match(adoptPrompt(LEAD, '@user', 'conductor', 'codex', SOLO), /원래 창 'memo-free'은 쉬고 있음이 확인된 경우에만 인수 확인 뒤 꺼집니다\.$/u);
  assert.doesNotMatch(adoptPrompt(LEAD, '@user', 'conductor', 'codex'), /원래 창/u, '평소의 take 안내는 그대로');
  const run = promotion => {
    const lines = [], prepared = [];
    const out = runAdopt({role: LEAD, flags: {model: 'gpt-t-sol', profile: 'conductor', parent: '@user', 'no-prompt': true}, env: {},
      floor: {alive: () => false, read: () => '› '}, sessionName, detect: () => ({harness: 'codex', id: A}), log: line => lines.push(line),
      start: () => {}, promotion,
      inherit: conversation => ({conversation, permissions: {args: []}, source: null, soloSource: {role: SOLO}}),
      prepare: options => { prepared.push(options); return {id: 'adopt-1', instruction: '인수 안내'}; }});
    return {out, lines: lines.join('\n'), prepared};
  };
  const promoted = run({role: SOLO, unread: 2});
  assert.equal(promoted.out.status, 'awaiting-acceptance');
  assert.deepEqual(promoted.prepared[0].soloSource, {role: SOLO}, '인수 요청에 원본 값이 넘어간다');
  assert.equal(promoted.prepared[0].source, null, '로티 탭 직접 닫기 경로는 쓰지 않는다');
  assert.match(promoted.lines, /원래 창 memo-free이 쉬고 있음이 확인될 때에만 그 창을 끕니다/u);
  assert.match(promoted.lines, /옛 이름 memo-free 앞 미확인 우편 2통은 새 감독으로 옮기지 않습니다/u);
  assert.doesNotMatch(run({role: SOLO, unread: 0}).lines, /미확인 우편/u);
  assert.match(run(null).lines, /새 감독의 확인 전에는 원본 탭을 닫지 않습니다/u);
  assert.equal(soloUnreadCount([], SOLO), 0);
  assert.equal(soloUnreadCount([{broken: true}], SOLO), 0, '읽지 못하면 안내만 빠진다');
});

test('미확인 우편 건수: 같은 이름의 이전 세대 우편은 세지 않는다(kadan inbox --role의 기본 목록과 같은 범위)', () => {
  // 1세대 solo 앞으로 우편 1통 → 끔 → 같은 이름으로 2세대 solo를 새 대화로 띄움(2026-12-23 검수 ba544c54-2).
  const home = ledgerHome();
  const role = 'gen-solo', session = sessionName(role);
  appendLedger(soloStart({role, session}), home);
  appendLedger({kind: 'send', role, by: '사람', mailId: 'gen-1-letter', message: '1세대 앞 우편'}, home);
  appendLedger({kind: 'stop', role, session}, home);
  appendLedger(soloStart({role, session, panePid: '200', outputLog: '/h/out/gen-2/output.log'}), home);
  assert.equal(soloUnreadCount(readLedger(home), role), 0, '이전 세대 우편은 건수에서 빠진다');
  appendLedger({kind: 'send', role, by: '사람', mailId: 'gen-2-letter', message: '2세대 앞 우편'}, home);
  assert.equal(soloUnreadCount(readLedger(home), role), 1, '지금 세대 앞 우편만 센다');
});

test('실패 통지의 새 감독 칸: 역할 창 안에서 승격을 시작해도 부른 쪽이 아니라 새 감독 이름을 적는다', () => {
  // 2026-12-23 검수 ba544c54-4. accept만 부른 쪽이 새 감독이다(argv[0]은 하위 명령 이름).
  assert.equal(takeNoticeRole({sub: undefined, role: LEAD, caller: SOLO}), LEAD, 'solo 창 안의 kadan take');
  assert.equal(takeNoticeRole({sub: LEAD, role: LEAD, caller: '비서'}), LEAD, '비서 창의 kadan take <이름> --from');
  assert.equal(takeNoticeRole({sub: undefined, role: undefined, caller: SOLO}), SOLO, '이름을 정하기 전에 실패하면 부른 쪽');
  assert.equal(takeNoticeRole({sub: undefined, role: LEAD, caller: undefined}), LEAD);
  assert.equal(takeNoticeRole({sub: 'accept', role: 'accept', caller: LEAD}), LEAD, 'accept는 부른 쪽이 새 감독');
  assert.equal(takeNoticeRole({sub: 'accept', role: 'accept', caller: undefined}), 'accept', '부른 쪽을 모르면 지금처럼');
});

test('env 앞붙임이 있는 원본 명령: 실행기와 같은 기준으로 모델·강도를 읽는다(2026-12-23 검수 8d076e4e-3)', () => {
  const plain = 'codex --model gpt-t-sol -c model_reasoning_effort=high';
  for (const prefix of ['', 'MODE=qa ', 'env MODE=qa ', 'env -u X MODE=qa ', '/usr/bin/env -u X ']) {
    const w = world({entries: [soloStart({cmd: prefix + plain})], processArgs: plain});
    const fixed = w.fix();
    assert.deepEqual([fixed.soloSource.conversation.harness, fixed.model, fixed.effort], ['codex', 'gpt-t-sol', 'high'], JSON.stringify(prefix));
    // 도착 자리 모델도 설정 기본값으로 바뀌지 않는다.
    assert.deepEqual(promoteModel({flags: {}, source: fixed, profile: 'conductor', readSettings: () => w.settings,
      fallback: () => ({model: 'gpt-t-astra', effort: 'medium'})}), {model: 'gpt-t-sol', effort: 'high'}, JSON.stringify(prefix));
    // 끄기 직전 재대조도 같은 모델로 본체 프로세스를 찾는다.
    assert.doesNotThrow(() => soloSourceRecheck({soloSource: fixed.soloSource, floor: w.floor, read: () => w.entries,
      readSettings: () => w.settings, lookup: w.lookup, confirmIdle: confirmIdleScreen})(), JSON.stringify(prefix));
    // 모델이 다른 프로세스는 본체로 보지 않는다(모델을 잃으면 이 대조가 헐거워진다).
    const other = world({entries: [soloStart({cmd: prefix + plain})], processArgs: plain.replace('gpt-t-sol', 'gpt-t-astra')});
    usage(() => other.fix(), /하나로 확정하지 못했다/u);
  }
});

test('권한 물려받기: 원본 대화 기록의 권한을 잇고, 사람이 넣은 --settings·도구 제한 옵션이 있는 solo는 --from으로 와도 거절', () => {
  // claude는 본체 PID의 대화 정보 파일(~/.claude/sessions/<pid>.json)로 대화를 찾는다. 가짜 홈에 그 파일만 둔다.
  const homeDir = path.join(ledgerHome(), 'claude-home');
  fs.mkdirSync(path.join(homeDir, '.claude/sessions'), {recursive: true});
  fs.writeFileSync(path.join(homeDir, '.claude/sessions/150.json'), '{}');
  const claudeWorld = () => world({entries: [soloStart({cmd: CLAUDE})], processArgs: CLAUDE, held: [],
    json: {sessionId: A, tmux: 'kadan-x:@1.%1'}, lookupExtra: {homeDir, exists: () => true}});
  assert.equal(claudeWorld().trees.length, 0);
  const source = claudeWorld().fix();
  assert.deepEqual([source.soloSource.conversation, source.model, source.effort, source.executorPid],
    [{harness: 'claude', id: A}, 'claude-t-opus', 'high', '150'], 'claude는 권한 옵션 검사용 본체 PID(150)를 고정한다');
  // 본체 PID 없이 claude 권한 검사로 가는 길은 없다.
  usage(() => promoteInherit({conversation: {harness: 'claude', id: 'c-1'}, source: {soloSource: source.soloSource}, cwd: CWD,
    locate: () => '/c-1.jsonl', readPermissions: () => ({args: [], sessionId: 'c-1'}), checkLaunch: () => {}}),
    /원본 실행 권한 옵션을 확인하지 못했습니다/u);
  const claude = {harness: 'claude', id: 'c-1'};
  const permissions = {args: ['--permission-mode', 'bypassPermissions'], sessionId: 'c-1', lastUser: 'u'};
  const inherit = (extra = {}) => promoteInherit({conversation: claude, source, cwd: CWD, locate: () => '/c-1.jsonl',
    readPermissions: () => permissions, checkLaunch: () => {}, ...extra});
  assert.deepEqual(inherit(), {conversation: {...claude, cwd: CWD, file: '/c-1.jsonl'}, permissions, source: null, soloSource: source.soloSource});
  // 실행 권한 옵션은 고정한 pane의 본체 프로세스(150)로 본다. 프로세스를 못 찾아 건너뛰는 길이 없다.
  const seen = [];
  const ps = args => ai => checkLaunchPermissions(ai, (command, argv) => { seen.push(argv[argv.indexOf('-p') + 1]); return {status: 0, stdout: args}; });
  assert.doesNotThrow(() => inherit({checkLaunch: ps('claude --model claude-t-opus --dangerously-skip-permissions')}));
  for (const args of ['claude --model m --settings /x/s.json', 'claude --model m --disallowed-tools Bash', 'claude --model m --add-dir /y'])
    usage(() => inherit({checkLaunch: ps(args)}), /원본에 별도 도구·설정 권한 옵션이 있습니다/u);
  assert.deepEqual([...new Set(seen)], ['150']);
  usage(() => inherit({checkLaunch: ai => checkLaunchPermissions(ai, () => ({status: 1, stdout: ''}))}), /원본 실행 권한 옵션을 확인하지 못했습니다/u);
  usage(() => inherit({readPermissions: () => ({...permissions, sessionId: 'other'})}), /현재 권한 기록을 확인하지 못했습니다/u);
  usage(() => inherit({locate: () => { throw new Error('대화 기록 없음'); }}), /대화 기록 없음/u);
  // codex는 실행 인자 검사가 없다(평소의 take와 같다). 권한은 대화 기록에서 읽는다.
  const codex = promoteInherit({conversation: {harness: 'codex', id: A}, source, cwd: CWD, locate: () => '/r.jsonl',
    readPermissions: () => ({args: ['--sandbox', 'workspace-write']}), checkLaunch: () => { throw new Error('부르면 안 됨'); }});
  assert.deepEqual(codex.permissions.args, ['--sandbox', 'workspace-write']);
});

// 끄기 직전 재대조만 따로: 요청 때 적어 둔 값(fixed)과 지금(now)을 맞춰 본다.
function recheck(now = {}, fixedWorld = world()) {
  const soloSource = fixedWorld.fix().soloSource;
  const current = world(now);
  return () => soloSourceRecheck({soloSource, floor: current.floor, read: () => current.entries,
    readSettings: () => current.settings, lookup: current.lookup, confirmIdle: confirmIdleScreen})();
}

test('끄기 직전 재대조: 세대·프로필·PID·대화 가운데 하나라도 다르면 던진다(끄지 않는다)', () => {
  assert.doesNotThrow(recheck());
  // 같은 이름으로 다른 세대가 떴다(시작 기록이 다르다). PID까지 같아도 지문이 다르다.
  assert.throws(recheck({entries: [soloStart(), {kind: 'stop', role: SOLO, session: sessionName(SOLO)}, soloStart({outputLog: '/h/out/gen-2/output.log'})]}),
    /요청 때와 다른 세대/u);
  assert.throws(recheck({entries: [soloStart(), {kind: 'stop', role: SOLO, session: sessionName(SOLO)}]}), /요청 때와 다른 세대/u, '꺼진 것으로 기록됨');
  assert.throws(recheck({entries: []}), /요청 때와 다른 세대/u);
  assert.throws(recheck({pid: '777'}), /pane PID가 요청 때와 다름/u);
  assert.throws(recheck({held: [rollout(B), lock(B)]}), /연 대화가 요청 때와 다름/u);
  assert.throws(recheck({held: [rollout(A), lock(B)]}), /연 대화를 확인하지 못함/u);
  assert.throws(recheck({held: []}), /연 대화를 확인하지 못함/u);
  assert.throws(recheck({paneOk: false}), /연 대화를 확인하지 못함/u);
  // 프로필: 지문이 같으면 프로필도 같다(시작 기록에 들어 있다). 지문 대조를 지난 기록의 프로필이 solo가 아니면 그것만으로 던진다.
  const lead = world({entries: [soloStart({roleProfile: 'conductor'})]});
  const forged = {...world().fix().soloSource, startDigest: startDigest(soloStart({roleProfile: 'conductor'}))};
  assert.throws(() => soloSourceRecheck({soloSource: forged, floor: lead.floor, read: () => lead.entries, readSettings: () => lead.settings,
    lookup: lead.lookup, confirmIdle: confirmIdleScreen})(),
    /프로필이 자유 세션\(solo\)이 아님/u);
});

test('쉬는지 확인: claude·codex 화면 표본 — 쉬는 화면만 통과, 작업 중·입력 중·판정 불가·백그라운드 표시는 던진다', () => {
  for (const [name, screen] of [['claude', claudeIdle], ['codex', codexIdle]]) assert.doesNotThrow(recheck({screen}), `${name} 쉬는 화면`);
  for (const [name, screen] of [['claude', claudeWorking], ['codex', codexWorking]]) assert.throws(recheck({screen}), /working: 응답 생성 중/u, `${name} 작업 중`);
  for (const [name, screen] of [['claude', claudeIdle], ['codex', codexIdle]])
    assert.throws(recheck({screen, humanIdle: false}), /입력 중: 사람이 최근 입력함/u, `${name} 사람 입력 중`);
  for (const [name, screen] of [['claude', claudeBackground], ['codex', codexBackground]])
    assert.throws(recheck({screen}), /백그라운드 작업 표시가 있음/u, `${name} 백그라운드 작업 표시`);
  for (const [name, screen] of [['화면 읽기 실패', null], ['화면 객체', {text: codexIdle}], ['빈 화면', ''], ['입력 줄 없는 글', '그냥 글\n한 줄 더']])
    assert.throws(recheck({screen}), /판정 불가/u, name);
  // 좁은 창(48칸)에서 접힌 백그라운드 표시: 줄 단위 판독은 놓치지만(표시 없음·쉬는 화면으로 읽힘) 끄지 않는다(2026-12-23 검수 8d076e4e-1).
  const tail = '\n\n›\n\n  gpt-t-sol high · ~/qa';
  const folded = [
    ['codex 48칸', '  2 background terminals running · /ps to view ·\n /stop to close' + tail],
    ['codex 낱말 중간', '  2 background termi\nnals running · /ps to view · /stop to close' + tail],
    ['codex 머리줄', '• Waiting for background terminal (5m 12s • esc to\ninterrupt) · 1 background terminal\n  running · /ps to view' + tail],
    ['claude 낱말 중간', claudeBackground.replace('shells', 'she\nlls')],
    ['claude 들여 접힘', claudeBackground.replace(' · 2 shells still running', ' · 2 shells\n  still running')],
  ];
  for (const [name, screen] of folded) {
    assert.deepEqual([readStatusLine(screen).kind, backgroundMarker(screen)], ['idle', null], `${name}: 줄 단위 판독은 놓친다(전제)`);
    assert.throws(recheck({screen}), /백그라운드 작업 표시가 있음/u, name);
  }
  // 맨 아래 입력칸에 초안·선택지가 있으면, 위쪽 본문에 빈 `>` 인용 줄이 있어도 끄지 않는다(2026-12-23 검수 8d076e4e-2).
  const drafts = [
    ['codex 초안 위 인용', '>\n\n› draft\n\n  gpt-t-sol high · ~/qa'],
    ['claude 초안 위 인용', claudeIdle.replace('❯ ', '❯ 쓰던 글').replace('✻ Cogitated', '>\n\n✻ Cogitated')],
    ['claude 선택지 위 인용', '>\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No'],
  ];
  for (const [name, screen] of drafts) {
    assert.equal(readStatusLine(screen).kind, 'idle', `${name}: 감시 판독은 쉬는 화면으로 읽는다(전제)`);
    assert.throws(recheck({screen}), /판정 불가: 맨 아래 입력칸이 비어 있지 않음/u, name);
  }
  // 지나치게 막지 않는다: 인용 줄이 위에 있어도 맨 아래 입력칸이 비었으면 통과한다. 백그라운드 낱말이 입력 줄 아래(바닥 줄)에만 있으면 표시가 아니다.
  assert.doesNotThrow(recheck({screen: '> 인용한 글\n>\n\n›\n\n  gpt-t-sol high · ~/qa'}), '빈 입력칸 위의 인용');
  assert.doesNotThrow(recheck({screen: claudeIdle.replace('✻ Cogitated', '> 인용\n\n✻ Cogitated')}), 'claude 빈 입력칸 위의 인용');
  // 사람 입력 확인을 할 수 없는 바닥도 판정 불가다.
  const noCheck = world();
  delete noCheck.floor.assertHumanIdle;
  assert.throws(() => soloSourceRecheck({soloSource: world().fix().soloSource, floor: noCheck.floor, read: () => noCheck.entries,
    readSettings: () => noCheck.settings, lookup: noCheck.lookup, confirmIdle: confirmIdleScreen})(), /판정 불가: 사람 입력 확인 불가/u);
});

test('쉬는지 확인(접힌 화면·여러 줄 입력): 접힌 작업 중 표시와 빈 입력칸 모양이 아닌 화면은 남기고, 빈 입력칸은 끈다(2026-12-23 검수 2aa851d9-1·2)', () => {
  // tmux가 좁은 창에서 접은 꼴: 줄마다 width 글자씩 자른다.
  const wrap = (screen, width) => screen.split('\n')
    .flatMap(line => (line.length ? line.match(new RegExp(`.{1,${width}}`, 'gu')) : [''])).join('\n');
  const footer = '\n\n  gpt-t-sol high · ~/qa';
  const idle = '›' + footer;
  const rule = '─'.repeat(32);
  const claudeTail = `\n${rule}\n  Opus | effort:high`;
  // 1) 접힌 작업 중 표시: 줄 단위 판독은 쉬는 화면으로 읽지만(전제) 끄지 않는다.
  const working = [
    ['codex 32칸', wrap(codexWorking, 32)],
    ['codex 긴 시계 32칸', wrap('• Working (1h 02m 03s • esc to interrupt)\n\n\n' + idle, 32)],
    ['codex 백그라운드 대기 머리줄 40칸', wrap('• Waiting for background terminal (5m 12s • esc to interrupt)\n\n\n' + idle, 40)],
    ['claude 회전 줄 낱말 중간', claudeIdle.replace('✻ Cogitated for 3m 44s · done 1:16 PM', '✢ Groov\ning… (32s · ↓ 1.7k tokens)')],
    ['claude 회전 줄 괄호 앞', claudeIdle.replace('✻ Cogitated for 3m 44s · done 1:16 PM', '✢ Grooving…\n(32s · ↓ 1.7k tokens)')],
    ['claude 도구 실행 줄', claudeIdle.replace('✻ Cogitated for 3m 44s · done 1:16 PM', '  ⎿  Running…\n     (4s)')],
  ];
  for (const [name, screen] of working) {
    assert.equal(readStatusLine(screen).kind, 'idle', `${name}: 줄 단위 판독은 쉬는 화면으로 읽는다(전제)`);
    assert.throws(recheck({screen}), /working: 응답 생성 중/u, name);
  }
  // 2) 맨 아래 입력 기호 줄 하나는 비어 보여도 빈 입력칸 모양이 아닌 화면: 줄넘김으로 떨어진 `>`, 기호 아래·위 줄의 초안, 가로줄 없는 `❯`.
  const notEmpty = [
    ['codex 48칸 줄넘김 꼬리 >', wrap('› ' + 'x'.repeat(46) + '>' + footer, 48)],
    ['codex 초안 아래 줄 >', '› draft\n  >' + footer],
    ['codex 기호 아래 줄 초안', '›\n  draft' + footer],
    ['codex 윗줄 초안에 이어진 ›', '› draft\n›' + footer],
    ['codex 단독 >', '>' + footer],
    ['codex 바닥글이 접힌 32칸', wrap(codexIdle, 32)],
    // 여러 줄 초안의 빈 줄 다음에 들여쓴 기호: 첫 칸이 아니면 입력칸이 아니다(2026-12-23 검수 6b4d1116-1).
    ['codex 초안 빈 줄 뒤 들여쓴 ›', '› 이 문구를 번역해 줘\n\n  ›' + footer],
    ['codex 초안 빈 줄 뒤 들여쓴 안내 문구', '› 이 문구를 번역해 줘\n\n  › Ask Codex to do anything' + footer],
    ['codex 들여쓴 › 하나', '  ›' + footer],
    ['claude 기호 아래 줄 초안', `${rule}\n❯\n  draft${claudeTail}`],
    ['claude 윗줄 초안에 이어진 ❯', `${rule}\n❯ draft\n❯${claudeTail}`],
    ['claude 가로줄 없는 ❯', '❯\n\n  Opus | effort:high'],
    ['claude 자리의 단독 >', `${rule}\n>${claudeTail}`],
  ];
  for (const [name, screen] of notEmpty) {
    assert.equal(readStatusLine(screen).kind, 'idle', `${name}: 줄 단위 판독은 쉬는 화면으로 읽는다(전제)`);
    assert.throws(recheck({screen}), /판정 불가: 맨 아래 입력칸이 빈 입력칸 모양이 아님/u, name);
  }
  // 3) 지나치게 막지 않는다: 좁은 창·보통 창의 빈 입력칸은 통과한다(화면의 입력 기호로 구조를 고른다).
  assert.equal(wrap(idle, 32), idle, '32칸에서도 접히지 않는 빈 codex 화면');
  for (const [name, screen] of [['codex 32칸 빈 입력칸', idle], ['codex 안내 문구 입력칸', codexIdle], ['claude 빈 입력칸', claudeIdle],
    ['codex 앞서 보낸 글 아래 첫 칸 ›', '› 이 문구를 번역해 줘\n\n›' + footer],
    ['codex 앞서 보낸 글 아래 첫 칸 안내 문구', '› 이 문구를 번역해 줘\n\n› Ask Codex to do anything' + footer],
    ['claude 빈 입력칸(가로줄 32칸)', `${rule}\n❯${claudeTail}`]]) assert.doesNotThrow(recheck({screen}), name);
});

// 인수 뒤 원본 정리의 결과 셋. stop은 끄기 함수 자리의 가짜다: 넘겨받은 beforeStop을 부르고, 던지면 끄지 않고 거절을 돌려준다(stopRole과 같은 꼴).
function cleanup({now = {}, outcome = {ok: true, windowIncomplete: false}} = {}) {
  const fixed = world().fix().soloSource;
  const current = world(now);
  const seen = [];
  const stop = options => {
    seen.push(options);
    try { options.beforeStop(); } catch (error) { return {ok: false, code: 1, message: error.message}; }
    current.floor.stop(options.session);
    return typeof outcome === 'function' ? outcome() : outcome;
  };
  const result = stopPromotedSolo({home: '/nowhere', request: {role: LEAD, soloSource: fixed}, floor: current.floor, stop,
    confirmIdle: confirmIdleScreen, read: () => current.entries, readSettings: () => current.settings, lookup: current.lookup});
  return {result, seen, stops: current.calls};
}

test('결과 셋: 원본 꺼짐 / 원본 남김(이유) / 세션은 꺼졌고 정리 미완료', () => {
  const stopped = cleanup();
  assert.deepEqual(stopped.result, {source: 'solo-stopped', soloRole: SOLO, message: '감독 sample-repo-감독이 이어받았고 원래 창은 닫았습니다'});
  assert.deepEqual(stopped.stops, [`stop:${sessionName(SOLO)}`]);
  assert.deepEqual([stopped.seen[0].role, stopped.seen[0].session, stopped.seen[0].selfStop], [SOLO, sessionName(SOLO), undefined], '자기 세션 넘기기는 쓰지 않는다');
  // 재대조가 던진 모든 경우: 끄지 않고 이유를 담아 남긴다.
  for (const [name, now, reason] of [
    ['세대 바뀜', {entries: [soloStart({outputLog: '/h/out/gen-2/output.log'})]}, /요청 때와 다른 세대/u],
    ['PID 바뀜', {pid: '777'}, /pane PID가 요청 때와 다름/u],
    ['대화 바뀜', {held: [rollout(B), lock(B)]}, /연 대화가 요청 때와 다름/u],
    ['claude 작업 중', {screen: claudeWorking}, /working: 응답 생성 중/u],
    ['codex 작업 중', {screen: codexWorking}, /working: 응답 생성 중/u],
    ['사람 입력 중', {humanIdle: false}, /입력 중/u],
    ['판정 불가', {screen: null}, /판정 불가/u],
    ['claude 백그라운드 표시', {screen: claudeBackground}, /백그라운드 작업 표시가 있음/u],
    ['codex 백그라운드 표시', {screen: codexBackground}, /백그라운드 작업 표시가 있음/u],
  ]) {
    const kept = cleanup({now});
    assert.equal(kept.result.source, 'solo-retained', name);
    assert.match(kept.result.reason, reason, name);
    assert.match(kept.result.message, /^감독 sample-repo-감독이 이어받았습니다\. 원래 창 memo-free은 그대로 두었습니다\(.+\)\. 확인한 뒤 직접 끄세요$/u, name);
    assert.deepEqual(kept.stops, [], `${name}: 끄지 않았다`);
  }
  // 이미 꺼짐·종료 실패·끄기 함수가 던짐도 남김으로 알린다.
  assert.equal(cleanup({outcome: () => { throw new Error('끄기 오류'); }}).result.reason, '끄기 오류');
  const gone = stopPromotedSolo({home: '/nowhere', request: {role: LEAD, soloSource: world().fix().soloSource}, floor: world().floor,
    confirmIdle: confirmIdleScreen, lookup: world().lookup, stop: () => ({ok: false, code: 1, message: '세션 없음: kadan-memo-free'})});
  assert.deepEqual([gone.source, gone.reason], ['solo-retained', '세션 없음: kadan-memo-free']);
  // 끄기 함수·확인 함수가 연결되지 않은 호출은 끄지 않고 남긴다(실패 닫힘).
  for (const missing of [{stop: undefined}, {confirmIdle: undefined}, {lookup: undefined}]) {
    const unwired = stopPromotedSolo({home: '/nowhere', request: {role: LEAD, soloSource: world().fix().soloSource}, floor: world().floor,
      stop: () => { throw new Error('부르면 안 됨'); }, confirmIdle: confirmIdleScreen, lookup: world().lookup, ...missing});
    assert.deepEqual([unwired.source, unwired.reason], ['solo-retained', '원본을 끄는 확인 절차가 연결되지 않음']);
  }
  // 세션은 꺼졌는데 로티 탭 정리가 덜 됨: 탭 정보를 그대로 보존한다.
  const tab = cleanup({outcome: {ok: true, windowIncomplete: true, entry: {rottieTerminalId: 'tab-9', rottieWindowError: 'CLOSE_TIMEOUT'}}});
  assert.deepEqual([tab.result.source, tab.result.rottieTerminalId], ['solo-window-incomplete', 'tab-9']);
  assert.match(tab.result.message, /세션은 꺼졌습니다\. 정리 미완료: 로티 탭 tab-9 — CLOSE_TIMEOUT/u);
  // 세션은 꺼졌는데 종료 기록을 못 남김: "그대로 두었다"고 말하지 않는다.
  const unrecorded = cleanup({outcome: {ok: false, stopped: true, message: '원장 쓰기 실패'}});
  assert.equal(unrecorded.result.source, 'solo-window-incomplete');
  assert.match(unrecorded.result.message, /세션은 꺼졌습니다\. 정리 미완료: 종료 기록 실패 — 원장 쓰기 실패/u);
});

test('실제 끄기 함수(stopRole)와 이어서: 요청 때의 세대만 끄고, 같은 이름의 다른 세대는 끄지 않는다', () => {
  const home = ledgerHome();
  const first = soloStart({role: 'promo-a', session: sessionName('promo-a')});
  appendLedger(first, home);
  const live = world({entries: readLedger(home).filter(entry => entry.session === first.session)});
  const stored = live.entries.at(-1);
  const soloSource = {role: 'promo-a', session: first.session, startDigest: startDigest(stored), panePid: '100', roleProfile: 'solo',
    conversation: {harness: 'codex', id: A}};
  const run = () => stopPromotedSolo({home, request: {role: LEAD, soloSource}, floor: live.floor, stop: stopRole,
    confirmIdle: confirmIdleScreen, readSettings: () => live.settings, lookup: live.lookup});
  // 인수를 기다리는 사이 원본이 꺼지고 같은 이름·같은 PID로 다른 세대가 떴다: 끄기 함수의 "지금 주인" 확인은 통과하지만 재대조가 막는다.
  appendLedger({kind: 'stop', role: 'promo-a', session: first.session}, home);
  appendLedger(soloStart({role: 'promo-a', session: first.session, outputLog: '/h/out/gen-2/output.log'}), home);
  const before = readLedger(home).length;
  const kept = run();
  assert.equal(kept.source, 'solo-retained', JSON.stringify(kept));
  assert.match(kept.reason, /요청 때와 다른 세대/u);
  assert.deepEqual(live.calls, [], '새 세대를 끄지 않았다');
  assert.equal(readLedger(home).length, before, '남길 때는 원장에 아무것도 쓰지 않는다(끄기 함수가 재대조 전에 남기는 기록이 없다)');
  assert.equal(readLedger(home).filter(entry => entry.kind === 'stop' && entry.session === first.session).length, 1, '종료 기록을 더 남기지 않았다');
  // 그 새 세대를 원본으로 고정한 요청이면(지문이 맞으면) 끈다.
  soloSource.startDigest = startDigest(readLedger(home).filter(entry => entry.session === first.session).at(-1));
  const stopped = run();
  assert.equal(stopped.source, 'solo-stopped', JSON.stringify(stopped));
  assert.deepEqual(live.calls, [`stop:${first.session}`]);
  assert.equal(readLedger(home).filter(entry => entry.kind === 'stop' && entry.session === first.session).length, 2);
});

test('끈 직후 같은 이름으로 새 세대가 떠도 로티 탭은 끄기 전에 확인한 세대의 것만 정리한다(2026-12-23 검수 8d076e4e-4)', t => {
  // 이 시험은 시작 기록에 로티 탭 번호가 있어 끄기 함수가 로티 탭 정리까지 간다. 실제로 켜진 로티에 닿지 않게 한다:
  // 실행 파일 지정을 비우고, "켜진 로티가 하나면 거기에 붙기"(자동 연결)를 끈다(tests/stop-window.test.mjs와 같은 방식).
  const saved = {bin: process.env.KADAN_ROTTIE_BIN, attach: process.env.KADAN_ROTTIE_AUTO_ATTACH};
  delete process.env.KADAN_ROTTIE_BIN;
  process.env.KADAN_ROTTIE_AUTO_ATTACH = 'off';
  t.after(() => {
    if (saved.bin === undefined) delete process.env.KADAN_ROTTIE_BIN; else process.env.KADAN_ROTTIE_BIN = saved.bin;
    if (saved.attach === undefined) delete process.env.KADAN_ROTTIE_AUTO_ATTACH; else process.env.KADAN_ROTTIE_AUTO_ATTACH = saved.attach;
  });
  const home = ledgerHome();
  const role = 'promo-tab', session = sessionName(role);
  appendLedger(soloStart({role, session, rottieTerminalId: 'old-tab'}), home);
  const live = world({entries: readLedger(home).filter(entry => entry.session === session)});
  const soloSource = {role, session, startDigest: startDigest(live.entries.at(-1)), panePid: '100', roleProfile: 'solo',
    conversation: {harness: 'codex', id: A}};
  // 끄는 순간 같은 이름의 새 세대가 새 탭으로 뜬다(원장에 새 시작 기록이 먼저 남는 순서).
  const floor = {...live.floor, stop: name => {
    live.floor.stop(name);
    appendLedger(soloStart({role, session, panePid: '444', rottieTerminalId: 'new-tab', outputLog: '/h/out/gen-2/output.log'}), home);
  }};
  const result = stopPromotedSolo({home, request: {role: LEAD, soloSource}, floor, stop: stopRole,
    confirmIdle: confirmIdleScreen, readSettings: () => live.settings, lookup: live.lookup});
  assert.deepEqual(live.calls, [`stop:${session}`]);
  const stop = readLedger(home).filter(entry => entry.kind === 'stop' && entry.session === session).at(-1);
  assert.equal(stop.rottieTerminalId, 'old-tab', '새 세대의 탭(new-tab)을 정리 대상으로 잡지 않는다');
  // 로티에 닿지 않았다: 실행 파일이 없어 시도 전에 멈췄고, 켜진 로티로 바꿔 붙지도 않았다.
  assert.deepEqual([stop.rottieWindowClosed, stop.rottieWindowError, stop.rottieBinSwitched], [false, 'KADAN_ROTTIE_BIN 없음', undefined]);
  // 그래서 옛 탭 정리는 미완료로 남는다(세션은 꺼졌다).
  assert.equal(result.source, 'solo-window-incomplete', JSON.stringify(result));
  assert.equal(result.rottieTerminalId, 'old-tab');
});

// 이 시험 파일의 홈 안에 따로 만든 원장(다른 시험의 줄과 섞이지 않는다).
function newHome(name) {
  const home = fs.mkdtempSync(path.join(ledgerHome(), name));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  return home;
}

test('끄기 직전 재대조의 기본 읽기는 start·stop만 읽고, 세대·프로필·종료 판정은 전체 읽기와 같다', () => {
  const session = sessionName(SOLO), start = soloStart(), stop = {kind: 'stop', role: SOLO, session};
  const mail = {kind: 'send', role: SOLO, by: 'lead', session}, alert = {kind: 'alert', role: SOLO, session};
  const judge = (home, extra = {}) => {
    const live = world();
    // 끄기 함수 자리는 가짜다: 진짜 stopRole은 재대조 전에 원장 전체를 스스로 한 번 읽는다.
    const fake = ({beforeStop}) => { try { beforeStop(); } catch (error) { return {ok: false, message: error.message}; } return {ok: true, windowIncomplete: false}; };
    const soloSource = {...world().fix().soloSource, startDigest: startDigest(readLedger(home).find(entry => entry.kind === 'start'))};
    return () => stopPromotedSolo({home, request: {role: LEAD, soloSource}, floor: live.floor, stop: fake,
      confirmIdle: confirmIdleScreen, readSettings: () => live.settings, lookup: live.lookup, ...extra});
  };
  for (const [name, rows, source, reason] of [
    ['같은 세대', [mail, start, alert, mail], 'solo-stopped'],
    ['다시 연 기록(명령 없음, 같은 PID)', [start, alert, soloStart({cmd: undefined})], 'solo-stopped'],
    ['다른 역할의 기록이 뒤에 있음', [start, soloStart({role: OTHER, session: sessionName(OTHER)}), {...stop, role: OTHER, session: sessionName(OTHER)}], 'solo-stopped'],
    ['종료됨', [start, mail, stop], 'solo-retained', /다른 세대/u],
    ['새 세대', [start, stop, alert, soloStart({outputLog: '/h/out/gen-2/output.log'})], 'solo-retained', /다른 세대/u],
    ['프로필이 solo가 아님', [soloStart({roleProfile: 'conductor'}), mail], 'solo-retained', /자유 세션\(solo\)이 아님/u],
  ]) {
    const home = newHome('narrow-');
    for (const row of rows) appendLedger(row, home);
    const narrow = judge(home)();
    assert.equal(narrow.source, source, `${name}: ${JSON.stringify(narrow)}`);
    if (reason) assert.match(narrow.reason, reason, name);
    assert.deepEqual(narrow, judge(home, {read: () => readLedger(home)})(), `${name}: 전체 읽기와 같은 판정`);
  }
  // 전체 읽기만 거절하는 줄(순번이 빈 경보)을 넣는다. 기본 읽기가 전체 읽기로 돌아가면 여기서 원본을 남기게 된다.
  const home = newHome('narrow-gap-');
  appendLedger(start, home);
  const run = judge(home), full = judge(home, {read: () => readLedger(home)});
  appendStream(home, ledgerStreams.system, {...alert, _ledgerOrder: 9});
  assert.match(full().reason, /순번 누락/u, '전제: 전체 읽기는 이 원장을 거절한다');
  assert.equal(run().source, 'solo-stopped');
});

test('같은 세대에서 로티 탭만 다시 열렸으면(window 기록) 다시 연 탭을 정리 대상으로 고른다', () => {
  // 로티 실행 파일이 없고 자동 연결도 꺼져 있어(tests/run.mjs 기본값) 실제 로티에는 닿지 않는다.
  assert.deepEqual([process.env.KADAN_ROTTIE_BIN, process.env.KADAN_ROTTIE_AUTO_ATTACH], [undefined, 'off']);
  const home = newHome('tab-'), session = sessionName(SOLO);
  appendLedger(soloStart({rottieTerminalId: 'old-tab'}), home);
  const live = world({entries: readLedger(home)});
  const {soloSource} = live.fix(); // 요청은 탭이 다시 열리기 전에 고정했다
  appendLedger({kind: 'window', role: SOLO, session, panePid: '100', rottieTerminalId: 'restored-tab', restoredFrom: 'old-tab'}, home);
  const result = stopPromotedSolo({home, request: {role: LEAD, soloSource}, floor: live.floor, stop: stopRole,
    confirmIdle: confirmIdleScreen, readSettings: () => live.settings, lookup: live.lookup});
  assert.deepEqual(live.calls, [`stop:${session}`], '탭이 바뀐 것은 다른 세대가 아니다');
  const stop = readLedger(home).at(-1);
  assert.deepEqual([stop.kind, stop.rottieTerminalId, stop.rottieWindowError, stop.rottieBinSwitched],
    ['stop', 'restored-tab', 'KADAN_ROTTIE_BIN 없음', undefined]);
  assert.deepEqual([result.source, result.rottieTerminalId], ['solo-window-incomplete', 'restored-tab']);
});

test('CLI: kadan take accept가 실제 끄기 함수까지 이어져 있고, 재대조에서 어긋나면 끄지 않는다', () => {
  // cli.mjs의 COMMANDS.take가 stopRole을 넘기지 않으면 이유가 '연결되지 않음'이 된다.
  const home = newHome('cli-'), codexHome = path.join(home, 'codex'), sessions = path.join(codexHome, 'sessions'), bin = path.join(home, 'bin');
  for (const dir of [sessions, bin]) fs.mkdirSync(dir, {recursive: true});
  const transcript = id => path.join(sessions, `rollout-2026-11-10T01-02-03-${id}.jsonl`);
  for (const id of [A, B]) fs.writeFileSync(transcript(id), [{type: 'session_meta', payload: {id, cwd: CWD}},
    {type: 'turn_context', payload: {approval_policy: 'never', sandbox_policy: {type: 'danger-full-access'}}}].map(row => JSON.stringify(row)).join('\n'));
  // 가짜 tmux: 새 감독의 pane은 이 시험 프로세스(아래 CLI의 조상)이고, 원본 solo의 pane PID는 시작 기록과 같다. 받은 명령을 적는다.
  const calls = path.join(home, 'tmux-calls');
  fs.writeFileSync(path.join(bin, 'tmux'), `#!${process.execPath}
const args = process.argv.slice(2);
require('node:fs').appendFileSync(${JSON.stringify(calls)}, args.join(' ') + '\\n');
if (args.includes('#{pane_pid}')) console.log(args.some(arg => arg.includes(${JSON.stringify(sessionName(LEAD))})) ? ${process.pid} : 100);\n`, {mode: 0o755});
  appendLedger(soloStart(), home);
  const soloSource = {...world().fix().soloSource, startDigest: 'd'.repeat(64)}; // 요청 때의 세대가 지금과 다르다
  const {id} = prepareTransfer({home, role: LEAD, session: sessionName(LEAD), floor: {alive: () => true, pid: () => String(process.pid)},
    conversation: {harness: 'codex', id: A, cwd: CWD, file: transcript(A)}, permissions: readConversationPermissions(transcript(A), 'codex'),
    source: null, soloSource});
  const env = {...process.env, KADAN_HOME: home, KADAN_FLOOR: 'tmux', KADAN_ROLE: LEAD, CODEX_HOME: codexHome, CODEX_THREAD_ID: B,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`};
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../src/cli.mjs', import.meta.url)), 'take', 'accept', id, '--summary', '하던 일을 이어간다'],
    {env, encoding: 'utf8', timeout: 20_000});
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.deepEqual([result.source, result.reason], ['solo-retained', '요청 때와 다른 세대(시작 기록이 바뀜)']);
  assert.doesNotMatch(fs.readFileSync(calls, 'utf8'), /kill-session/u);
});
