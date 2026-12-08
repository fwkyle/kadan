// 프리셋 분리 PR 3b "표 단위 저장"(기대값 표 S1~S7·S9·S15·S17): 실행 모델 화면이 위 표(기계 공통 다섯 자리)와 아래 표(보고 있는
// 프리셋의 네 자리)를 따로 고치고 따로 저장한다. 화면 컴포넌트가 쓰는 순수 함수(gui/src/machine-draft.ts의 표 단위 함수)를 화면과
// 같은 순서로 부르고, 만든 저장 요청을 실제 저장 주소(/runners/preset-save·/runners/machine-save)에 보내 파일을 읽어 대조한다.
// S1·S2의 "main과 바이트까지 같다"는 PR 3b 전 코드로 만든 기준값(tests/fixtures/runner-screen-tables-main.json)과 견준다.
// 보이는 배치·문구·잠금 표시(S1·S7~S9·S16)와 최근 변경(S10~S14)은 gui/tests/runner-tables-render.test.ts가 본다(npm run test:gui).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {RUNNER_SLOTS_LEVEL} from '../src/runner-slots.mjs';
import {captureRuntimeVersion} from '../src/runtime-version.mjs';
import {runnersCommand} from '../src/runners-command.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {c, homeWith, machineShaped, opsShaped} from './helpers/runner-slots-fixture.mjs';
import {REVISION, comparing, fileJson, fileText, wallEvents, withWall} from './helpers/machine-write-fixture.mjs';
import {LOWER_CASES, SHAPES, UPPER_CASES, applies, mainBodies} from './helpers/runner-screen-tables-fixture.mjs';

const MAIN = JSON.parse(fs.readFileSync(new URL('./fixtures/runner-screen-tables-main.json', import.meta.url), 'utf8'));
const gui = name => new URL(`../gui/src/${name}`, import.meta.url);
const T = await import(gui('machine-draft.ts'));
const D = await import(gui('preset-draft.ts'));
const {changedRoles} = await import(gui('runner-draft.ts'));
const FIVE = ['super', 'watch', 'senior', 'explain', 'secretary'], FOUR = ['conductor', 'worker', 'worker-hard', 'reviewer'];
const ALL = [...FOUR, ...FIVE];
const luna = c('codex', 'gpt-t-luna', 'low'), opus = c('claude', 'claude-t-opus', 'medium'), gem = c('agy', 'gem-t-high');
// B-x·x-루프의 검수자는 claude 계열이라, 그 프리셋의 작업자에는 다른 계열 값을 쓴다(같은 계열이면 서버가 자기 검수로 거절한다).
const astra = c('codex', 'gpt-t-astra', 'medium');
const pick = (source, names) => Object.fromEntries(names.filter(name => source?.[name] !== undefined).map(name => [name, source[name]]));
// 남의 변경(다른 탭·CLI)도 실제 명령처럼 원장에 사건을 남긴다.
const others = (home, by, argv, flags) =>
  runnersCommand(argv, {reason: '남의 변경', ...flags}, {home, by, record: entry => appendLedger(entry, home)});
// 화면이 설정과 함께 받는 '최근 변경'(runner-settings 사건의 최근 10건, 오래된 것부터 — src/runner-settings-history.mjs와 같다).
const recent = home => wallEvents(home).slice(-10);
// 격리 홈의 설정 읽기 + 그 홈의 최근 변경.
const live = home => Object.assign(() => fileJson(home), {history: () => recent(home)});
// 3라운드(검수 9d780578)에 생긴 화면 함수. 없으면 2라운드 동작으로 돈다 — 시험을 구현보다 먼저 커밋했을 때 새 시험이 "없는 함수"가
// 아니라 단언으로 실패하게 하려는 것이고, 아래 "화면 함수가 있다" 시험이 구현 뒤에 이 대체 길이 쓰이지 않는 것을 지킨다.
const followView = T.followView ?? ((settings, view) => ({...T.resolveView(settings, view), unsure: false}));
const seeUpTo = T.seeUpTo ?? (edit => edit);
const renameSent = T.renameSent ?? (view => view);
const renameDone = T.renameDone ?? ((view, from, to, at) => (view?.name === from ? {name: to, was: from, at} : view));
const renameFailed = T.renameFailed ?? (view => view);

// 화면(편집기)이 하는 일을 같은 순수 함수로 흉내 낸다: 서버 설정(read) + 보기(view) + 표별 변경안(edit).
function editor(read, view = null) {
  let server = read(), edit = T.NO_EDIT, wanted = view;
  // 볼 프리셋 판정 한 번: 이름(name)·사라짐(lost)·모름(unsure). 설정과 함께 받은 최근 변경을 같이 넘긴다.
  const seen = () => followView(server, wanted, edit, read.history?.() ?? []);
  const name = () => seen().name;
  const api = {
    get server() { return server; },
    get view() { return name(); },
    screen: () => T.screenSettings(server, name(), edit),
    take(after) { const taken = T.takeScreen(server, name(), edit, after); edit = taken.edit; return taken.touched; },
    stage: (role, fallback, value, op = 'add') => api.take(D.stagePreset(api.screen(), role, fallback, value, op)),
    clear: role => api.take(D.clearPreset(api.screen(), role)),
    status: kind => T.tableStatus(server, name(), edit, kind, seen().unsure),
    // 대시보드 단계를 안 주면 지금 코드의 단계다(undefined를 일부러 넘기는 시험이 있어 기본 인자를 쓰지 않는다).
    request: (kind, ...level) =>
      T.tableSave(server, name(), edit, kind, '이유', level.length ? level[0] : RUNNER_SLOTS_LEVEL, seen().unsure),
    saved(kind, revision) { edit = T.savedEdit(edit, kind, revision); },
    // 설정을 다시 읽었다. 보던 프리셋이 목록에서 사라졌으면 화면은 활성 프리셋 보기로 돌아가고 아래 표의 변경안을 버린다.
    reread() { server = read(); api.settle(); },
    // 그린 뒤의 정리(화면의 effect): 사라졌으면 보기와 변경안을 버리고, 그대로면 변경안의 확인한 버전을 올린다. 모르면 그대로 둔다.
    settle() {
      const now = seen();
      if (now.lost) { wanted = null; edit = T.dropDraft(edit, 'preset'); }
      else if (!now.unsure) {
        edit = seeUpTo(edit, server.revision, now.name);
        // 응답을 기다리던 이름 바꾸기를 최근 변경에서 봤으면 응답을 받은 것과 똑같이 보기를 확정한다.
        if (now.moved !== undefined && wanted?.to !== undefined) wanted = renameDone(wanted, wanted.name, wanted.to, now.moved);
      }
    },
    look(next) { wanted = next; },
    // 같은 화면의 프리셋 관리에서 이름을 바꾼다: 요청을 보내기 전(renaming) → 응답(renamed, 설정 버전과 함께) 또는 실패(renameFailed).
    renaming(from, to) { wanted = renameSent(wanted, from, to); api.settle(); },
    renamed(from, to, revision) { wanted = renameDone(wanted, from, to, revision); api.settle(); },
    renameFailed(from, to) { wanted = renameFailed(wanted, from, to); api.settle(); },
    get wanted() { return wanted; },
    // 저장 줄은 저장 전 변경이 있을 때만 있다: 없으면 요청도 없다(null).
    submit: kind => (api.status(kind).dirty ? api.request(kind) : null),
    // 줄의 "(저장 전)" 표시: 저장된 값(변경안 없는 화면 한 벌)과 지금 화면 한 벌이 다른 줄.
    changed: () => changedRoles(T.screenSettings(server, name(), T.NO_EDIT), api.screen(), ALL),
    value: role => T.slotValue(api.screen(), role),
  };
  return api;
}
const run = (e, steps) => { for (const [kind, role, fallback, value, op] of steps) kind === 'clear' ? e.clear(role) : e.stage(role, fallback, value, op); };

