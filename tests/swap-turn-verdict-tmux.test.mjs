// 실제 `kadan swap` 명령(격리 홈·격리 tmux·가짜 실행기)으로 인계 뒤 업무 차례(12-25 F01), 검수 판정(12-25 F14),
// 머지 판정(12-25 F17), 떠 있는 다른 검수자에게 넘긴 뒤의 머지 판정(TODO-065)을 재현한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {buildCardCenter} from '../src/card-center.mjs';
import {taskIdentity} from '../src/task-identity.mjs';
import {heldRoles} from '../src/hierarchy-prune.mjs';
import {setRepoPolicy} from '../src/autopilot-repo-policy.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {operationsFlowDetail} from '../src/operations-flow.mjs';
import {createDashboardTodayReader} from '../src/dashboard-today.mjs';
import {withEffectiveOwner} from '../src/handover-state.mjs';
import {buildSupervisorScope} from '../src/watch-scope.mjs';
import {hasTmux, swapRig, IDLE} from './helpers/swap-rig.mjs';

delete process.env.TMUX;delete process.env.TMUX_PANE;
const options = {skip: !hasTmux, timeout: 120_000};
const TOP = 'qa-상위', OLD = 'qa-감독', NEXT = 'qa-감독-2', WORKER = 'qa-작업자', WORK = 'qa/work';

const centerOf = rig => {
  const cards = new CardStore(rig.home).list(), entries = rig.ledger();
  return {cards, entries, center: buildCardCenter({cards, entries, tree: [], runtimeKnown: false})};
};
const createWork = (rig, owner) => new WorkStore(rig.home).create({key: WORK, title: '업무', goal: '목표', scope: '범위',
  acceptance: '조건', owner, repoPath: fs.realpathSync.native(rig.home)});
const changeWork = (rig, action, fields) => {
  const works = new WorkStore(rig.home);
  return works.change(WORK, action, fields, {revision: works.get(WORK).revision, by: TOP, note: '시험'});
};

// 이미 떠 있는 후임에게 끝까지 넘긴다(`kadan swap --existing`).
function swapToLive(rig, from, to) {
  const s = rig.json(['swap', from, '--manual', '--to', to, '--existing', '--at-boundary',
    '--hierarchy', rig.graph, '--context', rig.context]);
  const receipt = path.join(rig.home, `receipt-${s.id}.json`);
  fs.writeFileSync(receipt, JSON.stringify({taskIds: s.taskIds, evidencePaths: [rig.context], nextAction: '이어서'}));
  rig.json(['swap', 'accept', s.id, '--receipt', receipt], to);
  assert.equal(rig.finish(s).phase, 'routes-pending');
  const hash = createHash('sha256').update(fs.readFileSync(rig.graph)).digest('hex');
  appendLedger({kind: 'hierarchy-loaded', path: rig.graph, hash, pid: process.pid}, rig.home);
  assert.equal(rig.finish(s).phase, 'complete');
}

// 감시 순회를 가짜 시계로 20분 돌린다. 원장·관계표·업무·카드는 실제 swap이 남긴 것이고 알림·기록은 배열에만 쌓는다.
async function watchIdle(rig) {
  const base = Date.now(), entries = rig.ledger(), controller = new AbortController(), idle = [];
  const parents = new Map(Object.entries(JSON.parse(fs.readFileSync(rig.graph, 'utf8'))));
  const pids = new Map(entries.filter(e => e.kind === 'start').map(e => [e.role, e.panePid]));
  const live = [...pids].filter(([role]) => rig.alive(role)).map(([role, pid]) => ({session: `kadan-${role}`, pid}));
  // 업무는 운영 감시기와 같은 요약(listWatch)으로 읽는다.
  const works = new WorkStore(rig.home).listWatch(), cards = new CardStore(rig.home).list();
  let minute = 0;
  await runWatch({signal: controller.signal, intervalMs: 60_000, stallN: 2, stallAfterMs: 300_000, idleMs: 15 * 60_000,
    parents, routes: new Map(), superRole: TOP, now: () => base + minute * 60_000,
    floor: {list: () => live, read: () => 'frozen screen', alive: () => true},
    readEntries: () => entries, readCards: () => cards, readWorks: () => works, readDecisions: () => [],
    sendAlert: () => {}, sendNudge: () => {}, print: () => {}, spawn: () => ({status: 0, stdout: ''}),
    record: e => {
      entries.push({...e, t: new Date(base + minute * 60_000).toISOString()});
      if (e.kind === 'alert' && !e.resolved && e.alertKind === '놀고 있음') idle.push(e);
    },
    sleep: async () => { if (++minute >= 20) controller.abort(); }});
  return idle;
}

