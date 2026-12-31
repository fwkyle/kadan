import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {seniorCommand} from '../src/senior.mjs';
import {OPEN_TABS_DIR, rememberOpenTab} from '../src/senior-tab.mjs';
import {openSeats, readRecord, seniorSessionStates, seniorSocket, seniorTmux} from '../src/senior-session.mjs';
import {initSettings, setRole} from '../src/runner-settings.mjs';
import {CardStore} from '../src/card-store.mjs';

// 시니어 정리의 남은 틈(KDN-TODO-473·474·475). 진짜 tmux·로티·모델은 쓰지 않는다:
// 가짜 tmux 실행 파일이 표 파일의 세션만 답하고(호출을 적는다), 로티는 함수로 넣는다.
const codexModels = [{slug: 'gpt-6-sol', supported_reasoning_levels: [{effort: 'high'}]}];
const readCodexModels = () => ({models: codexModels});
let seq = 0;

const FAKE_TMUX = (table, log) => `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
shift 5
verb=$1
for last; do :; done
target=$(printf '%s\\n' "$*" | sed -n 's/.*-t =\\([^: ]*\\).*/\\1/p')
tab=$(printf '\\t')
case "$verb" in
  list-sessions)
    [ -s '${table}' ] || { echo 'no server running on /fake' >&2; exit 1; }
    awk -F "$tab" '{print $1 "\\t" $2 "\\t" $4}' '${table}';;
  display-message)
    row=$(awk -F "$tab" -v n="$target" '$1 == n' '${table}')
    [ -n "$row" ] || { echo "can't find session: $target" >&2; exit 1; }
    printf '%s\\n' "$row";;
  kill-session)
    awk -F "$tab" -v n="$target" '$1 != n' '${table}' > '${table}.next' && mv '${table}.next' '${table}';;
  *) echo "가짜 tmux가 모르는 명령: $verb" >&2; exit 1;;
esac
`;

// 도구(가짜 tmux·표·기록)는 홈 밖에 둔다: 홈을 통째로 견줘 '아무것도 바꾸지 않았다'를 볼 수 있게.
function setup() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ksg-')));
  const tools = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ksg-tools-')));
  const table = path.join(tools, 'sessions.tsv'), log = path.join(tools, 'tmux.log');
  fs.writeFileSync(table, ''); fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(tools, 'tmux'), FAKE_TMUX(table, log), {mode: 0o755});
  const env = {PATH: `${tools}${path.delimiter}${process.env.PATH}`, KADAN_SOCKET: `ksg${process.pid}x${++seq}`,
    KADAN_ROTTIE_BIN: '/fake/rottie', KADAN_ALLOW_FAKE_ROTTIE: '1', KADAN_WINDOW: 'none'};
  const socket = seniorSocket(env, home);
  const dirOf = ask => path.join(home, 'advice', ask, '1-codex-m');
  // 끝난 호출의 폴더. 세션 기록은 기본으로 있고, live면 가짜 tmux에 그 세션이 살아 있다.
  const call = (ask, {tabId = `t-${ask}`, live = false, dir = dirOf(ask), record = {}, keptAt = '2026-11-19T00:00:00.000Z'} = {}) => {
    fs.mkdirSync(dir, {recursive: true});
    const session = `senior-${ask}`;
    fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({session, dir, runner: 'codex', home, socket, askId: ask,
      panePid: '4242', ownerPid: process.pid, expiresAt: Date.now() + 600_000, model: 'm', createdAt: keptAt, endedAt: keptAt, keptAt,
      endReason: 'ok', ...record}));
    fs.writeFileSync(path.join(dir, 'tab.json'), JSON.stringify({state: 'opened', rottieTerminalId: tabId}));
    if (live) fs.appendFileSync(table, `${session}\t4242\t${ask}\t${dir}\n`);
    return dir;
  };
  const closes = [];
  const rottie = ({fail = false} = {}) => argv => {
    if (argv[1] === 'close') {
      closes.push(argv[argv.indexOf('--terminal') + 1]);
      if (fail) throw Object.assign(new Error('닫기 실패(주입)'), {code: 'ROTTIE_INTERNAL', effect: 'unknown'});
    }
    if (argv[1] === 'show') throw Object.assign(new Error('없다'), {code: 'ROTTIE_TERMINAL_NOT_FOUND', effect: 'none'});
    return {ok: true, result: {}};
  };
  const cleanup = ({dryRun = false, fail = false, noBin = false} = {}) => {
    const {KADAN_ROTTIE_BIN: bin, ...rest} = env;
    return seniorCommand(['cleanup'], dryRun ? {'dry-run': true} : {},
      {home, by: 'qa-감독', env: noBin ? rest : env, rottie: rottie({fail})});
  };
  const folder = path.join(home, OPEN_TABS_DIR);
  return {home, env, socket, table, dirOf, call, closes, rottie, cleanup, folder,
    marker: ask => path.join(folder, `${ask}--1-codex-m.json`),
    markers: () => fs.readdirSync(folder).sort(),
    sessions: () => fs.readFileSync(table, 'utf8').split('\n').filter(Boolean).map(line => line.split('\t')[0]),
    tmuxCount: verb => fs.readFileSync(log, 'utf8').split('\n').filter(line => line.includes(` ${verb}`)).length,
    run: seniorTmux({socket, home, env})};
}
const pad = n => String(n).padStart(3, '0');
// 표지의 나이를 초 단위로 벌려 적는다(0번이 가장 오래됐다). 링크는 링크 자신의 시각을 적는다.
const age = (file, n) => { const at = new Date(Date.UTC(2026, 10, 19, 0, 0, n)); fs.lutimesSync(file, at, at); };
// 홈 전체의 이름·종류·내용·수정 시각.
function snapshot(root) {
  const rows = [];
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name), stat = fs.lstatSync(file);
      rows.push([path.relative(root, file), stat.mtimeMs, stat.isFile() ? fs.readFileSync(file, 'utf8') : 'not-file']);
      if (stat.isDirectory()) walk(file);
    }
  };
  walk(root);
  return rows;
}