test('S1·S2 기준값 파일은 main(e17ad139) 화면 코드가 만든 저장 요청과 같다(지금 코드의 옛 함수로 다시 만들어도 같다)', async () => {
  assert.deepEqual(await mainBodies(), MAIN);
});

test('S1 machine 없는 설정의 위 표 저장: preset-save(활성 프리셋)로 가고 본문은 main과 바이트까지 같은 아홉 자리 한 벌이다', () => {
  let seen = 0;
  for (const [shape, make] of Object.entries(SHAPES)) for (const [name, steps] of Object.entries(UPPER_CASES)) {
    if (!applies(shape, steps)) continue;
    const e = editor(make);
    run(e, steps);
    assert.deepEqual(e.request('machine'), {ok: true, path: '/runners/preset-save', fields: MAIN[`${shape} / upper / ${name}`]}, `${shape} / ${name}`);
    assert.equal(e.status('preset').dirty, false, name);
    seen++;
  }
  assert.equal(seen, Object.keys(MAIN).filter(key => key.includes('/ upper /')).length);
});

test('S1 위 표 본문의 네 자리는 서버에 저장된 값 그대로다(아래 표의 변경안을 싣지 않는다) — 실제 저장 주소가 받는다', async () => {
  const home = homeWith(opsShaped(), 'kadan-screen-tables-'), before = fileJson(home);
  const e = editor(live(home));
  e.stage('worker', false, opus);
  e.stage('watch', false, luna);
  const request = e.request('machine');
  assert.equal(request.ok, true);
  assert.equal(request.fields.preset, 'B');
  const sent = JSON.parse(request.fields.value);
  assert.deepEqual(Object.keys(sent.roles).sort(), ALL.toSorted());
  assert.deepEqual(pick(sent.roles, FOUR), pick(before.presets.B.roles, FOUR));
  assert.deepEqual(pick(sent.fallback, FOUR), pick(before.presets.B.fallback, FOUR));
  assert.deepEqual(sent.roles.watch, luna);
  const response = await withWall(home, post => post(request.path, request.fields));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(fileJson(home).presets.B.roles.watch, luna);
  assert.deepEqual(fileJson(home).presets.B.roles.worker, before.presets.B.roles.worker, '아래 표의 변경안은 저장되지 않았다');
});

test('S2 machine 없는 설정에서 아래 표(활성 프리셋)만 고쳐 저장: preset-save 본문이 main과 바이트까지 같다(다섯 자리는 저장된 값 그대로)', () => {
  let seen = 0;
  for (const [shape, make] of Object.entries(SHAPES)) for (const [name, steps] of Object.entries(LOWER_CASES)) {
    if (!applies(shape, steps)) continue;
    const e = editor(make);
    run(e, steps);
    const request = e.request('preset');
    assert.deepEqual(request, {ok: true, path: '/runners/preset-save', fields: MAIN[`${shape} / lower / ${name}`]}, `${shape} / ${name}`);
    const sent = JSON.parse(request.fields.value), saved = make().presets.B;
    assert.deepEqual(pick(sent.roles, FIVE), pick(saved.roles, FIVE), name);
    assert.equal(e.status('machine').dirty, false, name);
    seen++;
  }
  assert.equal(seen, Object.keys(MAIN).filter(key => key.includes('/ lower /')).length);
});

// S3: 설정 두 가지 × 저장 순서 두 가지. 위 표는 감시 AI, 아래 표는 작업자를 고친다.
const watchOf = file => (file.machine ?? file.presets[file.activePreset]).roles.watch;
for (const [shape, make] of [['machine 있는', machineShaped], ['machine 없는', opsShaped]]) {
  for (const order of [['machine', 'preset'], ['preset', 'machine']]) {
    const label = order.map(kind => (kind === 'machine' ? '위' : '아래')).join(' → ');
    test(`S3 ${shape} 설정: 위아래를 함께 고친 뒤 ${label} 순서로 저장해도 둘째 저장이 버전 충돌 없이 되고, 저장 줄마다 자기 표만 보낸다`, async () => {
      const home = homeWith(make(), 'kadan-screen-tables-'), before = fileJson(home), split = Boolean(before.machine);
      const e = editor(live(home));
      e.stage('watch', false, luna);
      e.stage('worker', false, opus);
      assert.deepEqual([e.status('machine').dirty, e.status('preset').dirty], [true, true]);
      assert.deepEqual(e.changed(), ['worker', 'watch']);
      await withWall(home, async post => {
        const [first, second] = order;
        const one = e.request(first);
        assert.equal(one.ok, true, JSON.stringify(one));
        // 보내는 곳: machine이 있으면 위 표는 machine-save, 아래 표는 preset-save. 없으면 둘 다 preset-save.
        assert.equal(one.path, split && first === 'machine' ? '/runners/machine-save' : '/runners/preset-save');
        const sentOne = JSON.parse(one.fields.value);
        if (first === 'machine') {
          assert.deepEqual(sentOne.roles.watch, luna);
          if (split) assert.deepEqual(Object.keys(sentOne.roles).filter(role => FOUR.includes(role)), []);
          else assert.deepEqual(sentOne.roles.worker, before.presets.B.roles.worker, '네 자리는 서버 값 그대로');
        } else {
          assert.deepEqual(sentOne.roles.worker, opus);
          if (split) assert.deepEqual(Object.keys(sentOne.roles), FOUR);
          else assert.deepEqual(sentOne.roles.watch, before.presets.B.roles.watch, '다섯 자리는 서버 값 그대로');
        }
        const saved = await post(one.path, one.fields);
        assert.equal(saved.status, 200, JSON.stringify(saved.body));
        assert.equal(saved.body.result.revision, REVISION + 1);
        e.saved(first, saved.body.result.revision);
        // 첫 저장 뒤: 저장한 표는 깨끗하고, 다른 표의 변경안은 남아 "(저장 전)"이다.
        assert.deepEqual([e.status(first).dirty, e.status(second).dirty], [false, true]);
        assert.deepEqual([e.status(first).conflict, e.status(second).conflict], [false, false]);
        assert.deepEqual([e.value('watch'), e.value('worker')], [luna, opus]);
        // 방금 저장한 응답보다 옛 설정을 들고 있는 동안에는 둘째 본문을 만들지 않는다(옛 값으로 만든 본문이 첫 저장을 되돌리지 않게).
        assert.deepEqual(e.request(second), {ok: false, code: 'catching-up'});
        e.reread();
        assert.deepEqual(e.changed(), [second === 'machine' ? 'watch' : 'worker']);
        const two = e.request(second);
        assert.equal(two.ok, true, JSON.stringify(two));
        assert.equal(two.fields.revision, String(REVISION + 1), '첫 저장으로 오른 버전을 이어 쓴다');
        const done = await post(two.path, two.fields);
        assert.equal(done.status, 200, JSON.stringify(done.body));
        e.saved(second, done.body.result.revision);
        e.reread();
      });
      const after = fileJson(home);
      assert.equal(after.revision, REVISION + 2);
      assert.deepEqual(watchOf(after), luna);
      assert.deepEqual(after.presets.B.roles.worker, opus);
      for (const kind of order) assert.deepEqual(e.status(kind), {dirty: false, conflict: false, catching: false}, kind);
      assert.deepEqual(e.changed(), []);
      const actions = wallEvents(home).map(event => event.action).sort();
      assert.deepEqual(actions, split ? ['machine-save', 'preset-import'] : ['preset-import', 'preset-import']);
    });
  }
}