test('12-25 F01 실제 swap: 차례를 맡은 하위 감독을 인계하면 감시·든 일·결과 우편의 차례가 후임을 따라간다', options, async () => {
  const rig = swapRig({parents: {[WORKER]: OLD, [OLD]: TOP, [TOP]: '@user'}, by: TOP}), works = new WorkStore(rig.home);
  const held = () => {
    const {cards, entries, center} = centerOf(rig);
    return heldRoles({displayed: center.cards, works: works.list(), entries, identity: taskIdentity(cards)});
  };
  try {
    await rig.start(TOP, IDLE, 'super');
    await rig.start(OLD, IDLE, 'conductor');
    await rig.start(WORKER);
    createWork(rig, TOP);
    const card = rig.assign('card-impl', WORKER);
    changeWork(rig, 'link', {execution: card, phase: 'implementation', round: 1});
    rig.run(['done', WORKER, 'card-impl', 'ok']);
    changeWork(rig, 'update', {turnOwner: OLD});
    const stored = works.get(WORK);
    rig.beforeTransfer = () => assert.deepEqual([held().has(OLD), held().has(NEXT)], [true, false], '확정 전에는 선임');
    const s = await rig.prepareSwap(OLD, NEXT);
    assert.equal(rig.finish(s).phase, 'complete');
    // 셋을 한꺼번에 본다: 한 곳이 틀려도 나머지 결과가 실패 출력에 남는다.
    const idle = await watchIdle(rig), holders = held();
    assert.deepEqual(works.get(WORK), stored, '저장된 업무는 그대로다');
    rig.run(['mail', TOP, '--work', WORK, '결과 보고'], NEXT);
    assert.deepEqual({
      idle: [...new Set(idle.map(e => e.role))], outside: idle.some(e => JSON.stringify(e).includes(`"${OLD}"`)),
      held: [holders.has(OLD), holders.has(NEXT)], turnAfterMail: works.get(WORK).turnOwner,
    }, {idle: [NEXT], outside: false, held: [false, true], turnAfterMail: TOP});
  } finally { rig.cleanup(); }
});

// 차례를 맡은 감독이 넘겼다가 새로 떠서 되받으면 이름은 처음과 같지만 차례가 붙은 시각은 되받은 시각이다(TODO-1010).
// 처음 지정한 시각으로 두면 새로 뜬 세션보다 앞서 이전 세대의 차례로 읽히고, 감시가 그 감독을 놓친다.
test('TODO-1010 실제 swap 왕복: 차례를 되받은 감독이 감시 범위에 남는다', options, async () => {
  const lead = 'qa-감독', heir = 'qa-감독-2';
  const rig = swapRig({parents: {[WORKER]: lead, [lead]: TOP, [TOP]: '@user'}, by: TOP});
  try {
    await rig.start(TOP, IDLE, 'super');
    await rig.start(lead, IDLE, 'conductor');
    await rig.start(WORKER);
    createWork(rig, TOP);
    const card = rig.assign('card-impl', WORKER);
    changeWork(rig, 'link', {execution: card, phase: 'implementation', round: 1});
    rig.run(['done', WORKER, 'card-impl', 'ok']);
    rig.json(['work', 'update', WORK, '--revision', String(new WorkStore(rig.home).get(WORK).revision),
      '--turn-owner', lead, '--note', '맡김']);
    const scope = () => {
      const {cards, entries} = centerOf(rig);
      const parents = new Map(Object.entries(JSON.parse(fs.readFileSync(rig.graph, 'utf8'))));
      const works = new WorkStore(rig.home).listWatch().map(w => withEffectiveOwner(w, entries));
      const holder = works[0].turnOwner;
      return [holder, buildSupervisorScope(cards, entries, parents, works).sessions.has(`kadan-${holder}`)];
    };
    const seen = {'인계 전': scope()};
    assert.equal(rig.finish(await rig.prepareSwap(lead, heir)).phase, 'complete');
    seen['넘긴 뒤'] = scope();
    await rig.start(lead, IDLE, 'conductor');
    swapToLive(rig, heir, lead);
    seen['되받은 뒤'] = scope();
    assert.deepEqual(seen, {'인계 전': [lead, true], '넘긴 뒤': [heir, true], '되받은 뒤': [lead, true]});
    assert.deepEqual([...new Set((await watchIdle(rig)).map(e => e.role))], [lead]);
  } finally { rig.cleanup(); }
});