// ---- KDN-TODO-473: 닫기 실패 안내가 다음 정리의 실제 동작과 같다 ----
const RETRY = /다음 (?:kadan senior )?cleanup이 다시 닫는다/u;
const MANUAL = /다음 cleanup은 이 탭을 다시 닫지 않는다/u;
const MARKERS = {
  '다른 탭 id의 표지': {why: '표지의 탭 id가 탭 기록과 다름', make: (s, dir) => rememberOpenTab(s.home, dir, 't-old')},
  '깨진 표지': {why: '표지를 읽지 못함', make: s => { fs.mkdirSync(s.folder); fs.writeFileSync(s.marker('one'), '{깨짐'); }},
  '링크로 된 표지': {why: '표지가 정규 파일이 아님', make: s => {
    fs.mkdirSync(s.folder); fs.writeFileSync(path.join(s.home, 'decoy.json'), '{}'); fs.symlinkSync(path.join(s.home, 'decoy.json'), s.marker('one'));
  }},
  '링크로 된 표지 폴더': {why: '표지 폴더가 폴더가 아님', make: s => { fs.mkdirSync(path.join(s.home, 'away')); fs.symlinkSync(path.join(s.home, 'away'), s.folder); }},
  '쓸 수 없는 표지 폴더': {why: '표지를 쓰지 못함', root: false, make: s => fs.mkdirSync(s.folder, {mode: 0o500})},
  '표지 없음(정상)': {why: null, make: () => {}},
  '같은 탭의 표지(정상)': {why: null, make: (s, dir) => rememberOpenTab(s.home, dir, 't-new')},
};
for (const [label, {why, make, root = true}] of Object.entries(MARKERS)) {
  const skip = !root && process.getuid?.() === 0;
  test(`닫기 실패 안내(정리 명령): ${label} — 안내가 다음 정리의 실제 동작과 같다`, {skip}, async () => {
    for (const failure of [{fail: true}, {noBin: true}]) {
      const s = setup();
      const dir = s.call('one', {tabId: 't-new', live: true});
      make(s, dir);
      const before = why && root && fs.existsSync(s.marker('one')) ? fs.readFileSync(s.marker('one'), 'utf8') : null;
      const out = await s.cleanup(failure);
      const line = out.split('\n').find(text => text.includes('senior-one'));
      assert.match(line, failure.fail ? /탭 close-failed\(ROTTIE_INTERNAL\)/ : /탭 close-skipped\(rottie-bin-missing\)/);
      if (why) {
        assert.doesNotMatch(line, RETRY); assert.match(line, MANUAL); assert.ok(line.includes(why), line);
        assert.ok(line.includes('t-new') && line.includes(path.join(dir, 'tab.json')), '직접 닫을 탭과 볼 기록을 알려 준다');
      } else { assert.match(line, RETRY); assert.doesNotMatch(line, MANUAL); }
      if (before != null) assert.equal(fs.readFileSync(s.marker('one'), 'utf8'), before, '있던 표지는 그대로다');
      // 안내대로인가: 로티가 멀쩡한 다음 정리가 그 탭을 닫아 보는지 센다.
      s.closes.length = 0;
      await s.cleanup();
      assert.deepEqual(s.closes, why ? [] : ['t-new']);
      if (!root) fs.chmodSync(s.folder, 0o700);
    }
  });
}