test('S3 대조: machine 없는 설정에서 다시 읽기 전의 옛 설정으로 만든 둘째 본문은 서버가 200으로 받아 첫 저장을 되돌린다(그래서 만들지 않는다)', async () => {
  const home = homeWith(opsShaped(), 'kadan-screen-tables-');
  const e = editor(live(home));
  e.stage('watch', false, luna);
  e.stage('worker', false, opus);
  // 화면의 판단을 끄고(floor 없이) 옛 설정으로 아래 표 본문을 미리 만들어 둔다.
  const stale = e.request('preset');
  await withWall(home, async post => {
    const one = e.request('machine');
    assert.equal((await post(one.path, one.fields)).status, 200);
    assert.deepEqual(fileJson(home).presets.B.roles.watch, luna);
    const overwritten = await post(stale.path, {...stale.fields, revision: String(REVISION + 1)});
    assert.equal(overwritten.status, 200);
  });
  assert.notDeepEqual(fileJson(home).presets.B.roles.watch, luna, '옛 다섯 자리 값이 방금 저장한 값을 덮었다');
});

for (const [shape, make] of [['machine 있는', machineShaped], ['machine 없는', opsShaped]]) {
  test(`S4 ${shape} 설정: 한 표만 고치는 중에 다른 표의 자리가 서버에서 바뀌면, 손대지 않은 표는 새 값을 보이고 고치던 표는 새 버전으로 저장된다`, async () => {
    // (a) 아래만 고치는 중에 위 자리(설명 AI)가 바뀐다.
    const home = homeWith(make(), 'kadan-screen-tables-');
    const a = editor(live(home));
    a.stage('worker', false, opus);
    others(home, '사람', ['set', 'explain'], {...gem, revision: REVISION});
    a.reread();
    assert.deepEqual(a.value('explain'), gem, '손대지 않은 표는 새 서버 값');
    assert.deepEqual(a.changed(), ['worker'], '"(저장 전)"은 고친 줄에만 붙는다');
    assert.deepEqual(a.status('machine'), {dirty: false, conflict: false, catching: false});
    assert.deepEqual(a.status('preset'), {dirty: true, conflict: false, catching: false});
    const lower = a.request('preset');
    assert.equal(lower.fields.revision, String(REVISION + 1));
    assert.equal((await withWall(home, post => post(lower.path, lower.fields))).status, 200);
    const afterA = fileJson(home);
    assert.deepEqual(afterA.presets.B.roles.worker, opus);
    assert.deepEqual((afterA.machine ?? afterA.presets.B).roles.explain, gem, '남이 바꾼 위 자리는 그대로다');

    // (b) 위만 고치는 중에 아래 자리(작업자)가 바뀐다.
    const second = homeWith(make(), 'kadan-screen-tables-');
    const b = editor(live(second));
    b.stage('watch', false, luna);
    others(second, '사람', ['set', 'worker'], {...gem, revision: REVISION});
    b.reread();
    assert.deepEqual(b.value('worker'), gem);
    assert.deepEqual(b.changed(), ['watch']);
    assert.deepEqual(b.status('preset'), {dirty: false, conflict: false, catching: false});
    assert.deepEqual(b.status('machine'), {dirty: true, conflict: false, catching: false});
    const upper = b.request('machine');
    assert.equal(upper.fields.revision, String(REVISION + 1));
    const response = await withWall(second, post => post(upper.path, upper.fields));
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const afterB = fileJson(second);
    assert.deepEqual(watchOf(afterB), luna);
    assert.deepEqual(afterB.presets.B.roles.worker, gem, '남이 바꾼 아래 자리는 그대로다');
  });

  test(`S5 ${shape} 설정: 고치던 같은 표 쪽이 서버에서 바뀌면 그 표만 충돌이고 변경안은 남으며, 다른 표의 저장은 막히지 않는다`, async () => {
    const home = homeWith(make(), 'kadan-screen-tables-');
    const e = editor(live(home));
    e.stage('worker', false, opus);
    e.stage('watch', false, luna);
    others(home, '사람', ['set', 'reviewer'], {...gem, revision: REVISION});
    e.reread();
    assert.deepEqual(e.status('preset'), {dirty: true, conflict: true, catching: false});
    assert.deepEqual(e.status('machine'), {dirty: true, conflict: false, catching: false});
    assert.deepEqual(e.value('worker'), opus, '변경안을 지우지 않는다');
    assert.deepEqual(e.request('preset'), {ok: false, code: 'conflict'});
    const upper = e.request('machine');
    assert.equal(upper.ok, true);
    const response = await withWall(home, post => post(upper.path, upper.fields));
    assert.equal(response.status, 200, JSON.stringify(response.body));
    e.saved('machine', response.body.result.revision);
    e.reread();
    assert.deepEqual(watchOf(fileJson(home)), luna);
    assert.deepEqual(fileJson(home).presets.B.roles.reviewer, gem, '남이 바꾼 검수자는 그대로다');
    assert.deepEqual(e.status('preset'), {dirty: true, conflict: true, catching: false});
    assert.deepEqual(e.value('worker'), opus);
    // 위 표가 충돌인 반대 경우: 아래 표의 저장은 된다.
    const second = homeWith(make(), 'kadan-screen-tables-');
    const r = editor(live(second));
    r.stage('worker', false, opus);
    r.stage('watch', false, luna);
    others(second, '사람', ['set', 'explain'], {...gem, revision: REVISION});
    r.reread();
    assert.deepEqual(r.status('machine'), {dirty: true, conflict: true, catching: false});
    assert.deepEqual(r.request('machine'), {ok: false, code: 'conflict'});
    const lower = r.request('preset');
    assert.equal((await withWall(second, post => post(lower.path, lower.fields))).status, 200);
    assert.deepEqual(fileJson(second).presets.B.roles.worker, opus);
    assert.deepEqual((fileJson(second).machine ?? fileJson(second).presets.B).roles.explain, gem);
  });
}

