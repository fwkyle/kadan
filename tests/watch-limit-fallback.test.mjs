// 한도 경보에 붙는 교대 명령 한 줄(kadan/work-limit-fallback PR B). 설정·원장 항목은 손으로 만든 값이다.
// 끝의 runWatch 시험만 가짜 바닥으로 감시 순회를 돌려 설정 읽기 횟수를 센다(TODO:KDN-TODO-948). 나머지는 순수 함수만 부른다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {limitFallbackLine} from '../src/watch-limit-fallback.mjs';
import {ocxStillLimited} from '../src/ocx-refresh.mjs';
import {formatAlertBody} from '../src/watch-alert-body.mjs';
import {settingsPath} from '../src/runner-settings.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {taskIdentity} from '../src/task-identity.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {withEffectiveOwner} from '../src/handover-state.mjs';
import {isWatchLedgerHandle} from '../src/watch-ledger-handle.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {createWatchStoreReaders} from '../src/watch-store-cache.mjs';
import {workCommand} from '../src/work-command.mjs';
import {makeCard, makeHome, makeSettings, workFields, writeSettings} from './helpers/preset-pin-rig.mjs';

// 저장된 설정처럼 실행기마다 모델 목록을 둔다: 목록에 없는 후보는 안내하지 않는다(KDN-TODO-089).
const listed = (efforts, ...models) => models.map(model => ({model, efforts}));
const EFFORTS = ['low', 'medium', 'high'];
const RUNNERS = {
  codex: {spawn: 'codex --model {model} -c model_reasoning_effort="{effort}"', models: listed(EFFORTS, 'gpt-6.1-sol', 'gpt-6-astra')},
  claude: {spawn: 'claude --model {model} --effort {effort}', models: listed(EFFORTS, 'claude-opus-5-5', 'claude-sonnet-5-5')},
  omo: {spawn: 'omo --model {model}', models: listed([], 'command-code/deepseek-v4.1-flash')},
};
const item = (runner, model, effort = 'high') => ({runner, model, effort});
const GPT = item('codex', 'gpt-6.1-sol');
const GPT2 = item('codex', 'gpt-6-astra');
const OPUS = item('claude', 'claude-opus-5-5');
const SONNET = item('claude', 'claude-sonnet-5-5');
const DEEP = item('omo', 'command-code/deepseek-v4.1-flash');
const settings = ({roles = {}, fallback = {}} = {}) => ({
  version: 1, revision: 9, activePreset: 'main', runners: RUNNERS,
  presets: {main: {roles: {worker: GPT, reviewer: OPUS, ...roles}, fallback}},
});
const cmdOf = value => RUNNERS[value.runner].spawn.replace('{model}', value.model).replace('{effort}', value.effort);
const start = (role, value, extra = {}) => ({kind: 'start', role, session: `kadan-${role}`, cmd: cmdOf(value), ...extra});
const alertOf = (role, line = "■ You've hit your usage limit. Try again at 3:00 PM.") => ({kind: '한도', role, session: `kadan-${role}`, line});
const STILL = {outcome: 'ok', usage: {fiveHour: 99, weekly: 97}};

test('claude 작업자: 폴백 1번 명령 한 줄(감독 지침 순서, 이유는 한도 줄)', () => {
  const line = limitFallbackLine({alert: alertOf('w', "You've hit your session limit · resets 3pm (Asia/Seoul)"),
    entries: [start('w', SONNET, {roleProfile: 'worker'})], settings: settings({fallback: {worker: [GPT2]}}), ocx: null});
  // 명령에 붙여 넣는 글이라 아포스트로피는 공백으로 바뀐다.
  assert.equal(line, '대체 후보 1번 있음 — 감독 지침 한도 교대 절차대로(교대 전 화면 재확인, 계정 전환 뒤면 원래 세션에 이어가기 1회 먼저 → 후임 시작 → 폴더·브랜치 확인 → 선임 stop): '
    + 'cd <선임 작업 폴더> && kadan start <새 이름> --profile worker --fallback 1 '
    + '--reason "한도: You ve hit your session limit · resets 3pm (Asia/Seoul)"');
});