// 인계의 선임·후임은 늘 자유 세션이 아닌 시작 기록이 있어, 자유 세션 이름 검사는 업무 차례를 보기 전에 거절한다(TODO-1009).
test('TODO-1009 실제 swap: 차례를 인계한 선임과 받은 후임의 이름으로는 자유 세션을 띄울 수 없다', options, async () => {
  const lead = 'qa-lead', heir = 'qa-lead-2', rig = swapRig({parents: {[lead]: TOP, [TOP]: '@user'}, by: TOP});
  const refusal = role => rig.raw(['solo', '--name', role, '--hidden', '--cmd', 'claude --model fake-model']);
  try {
    await rig.start(lead, IDLE, 'conductor');
    createWork(rig, TOP);
    changeWork(rig, 'update', {turnOwner: lead});
    assert.equal(rig.finish(await rig.prepareSwap(lead, heir)).phase, 'complete');
    rig.run(['stop', heir]);
    // 관계표에 남은 줄 때문이 아님을 보이려고 두 이름을 모두 뺀 표로 바꾼다.
    fs.writeFileSync(rig.graph, JSON.stringify({[TOP]: '@user'}));
    for (const role of [lead, heir]) {
      const {status, stderr} = refusal(role);
      assert.equal(status, 2, stderr);
      assert.match(stderr, /자유 세션이 아닌 프로필로 쓴 적이 있는 이름이다/, role);
      assert.equal(rig.alive(role), false);
    }
  } finally { rig.cleanup(); }
});

for (const [name, close] of [
  ['카드 닫기', (rig, key) => rig.json(['card', 'update', key, '--revision', String(rig.card(key).revision), '--status', 'done', '--note', '닫음'])],
  ['메모', (rig, key) => rig.json(['card', 'note', key, '--revision', String(rig.card(key).revision), '--note', '메모'])],
]) {
  test(`12-25 F14 실제 swap: changes를 등록한 검수자를 인계하고 후임이 완료한 뒤 ${name}: 판정이 남는다`, options, async () => {
    const reviewer = 'qa-검수자', heir = 'qa-검수자-2';
    const rig = swapRig({parents: {[reviewer]: OLD, [OLD]: '@user'}, by: OLD});
    const observe = () => {
      const url = new URL('http://localhost/api/dashboard/today');
      url.searchParams.append('project', fs.realpathSync.native(rig.home));
      const today = createDashboardTodayReader(rig.home, {listSessions: () => []})(url);
      const flow = operationsFlowDetail(rig.home, WORK);
      return {next: flow.followup.label, quality: flow.executions.at(-1).quality, today: today.open.items[0].stage?.label};
    };
    try {
      await rig.start(reviewer, IDLE, 'reviewer');
      createWork(rig, OLD);
      const key = rig.assign('card-review', reviewer);
      changeWork(rig, 'link', {execution: key, phase: 'review', round: 1});
      const card = rig.card(key);
      fs.writeFileSync(card.resultPath, '결과');
      rig.json(['card', 'report', key, '--revision', String(card.revision), '--outcome', 'changes'], reviewer);
      const s = await rig.prepareSwap(reviewer, heir);
      assert.equal(rig.finish(s).phase, 'complete');
      rig.run(['done', heir, 'card-review', 'ok']);
      const expected = {next: '수정 연결 대기', quality: 'changes', today: '수정 필요'};
      assert.deepEqual(observe(), expected, '닫기 전');
      close(rig, key);
      assert.equal(new CardStore(rig.home).get(key).role, heir, '저장할 때 담당이 후임으로 적힌다');
      assert.deepEqual(observe(), expected, `${name} 뒤`);
    } finally { rig.cleanup(); }
  });
}