test('S6 machine 있는 설정: 위 표를 고치는 중에 활성 프리셋이 바뀌어도 위 변경안은 그대로 남고 기계 공통에 저장된다', async () => {
  const home = homeWith(machineShaped(), 'kadan-screen-tables-'), presets = JSON.stringify(fileJson(home).presets);
  const e = editor(live(home));
  e.stage('watch', false, luna);
  others(home, '사람', ['preset', 'B-x'], {revision: REVISION});
  e.reread();
  assert.equal(e.server.activePreset, 'B-x');
  assert.deepEqual(e.status('machine'), {dirty: true, conflict: false, catching: false});
  assert.deepEqual(e.value('watch'), luna);
  // 아래 표는 새 활성 프리셋을 본다(변경안이 옛 활성 프리셋에 묶이지 않는다).
  assert.equal(e.view, 'B-x');
  assert.deepEqual(e.value('worker'), fileJson(home).presets['B-x'].roles.worker);
  const request = e.request('machine');
  assert.equal(request.path, '/runners/machine-save');
  const response = await withWall(home, post => post(request.path, request.fields));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(fileJson(home).machine.roles.watch, luna);
  assert.equal(JSON.stringify(fileJson(home).presets), presets, '어느 프리셋에도 쓰지 않았다');
});

test('S6 machine 없는 설정: 활성 프리셋이 바뀌면 위 표가 사는 곳이 새 활성 프리셋이 된다 — 다섯 자리가 같으면 이어 쓰고, 다르면 충돌이며 자동으로 저장하지 않는다', async () => {
  // 다섯 자리가 B와 같고 네 자리만 다른 프리셋.
  const shaped = () => {
    const value = opsShaped();
    value.presets['B-same'] = {...structuredClone(value.presets.B), label: '다섯 자리 같음', roles: {...structuredClone(value.presets.B.roles), worker: gem}};
    return value;
  };
  const home = homeWith(shaped(), 'kadan-screen-tables-');
  const e = editor(live(home));
  e.stage('watch', false, luna);
  others(home, '사람', ['preset', 'B-same'], {revision: REVISION});
  const text = fileText(home);
  e.reread();
  assert.deepEqual(e.status('machine'), {dirty: true, conflict: false, catching: false});
  assert.deepEqual(e.value('watch'), luna);
  assert.equal(fileText(home), text, '새 활성 프리셋에 자동으로 저장하지 않는다');
  const request = e.request('machine');
  assert.equal(request.fields.preset, 'B-same');
  assert.deepEqual(JSON.parse(request.fields.value).roles.worker, gem, '네 자리는 새 활성 프리셋에 저장된 값');
  assert.equal((await withWall(home, post => post(request.path, request.fields))).status, 200);
  assert.deepEqual(fileJson(home).presets['B-same'].roles.watch, luna);
  assert.deepEqual(fileJson(home).presets.B.roles.watch, opsShaped().presets.B.roles.watch, '옛 활성 프리셋에는 쓰지 않았다');

  // 다섯 자리가 다른 프리셋으로 바뀌면 충돌이고 변경안은 남는다.
  const second = homeWith(shaped(), 'kadan-screen-tables-');
  const r = editor(live(second));
  r.stage('watch', false, luna);
  others(second, '사람', ['preset', 'B-x'], {revision: REVISION});
  const before = fileText(second);
  r.reread();
  assert.deepEqual(r.status('machine'), {dirty: true, conflict: true, catching: false});
  assert.deepEqual(r.value('watch'), luna, '변경안을 지우지 않는다');
  assert.deepEqual(r.request('machine'), {ok: false, code: 'conflict'});
  assert.equal(fileText(second), before);
});

for (const [shape, make] of [['machine 있는', machineShaped], ['machine 없는', opsShaped]]) {
  test(`S7 ${shape} 설정: 활성이 아닌 프리셋 B-x를 보고 고쳐 저장하면 preset=B-x로 가고 활성 프리셋·요약 줄 값은 그대로다`, async () => {
    const home = homeWith(make(), 'kadan-screen-tables-'), before = fileJson(home), split = Boolean(before.machine);
    const e = editor(live(home), {name: 'B-x'});
    assert.equal(e.view, 'B-x');
    // 아래 표는 B-x의 네 자리, 위 표(요약 줄)는 활성 프리셋(또는 machine) 값이다.
    assert.deepEqual(e.value('worker'), before.presets['B-x'].roles.worker);
    assert.deepEqual(e.value('watch'), watchOf(before));
    e.stage('worker', false, astra);
    e.stage('watch', false, luna);
    assert.deepEqual(e.changed(), ['worker', 'watch']);
    const request = e.request('preset');
    assert.equal(request.path, '/runners/preset-save');
    assert.equal(request.fields.preset, 'B-x');
    const sent = JSON.parse(request.fields.value);
    assert.deepEqual(sent.roles.worker, astra);
    if (split) assert.deepEqual(Object.keys(sent.roles), FOUR);
    // machine 없는 설정: 다섯 자리는 B-x에 저장된 자기 값 그대로다(활성 프리셋 값도, 위 표 변경안도 아니다).
    else assert.deepEqual(pick(sent.roles, FIVE), pick(before.presets['B-x'].roles, FIVE));
    const response = await withWall(home, post => post(request.path, request.fields));
    assert.equal(response.status, 200, JSON.stringify(response.body));
    e.saved('preset', response.body.result.revision);
    e.reread();
    const after = fileJson(home);
    assert.equal(after.activePreset, 'B');
    assert.deepEqual(after.presets['B-x'].roles.worker, astra);
    assert.deepEqual(after.presets.B, before.presets.B, '활성 프리셋은 바뀌지 않았다');
    assert.deepEqual(watchOf(after), watchOf(before));
    // 저장·다시 읽기 뒤에도 보던 프리셋이 유지되고, 위 표의 변경안도 남아 있다.
    assert.equal(e.view, 'B-x');
    assert.deepEqual(e.changed(), ['watch']);
    // 위 표 저장은 보기와 무관하게 활성 프리셋(또는 기계 공통)으로 간다.
    const upper = e.request('machine');
    assert.equal(upper.ok, true);
    if (!split) assert.equal(upper.fields.preset, 'B');
  });
}

