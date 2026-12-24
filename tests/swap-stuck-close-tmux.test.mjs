// 실제 `kadan swap` 명령(격리 홈·격리 tmux·가짜 실행기)으로 책임을 넘긴 뒤 갇힌 인계(TODO-924)와
// 자동 전달 도중 인계(TODO-949)를 재현한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {WorkStore} from '../src/work-store.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {hasTmux, swapRig, IDLE} from './helpers/swap-rig.mjs';

delete process.env.TMUX;delete process.env.TMUX_PANE;
const options = {skip: !hasTmux, timeout: 90_000};
const OLD = 'qa-감독', NEXT = 'qa-감독-2', THIRD = 'qa-감독-3', WORKER = 'qa-작업자', TOP = 'qa-상위', WORK = 'qa/work';
const DONE = /인계 전환 완료/;
const setup = async (before = () => {}) => {
  const rig = swapRig({parents: {[WORKER]: OLD, [OLD]: TOP, [TOP]: '@user'}, by: TOP});
  await rig.start(OLD, IDLE, 'conductor');
  before(rig);
  const s = await rig.prepareSwap(OLD, NEXT);
  rig.status = () => rig.json(['swap', 'status', s.id]);
  rig.refused = (command, why) => {
    const r = rig.raw(['swap', command, s.id, ...(command === 'finish' ? ['--timeout', '0'] : [])]);
    assert.notEqual(r.status, 0, r.stdout); assert.match(r.stderr, why);
  };
  // 후임 창에 사람이 입력하는 중이라 편지가 붙기 전에 멈춘 상태.
  rig.held = () => { rig.typing(NEXT); rig.refused('finish', /사람이 이 창에서 최근 입력/); assert.equal(rig.status().phase, 'stopped'); };
  rig.kill = role => assert.equal(rig.tmux('kill-session', '-t', `=kadan-${role}`).status, 0);
  return {rig, s};
};

test('TODO-924 실제 swap: 편지 전에 후임이 재시작되면 finish가 새 세대에 한 번 보내고 닫는다', options, async () => {
  const {rig, s} = await setup();
  try {
    rig.held();
    rig.run(['stop', NEXT]);
    await rig.start(NEXT, IDLE, 'conductor');
    assert.equal(rig.finish(s).phase, 'complete');
    assert.equal(rig.mails(NEXT, DONE).length, 1);
    assert.equal(rig.received(NEXT).split('인계 전환 완료').length - 1, 1, '화면에도 한 번');
    assert.equal(rig.finish(s).phase, 'complete');
    assert.equal(rig.mails(NEXT, DONE).length, 1);
  } finally { rig.cleanup(); }
});

test('TODO-924 실제 swap: 보류가 아닌 전송 전 거절(시작 기록과 PID가 다름)도 기록이 맞으면 같은 finish로 닫힌다', options, async () => {
  const {rig, s} = await setup();
  try {
    const start = rig.ledger().findLast(e => e.kind === 'start' && e.role === NEXT), {t, ...row} = start;
    appendLedger({...row, panePid: '999999'}, rig.home); // 살아 있는 후임과 어긋난 시작 기록
    rig.refused('finish', /다른 프로세스/);
    assert.equal(rig.alive(OLD), false);
    assert.equal(rig.mails(NEXT, DONE).length, 0);
    appendLedger(row, rig.home);
    assert.equal(rig.finish(s).phase, 'complete');
    assert.equal(rig.mails(NEXT, DONE).length, 1);
  } finally { rig.cleanup(); }
});

test('TODO-924 실제 swap: 편지 전에 후임이 사라지면 abort가 후임 없이 닫고, 안내대로 새 후임에게 다시 넘길 수 있다', options, async () => {
  // 선임이 맡았던 업무와 살아 있는 다른 감독의 업무.
  const {rig, s} = await setup(async ({home}) => {
    for (const key of [WORK, 'qa/other']) new WorkStore(home).create({key, title: '업무', goal: '목표', scope: '범위',
      acceptance: '조건', owner: key === WORK ? OLD : TOP, repoPath: home});
  });
  try {
    rig.held();
    rig.refused('abort', /후임이 살아 있어/);
    rig.kill(NEXT);
    rig.refused('finish', /PID 불일치/);
    const table = fs.readFileSync(rig.graph, 'utf8');
    const closed = rig.json(['swap', 'abort', s.id]);
    assert.equal(closed.phase, 'aborted');
    assert.deepEqual(closed.closedWithoutSuccessor, {sourceAlive: false,
      hierarchy: {successorParent: TOP, children: [WORKER], sourceListed: false}, ownerlessWorks: [WORK]});
    assert.match(closed.warning, /후임 없이 닫음/);
    assert.deepEqual(rig.status().closedWithoutSuccessor, closed.closedWithoutSuccessor, '나중에 status로도 보인다');
    assert.equal(fs.readFileSync(rig.graph, 'utf8'), table);
    assert.deepEqual([rig.alive(OLD), rig.alive(NEXT), rig.mails(NEXT, DONE).length], [false, false, 0]);
    // 안내한 다음 명령: 사라진 후임을 선임으로 삼아 새 후임에게 넘긴다.
    const again = rig.json(['swap', NEXT, '--source-ended', '--manual', '--to', THIRD, '--at-boundary', '--hierarchy', rig.graph,
      '--context', rig.context]);
    assert.deepEqual([again.phase, again.from, again.to], ['prepared', NEXT, THIRD]);
  } finally { rig.cleanup(); }
});