test('닫기 실패 안내(내보내기): 다른 탭의 표지가 있으면 직접 닫으라고 하고, 다시 닫을 수 있으면 지금 안내 그대로다', async () => {
  const s = setup();
  fs.writeFileSync(path.join(s.home, 'agent-runners.json'), JSON.stringify({runners: [{id: 'codex', spawn: 'codex --model {model} -c model_reasoning_effort="{effort}"'}]}));
  initSettings(s.home, {by: 'kyle', reason: '시작', record: () => {}});
  setRole(s.home, {role: 'senior', runner: 'codex', model: 'gpt-6-sol', effort: 'high', revision: 1, by: 'kyle', reason: '시험', record: () => {}, readCodexModels});
  const repo = path.join(s.home, 'repo'); fs.mkdirSync(repo);
  new CardStore(s.home).create({repo: 'qa', id: 'card-a', repoPath: repo, body: '# 시험 카드\n'});
  // 남긴 세션 7개 + 이번 1명 > 6 → 가장 오래된 둘(old0·old1)을 내보낸다. 가짜 tmux는 새 세션을 만들지 못해 호출은 거절로 끝나고,
  // 그 오류 글에 내보내기 줄이 실린다(모델은 부르지 않는다).
  const dirs = [0, 1, 2, 3, 4, 5, 6].map(n => s.call(`old${n}`, {live: true, keptAt: `2026-11-19T00:0${n}:00.000Z`}));
  rememberOpenTab(s.home, dirs[0], 't-other');
  const error = await seniorCommand(['qa/card-a'], {question: '합칠까?'},
    {home: s.home, by: 'qa-감독', env: s.env, rottie: s.rottie({fail: true})}).then(() => assert.fail('거절되어야 한다'), e => e);
  const line = error.message.split('\n').find(text => text.startsWith('남긴 세션 상한'));
  assert.ok(line, error.message);
  const [first, second] = line.split('senior-old1(');
  assert.match(first, MANUAL); assert.doesNotMatch(first, RETRY);
  assert.ok(first.includes('t-old0') && first.includes(path.join(dirs[0], 'tab.json')) && first.includes('표지의 탭 id가 탭 기록과 다름'));
  assert.match(second, /탭 close-failed: ROTTIE_INTERNAL — 다음 kadan senior cleanup이 다시 닫는다/); assert.doesNotMatch(second, MANUAL);
  assert.equal(JSON.parse(fs.readFileSync(s.marker('old0'), 'utf8')).rottieTerminalId, 't-other', '다른 탭의 표지는 그대로다');
});

// ---- KDN-TODO-474: 한 번에 보는 표지 수의 상한 ----
const REST = /이번에 보지 않은 탭 표지 (\d+)개/u;
const tabLines = out => out.split('\n').filter(line => /^탭 (?:둠|닫음|닫을 것) /u.test(line));

test('표지 상한: 오래된 것부터 20개만 보고 남은 수를 한 줄로 알린다. 풀리지 않는 옛 표지가 20개 넘게 쌓여도 뒤의 표지까지 차례가 온다', async () => {
  const s = setup();
  // 가장 오래된 25개는 풀리지 않는 표지다(깨진 글·링크·다른 소켓의 호출). 그 뒤 5개는 닫을 수 있는 탭이다.
  fs.mkdirSync(s.folder);
  const stuck = [], good = [];
  for (let n = 0; n < 30; n++) {
    // 이름 순서와 나이 순서를 거꾸로 둔다: 이름이 아니라 나이로 고른다.
    const ask = `ask${pad(99 - n)}`, file = s.marker(ask);
    if (n >= 25) { rememberOpenTab(s.home, s.call(ask), `t-${ask}`); good.push(`t-${ask}`); }
    else if (n % 3 === 0) { fs.writeFileSync(file, '{깨짐'); stuck.push(file); }
    else if (n % 3 === 1) { fs.symlinkSync('/nonexistent/marker', file); stuck.push(file); }
    else { rememberOpenTab(s.home, s.call(ask, {record: {socket: 'other-senior'}}), `t-${ask}`); stuck.push(file); }
    age(file, n);
  }
  const first = await s.cleanup();
  assert.equal(tabLines(first).length, 20); assert.equal(first.match(REST)?.[1], '10');
  assert.deepEqual(s.closes, []); assert.equal(s.markers().length, 30, '표지를 지우지 않는다');
  const second = await s.cleanup();
  assert.equal(tabLines(second).length, 20); assert.equal(second.match(REST)?.[1], '10');
  assert.deepEqual([...s.closes].sort(), [...good].sort(), '둘째 정리에서 뒤의 다섯 탭까지 차례가 왔다');
  assert.deepEqual(s.markers(), stuck.map(file => path.basename(file)).sort(), '풀리지 않는 표지는 그대로 남는다');
  assert.ok(!s.markers().some(name => !name.endsWith('--1-codex-m.json')), '표지 폴더에 다른 파일을 만들지 않는다');
});