test('S7 보기 이름: 고르지 않았으면 활성 프리셋, 이름이 바뀌면 새 이름을 따라가고, 지워지면 활성 프리셋으로 돌아간다', () => {
  const server = opsShaped();
  assert.deepEqual(T.resolveView(server, null), {name: 'B', lost: false});
  assert.deepEqual(T.resolveView(server, {name: 'B-x'}), {name: 'B-x', lost: false});
  // 이름 바꾸기 직후(아직 옛 설정): 옛 이름을 그대로 본다. 새 설정을 읽으면 새 이름이다.
  const at = server.revision + 1, moved = {name: 'B-새', was: 'B-x', at};
  assert.deepEqual(T.resolveView(server, moved), {name: 'B-x', lost: false});
  const renamed = {...server, revision: at,
    presets: Object.fromEntries(Object.entries(server.presets).map(([name, value]) => [name === 'B-x' ? 'B-새' : name, value]))};
  assert.deepEqual(T.resolveView(renamed, moved), {name: 'B-새', lost: false});
  // 이름이 바뀌어도 아래 표의 변경안은 남는다(지문에 프리셋 이름이 없다).
  let wanted = {name: 'B-x'}, current = server, edit = T.NO_EDIT;
  const view = () => T.resolveView(current, wanted).name;
  edit = T.takeScreen(current, view(), edit, D.stagePreset(T.screenSettings(current, view(), edit), 'worker', false, opus, 'add')).edit;
  wanted = moved; current = renamed;
  assert.deepEqual(T.tableStatus(current, view(), edit, 'preset', false), {dirty: true, conflict: false, catching: false});
  assert.equal(T.tableSave(current, view(), edit, 'preset', '이유', 3, false).fields.preset, 'B-새');
  // 지워졌다: 활성 프리셋 보기로 돌아가고 잃었다고 알린다(화면이 그 프리셋의 변경안을 버린다).
  const {['B-x']: _gone, ...rest} = server.presets;
  assert.deepEqual(T.resolveView({...server, presets: rest}, {name: 'B-x'}), {name: 'B', lost: true});
  assert.deepEqual(T.dropDraft(edit, 'preset').preset, null);
});

// 검수자 1(exec-197fe363) 지적 1의 재현 순서: B-x를 보며 작업자 변경 → B-review-new로 이름 바꿈 → B-x 새로 만듦 → B-review-new 삭제.
// reads: 화면이 그 사이 어느 때 설정을 다시 읽었는가(걸음마다 / 마지막에만 / 이름 바꾸기도 못 읽고 마지막에만).
for (const reads of ['걸음마다', '이름 바꾸기 뒤와 마지막', '마지막에만']) {
  test(`197fe363-1·9d780578 (라) 이름을 바꾼 프리셋을 지운 뒤 옛 이름이 다른 프리셋으로 다시 생겨도 그 프리셋으로 돌아가지 않고 변경안을 버린다 — 다시 읽기: ${reads}`, async () => {
    const home = homeWith(opsShaped(), 'kadan-screen-tables-');
    const e = editor(live(home), {name: 'B-x'});
    e.stage('worker', false, astra);
    assert.deepEqual(e.changed(), ['worker']);
    const each = reads === '걸음마다', afterRename = reads !== '마지막에만';
    let reused;
    await withWall(home, async post => {
      const write = async (pathname, fields) => {
        const response = await post(pathname, {...fields, revision: String(fileJson(home).revision), reason: '검수자 재현 순서'});
        assert.equal(response.status, 200, JSON.stringify(response.body));
        return response.body.result.revision;
      };
      e.renaming('B-x', 'B-review-new');
      e.renamed('B-x', 'B-review-new', await write('/runners/preset-rename', {from: 'B-x', preset: 'B-review-new'}));
      // 이름 바꾸기 직후(아직 옛 설정): 옛 이름으로 계속 보고 변경안은 남는다.
      assert.equal(e.view, 'B-x');
      assert.equal(e.status('preset').dirty, true);
      if (afterRename) {
        e.reread();
        assert.equal(e.view, 'B-review-new');
        assert.equal(e.submit('preset').fields.preset, 'B-review-new');
      }
      // 옛 이름 B-x를 다른 프리셋으로 다시 만든다(복제라 네 자리 값이 같다 — 지문만으로는 충돌이 나지 않는다).
      await write('/runners/preset-add', {preset: 'B-x', from: 'B-review-new'});
      if (each) e.reread();
      reused = fileJson(home).presets['B-x'];
      await write('/runners/preset-remove', {preset: 'B-review-new'});
    });
    e.reread();
    assert.equal(e.server.activePreset, 'B');
    assert.equal(e.view, 'B', '보기는 활성 프리셋으로 돌아간다(다시 생긴 B-x가 아니다)');
    assert.deepEqual(e.status('preset'), {dirty: false, conflict: false, catching: false});
    assert.deepEqual(e.changed(), [], '아래 표에 변경안이 없다');
    assert.equal(e.submit('preset'), null, '저장 줄이 없어 preset-save 요청이 0건이다');
    assert.deepEqual(e.value('worker'), fileJson(home).presets.B.roles.worker);
    assert.deepEqual(fileJson(home).presets['B-x'], reused, '새 B-x의 값은 그대로다');
    assert.notDeepEqual(reused.roles.worker, astra);
    // 한 번 더 읽어도 같다.
    e.reread();
    assert.equal(e.view, 'B');
    assert.equal(e.submit('preset'), null);
  });
}

test('197fe363-1 옛 이름은 이름 바꾸기 응답의 버전보다 옛 설정에서만 쓴다: 그 버전부터는 새 이름이 없으면 사라진 것이다', () => {
  const server = opsShaped(), at = server.revision + 1, moved = {name: 'B-review-new', was: 'B-x', at};
  assert.deepEqual(T.resolveView(server, moved), {name: 'B-x', lost: false}, '아직 옛 설정');
  // 새 이름이 지워지고 옛 이름이 다시 생긴 설정(이름 바꾸기 뒤의 버전): 옛 이름으로 돌아가지 않는다.
  for (const revision of [at, at + 1, at + 2])
    assert.deepEqual(T.resolveView({...server, revision}, moved), {name: 'B', lost: true}, String(revision));
  // 버전을 모르는 옛 이름은 쓰지 않는다.
  assert.deepEqual(T.resolveView(server, {name: 'B-review-new', was: 'B-x'}), {name: 'B', lost: true});
});

test('197fe363-1 보던 프리셋이 지워진 뒤 같은 이름이 다시 생겨도 그 프리셋으로 돌아가지 않는다(이름 바꾸기 없이)', () => {
  const home = homeWith(opsShaped(), 'kadan-screen-tables-');
  const e = editor(live(home), {name: 'B-x'});
  e.stage('worker', false, astra);
  others(home, 'other', ['preset', 'remove', 'B-x'], {revision: fileJson(home).revision});
  e.reread();
  assert.equal(e.view, 'B');
  assert.equal(e.submit('preset'), null);
  others(home, 'other', ['preset', 'add', 'B-x'], {from: 'B', revision: fileJson(home).revision});
  const again = fileJson(home).presets['B-x'];
  e.reread();
  assert.equal(e.view, 'B');
  assert.equal(e.submit('preset'), null);
  assert.deepEqual(fileJson(home).presets['B-x'], again);
});

// ── 검수자 1 2라운드(exec-9d780578) 지적의 시험. 같은 화면에서 한 이름 바꾸기는 요청을 보내기 전에 기억하고(-2), 조회 사이에
// 보던 프리셋이 지워졌다 다시 생긴 것은 설정과 함께 받는 최근 변경으로 가려낸다(-1).
const rename = async (post, home, from, to) => {
  const response = await post('/runners/preset-rename', {from, preset: to, revision: String(fileJson(home).revision), reason: '화면의 이름 바꾸기'});
  return response;
};

test('9d780578 화면 함수가 있다(시험의 대체 길이 쓰이지 않는다): followView·seeUpTo·renameSent·renameDone·renameFailed', () => {
  for (const fn of ['followView', 'seeUpTo', 'renameSent', 'renameDone', 'renameFailed']) assert.equal(typeof T[fn], 'function', fn);
});