test('TODO-949 실제 swap: 자동 전달 도중 감독을 인계하면 왕복이 이어지고 최종 통지는 후임에게 한 번 간다', options, async () => {
  const REVIEWER = 'qa-검수자';
  const rig = swapRig({parents: {[WORKER]: OLD, [REVIEWER]: OLD, [OLD]: TOP, [TOP]: '@user'}, by: TOP});
  const NOTICE = /자동 전달 결과: qa\/work \/ pass/;
  // 역할이 결과 파일·보고·완료 마커를 남기고, 감독이 다음 한 걸음을 돌린다.
  const answer = async (role, outcome, by) => {
    const {current} = rig.json(['work', 'auto-show', WORK], by);
    assert.equal(current.role, role);
    fs.writeFileSync(rig.card(current.key).resultPath, `${outcome}\n`);
    rig.run(['work', 'auto-report', WORK, '--execution', current.key, '--outcome', outcome], role);
    await rig.screen(role, `${['KADAN:DONE', current.key.split('/')[1], 'ok'].join(' ')}\n❯ \n`);
    return rig.json(['work', 'auto-step', WORK], by);
  };
  try {
    await rig.start(OLD, IDLE, 'conductor');
    await rig.start(WORKER);
    await rig.start(REVIEWER, IDLE, 'reviewer');
    rig.run(['work', 'create', WORK, '--title', '왕복', '--goal', '목표', '--scope', '범위', '--acceptance', '조건', '--owner', OLD,
      '--board', 'qa', '--repo-path', rig.home], OLD);
    for (const id of ['implementation', 'review']) {
      fs.writeFileSync(`${rig.home}/${id}.md`, `# ${id}\n\n## 읽고 시작할 것\n- ${rig.context} — 기준\n`);
      rig.run(['card', 'create', `qa/${id}`, '--source', `${rig.home}/${id}.md`, '--repo-path', rig.home], OLD);
      rig.run(['card', 'update', `qa/${id}`, '--revision', '1', '--status', 'ready', '--scope', '격리 시험', '--note', '승인'], OLD);
    }
    rig.run(['work', 'auto-configure', WORK, '--revision', '1', '--implementation', 'qa/implementation', '--review', 'qa/review',
      '--worker', WORKER, '--reviewer', REVIEWER, '--notify', OLD], OLD);
    assert.equal(rig.json(['work', 'auto-step', WORK], OLD).status, 'waiting');
    const s = await rig.prepareSwap(OLD, NEXT);
    assert.equal(rig.finish(s).phase, 'complete');
    assert.equal(rig.alive(OLD), false);
    // 후임이 업무 차례를 자기 이름으로 옮겨도 왕복은 멈추지 않는다.
    const work = rig.json(['work', 'show', WORK]);
    assert.deepEqual([work.owner, work.effectiveOwner], [OLD, NEXT]);
    rig.run(['work', 'update', WORK, '--revision', String(work.revision), '--turn-owner', NEXT, '--note', '이어받음'], NEXT);
    const review = await answer(WORKER, 'implemented', NEXT);
    assert.deepEqual([review.status, review.phase], ['waiting', 'review'], review.reason);
    const end = await answer(REVIEWER, 'pass', NEXT);
    assert.deepEqual([end.status, end.notification.status], ['pass', 'sent'], JSON.stringify(end.notification));
    rig.json(['work', 'auto-step', WORK], NEXT);
    assert.deepEqual([rig.mails(OLD, NOTICE).length, rig.mails(NEXT, NOTICE).length], [0, 1]);
    assert.equal(rig.received(NEXT).split('자동 전달 결과: qa/work').length - 1, 1);
  } finally { rig.cleanup(); }
});