test('표지 상한: 닫기에 계속 실패하는 표지(실패할 때마다 다시 쓰인다)가 많아도, 시각이 미래인 표지가 있어도 모든 표지에 차례가 온다', async () => {
  const s = setup();
  const asks = Array.from({length: 45}, (_, n) => `ask${pad(n)}`);
  for (const [n, ask] of asks.entries()) { rememberOpenTab(s.home, s.call(ask), `t-${ask}`); age(s.marker(ask), n); }
  const future = new Date(Date.UTC(2099, 0, 1));
  fs.utimesSync(s.marker('ask044'), future, future);
  for (let turn = 0; turn < 3; turn++) await s.cleanup({fail: true});
  assert.equal(s.closes.length, 60, '한 번에 20개씩');
  assert.deepEqual([...new Set(s.closes)].sort(), asks.map(ask => `t-${ask}`), '세 번이면 45개를 모두 한 번 이상 봤다');
});

test('표지 상한: 표지가 200개여도 정리 한 번의 세션 조회·탭 닫기는 20번이다', async () => {
  const s = setup();
  for (let n = 0; n < 200; n++) { const ask = `ask${pad(n)}`; rememberOpenTab(s.home, s.call(ask), `t-${ask}`); age(s.marker(ask), n); }
  const out = await s.cleanup({fail: true});
  assert.equal(s.tmuxCount('display-message'), 20); assert.equal(s.closes.length, 20);
  assert.equal(out.match(REST)?.[1], '180');
});

test('표지 상한 --dry-run: 파일을 하나도 만들거나 고치지 않고, 본 실행과 같은 묶음·같은 남은 수를 보인다(세션 줄에서 다룬 표지는 세지 않는다)', async () => {
  const s = setup();
  // 살아 있는 남긴 세션 셋의 표지가 가장 오래됐다: 본 실행은 세션을 끄며 이 표지를 먼저 지운다. 그래도 묶음이 어긋나면 안 된다.
  for (let n = 0; n < 28; n++) {
    const ask = `ask${pad(n)}`;
    rememberOpenTab(s.home, s.call(ask, {live: n < 3}), `t-${ask}`); age(s.marker(ask), n);
  }
  const before = snapshot(s.home);
  const dry = await s.cleanup({dryRun: true}), again = await s.cleanup({dryRun: true});
  assert.deepEqual(snapshot(s.home), before, '미리보기는 아무것도 바꾸지 않는다'); assert.equal(again, dry);
  const ids = out => tabLines(out).map(line => line.match(/ 탭 (t-\S+)/u)[1]);
  assert.equal(ids(dry).length, 20); assert.equal(dry.match(REST)?.[1], '5');
  const real = await s.cleanup();
  assert.deepEqual(ids(real), ids(dry)); assert.equal(real.match(REST)?.[1], '5');
  const last = await s.cleanup();
  assert.equal(tabLines(last).length, 5); assert.doesNotMatch(last, /보지 않은 탭 표지/u);
  assert.deepEqual(s.markers(), []);
});

test('표지가 20개 이하이면 남은 수 줄이 없고, 풀리지 않는 표지의 내용·시각도 건드리지 않으며 새 파일을 만들지 않는다', async () => {
  const s = setup();
  fs.mkdirSync(s.folder);
  for (let n = 0; n < 20; n++) { fs.writeFileSync(s.marker(`ask${pad(n)}`), '{깨짐'); age(s.marker(`ask${pad(n)}`), n); }
  const before = snapshot(s.folder);
  const out = await s.cleanup();
  assert.equal(tabLines(out).length, 20); assert.doesNotMatch(out, /보지 않은 탭 표지/u);
  assert.deepEqual(snapshot(s.folder), before);
});

// ---- KDN-TODO-475: 세션 목록에서 온 길도 실제 경로·정규 파일로 확인한다 ----
const states = s => Object.fromEntries(seniorSessionStates({home: s.home, run: s.run}).map(row => [row.name, row.state === 'kept' ? 'kept' : row.why]));