for (const order of ['(가) 조회가 응답보다 먼저 옴', '(나) 응답이 조회보다 먼저 옴']) {
  test(`9d780578-2 ${order}: 보기는 새 이름을 따라가고 변경안이 남으며 저장은 새 이름으로 간다 — (아) 자기 이름 바꾸기를 삭제로 읽지 않는다`, async () => {
    const home = homeWith(opsShaped(), 'kadan-screen-tables-');
    const e = editor(live(home), {name: 'B-x'});
    e.stage('worker', false, astra);
    await withWall(home, async post => {
      // 화면은 요청을 보내기 전에 기억한다. 서버는 처리했고 응답은 아직 화면에 닿지 않았다.
      e.renaming('B-x', 'B-review-new');
      assert.equal(e.view, 'B-x');
      const response = await rename(post, home, 'B-x', 'B-review-new');
      assert.equal(response.status, 200, JSON.stringify(response.body));
      if (order.startsWith('(가)')) {
        e.reread();
        assert.equal(e.view, 'B-review-new', '응답 전에 읽은 설정에 새 이름만 있으면 새 이름을 따라간다(사라진 것이 아니다)');
        assert.deepEqual(e.status('preset'), {dirty: true, conflict: false, catching: false});
        assert.equal(e.submit('preset').fields.preset, 'B-review-new');
        e.renamed('B-x', 'B-review-new', response.body.result.revision);
      } else {
        e.renamed('B-x', 'B-review-new', response.body.result.revision);
        assert.equal(e.view, 'B-x', '아직 옛 설정이라 옛 이름으로 본다');
        assert.equal(e.status('preset').dirty, true);
        e.reread();
      }
      assert.equal(e.view, 'B-review-new');
      assert.deepEqual(e.changed(), ['worker']);
      assert.deepEqual(e.status('preset'), {dirty: true, conflict: false, catching: false});
      const request = e.submit('preset');
      assert.equal(request.fields.preset, 'B-review-new');
      const saved = await post(request.path, request.fields);
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      e.saved('preset', saved.body.result.revision);
      e.reread();
    });
    assert.equal(e.view, 'B-review-new');
    assert.deepEqual(fileJson(home).presets['B-review-new'].roles.worker, astra);
    assert.equal(fileJson(home).presets['B-x'], undefined);
    assert.equal(e.submit('preset'), null);
  });
}

test('9d780578-2 (다) 이름 바꾸기 요청이 실패하면 옛 이름 보기와 변경안이 그대로다', async () => {
  const home = homeWith(opsShaped(), 'kadan-screen-tables-'), before = fileText(home);
  const e = editor(live(home), {name: 'B-x'});
  e.stage('worker', false, astra);
  await withWall(home, async post => {
    // 이미 있는 이름(B)으로는 바꿀 수 없다.
    e.renaming('B-x', 'B');
    const response = await rename(post, home, 'B-x', 'B');
    assert.notEqual(response.status, 200);
    // 응답 전에 조회가 와도(옛 이름도, 가려던 이름도 설정에 있다) 옛 이름을 본다.
    e.reread();
    assert.equal(e.view, 'B-x');
    e.renameFailed('B-x', 'B');
  });
  assert.equal(fileText(home), before);
  assert.deepEqual(e.wanted, {name: 'B-x'});
  assert.equal(e.view, 'B-x');
  assert.deepEqual(e.status('preset'), {dirty: true, conflict: false, catching: false});
  assert.equal(e.submit('preset').fields.preset, 'B-x');
});

// 응답이 보류된 사이(화면은 요청을 보낸 것만 안다)에 이름 바꾸기 뒤의 일이 끝난 경우. 197fe363-1이 막은 길이 다시 열리지 않는지 본다.
for (const [until, expected] of [['옛 이름 재생성까지(옛·새 이름이 둘 다 있다)', 'B-review-new'], ['새 이름 삭제까지', 'B']]) {
  test(`9d780578-2 (라) 응답 보류 중 ${until} 끝난 뒤의 조회: 다시 생긴 옛 이름을 보지 않는다`, async () => {
    const home = homeWith(opsShaped(), 'kadan-screen-tables-');
    const e = editor(live(home), {name: 'B-x'});
    e.stage('worker', false, astra);
    let revision, reused;
    await withWall(home, async post => {
      e.renaming('B-x', 'B-review-new');
      revision = (await rename(post, home, 'B-x', 'B-review-new')).body.result.revision;
      others(home, 'other', ['preset', 'add', 'B-x'], {from: 'B-review-new', revision: fileJson(home).revision});
      reused = fileJson(home).presets['B-x'];
      if (expected === 'B') others(home, 'other', ['preset', 'remove', 'B-review-new'], {revision: fileJson(home).revision});
    });
    e.reread();
    assert.equal(e.view, expected);
    if (expected === 'B') {
      assert.equal(e.submit('preset'), null, 'preset-save 0건');
      assert.deepEqual(e.changed(), []);
      // 이미 활성 프리셋 보기로 돌아간 뒤 늦게 온 응답이 보기를 되살리지 않는다.
      e.renamed('B-x', 'B-review-new', revision);
      assert.equal(e.wanted, null);
      assert.equal(e.view, 'B');
      assert.equal(e.submit('preset'), null);
    } else {
      assert.equal(e.submit('preset').fields.preset, 'B-review-new', '저장은 이름을 바꾼 프리셋으로 간다(다시 생긴 B-x가 아니다)');
      e.renamed('B-x', 'B-review-new', revision);
      assert.equal(e.view, 'B-review-new');
      assert.equal(e.submit('preset').fields.preset, 'B-review-new');
    }
    assert.deepEqual(fileJson(home).presets['B-x'], reused, '다시 생긴 B-x의 값은 그대로다');
  });
}

// 응답이 보류된 사이에 화면이 이미 새 이름을 읽은 경우. 그 뒤에 옛 이름이 다른 프리셋으로 다시 생겨도 그쪽을 보지 않는다.
test('9d780578-2 (라) 응답 보류 중 새 이름을 읽은 뒤에 고친 변경안: 그 뒤 옛 이름이 다시 생겨도 새 이름에 남고 저장도 새 이름으로 간다', async () => {
  const home = homeWith(opsShaped(), 'kadan-screen-tables-');
  const e = editor(live(home), {name: 'B-x'});
  await withWall(home, async post => {
    e.renaming('B-x', 'B-review-new');
    const revision = (await rename(post, home, 'B-x', 'B-review-new')).body.result.revision;
    e.reread();
    assert.equal(e.view, 'B-review-new');
    // 응답은 아직이다. 새 이름을 보는 채로 고친다(변경안은 이름이 바뀐 뒤의 설정에서 시작한다).
    e.stage('worker', false, astra);
    others(home, 'other', ['preset', 'add', 'B-x'], {from: 'B-review-new', revision: fileJson(home).revision});
    const reused = fileJson(home).presets['B-x'];
    for (const round of [1, 2]) {
      e.reread();
      assert.equal(e.view, 'B-review-new', `다시 생긴 B-x를 보지 않는다(조회 ${round})`);
      assert.equal(e.submit('preset').fields.preset, 'B-review-new');
    }
    e.renamed('B-x', 'B-review-new', revision);
    assert.equal(e.view, 'B-review-new');
    const request = e.submit('preset');
    assert.equal(request.fields.preset, 'B-review-new');
    assert.equal((await post(request.path, request.fields)).status, 200);
    assert.deepEqual(fileJson(home).presets['B-review-new'].roles.worker, astra);
    assert.deepEqual(fileJson(home).presets['B-x'], reused, '다시 생긴 B-x의 값은 그대로다');
  });
});