const HEAD = 'a'.repeat(40), GH = 'acme/app', CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
// 진짜 CLI로 [merge-check 결과, merge-gate 판정]을 읽는다. PR 자료는 고정한 가짜 입력이라 GitHub를 부르지 않는다.
function mergeVerdicts(rig) {
  const input = JSON.stringify({files: [{filename: 'src/a.mjs', status: 'modified'}],
    requiredChecks: [{name: 'ci', state: 'SUCCESS', bucket: 'pass'}],
    repo: {mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true},
    pr: {url: `https://github.com/${GH}/pull/7`, number: 7, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN', headRefOid: HEAD, baseRefName: 'main', changedFiles: 1}});
  const gate = spawnSync(process.execPath, [CLI, 'merge-gate', WORK, '--json'],
    {env: rig.env, input, encoding: 'utf8', timeout: 20_000});
  return [/^결과: (.*)$/m.exec(rig.run(['merge-check', WORK, '--head', HEAD]))[1],
    JSON.parse(gate.stdout || JSON.stringify({verdict: gate.stderr})).verdict];
}
for (const [outcome, expected] of [['changes', ['같은 커밋 검수 changes', 'reject']], ['pass', ['같음', 'pass']]]) {
  for (const [name, status] of [['카드 닫기', ['--status', 'done']], ['메모', []]]) {
    test(`12-25 F17 실제 swap: ${outcome}를 등록한 검수자를 인계해도 머지 판정이 남는다(${name})`, options, async () => {
      const reviewer = 'qa-검수자', heir = 'qa-검수자-2', other = 'qa-다른검수자';
      const rig = swapRig({parents: {[reviewer]: OLD, [other]: OLD, [OLD]: '@user'}, by: OLD});
      const report = (key, role, value) => {
        const card = rig.card(key);
        fs.writeFileSync(card.resultPath, '결과');
        rig.json(['card', 'report', key, '--revision', String(card.revision), '--outcome', value, '--sha', HEAD], role);
      };
      try {
        for (const args of [['init', '--quiet'], ['remote', 'add', 'origin', `https://github.com/${GH}.git`]]) {
          assert.equal(spawnSync('git', ['-C', rig.home, ...args]).status, 0);
        }
        await rig.start(reviewer, IDLE, 'reviewer');
        createWork(rig, OLD);
        setRepoPolicy(rig.home, {repo: GH, deployBranch: '없음', nightMerge: '허용', by: 'test', record: () => {}});
        const key = rig.assign('card-review', reviewer);
        changeWork(rig, 'link', {execution: key, phase: 'review', round: 1});
        // changes를 잃으면 다른 검수자의 pass만 남아 통과로 보인다.
        if (outcome === 'changes') {
          await rig.start(other, IDLE, 'reviewer');
          const second = rig.assign('card-other', other);
          changeWork(rig, 'link', {execution: second, phase: 'review', round: 1});
          report(second, other, 'pass');rig.run(['done', other, 'card-other', 'ok']);
        }
        report(key, reviewer, outcome);
        const seen = {'인계 전': mergeVerdicts(rig)};
        assert.equal(rig.finish(await rig.prepareSwap(reviewer, heir)).phase, 'complete');
        seen['인계 직후'] = mergeVerdicts(rig);
        rig.run(['done', heir, 'card-review', 'ok']);
        seen['후임 완료 뒤'] = mergeVerdicts(rig);
        rig.json(['card', status.length ? 'update' : 'note', key, '--revision', String(rig.card(key).revision),
          ...status, '--note', '시험']);
        assert.equal(new CardStore(rig.home).get(key).role, heir, '저장할 때 담당이 후임으로 적힌다');
        seen[`${name} 뒤`] = mergeVerdicts(rig);
        assert.deepEqual(seen, Object.fromEntries(Object.keys(seen).map(step => [step, expected])));
      } finally { rig.cleanup(); }
    });
  }
}

// 이미 떠 있는 다른 검수자를 후임으로 받는 인계. 두 순서 모두 미해결 changes가 관문을 막아야 한다(TODO-065, PR 3).
for (const [name, order] of [['후임 changes 뒤 선임 pass', ['heir', 'from']], ['선임 changes 뒤 후임 pass', ['from', 'heir']]]) {
  test(`TODO-065 실제 swap --existing: ${name}: 넘긴 뒤에도 미해결 changes가 머지를 막는다`, options, async () => {
    const role = {from: 'qa-검수자', heir: 'qa-다른검수자'}, key = {};
    const rig = swapRig({parents: {[role.from]: OLD, [role.heir]: OLD, [OLD]: '@user'}, by: OLD});
    const blocked = ['같은 커밋 검수 changes', 'reject'];
    try {
      for (const args of [['init', '--quiet'], ['remote', 'add', 'origin', `https://github.com/${GH}.git`]]) {
        assert.equal(spawnSync('git', ['-C', rig.home, ...args]).status, 0);
      }
      createWork(rig, OLD);
      setRepoPolicy(rig.home, {repo: GH, deployBranch: '없음', nightMerge: '허용', by: 'test', record: () => {}});
      for (const who of ['from', 'heir']) {
        await rig.start(role[who], IDLE, 'reviewer');
        key[who] = rig.assign(`card-${who}`, role[who]);
        changeWork(rig, 'link', {execution: key[who], phase: 'review', round: 1});
      }
      for (const [i, who] of order.entries()) {
        const card = rig.card(key[who]);
        fs.writeFileSync(card.resultPath, '결과');
        rig.json(['card', 'report', card.key, '--revision', String(card.revision),
          '--outcome', i ? 'pass' : 'changes', '--sha', HEAD], role[who]);
      }
      rig.run(['done', role.heir, 'card-heir', 'ok']);
      const seen = {'인계 전': mergeVerdicts(rig)};
      swapToLive(rig, role.from, role.heir);
      seen['인계 직후'] = mergeVerdicts(rig);
      rig.run(['done', role.heir, 'card-from', 'ok']);
      rig.json(['card', 'update', key.from, '--revision', String(rig.card(key.from).revision), '--status', 'done', '--note', '닫음']);
      seen['완료·카드 닫기 뒤'] = mergeVerdicts(rig);
      assert.deepEqual(seen, {'인계 전': blocked, '인계 직후': blocked, '완료·카드 닫기 뒤': blocked});
    } finally { rig.cleanup(); }
  });
}