test('세션 분류: 링크를 거쳐 advice/ 밖을 가리키는 호출 폴더와 링크·비정규 session.json의 세션은 정리하지 않는다', async () => {
  const s = setup();
  s.call('good', {live: true});
  // 글자로는 advice/ 아래지만 실제로는 홈 밖이다.
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ksg-out-')));
  fs.symlinkSync(outside, path.join(s.home, 'advice', 'escape'));
  const escaped = s.call('escape', {live: true});
  // 세션 기록이 링크이거나 폴더다.
  const linked = s.call('linked', {live: true}), moved = path.join(s.home, 'moved-session.json');
  fs.renameSync(path.join(linked, 'session.json'), moved); fs.symlinkSync(moved, path.join(linked, 'session.json'));
  const folder = s.call('folder', {live: true});
  fs.renameSync(path.join(folder, 'session.json'), path.join(folder, 'old.json')); fs.mkdirSync(path.join(folder, 'session.json'));
  // 실제 경로를 얻지 못한다(호출 폴더가 사라짐).
  const lost = s.call('lost', {live: true}); fs.renameSync(path.dirname(lost), path.join(s.home, 'lost-away'));
  assert.equal(readRecord(linked), null); assert.equal(readRecord(folder), null);
  assert.deepEqual(states(s), {'senior-good': 'kept', 'senior-escape': 'outside-home', 'senior-linked': 'no-record',
    'senior-folder': 'no-record', 'senior-lost': 'call-dir-missing'});
  const texts = [path.join(escaped, 'session.json'), path.join(escaped, 'tab.json'), moved].map(file => fs.readFileSync(file, 'utf8'));
  const out = await s.cleanup();
  assert.deepEqual(s.sessions().sort(), ['senior-escape', 'senior-folder', 'senior-linked', 'senior-lost']);
  assert.deepEqual(s.closes, ['t-good']);
  assert.match(out, /senior-escape .*끄지 않음: 이 홈의 기록이 아님/u); assert.match(out, /senior-lost .*끄지 않음: 호출 폴더를 찾지 못함/u);
  assert.deepEqual([path.join(escaped, 'session.json'), path.join(escaped, 'tab.json'), moved].map(file => fs.readFileSync(file, 'utf8')), texts,
    '링크 너머의 기록을 고치지 않는다');
});

test('내보내기: 가장 오래된 세션이 링크를 거쳐 홈 밖을 가리키면 끄지 않고, 그 다음으로 오래된 정상 세션을 내보낸다', () => {
  const s = setup();
  fs.mkdirSync(path.join(s.home, 'advice'), {recursive: true});
  fs.symlinkSync(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ksg-out-'))), path.join(s.home, 'advice', 'escape'));
  s.call('escape', {live: true, keptAt: '2026-11-18T00:00:00.000Z'});
  for (let n = 0; n < 6; n++) s.call(`old${n}`, {live: true, keptAt: `2026-11-19T00:0${n}:00.000Z`});
  const next = path.join(s.home, 'advice', 'next', '1-codex-m'); fs.mkdirSync(next, {recursive: true});
  const closed = [];
  // 가짜 tmux는 새 세션을 만들지 못한다: 내보낸 뒤 거절로 끝난다.
  assert.throws(() => openSeats({home: s.home, run: s.run, askId: 'next0000', calls: [{dir: next, model: 'm', effort: 'low', token: '0a1b2c3d'}],
    deadlineAt: Date.now() + 30_000, closeKeptTab: dir => closed.push(dir)}), /new-session 실패/);
  assert.deepEqual(closed, [s.dirOf('old0')]);
  assert.ok(s.sessions().includes('senior-escape')); assert.ok(!s.sessions().includes('senior-old0'));
});

test('홈 경로 자체가 링크여도 정상 세션은 그대로 남긴 세션으로 읽히고 정리된다', async () => {
  const s = setup();
  const alias = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ksg-alias-'))), 'home');
  fs.symlinkSync(s.home, alias);
  // 링크 경로로 부른 호출은 호출 폴더도 그 경로로 적힌다.
  s.call('viaAlias', {live: true, dir: path.join(alias, 'advice', 'viaAlias', '1-codex-m')});
  s.call('viaReal', {live: true});
  const run = seniorTmux({socket: s.socket, home: alias, env: s.env});
  assert.deepEqual(seniorSessionStates({home: alias, run}).map(row => row.state), ['kept', 'kept']);
  const out = await seniorCommand(['cleanup'], {}, {home: alias, by: 'qa-감독', env: s.env, rottie: s.rottie()});
  assert.match(out, /끈 세션 2개, 둔 세션 0개/); assert.deepEqual(s.sessions(), []);
  assert.deepEqual([...s.closes].sort(), ['t-viaAlias', 't-viaReal']);
});