test('9d780578-2 (라) 변경안 없이 응답 보류 중 옛 이름이 다시 생긴 조회: 최근 변경의 자기 이름 바꾸기를 따라 새 이름을 본다', async () => {
  const home = homeWith(opsShaped(), 'kadan-screen-tables-');
  const e = editor(live(home), {name: 'B-x'});
  let revision, reused;
  await withWall(home, async post => {
    e.renaming('B-x', 'B-review-new');
    revision = (await rename(post, home, 'B-x', 'B-review-new')).body.result.revision;
    others(home, 'other', ['preset', 'add', 'B-x'], {from: 'B-review-new', revision: fileJson(home).revision});
    reused = fileJson(home).presets['B-x'];
  });
  // 화면은 이름 바꾸기의 응답도, 그 사이의 조회도 받지 못했다. 처음 읽는 설정에 옛 이름(다른 프리셋)과 새 이름이 둘 다 있다.
  e.reread();
  assert.equal(e.view, 'B-review-new', '이름을 바꾼 프리셋을 본다(다시 생긴 B-x가 아니다)');
  e.stage('worker', false, astra);
  assert.equal(e.submit('preset').fields.preset, 'B-review-new');
  e.renamed('B-x', 'B-review-new', revision);
  e.reread();
  assert.equal(e.view, 'B-review-new');
  assert.equal(e.submit('preset').fields.preset, 'B-review-new');
  assert.deepEqual(fileJson(home).presets['B-x'], reused);
});

test('9d780578-1 (마) 한 조회 사이에 보던 프리셋이 지워지고 같은 이름·같은 값으로 다시 생기면: 활성 프리셋 보기로 돌아가고 변경안을 버린다', async () => {
  const home = homeWith(opsShaped(), 'kadan-screen-tables-');
  const e = editor(live(home), {name: 'B-x'});
  e.stage('worker', false, astra);
  const now = () => ({revision: fileJson(home).revision});
  // 검수자 재현: 복제 → B-x 삭제 → 복제본에서 같은 이름으로 다시 만듦. 화면은 그 사이 한 번도 읽지 못했다.
  others(home, 'other', ['preset', 'add', 'B-review-copy'], {from: 'B-x', ...now()});
  others(home, 'other', ['preset', 'remove', 'B-x'], now());
  others(home, 'other', ['preset', 'add', 'B-x'], {from: 'B-review-copy', ...now()});
  const reused = fileJson(home).presets['B-x'];
  assert.deepEqual(reused.roles, opsShaped().presets['B-x'].roles, '다시 만든 프리셋의 값이 같다(지문으로는 가려지지 않는다)');
  e.reread();
  assert.equal(e.view, 'B', '보기는 활성 프리셋이다(다시 생긴 B-x가 아니다)');
  assert.deepEqual(e.status('preset'), {dirty: false, conflict: false, catching: false});
  assert.deepEqual(e.changed(), []);
  assert.equal(e.submit('preset'), null, 'preset-save 요청 0건');
  assert.deepEqual(fileJson(home).presets['B-x'], reused, '새 B-x의 값은 그대로다');
  e.reread();
  assert.equal(e.view, 'B');
  assert.equal(e.submit('preset'), null);
});

test('9d780578-1 (마) 화면 밖에서 이름 바꾸기로 그 이름이 떠났다가 같은 이름이 다시 생긴 경우도 지워짐과 같다', () => {
  const home = homeWith(opsShaped(), 'kadan-screen-tables-');
  const e = editor(live(home), {name: 'B-x'});
  e.stage('worker', false, astra);
  const now = () => ({revision: fileJson(home).revision});
  others(home, 'other', ['preset', 'rename', 'B-x', 'B-moved'], now());
  others(home, 'other', ['preset', 'add', 'B-x'], {from: 'B-moved', ...now()});
  const reused = fileJson(home).presets['B-x'];
  e.reread();
  assert.equal(e.view, 'B');
  assert.equal(e.submit('preset'), null);
  assert.deepEqual(fileJson(home).presets['B-x'], reused);
});

test('9d780578-1 (바) 그 사이의 변경이 다른 프리셋의 것뿐이면 변경안이 남고 저장된다(거짓 막힘 없음)', async () => {
  const home = homeWith(opsShaped(), 'kadan-screen-tables-');
  const e = editor(live(home), {name: 'B-x'});
  e.stage('worker', false, astra);
  const now = () => ({revision: fileJson(home).revision});
  // 다른 프리셋을 만들고 지우고 이름을 바꾸고, 활성 프리셋의 값을 바꾼다. B-x의 사건은 없다.
  others(home, 'other', ['preset', 'add', '딴-1'], {from: 'B-x', ...now()});
  others(home, 'other', ['preset', 'rename', '딴-1', '딴-2'], now());
  others(home, 'other', ['preset', 'remove', '딴-2'], now());
  others(home, 'other', ['set', 'reviewer'], {...gem, ...now()});
  e.reread();
  assert.equal(e.view, 'B-x');
  assert.deepEqual(e.changed(), ['worker']);
  assert.deepEqual(e.status('preset'), {dirty: true, conflict: false, catching: false});
  const request = e.submit('preset');
  assert.equal(request.ok, true);
  assert.equal(request.fields.preset, 'B-x');
  const response = await withWall(home, post => post(request.path, request.fields));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(fileJson(home).presets['B-x'].roles.worker, astra);
  // 여러 주기에 걸쳐 변경이 10건을 넘어도, 주기마다 확인한 버전을 올리므로 막히지 않는다.
  const second = homeWith(opsShaped(), 'kadan-screen-tables-');
  const r = editor(live(second), {name: 'B-x'});
  r.stage('worker', false, astra);
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 5; i++)
      others(second, 'other', ['set', 'reviewer'], {...(i % 2 ? gem : astra), revision: fileJson(second).revision});
    r.reread();
    assert.deepEqual(r.status('preset'), {dirty: true, conflict: false, catching: false}, String(round));
  }
  assert.equal(r.submit('preset').ok, true);
});