test('어려운 일 작업자(시작 기록 difficulty hard): --difficulty hard와 worker-hard 목록의 번호', () => {
  const s = settings({roles: {'worker-hard': GPT}, fallback: {worker: [OPUS], 'worker-hard': [GPT2, OPUS]}});
  const line = limitFallbackLine({alert: alertOf('h'), entries: [start('h', GPT, {roleProfile: 'worker', difficulty: 'hard'})],
    settings: s, ocx: STILL});
  assert.match(line, /^대체 후보 1번 있음 — .*cd <선임 작업 폴더> && kadan start <새 이름> --profile worker --difficulty hard --fallback 1 --reason "한도: /);
  assert.match(limitFallbackLine({alert: alertOf('h'), entries: [start('h', GPT, {roleProfile: 'worker', difficulty: 'hard'})],
    settings: settings({roles: {'worker-hard': GPT}, fallback: {worker: [OPUS]}}), ocx: STILL}) ?? '(없음)', /^\(없음\)$/,
  '어려운 일 목록이 비어 있으면 작업자 목록으로 내려가지 않는다');
});

test('이미 폴백 1번으로 떠 있는 세션은 그다음 번호(2)', () => {
  const entries = [start('w', GPT2, {roleProfile: 'worker', launchSource: 'fallback', fallbackIndex: 1})];
  const line = limitFallbackLine({alert: alertOf('w'), entries, settings: settings({fallback: {worker: [GPT2, OPUS]}}), ocx: STILL});
  assert.match(line, /--fallback 2 /);
  assert.match(line, /^대체 후보 2번 있음/);
});

test('줄이 없는 경우: 목록 빔·남은 후보 없음·같은 실행기와 모델', () => {
  const entries = [start('w', GPT, {roleProfile: 'worker'})];
  assert.equal(limitFallbackLine({alert: alertOf('w'), entries, settings: settings(), ocx: STILL}), null, '목록 빔');
  const last = [start('w', OPUS, {roleProfile: 'worker', fallbackIndex: 1})];
  assert.equal(limitFallbackLine({alert: alertOf('w'), entries: last, settings: settings({fallback: {worker: [OPUS]}}), ocx: null}), null, '남은 후보 없음');
  const sameModel = [start('w', GPT, {roleProfile: 'worker'})];
  assert.equal(limitFallbackLine({alert: alertOf('w'), entries: sameModel, settings: settings({fallback: {worker: [GPT]}}), ocx: STILL}), null, '같은 모델');
});

test('codex는 ocx 새로고침이 아직 한도일 때만: 가짜 한도·실패·시간 초과·숫자 없음·대상 아님·결과 없음은 줄 없음', () => {
  const entries = [start('w', GPT, {roleProfile: 'worker', harness: 'codex', model: 'gpt-6.1-sol'})];
  const s = settings({fallback: {worker: [OPUS]}});
  const fake = {outcome: 'ok', usage: {fiveHour: 12, weekly: 3}};
  for (const [name, ocx] of [['가짜 한도', fake], ['실패', {outcome: 'failed'}], ['시간 초과', {outcome: 'timeout'}],
    ['숫자 미확인', {outcome: 'ok', usage: {}}], ['대상 아님', {outcome: 'skipped', reason: 'other-provider'}], ['결과 없음', null], ['미정의', undefined]])
    assert.equal(limitFallbackLine({alert: alertOf('w'), entries, settings: s, ocx}), null, name);
  assert.match(limitFallbackLine({alert: alertOf('w'), entries, settings: s, ocx: STILL}), /^대체 후보 1번 있음/);
  assert.match(limitFallbackLine({alert: alertOf('w'), entries, settings: s, ocx: {outcome: 'ok', usage: {fiveHour: 99}}}), /^대체 후보 1번 있음/, '한쪽 숫자만 높아도');
  assert.equal(ocxStillLimited({outcome: 'ok', usage: {fiveHour: 89, weekly: 100}}), true);
  assert.equal(ocxStillLimited({outcome: 'ok', usage: {fiveHour: 89, weekly: 10}}), false);
});

// 감독·슈퍼감독의 swap 줄은 tests/watch-supervisor-swap-line.test.mjs가 맡는다(여기 설정에는 감독 후보 목록이 없다).
test('비서·프로필 기록 없는 세션, 감독 후보 목록이 없는 감독·슈퍼감독에는 붙이지 않는다', () => {
  const s = settings({fallback: {worker: [OPUS]}});
  for (const profile of ['conductor', 'super', 'secretary', undefined])
    assert.equal(limitFallbackLine({alert: alertOf('c'), entries: [start('c', SONNET, profile ? {roleProfile: profile} : {})], settings: s, ocx: null}), null, String(profile));
  assert.equal(limitFallbackLine({alert: alertOf('c'), entries: [], settings: s, ocx: null}), null, '시작 기록 없음');
  assert.equal(limitFallbackLine({alert: alertOf('w'), entries: [start('w', SONNET, {roleProfile: 'worker'})], settings: null, ocx: null}), null, '설정 없음');
});

test('살아 있는 세션을 재사용한 start(명령 없음)는 기준이 아니다: 그 앞의 명령 있는 start를 쓴다', () => {
  const entries = [start('w', SONNET, {roleProfile: 'worker'}), {kind: 'start', role: 'w', session: 'kadan-w', reuseOf: 'abc'}];
  assert.match(limitFallbackLine({alert: alertOf('w'), entries, settings: settings({fallback: {worker: [GPT2]}}), ocx: null}), /--fallback 1 /);
});

test('검수자(reviewFor 없음, 옛 방식): 다음 후보와 계열 확인 문구', () => {
  const entries = [start('r', OPUS, {roleProfile: 'reviewer'})];
  const line = limitFallbackLine({alert: alertOf('r'), entries, settings: settings({fallback: {reviewer: [SONNET, DEEP]}}), ocx: null});
  assert.match(line, /kadan start <새 이름> --profile reviewer --fallback 1 /);
  assert.match(line, /검수 대상 작업자와 계열이 같아지지 않는지 확인 · --for와는 함께 못 씀/);
});

test('검수자(reviewFor 있음): 작업자와 다른 계열 첫 후보의 번호, 같은 계열·계열 모름은 건너뜀', () => {
  const reviewFor = {role: 'w', model: 'gpt-6.1-sol', family: 'gpt'};
  const entries = [start('r', OPUS, {roleProfile: 'reviewer', reviewFor})];
  // 후보 [gpt(같은 계열), claude(지금 세션과 같은 모델), deepseek] → 3번.
  const s = settings({fallback: {reviewer: [GPT2, OPUS, DEEP]}});
  const line = limitFallbackLine({alert: alertOf('r'), entries, settings: s, ocx: null});
  assert.match(line, /--profile reviewer --fallback 3 /);
  assert.match(line, /검수 대상 w gpt-6\.1-sol\(gpt\)와 다른 계열 deepseek 후보/);
  // 후보 [gpt, claude] 중 gpt는 같은 계열, claude는 지금 세션과 같은 모델 → 줄 없음.
  assert.equal(limitFallbackLine({alert: alertOf('r'), entries, settings: settings({fallback: {reviewer: [GPT2, OPUS]}}), ocx: null}), null);
  // 계열을 모르는 후보(이름 규칙에 없음)는 다른 계열로 보지 않는다.
  const unknown = item('omo', 'mystery/model-1');
  assert.equal(limitFallbackLine({alert: alertOf('r'), entries, settings: settings({fallback: {reviewer: [unknown]}}), ocx: null}), null);
});

test('검수자가 폴백 1번으로 떠 있으면 2번부터 본다(reviewFor 있음)', () => {
  const reviewFor = {role: 'w', model: 'gpt-6.1-sol', family: 'gpt'};
  const entries = [start('r', SONNET, {roleProfile: 'reviewer', reviewFor, fallbackIndex: 1})];
  const s = settings({fallback: {reviewer: [SONNET, GPT2, DEEP]}});
  assert.match(limitFallbackLine({alert: alertOf('r'), entries, settings: s, ocx: null}), /--fallback 3 /);
});

test('한도가 아닌 경보에는 붙이지 않고, 이유 글의 따옴표·셸 기호·이메일은 지운다', () => {
  const entries = [start('w', SONNET, {roleProfile: 'worker'})];
  const s = settings({fallback: {worker: [GPT2]}});
  assert.equal(limitFallbackLine({alert: {...alertOf('w'), kind: '끊김'}, entries, settings: s, ocx: null}), null);
  const line = limitFallbackLine({alert: alertOf('w', 'You\'ve hit your usage limit a@b.com "q" `x` $(y) \\ z'), entries, settings: s, ocx: null});
  assert.match(line, /--reason "한도: [^"`$\\@]*"$/);
  assert.ok(!line.includes('a@b.com'));
});

test('일시적 429 경보(자동 재개 대상)에는 붙이지 않고, 재개를 포기한 경보(명시 한도·3회 소진)에는 붙인다', () => {
  const entries = [start('w', SONNET, {roleProfile: 'worker'})];
  const s = settings({fallback: {worker: [GPT2]}});
  const plain = alertOf('w', '■ Exceeded retry limit, last status: 429 Too Many Requests');
  assert.equal(limitFallbackLine({alert: plain, entries, settings: s, ocx: null}), null);
  assert.equal(limitFallbackLine({alert: {...plain, id: 'disconnect:kadan-w:x'}, entries, settings: s, ocx: null}), null);
  for (const reason of ['429 제한 재개 3회 소진', '명시 한도/재시도 시각 확인 필요 — 자동 재개 제외', '재개 전달 실패 — 중복 전송하지 않음'])
    assert.match(limitFallbackLine({alert: {...alertOf('w', reason), id: 'rate-limit:kadan-w:1:2:no-success'}, entries, settings: s, ocx: null}), /^대체 후보 1번 있음/, reason);
  // 읽지 못한 Retry-After는 실제 한도인지 몰라 교대를 권하지 않는다(KDN-TODO-035).
  const unread = {...alertOf('w', '다시 시도할 시각을 읽지 못함 — 사용 한도인지는 모름. 자동 재개하지 않으니 창을 확인하세요'), id: 'rate-limit-unread:kadan-w:1:2:no-success'};
  assert.equal(limitFallbackLine({alert: unread, entries, settings: s, ocx: null}), null);
});

test('이 모듈은 읽기 함수를 받지 않고 같은 입력에 같은 답을 준다(새 원장 읽기 없음)', () => {
  assert.equal(limitFallbackLine.length, 1, '인자는 값 하나(alert·entries·settings·ocx)뿐이다');
  const args = {alert: alertOf('w'), entries: [start('w', SONNET, {roleProfile: 'worker'})], settings: settings({fallback: {worker: [GPT2]}}), ocx: null};
  assert.equal(limitFallbackLine(args), limitFallbackLine(args));
});

test('경보 본문: fallbackLine이 있으면 ocx 줄 뒤에 붙고, 한도가 아닌 경보나 값이 없으면 변하지 않는다', () => {
  const base = {kind: '한도', session: 'kadan-w', line: "You've hit your session limit"};
  assert.equal(formatAlertBody(base), "한도 kadan-w (You've hit your session limit)");
  assert.equal(formatAlertBody({...base, fallbackLine: '대체 후보 1번 있음 — X'}), "한도 kadan-w (You've hit your session limit) · 대체 후보 1번 있음 — X");
  assert.equal(formatAlertBody({...base, kind: '끊김', fallbackLine: 'X'}), "끊김 kadan-w (You've hit your session limit)");
});

test('교대 순서(감독 지침과 같음): 화면 재확인·이어가기 → 후임 start → 폴더·브랜치 확인 → 선임 stop, 선행 정리 문구 없음', () => {
  const entries = [start('w', SONNET, {roleProfile: 'worker'})];
  const s = settings({fallback: {worker: [GPT2]}});
  const reviewerEntries = [start('r', OPUS, {roleProfile: 'reviewer', reviewFor: {role: 'w', model: 'gpt-6.1-sol', family: 'gpt'}})];
  for (const [role, list, key] of [['w', entries, 'worker'], ['r', reviewerEntries, 'reviewer']]) {
    const line = limitFallbackLine({alert: alertOf(role), entries: list, settings: settings({fallback: {[key]: key === 'worker' ? [GPT2] : [GPT2, DEEP]}}), ocx: null});
    assert.ok(line, role);
    const at = text => line.indexOf(text);
    assert.ok(at('화면 재확인') >= 0 && at('원래 세션에 이어가기 1회 먼저') > at('화면 재확인'), '재확인 → 이어가기');
    assert.ok(at('후임 시작') > at('이어가기'), '이어가기 → 후임 시작');
    assert.ok(at('폴더·브랜치 확인') > at('후임 시작') && at('선임 stop') > at('폴더·브랜치 확인'), '후임 시작 → 확인 → 선임 stop');
    assert.ok(!line.includes('kadan stop'), '명령 줄에 선임 종료를 앞세우지 않는다');
    assert.ok(!/옛 세션 정리|선임 정리 뒤|정리 뒤/u.test(line), '선행 정리 문구 없음');
    assert.match(line, /cd <선임 작업 폴더> && kadan start <새 이름> /u, '선임 작업 폴더에서 start');
  }
});

test('작업자 안내도 막은 후보를 건너뛰고 그다음 후보를 본다. 남은 후보가 없으면 붙이지 않는다', () => {
  const at = (entry, value) => limitFallbackLine({alert: alertOf('w'), entries: [entry], settings: value, ocx: STILL});
  const w = start('w', GPT, {roleProfile: 'worker'}), h = start('w', GPT, {roleProfile: 'worker', difficulty: 'hard'});
  const block = (value, roles) => ({model: value.model, ...(roles ? {roles} : {}), reason: '시험 차단'});
  const s = (list, blocked) => ({...settings({roles: {'worker-hard': GPT}, fallback: {worker: list, 'worker-hard': list}}), blocked});
  // 모두 막음·작업자만 막음: 1번을 건너뛰고 2번. 작업자로 막은 모델은 어려운 일 자리에서도 막힌다.
  for (const roles of [undefined, ['worker']]) {
    assert.match(at(w, s([OPUS, GPT2], [block(OPUS, roles)])) ?? '(없음)', /^대체 후보 2번 있음 .* --profile worker --fallback 2 /);
    assert.match(at(h, s([OPUS, GPT2], [block(OPUS, roles)])) ?? '(없음)', /^대체 후보 2번 있음 .* --difficulty hard --fallback 2 /);
  }
  // 어려운 일 자리만 막았으면 보통 작업자의 안내는 그대로다.
  assert.match(at(w, s([OPUS, GPT2], [block(OPUS, ['worker-hard'])])), /--fallback 1 /);
  assert.match(at(h, s([OPUS, GPT2], [block(OPUS, ['worker-hard'])])), /--fallback 2 /);
  // 폴백 1번으로 뜬 세션: 막힌 2번을 건너뛰고 3번.
  assert.match(at(start('w', GPT2, {roleProfile: 'worker', fallbackIndex: 1}), s([GPT2, OPUS, SONNET], [block(OPUS)])), /--fallback 3 /);
  // 남은 후보가 모두 막혔거나 지금 세션과 같은 모델뿐이면 붙이지 않는다.
  for (const entry of [w, h]) {
    assert.equal(at(entry, s([OPUS], [block(OPUS)])), null);
    assert.equal(at(entry, s([OPUS, GPT2], [block(OPUS), block(GPT2)])), null);
    assert.equal(at(entry, s([OPUS, GPT], [block(OPUS)])), null);
  }
});

test('TODO-944 작업자 안내도 지금 세션과 같은 실행기·모델과 명령을 못 읽는 후보를 건너뛰고, 쓸 후보가 없을 때만 붙이지 않는다', () => {
  const broken = {runner: '없는-실행기', model: 'x', effort: 'high'};
  const at = (extra, list, blocked = []) => limitFallbackLine({alert: alertOf('w'), ocx: STILL,
    entries: [start('w', GPT, {roleProfile: 'worker', ...extra})],
    settings: {...settings({roles: {'worker-hard': GPT}, fallback: {worker: list, 'worker-hard': list}}),
      blocked: blocked.map(value => ({model: value.model, reason: '시험 차단'}))}});
  const numberOf = line => line === null ? null : Number(/--fallback (\d+) /.exec(line)[1]);
  for (const [name, extra] of [['작업자', {}], ['어려운 일 작업자', {difficulty: 'hard'}]]) {
    for (const [label, list, blocked, want] of [
      ['차단·현재·다른', [OPUS, GPT, SONNET], [OPUS], 3],
      ['현재·다른', [GPT, SONNET], [], 2],
      ['현재·차단·현재·다른', [GPT, OPUS, GPT, SONNET], [OPUS], 4],
      ['현재(강도만 다름)·다른', [{...GPT, effort: 'low'}, SONNET], [], 2],
      ['못 읽음·다른', [broken, SONNET], [], 2],
      ['다른·현재(앞 후보 그대로)', [SONNET, GPT], [], 1],
      ['현재뿐', [GPT, GPT], [], null],
      ['차단·현재', [OPUS, GPT], [OPUS], null],
      ['현재·차단', [GPT, OPUS], [OPUS], null],
      ['못 읽음뿐', [broken], [], null],
    ]) assert.equal(numberOf(at(extra, list, blocked)), want, `${name}: ${label}`);
    // 폴백 번호로 뜬 세션은 그다음 번호부터 본다. 앞 번호로 되돌아가지 않는다.
    assert.equal(numberOf(at({...extra, fallbackIndex: 1}, [SONNET, GPT, OPUS])), 3, name);
    assert.equal(numberOf(at({...extra, fallbackIndex: 1}, [SONNET, GPT])), null, name);
  }
});

// 틀에 {effort}가 있는데 강도가 빈 후보는 kadan start --fallback N이 거절한다(TODO-1006). 안내도 그 번호를 권하지 않는다.
test('강도가 빈 후보는 건너뛰고 그다음 후보를 안내한다. 남은 후보가 없으면 붙이지 않고, 강도 자리가 없는 틀은 그대로다', () => {
  const bare = value => ({runner: value.runner, model: value.model});
  const at = (entry, list) => limitFallbackLine({alert: alertOf('w'), entries: [entry], ocx: STILL,
    settings: settings({roles: {'worker-hard': GPT}, fallback: {worker: list, 'worker-hard': list, reviewer: list}})});
  const rows = [
    ['작업자', start('w', GPT, {roleProfile: 'worker'}), / --profile worker --fallback 2 /],
    ['어려운 일 작업자', start('w', GPT, {roleProfile: 'worker', difficulty: 'hard'}), / --difficulty hard --fallback 2 /],
    ['검수자', start('w', GPT, {roleProfile: 'reviewer'}), / --profile reviewer --fallback 2 /],
    ['검수자(검수 대상 있음)', start('w', GPT, {roleProfile: 'reviewer', reviewFor: {role: 'x', model: 'gpt-6.1-sol', family: 'gpt'}}),
      / --profile reviewer --fallback 2 /],
  ];
  for (const [name, entry, second] of rows) {
    for (const empty of [bare(OPUS), {...OPUS, effort: null}, {...OPUS, effort: ''}, {...OPUS, effort: ' '}])
      assert.match(at(entry, [empty, SONNET]) ?? '(없음)', second, `${name} ${JSON.stringify(empty)}`);
    assert.equal(at(entry, [bare(OPUS), bare(SONNET)]), null, `${name}: 남은 후보 없음`);
    assert.match(at(entry, [bare(DEEP), SONNET]) ?? '(없음)', /--fallback 1 /, `${name}: 강도 자리가 없는 틀`);
    assert.match(at(entry, [OPUS, SONNET]) ?? '(없음)', /--fallback 1 /, `${name}: 강도가 있는 1번`);
  }
});

// ---- 감시 순회의 설정 읽기 횟수(TODO:KDN-TODO-948) ----
const LIMIT_SCREEN = JSON.parse(fs.readFileSync(new URL('./fixtures/claude-limit-screens.json', import.meta.url), 'utf8'))['pos-plain'];
const IDLE_SCREEN = '⏺ 결과를 기다립니다.\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on';
const EPOCH = Date.parse('2026-12-02T03:00:00Z');
const stampOf = minute => new Date(EPOCH + minute * 60_000).toISOString();

// limitFrom: 역할 → 한도 화면이 뜨기 시작하는 분. settingsAt(분): 그 순회 직전에 쓸 설정 파일 글(null이면 그대로 둔다).
// launch: 역할 → {value, ...시작 기록 칸}(기본은 claude opus). screens: 역할 → 한도 화면(기본 LIMIT_SCREEN).
// heldUntil: 그 분 전까지는 감독 창에 사람이 입력 중이라 경보가 미뤄진다. restartAt: 그 분에 감시기를 껐다가 같은 원장으로 다시 띄운다.
// dropRefresh: 새로고침 기록만 원장에 남지 못한 경우. rowDelayMs: 원장 행의 시각(t)이 순회 시각보다 늦게 찍히는 만큼. 실제 원장은 새로고침(at=순회 시각)보다 경보 행이 늦다.
// seed·atRestart: 시작할 때·다시 띄우기 직전에 원장에 더할 줄. holdCode(분): 그 분의 보류 사유(사유가 바뀌면 보류 줄이 한 번 더 남는다).
async function watchLimits(t, {limitFrom, settingsAt, until = 4, launch = {}, screens = {}, heldUntil = 0, restartAt = null, rowDelayMs = 0, dropRefresh = false,
  seed = [], atRestart = [], holdCode = () => 'KADAN_HUMAN_ACTIVE'}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-limit-settings-')), file = settingsPath(home);
  const write = minute => { const text = settingsAt(minute); if (text != null) fs.writeFileSync(file, text); };
  const profiles = {'qa-worker': 'worker', 'qa-worker-2': 'worker', 'qa-boss': 'conductor', 'qa-top': 'super'};
  const starts = Object.entries(profiles).map(([role, roleProfile], i) => {
    const {value = OPUS, ...extra} = launch[role] ?? {};
    return start(role, value, {roleProfile, panePid: i + 1, harness: value.runner, model: value.model, t: stampOf(0), ...extra});
  });
  const workers = ['qa-worker', 'qa-worker-2'];
  const cards = workers.map((role, i) => ({id: `task-${i}`, key: `qa/task-${i}`, role, board: 'qa', status: 'assigned',
    workType: 'execution', activity: 'running', activityRole: role, activityAt: stampOf(0), at: stampOf(0)}));
  const entries = [...seed, ...starts, ...workers.map((role, i) => ({kind: 'send', role, session: `kadan-${role}`,
    taskId: `task-${i}`, executionKey: `qa/task-${i}`, by: 'qa-boss', t: stampOf(0)}))];
  let minute = 0;
  const reads = {}, refreshLookups = [], sent = [], heldTries = [], prints = [], records = [], readFile = fs.readFileSync;
  const holding = () => minute < heldUntil;
  // 원장에서 ocx-refresh 기록을 찾는 조회만 골라 그 분을 적는다.
  const countLookups = list => {
    for (const method of ['findLast', 'some']) {
      const original = list[method];
      list[method] = function (pred, ...rest) {
        let hit = false;
        try { const probe = {at: EPOCH * 2, t: new Date(0).toISOString()}; hit = pred({kind: 'ocx-refresh', ...probe}) && !pred({kind: 'alert', ...probe}); } catch { /* 다른 모양의 조회 */ }
        if (hit) refreshLookups.push(minute);
        return original.call(this, pred, ...rest);
      };
    }
    return list;
  };
  let controller;
  const spy = t.mock.method(fs, 'readFileSync', (target, ...rest) => {
    if (target === file) reads[minute] = (reads[minute] ?? 0) + 1;
    return readFile(target, ...rest);
  });
  write(0);
  try {
    // 프로세스 확인도 같은 파일을 읽는다. 간격을 무한으로 두면 시작 순회(0분)에 한 번만 읽으므로, 한도 화면은 1분부터 띄운다.
    const watchUntil = stop => runWatch({home, signal: (controller = new AbortController()).signal, intervalMs: 60_000, stallN: 2, stallAfterMs: 300_000, processEveryMs: Infinity,
      parents: new Map([['qa-worker', 'qa-boss'], ['qa-worker-2', 'qa-boss'], ['qa-boss', 'qa-top'], ['qa-top', '@user']]),
      routes: new Map(), superRole: 'qa-top', now: () => EPOCH + minute * 60_000,
      floor: {name: 'fake', alive: () => true, list: () => starts.map(s => ({session: s.session, pid: s.panePid})),
        read: session => (minute >= (limitFrom[session.slice('kadan-'.length)] ?? Infinity)
          ? screens[session.slice('kadan-'.length)] ?? LIMIT_SCREEN : IDLE_SCREEN)},
      readEntries: () => [...entries], projectEntries: (list, held) => countLookups(taskIdentity(held).project([...list])), readCards: () => cards, readWorks: () => [],
      alertHold: () => (holding() ? {code: holdCode(minute)} : null),
      sendAlert: (role, message) => {
        if (!/한도/u.test(message) || /해소/u.test(message)) return;
        (holding() ? heldTries : sent).push({minute, role, message});
        if (holding()) throw Object.assign(new Error('사람 입력 중'), {code: holdCode(minute), delivery: 'not-sent'});
      },
      sendNudge: () => {}, record: e => { records.push(e); if (!(dropRefresh && e.kind === 'ocx-refresh')) entries.push({...e, t: new Date(EPOCH + minute * 60_000 + rowDelayMs).toISOString()}); },
      spawn: () => ({status: 0, stdout: ''}), print: line => prints.push(line),
      sleep: async () => { if (++minute >= stop) controller.abort(); else write(minute); }});
    if (restartAt !== null) { await watchUntil(restartAt); entries.push(...atRestart); write(minute); }
    await watchUntil(until);
  } finally { spy.mock.restore(); }
  const about = (role, list = sent) => list.filter(s => s.message.includes(`한도 kadan-${role} `));
  return {reads, refreshLookups, sent, heldTries, prints, records, about};
}
const settingsText = (worker, conductor = []) => JSON.stringify(settings({roles: {conductor: OPUS}, fallback: {worker, conductor}}));

test('runWatch: 한 순회에 작업자 한도 경보가 2건이어도 설정은 한 번만 읽고 두 경보 모두 교대 줄을 붙인다', async t => {
  const r = await watchLimits(t, {limitFrom: {'qa-worker': 1, 'qa-worker-2': 1}, settingsAt: m => (m ? null : settingsText([GPT2]))});
  assert.equal(r.sent.length, 2, JSON.stringify(r.sent));
  assert.equal(new Set(r.sent.map(s => s.minute)).size, 1, '같은 순회의 경보다');
  for (const role of ['qa-worker', 'qa-worker-2']) assert.match(r.about(role)[0].message, /대체 후보 1번 있음/u);
  assert.deepEqual(r.reads, {0: 1, [r.sent[0].minute]: 1}, '경보가 난 순회에 한 번만 읽고, 그 뒤 순회에는 읽지 않는다(0분은 프로세스 확인)');
});

test('runWatch: 작업자와 감독이 같은 순회에 한도에 걸려도 설정은 한 번만 읽고 각자의 교대 줄은 그대로다', async t => {
  const r = await watchLimits(t, {limitFrom: {'qa-worker': 1, 'qa-worker-2': 1, 'qa-boss': 1},
    settingsAt: m => (m ? null : settingsText([GPT2], [GPT2]))});
  assert.match(r.about('qa-worker')[0].message, /대체 후보 1번 있음 .*kadan start /u);
  assert.match(r.about('qa-worker-2')[0].message, /대체 후보 1번 있음 .*kadan start /u);
  assert.match(r.about('qa-boss')[0].message, /대체 후보 1번 있음 .*kadan swap qa-boss /u);
  assert.deepEqual(r.reads, {0: 1, 1: 1});
});

test('runWatch: 설정을 읽지 못해도 한도 경보는 교대 줄 없이 그대로 나가고, 그 순회에 다시 읽지 않는다', async t => {
  const r = await watchLimits(t, {limitFrom: {'qa-worker': 1, 'qa-worker-2': 1, 'qa-boss': 1}, settingsAt: m => (m ? null : '{깨진 파일')});
  for (const role of ['qa-worker', 'qa-worker-2', 'qa-boss']) {
    assert.equal(r.about(role).length, 1, role);
    assert.doesNotMatch(r.about(role)[0].message, /대체 후보/u, role);
  }
  assert.deepEqual(r.reads, {0: 1, 1: 1});
});

test('runWatch: 순회 사이에 바뀐 설정은 다음 순회의 한도 경보에 반영된다(실패한 읽기도 이어 쓰지 않는다)', async t => {
  for (const first of [settingsText([]), '{깨진 파일']) {
    const r = await watchLimits(t, {limitFrom: {'qa-worker': 1, 'qa-worker-2': 2}, until: 5,
      settingsAt: m => (m === 0 ? first : m === 2 ? settingsText([GPT2]) : null)});
    const [before, after] = [r.about('qa-worker')[0], r.about('qa-worker-2')[0]];
    assert.ok(before.minute < 2 && after.minute >= 2, JSON.stringify(r.sent));
    assert.doesNotMatch(before.message, /대체 후보/u);
    assert.match(after.message, /대체 후보 1번 있음/u);
  }
});

// ---- 감독 창 입력 보호로 미뤄진 한도 경보의 재전송(TODO:KDN-TODO-1114) ----
// 첫 줄은 시각이 달라지므로 빼고 본문만 견준다.
const bodyOf = item => item.message.replace(/\d{2}:\d{2}/gu, '');
const CODEX_LIMIT = "• 작업 중이던 출력\n\n■ You've hit your usage limit. Try again at 3:00 PM.\n\n› Ask Codex to do anything\n\n  GPT-6.1-Sol high · ~/repo";
const alertRows = (r, role) => r.records.filter(e => e.kind === 'alert' && e.alertKind === '한도' && e.role === role && !e.resolved);

// 외부 명령 자리에 가짜 ocx를 넣고, 실제로 불린 횟수를 센다.
async function withOcx(t, output, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-limit-ocx-')), log = path.join(dir, 'calls.log'), bin = path.join(dir, 'ocx');
  fs.writeFileSync(bin, `#!/bin/sh\necho call >> '${log}'\n${output}\n`, {mode: 0o755});
  const before = process.env.KADAN_OCX_BIN;
  process.env.KADAN_OCX_BIN = bin;
  try {
    const r = await run();
    return {...r, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0};
  } finally { if (before === undefined) delete process.env.KADAN_OCX_BIN; else process.env.KADAN_OCX_BIN = before; }
}
const refreshes = r => [r.calls, r.records.filter(e => e.kind === 'ocx-refresh').length, r.prints.filter(l => /ocx 사용량 새로고침/u.test(l)).length];

test('runWatch: 두 순회 미뤄진 작업자·검수자 한도 경보를 다시 보낼 때도 교대 줄이 그대로 있다', async t => {
  const text = JSON.stringify(settings({fallback: {worker: [GPT2], reviewer: [SONNET]}}));
  const r = await watchLimits(t, {limitFrom: {'qa-worker': 1, 'qa-worker-2': 1}, heldUntil: 3, until: 6, settingsAt: m => (m ? null : text),
    launch: {'qa-worker-2': {roleProfile: 'reviewer'}}});
  for (const [role, line] of [['qa-worker', /대체 후보 1번 있음 .*--profile worker --fallback 1 /u], ['qa-worker-2', /대체 후보 1번 있음 .*--profile reviewer --fallback 1 /u]]) {
    const [first] = r.about(role, r.heldTries), delivered = r.about(role);
    assert.match(first.message, line, `${role}: 미뤄진 첫 시도`);
    assert.deepEqual(delivered.map(s => s.minute), [3], `${role}: 풀린 순회에 한 번`);
    assert.equal(bodyOf(delivered[0]), bodyOf(first), role);
    // 원장 행은 같은 경보 id로 이어지고 새 칸이 없다.
    assert.equal(new Set(alertRows(r, role).map(e => e.id)).size, 1);
    for (const row of alertRows(r, role)) assert.ok(!('ocx' in row) && !('fallbackLine' in row));
  }
  assert.ok(Object.values(r.reads).every(n => n === 1), `순회당 설정 읽기는 한 번까지: ${JSON.stringify(r.reads)}`);
  assert.equal(r.reads[4], undefined, '전달된 뒤에는 읽지 않는다');
});

test('runWatch: 미뤄진 codex 한도 경보는 처음 받은 ocx 결과와 교대 줄을 이어 쓰고 새로고침은 한 번뿐이다', async t => {
  const r = await withOcx(t, 'echo "weekly: 98%"', () => watchLimits(t, {limitFrom: {'qa-worker': 1}, heldUntil: 35, until: 38,
    settingsAt: m => (m ? null : settingsText([OPUS])), launch: {'qa-worker': {value: GPT}}, screens: {'qa-worker': CODEX_LIMIT}}));
  const [first] = r.about('qa-worker', r.heldTries), delivered = r.about('qa-worker');
  assert.match(first.message, /새로 받아도 한도\(주간 98%\).*대체 후보 1번 있음/u);
  assert.deepEqual(delivered.map(s => s.minute), [35]);
  assert.equal(bodyOf(delivered[0]), bodyOf(first));
  assert.deepEqual(refreshes(r), [1, 1, 1], '30분 상한이 지나도 같은 경보에는 다시 부르지 않는다');
});

test('runWatch: 가짜 한도로 읽힌 codex 경보는 미뤄졌다 다시 보내도 ocx 줄만 있고 교대 줄은 없다', async t => {
  const r = await withOcx(t, 'echo "weekly: 3%"', () => watchLimits(t, {limitFrom: {'qa-worker': 1}, heldUntil: 3, until: 5,
    settingsAt: m => (m ? null : settingsText([OPUS])), launch: {'qa-worker': {value: GPT}}, screens: {'qa-worker': CODEX_LIMIT}}));
  const [delivered] = r.about('qa-worker');
  assert.match(delivered.message, /주간 3% — 가짜 한도였을 가능성/u);
  assert.doesNotMatch(delivered.message, /대체 후보/u);
  assert.deepEqual(refreshes(r), [1, 1, 1]);
});

// ---- 보류 중에 감시기가 다시 뜬 한도 경보(TODO:KDN-TODO-1118) ----
// 원장 경보 행에는 ocx 결과가 없다. 이미 적힌 ocx-refresh 기록으로 되살리고 외부 명령은 다시 부르지 않는다.
const codexHeld = extra => ({limitFrom: {'qa-worker': 1}, rowDelayMs: 4000, settingsAt: m => (m ? null : settingsText([OPUS])),
  launch: {'qa-worker': {value: GPT}}, screens: {'qa-worker': CODEX_LIMIT, 'qa-worker-2': CODEX_LIMIT}, ...extra});

test('runWatch: 미뤄진 채 감시기가 다시 떠도 codex 한도 경보에 ocx 결과와 교대 줄이 있고 외부 호출은 늘지 않는다', async t => {
  // 원장 행 시각이 새로고침과 같을 때와 늦을 때, 다시 뜬 것이 새로고침 30분 안일 때와 지난 뒤일 때.
  for (const [rowDelayMs, restartAt, heldUntil, ago] of [[0, 3, 5, 2], [4000, 3, 5, 2], [0, 40, 42, 39], [4000, 40, 42, 39]]) {
    const name = JSON.stringify({rowDelayMs, restartAt});
    const r = await withOcx(t, 'echo "weekly: 98%"', () => watchLimits(t, codexHeld({rowDelayMs, restartAt, heldUntil, until: heldUntil + 3})));
    const delivered = r.about('qa-worker');
    assert.deepEqual(delivered.map(s => s.minute), [heldUntil], name);
    assert.match(delivered[0].message, new RegExp(`ocx 사용량은 ${ago}분 전 새로 받음: 주간 98% — 아직 높음.*대체 후보 1번 있음`, 'u'), name);
    assert.deepEqual(refreshes(r).slice(0, 2), [1, 1], `${name}: 외부 호출과 기록은 처음 한 번뿐`);
    for (const row of alertRows(r, 'qa-worker')) assert.ok(!('ocx' in row) && !('fallbackLine' in row), name);
    assert.deepEqual(r.refreshLookups, [1, restartAt], `${name}: 새로고침 기록은 처음 알릴 때와 다시 뜬 순회에 한 번씩만 찾는다`);
  }
});

test('runWatch: 다시 뜬 뒤 되살리는 결과는 그 경보가 받은 기록이다: 다른 역할이 받은 결과도 쓰고, 낮으면 교대 줄이 없다', async t => {
  // qa-worker-2는 10분에 한도에 걸려 qa-worker가 1분에 받은 결과를 나눠 쓴다(외부 호출 1번).
  const shared = await withOcx(t, 'echo "weekly: 98%"', () => watchLimits(t, codexHeld({limitFrom: {'qa-worker': 1, 'qa-worker-2': 10},
    launch: {'qa-worker': {value: GPT}, 'qa-worker-2': {value: GPT}}, restartAt: 12, heldUntil: 14, until: 17})));
  for (const role of ['qa-worker', 'qa-worker-2'])
    assert.match(shared.about(role)[0].message, /11분 전 새로 받음: 주간 98%.*대체 후보 1번 있음/u, role);
  assert.deepEqual(refreshes(shared).slice(0, 2), [1, 1]);
  const low = await withOcx(t, 'echo "weekly: 3%"', () => watchLimits(t, codexHeld({restartAt: 3, heldUntil: 5, until: 8})));
  assert.match(low.about('qa-worker')[0].message, /주간 3% — 가짜 한도였을 가능성/u);
  assert.doesNotMatch(low.about('qa-worker')[0].message, /대체 후보/u);
});

test('runWatch: 다시 뜬 뒤에도 codex가 아닌 작업자와 openai가 아닌 codex에는 남의 ocx 결과가 붙지 않는다', async t => {
  const other = {runner: 'codex', model: 'kimi/k3', effort: 'high'};
  const r = await withOcx(t, 'echo "weekly: 98%"', () => watchLimits(t, codexHeld({limitFrom: {'qa-worker': 1, 'qa-worker-2': 1, 'qa-boss': Infinity},
    launch: {'qa-worker': {value: GPT}, 'qa-worker-2': {value: other}}, restartAt: 3, heldUntil: 5, until: 8})));
  assert.match(r.about('qa-worker-2')[0].message, /ocx 새로고침 대상 아님\(openai 아님\)/u);
  assert.doesNotMatch(r.about('qa-worker-2')[0].message, /주간|대체 후보/u);
  const claude = await withOcx(t, 'echo "weekly: 98%"', () => watchLimits(t, codexHeld({limitFrom: {'qa-worker': 1, 'qa-worker-2': 1},
    launch: {'qa-worker': {value: GPT}, 'qa-worker-2': {value: SONNET}}, screens: {'qa-worker': CODEX_LIMIT}, restartAt: 3, heldUntil: 5, until: 8})));
  assert.doesNotMatch(claude.about('qa-worker-2')[0].message, /ocx/u);
  assert.match(claude.about('qa-worker-2')[0].message, /대체 후보 1번 있음/u);
});

test('runWatch: 되살릴 ocx-refresh 기록이 없으면 외부 명령을 부르지 않고 줄 없이 나간다', async t => {
  const r = await withOcx(t, 'echo "weekly: 98%"', () => watchLimits(t, codexHeld({restartAt: 3, heldUntil: 5, until: 8, dropRefresh: true})));
  assert.equal(r.about('qa-worker').length, 1);
  assert.doesNotMatch(r.about('qa-worker')[0].message, /ocx|대체 후보/u);
  assert.equal(r.calls, 1);
});

// 되살릴 기록의 경계(PR 묶음 44 1차 검수 지적). 경보가 처음 뜬 순회는 1분이고 그 경보 행은 rowDelayMs만큼 늦게 찍힌다.
const refreshRow = (minutes, weekly, name = 'qa-other') => ({kind: 'ocx-refresh', by: 'watch', provider: 'openai', outcome: 'ok', exitCode: 0,
  usage: {weekly}, at: EPOCH + minutes * 60_000, t: stampOf(minutes), trigger: {role: name, session: `kadan-${name}`}});
const restoredCase = async (t, weekly, extra) => {
  const r = await withOcx(t, `echo "weekly: ${weekly}%"`, () => watchLimits(t, codexHeld({restartAt: 3, heldUntil: 5, until: 8, ...extra})));
  const [delivered, ...rest] = r.about('qa-worker');
  assert.deepEqual(rest, []);
  return {calls: r.calls, held: r.records.filter(e => e.kind === 'alert' && e.held).length,
    usage: delivered.message.match(/주간 \d+%/u)?.[0] ?? null, swap: delivered.message.includes('대체 후보 1번')};
};

test('runWatch: 다시 뜬 뒤 그 경보가 뜨기 훨씬 전의 기록은 같은 이름의 세션이 부른 것이어도 쓰지 않는다', async t => {
  assert.deepEqual(await restoredCase(t, 3, {seed: [refreshRow(-60, 98, 'qa-worker')], dropRefresh: true}),
    {calls: 1, held: 1, usage: null, swap: false});
});

test('runWatch: 다시 뜬 뒤 세션이 시작할 때 이미 30분이 지난 기록은 누가 부른 것이든 쓰지 않는다', async t => {
  // 세션 시작은 0분, 경보는 1분이다. 경보 행에서 33분 안이어도 시작 때 이미 나눠 쓸 수 없던 결과다. 이번 3%의 기록은 원장에 남지 못했다.
  for (const [minutes, name] of [[-31, 'qa-other'], [-31, 'qa-worker'], [-30, 'qa-other']])
    assert.deepEqual(await restoredCase(t, 3, {seed: [refreshRow(minutes, 98, name)], dropRefresh: true}),
      {calls: 1, held: 1, usage: null, swap: false}, `${minutes}분 ${name}`);
});

test('runWatch: 보류 중에 세션이 새로 떠도 경보가 뜬 때의 세션 시작으로 따져 처음 결과를 쓴다', async t => {
  // 1분에 받은 3%는 35분에 새로 뜬 세션에서 보면 34분 전이지만, 경보는 0분에 시작한 세션에서 떴다.
  // 다시 띄우기(kadan restart)라 맡은 일이 이어진다. 이 표시가 없으면 새 세대라 0분 발령이 앞 세대 몫이 되고 경보 대상에서 빠진다.
  const again = start('qa-worker', GPT, {roleProfile: 'worker', panePid: 1, harness: GPT.runner, model: GPT.model, t: stampOf(35), restartOf: 'x'});
  assert.deepEqual(await restoredCase(t, 3, {restartAt: 40, heldUntil: 42, until: 45, atRestart: [again]}),
    {calls: 1, held: 1, usage: '주간 3%', swap: false});
});

test('runWatch: 다시 뜬 뒤 30분을 거의 채워 나눠 쓴 결과도 경보 행이 늦게 찍혔다고 버리지 않는다', async t => {
  // 1분 순회 기준 29분 59초 전 결과. 4초와 기록된 최장 순회 130초만큼 늦은 경보 행.
  for (const rowDelayMs of [4000, 130_000])
    assert.deepEqual(await restoredCase(t, 3, {seed: [refreshRow(1 - 30 + 1 / 60, 98)], rowDelayMs}),
      {calls: 0, held: 1, usage: '주간 98%', swap: true}, String(rowDelayMs));
});

test('runWatch: 다시 뜬 뒤 경보가 뜬 다음에 다른 역할이 받은 결과로 바뀌지 않는다', async t => {
  assert.deepEqual(await restoredCase(t, 3, {restartAt: 33, heldUntil: 35, until: 38, atRestart: [refreshRow(32, 98)]}),
    {calls: 1, held: 1, usage: '주간 3%', swap: false});
});

test('runWatch: 보류 사유가 바뀌어 보류 줄이 더 남아도 처음 뜬 때의 결과를 쓰고, 앞서 닫힌 같은 경보의 때는 보지 않는다', async t => {
  const holdCode = minute => (minute < 34 ? 'KADAN_HUMAN_ACTIVE' : 'KADAN_HUMAN_ACTIVITY_UNKNOWN');
  // 34분에 사유가 바뀌어 보류 줄이 하나 더 남고 40분에 다시 뜬다. 처음 결과는 그 줄에서 30분 넘게 앞이고, 32분에 다른 역할이 받은 결과는 그 줄보다 앞이다.
  const later = {restartAt: 40, heldUntil: 42, until: 45, holdCode, atRestart: [refreshRow(32, 98)]};
  const first = await restoredCase(t, 3, later);
  assert.deepEqual(first, {calls: 1, held: 2, usage: '주간 3%', swap: false});
  // 같은 id의 경보가 2시간 전에 떴다 닫혔다: 그때의 98%가 아니라 이번에 뜬 때의 3%다.
  const {records} = await withOcx(t, 'echo "weekly: 3%"', () => watchLimits(t, codexHeld({restartAt: 3, heldUntil: 5, until: 8})));
  const row = records.find(e => e.kind === 'alert' && e.held);
  const closed = [refreshRow(-120, 98), {...row, t: stampOf(-119)}, {...row, held: undefined, resolved: true, t: stampOf(-118)}];
  assert.deepEqual(await restoredCase(t, 3, {seed: closed}), {calls: 1, held: 1, usage: '주간 3%', swap: false});
});

// ── KDN-TODO-497: 시작 기록에 지정 프리셋이 없으면 감시가 이미 읽은 업무·카드로 맡은 업무의 고정 프리셋을 본다.
test('KDN-TODO-497 대체 후보 안내: 맡은 업무의 고정 프리셋, 서로 다르면 안내 없음, 못 읽은 주기·맡은 업무 없음은 기본', () => {
  const s = settings({fallback: {worker: [OPUS]}});
  s.presets.pinned = {roles: {worker: GPT, reviewer: OPUS}, fallback: {worker: [DEEP, SONNET]}};
  const item = (id, preset, role = 'w') => ({work: {key: `r/${id}`, status: 'open', owner: 'boss', ...(preset ? {preset} : {}), executions: [{key: `r/c-${id}`}]},
    card: {key: `r/c-${id}`, id: `c-${id}`, role, status: 'assigned'}});
  const line = (items, extra = {}) => limitFallbackLine({alert: alertOf('w'), entries: [start('w', GPT, {roleProfile: 'worker', ...extra})], settings: s, ocx: STILL,
    ...(items ? {works: items.map(i => i.work), cards: items.map(i => i.card)} : {works: [], cards: null})});
  const pinned = line([item('one', 'pinned')]);
  assert.match(pinned, /--profile worker --preset pinned --fallback 1 /);
  assert.equal(line([item('one', 'pinned'), item('two', 'main')]), null, '서로 다르면 안내하지 않는다');
  const base = line(null);
  assert.match(base, /--profile worker --fallback 1 /); assert.doesNotMatch(base, /--preset/);
  assert.equal(line([]), base); assert.equal(line([item('x', 'pinned', 'other')]), base);
  assert.equal(limitFallbackLine({alert: alertOf('w'), entries: [start('w', GPT, {roleProfile: 'worker'})], settings: s, ocx: STILL}), base, '업무·카드를 넘기지 않는 호출');
  assert.equal(line([item('one', 'main')], {presetSource: 'preset', settingsPreset: 'pinned'}), pinned, '시작 기록의 지정 프리셋이 먼저다');
});
test('KDN-TODO-497 감시기는 이미 읽은 업무·카드를 두 호출에 넘긴다(새로 읽지 않는다)', () => {
  const source = fs.readFileSync(new URL('../src/watch-runner.mjs', import.meta.url), 'utf8');
  const calls = source.split('\n').filter(line => line.includes('limitFallbackLine({'));
  assert.equal(calls.length, 2);
  for (const call of calls) assert.match(call, /,works,cards\}\)/);
});
test('KDN-TODO-497 실제 저장소·감시 판독기의 값으로도 맡은 업무의 프리셋을 안내하고, 확정 인계 뒤에는 후임의 것이다', () => {
  const {home, repo} = makeHome({withSettings: false});
  const s = makeSettings(), codex = s.presets.B.roles.worker;
  s.presets.C.fallback = {worker: [{runner: 'claude', model: 'claude-fable-5-2', effort: 'high'}]};
  writeSettings(home, s);
  workCommand(['create', 'pin/w'], {...workFields(repo), preset: 'C'}, {home, by: 'boss'});
  makeCard(home, repo, 'c1', 'w', 'implementation', 'pin/w');
  const seed = role => appendLedger({kind: 'start', role, session: `kadan-${role}`, floor: 'fake', panePid: '100', roleProfile: 'worker',
    cmd: `codex -p lite --model ${codex.model} -c model_reasoning_effort=high`}, home);
  seed('w'); seed('w2');
  const line = role => {
    const stores = createWatchStoreReaders(home), entries = createWatchMailReader(home).readEntries();
    assert.equal(isWatchLedgerHandle(entries), true, '감시기가 넘기는 것과 같은 손잡이');
    return limitFallbackLine({alert: alertOf(role), entries, settings: s, ocx: STILL, cards: stores.cards.read(),
      works: stores.works.read().map(w => withEffectiveOwner(w, entries))}) ?? '';
  };
  assert.match(line('w'), /--preset C --fallback 1 /); assert.doesNotMatch(line('w2'), /--preset/);
  appendLedger({kind: 'handover', phase: 'transferred', from: 'w', to: 'w2', taskIds: ['pin/c1'], by: 'boss'}, home);
  assert.match(line('w2'), /--preset C --fallback 1 /); assert.doesNotMatch(line('w'), /--preset/);
});

// ── KDN-TODO-089·094 ──
const codexList = (...slugs) => ({models: slugs.map(slug => ({slug, supported_reasoning_levels: [{effort: 'high'}]}))});
const catalogRunners = {...RUNNERS, codex: {spawn: RUNNERS.codex.spawn, catalog: 'codex-models-cache'}};
test('KDN-TODO-089 작업자·어려운 일·검수자: 실행기 모델 목록에 없는 후보는 건너뛰고 다음 번호, 남은 후보가 없으면 붙이지 않는다', () => {
  const gone = item('claude', 'claude-gone-1');
  const at = (extra, list, more = {}) => limitFallbackLine({alert: alertOf('w'), ocx: STILL, entries: [start('w', GPT, extra)],
    settings: {...settings({roles: {'worker-hard': GPT}, fallback: {worker: list, 'worker-hard': list, reviewer: list}}), ...more.settings},
    ...(more.args ?? {})}) ?? '(없음)';
  const family = {role: 'x', model: 'gpt-6.1-sol', family: 'gpt'};
  for (const [name, extra] of [['작업자', {roleProfile: 'worker'}], ['어려운 일', {roleProfile: 'worker', difficulty: 'hard'}],
    ['검수자', {roleProfile: 'reviewer'}], ['검수 대상 있는 검수자', {roleProfile: 'reviewer', reviewFor: family}]]) {
    assert.match(at(extra, [gone, SONNET]), /^대체 후보 2번 있음 .*--fallback 2 /, name);
    assert.equal(at(extra, [gone]), '(없음)', name);
    assert.match(at(extra, [OPUS, gone]), /--fallback 1 /, `${name}: 목록에 있는 1번은 그대로`);
  }
  // codex는 감시기가 넘긴 모델 목록으로 본다. 목록을 못 읽었거나 모양이 틀리면 kadan start --for·--as처럼 codex 후보를 쓰지 않는다.
  const codex = codexModels => at({roleProfile: 'worker'}, [GPT2, OPUS], {settings: {runners: catalogRunners}, args: {codexModels}});
  assert.match(codex(codexList('gpt-6-astra')), /--fallback 1 /);
  assert.match(codex(codexList('gpt-6.1-sol')), /--fallback 2 /, '목록에 없음');
  for (const broken of [null, undefined, {}, 'x']) assert.match(codex(broken), /--fallback 2 /, `못 읽음 ${JSON.stringify(broken)}`);
});

// 다섯 자리 중 작업자·어려운 일·검수자. 감독·슈퍼감독은 watch-supervisor-swap-line.test.mjs에 같은 시험이 있다.
for (const [title, spawns] of [
  // 앞의 틀은 목록 밖 모델(old-…)이 되고, 뒤의 틀은 목록에 있지만 설정과 다른 모델이 된다.
  ['조립한 명령의 모델이 설정과 다른 후보는', ['claude --model old-{model} --effort {effort}', 'claude --model claude-sonnet-5-5 --effort {effort}']],
  ['틀이 글이 아닌(손편집) 후보는 예외 없이', [42]],
]) test(`${title} 건너뛰고 정상 2번을 안내한다(작업자·어려운 일·검수자)`, () => {
  const at = (extra, spawn, list) => limitFallbackLine({alert: alertOf('w'), ocx: STILL, entries: [start('w', GPT, extra)],
    settings: {...settings({roles: {'worker-hard': GPT}, fallback: {worker: list, 'worker-hard': list, reviewer: list}}),
      runners: {...RUNNERS, claude: {...RUNNERS.claude, spawn}}}});
  for (const [name, extra] of [['작업자', {roleProfile: 'worker'}], ['어려운 일', {roleProfile: 'worker', difficulty: 'hard'}],
    ['검수자', {roleProfile: 'reviewer'}]]) {
    for (const spawn of spawns) {
      assert.match(at(extra, spawn, [OPUS, DEEP]) ?? '(없음)', /^대체 후보 2번 있음 .*--fallback 2 /, `${name} ${spawn}`);
      assert.equal(at(extra, spawn, [OPUS]), null, `${name} ${spawn}: 남은 후보 없음`);
    }
    assert.match(at(extra, RUNNERS.claude.spawn, [OPUS, DEEP]), /--fallback 1 /, `${name}: 정상 틀은 1번 그대로`);
  }
});

test('KDN-TODO-089 runWatch: codex 모델 목록은 한도 경보가 난 순회에 한 번만 읽고, 경보가 없으면 읽지 않는다', async t => {
  const cache = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-limit-models-')), 'models_cache.json');
  const before = process.env.KADAN_CODEX_MODELS_CACHE, readFile = fs.readFileSync;
  process.env.KADAN_CODEX_MODELS_CACHE = cache;
  const text = runners => JSON.stringify({...settings({roles: {conductor: OPUS}, fallback: {worker: [GPT2, SONNET], conductor: [GPT2, SONNET]}}), runners});
  let count = 0;
  const spy = t.mock.method(fs, 'readFileSync', (target, ...rest) => { if (target === cache) count += 1; return readFile(target, ...rest); });
  const go = async (list, limitFrom, runners = catalogRunners) => {
    count = 0;
    if (list) fs.writeFileSync(cache, JSON.stringify(list)); else fs.writeFileSync(cache, '{깨짐');
    const r = await watchLimits(t, {limitFrom, settingsAt: m => (m ? null : text(runners))});
    return {numbers: r.sent.map(s => s.message.match(/대체 후보 (\d)번/u)?.[1]), count};
  };
  const all = {'qa-worker': 1, 'qa-worker-2': 1, 'qa-boss': 1};
  try {
    assert.deepEqual(await go(codexList('gpt-6-astra'), all), {numbers: ['1', '1', '1'], count: 1}, '경보 3건에 한 번');
    assert.deepEqual(await go(codexList('gpt-6.1-sol'), all), {numbers: ['2', '2', '2'], count: 1}, '목록에 없음');
    assert.deepEqual(await go(null, all), {numbers: ['2', '2', '2'], count: 1}, '못 읽어도 다시 읽지 않는다');
    assert.deepEqual(await go(codexList('gpt-6-astra'), {}), {numbers: [], count: 0}, '경보 없음');
    assert.deepEqual(await go(codexList('gpt-6-astra'), all, RUNNERS), {numbers: ['1', '1', '1'], count: 0}, '목록 파일을 쓰는 실행기가 없음');
  } finally {
    spy.mock.restore();
    if (before === undefined) delete process.env.KADAN_CODEX_MODELS_CACHE; else process.env.KADAN_CODEX_MODELS_CACHE = before;
  }
});

test('KDN-TODO-094 작업자·검수자 고정 프리셋 이름: 안전하면 명령에 넣고, 아니면 명령 없이 이름만, 토큰·개인 경로 꼴은 가린다', () => {
  const at = (preset, extra = {}) => limitFallbackLine({alert: alertOf('w'), ocx: STILL,
    entries: [start('w', GPT, {roleProfile: 'worker', presetSource: 'preset', settingsPreset: preset, ...extra})],
    settings: {...settings(), presets: {main: {roles: {}, fallback: {}}, [preset]: {roles: {}, fallback: {worker: [GPT, OPUS], reviewer: [GPT, OPUS]}}}}});
  for (const name of ['pinned', 'project/B', '실험-2.1', 'a_b'])
    assert.ok(at(name).includes(` --profile worker --preset ${name} --fallback 2 `), at(name));
  // 대괄호는 zsh가 파일 이름 꼴로 풀어 버리므로 인용한다.
  assert.ok(at('a[1]').includes(" --preset 'a[1]' --fallback 2 "), at('a[1]'));
  for (const [name, shown] of [['a b', 'a b'], ['x;touch y', 'x;touch y'], ['$(id)`w`', '(id) w'], ['--hidden', '--hidden']]) {
    for (const roleProfile of ['worker', 'reviewer']) {
      const line = at(name, {roleProfile});
      assert.ok(!line.includes('kadan start') && !line.includes('--preset'), line);
      assert.match(line, /^대체 후보 2번 있음 /, name);
      assert.ok(line.includes(`고정 프리셋 ${shown}`), line);
      assert.doesNotMatch(line, /[`$]/, name);
    }
  }
  for (const name of ['sk-' + 'a1b2c3d4e5f6g7h8i9j0k1l2', ['', 'Users', 'someone', 'B'].join('/')]) {
    const line = at(name);
    assert.ok(line.startsWith('대체 후보 2번 있음 ') && !line.includes(name) && !line.includes('someone') && !line.includes('kadan start'), line);
  }
});