test('9d780578-1 (사) 최근 변경이 그 구간을 다 덮지 못하면(삭제 여부 모름): 변경안은 남고 저장은 기존 충돌과 같은 길로 막힌다', () => {
  const home = homeWith(opsShaped(), 'kadan-screen-tables-');
  const e = editor(live(home), {name: 'B-x'});
  e.stage('worker', false, astra);
  // 한 조회 사이에 설정 변경이 11건(화면이 받는 최근 변경은 10건): 구간의 첫 사건이 보이지 않는다.
  for (let i = 0; i < 11; i++)
    others(home, 'other', ['set', 'reviewer'], {...(i % 2 ? gem : astra), revision: fileJson(home).revision});
  assert.equal(recent(home).length, 10);
  e.reread();
  assert.equal(e.view, 'B-x', '버리지 않는다');
  assert.deepEqual(e.changed(), ['worker']);
  assert.deepEqual(e.status('preset'), {dirty: true, conflict: true, catching: false});
  assert.deepEqual(e.request('preset'), {ok: false, code: 'conflict'});
  // 다음 조회에도 그 구간은 여전히 모른다(확인한 버전을 올리지 않았다).
  e.reread();
  assert.deepEqual(e.request('preset'), {ok: false, code: 'conflict'});
  // 위 표의 저장은 막히지 않는다.
  e.stage('watch', false, luna);
  assert.equal(e.request('machine').ok, true);
  // 사건을 남기지 않은 변경(구간에 빈 버전)도 모름이다.
  const quiet = homeWith(opsShaped(), 'kadan-screen-tables-');
  const q = editor(live(quiet), {name: 'B-x'});
  q.stage('worker', false, astra);
  runnersCommand(['set', 'reviewer'], {...gem, reason: '사건 없는 변경', revision: fileJson(quiet).revision}, {home: quiet, by: 'x', record: () => {}});
  q.reread();
  assert.deepEqual(q.request('preset'), {ok: false, code: 'conflict'});
});

test('S9 비교 모드의 표 잠금: 아래 표는 보고 있는 프리셋이 비교 목록에 있을 때만, 위 표는 machine이 없고 활성 프리셋이 목록에 있을 때만 잠긴다', () => {
  const on = comparing(machineShaped()), old = comparing(opsShaped());
  // 비교 목록은 B, B-x.
  assert.equal(T.compareLocksTable(on, 'preset', 'B'), true);
  assert.equal(T.compareLocksTable(on, 'preset', 'B-x'), true);
  assert.equal(T.compareLocksTable(on, 'preset', 'x-루프'), false, '목록 밖 프리셋을 보면 열려 있다');
  assert.equal(T.compareLocksTable(on, 'machine', 'B'), false, 'machine이 있으면 위 표는 열려 있다');
  assert.equal(T.compareLocksTable(old, 'machine', 'x-루프'), true, 'machine이 없으면 활성 프리셋(B)이 목록에 있어 잠긴다');
  assert.equal(T.compareLocksTable({...old, activePreset: 'x-루프'}, 'machine', 'B'), false);
  assert.equal(T.compareLocksTable(machineShaped(), 'preset', 'B'), false, '비교가 꺼져 있으면 잠기지 않는다');
  assert.equal(T.compareLocksTable(opsShaped(), 'machine', 'B'), false);
});

test('S9 비교 모드 중: 서버가 잠근 프리셋의 아래 표 저장은 거절하고, machine 있는 설정의 위 표 저장은 받는다(화면 판정과 같다)', async () => {
  const home = homeWith(comparing(machineShaped()), 'kadan-screen-tables-');
  const e = editor(live(home));
  e.stage('worker', false, opus);
  e.stage('watch', false, luna);
  await withWall(home, async post => {
    const lower = e.request('preset');
    const refused = await post(lower.path, lower.fields);
    assert.equal(refused.status, 409);
    assert.match(refused.body, /비교 중인 프리셋 B/);
    const upper = e.request('machine');
    assert.equal((await post(upper.path, upper.fields)).status, 200);
  });
  assert.deepEqual(fileJson(home).machine.roles.watch, luna);
  // 목록 밖 프리셋(x-루프)을 보고 고친 저장은 비교 중에도 받는다.
  const second = homeWith(comparing(machineShaped()), 'kadan-screen-tables-');
  const r = editor(live(second), {name: 'x-루프'});
  r.stage('worker', false, astra);
  const request = r.request('preset');
  assert.equal((await withWall(second, post => post(request.path, request.fields))).status, 200);
  assert.deepEqual(fileJson(second).presets['x-루프'].roles.worker, astra);
});

test('S15 옛 대시보드(runnerSlots 2 미만·모름)·비울 수 없는 자리: 위 표의 저장 요청을 만들지 않고 이유를 코드로 돌려준다', () => {
  const e = editor(() => machineShaped());
  e.stage('watch', false, luna);
  for (const level of [undefined, null, 1, '3', 1.5]) assert.deepEqual(e.request('machine', level), {ok: false, code: 'server-too-old'}, String(level));
  for (const level of [2, 3]) assert.equal(e.request('machine', level).ok, true, String(level));
  // 아래 표의 저장은 대시보드 단계와 무관하다(preset-save는 예전부터 있다).
  e.stage('worker', false, opus);
  assert.equal(e.request('preset', undefined).ok, true);
  // machine 없는 설정의 위 표 저장도 preset-save라 단계를 보지 않는다.
  const old = editor(() => opsShaped());
  old.stage('watch', false, luna);
  assert.equal(old.request('machine', undefined).ok, true);
  // 시니어를 0명으로 지운 변경안: 어느 자리인지와 함께 거절한다.
  const s = editor(() => machineShaped());
  for (const _ of machineShaped().machine.roles.senior) s.stage('senior', true, luna, 'remove:1');
  assert.deepEqual(s.request('machine'), {ok: false, code: 'cannot-clear', roles: ['senior']});
});

test('S17 서버 단계 RUNNER_SLOTS_LEVEL은 3이고(화면에 기계 공통 저장 줄이 있는 단계), 화면이 machine-save를 부르는 문턱은 2 그대로다', () => {
  assert.equal(RUNNER_SLOTS_LEVEL, 3);
  assert.equal(captureRuntimeVersion().runnerSlots, 3);
  assert.equal(T.MACHINE_WRITE_LEVEL, 2);
  const source = fs.readFileSync(new URL('../src/runner-slots.mjs', import.meta.url), 'utf8');
  assert.ok(source.includes('3 = 화면에 기계 공통 저장 줄이 있는 단계(이주 명령 `runners migrate`의 대시보드 조건)'));
});

test('S18 화면 파일에 as any·@ts-ignore가 없고, 위 표의 저장 주소는 요청을 만드는 순수 함수 파일 한 곳에만 있다', () => {
  const read = name => fs.readFileSync(gui(name), 'utf8');
  const files = ['machine-draft.ts', 'preset-draft.ts', 'runner-draft.ts', 'revert.ts', 'launch-origin.ts', 'pages/PresetEditor.tsx',
    'pages/RunnerSummary.tsx', 'pages/Runners.tsx', 'pages/RecentChanges.tsx', 'pages/RunnerForm.tsx', 'pages/PresetManager.tsx'];
  for (const file of files) assert.doesNotMatch(read(file), /\bas any\b|@ts-ignore|@ts-expect-error/, file);
  assert.match(read('machine-draft.ts'), /\/runners\/machine-save/);
  for (const file of files.filter(name => name.startsWith('pages/'))) assert.doesNotMatch(read(file), /machine-save/, file);
  // 편집기는 표 단위 저장 요청(tableSave)으로 보낸다.
  assert.match(read('pages/PresetEditor.tsx'), /tableSave\(/);
});
