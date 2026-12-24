// 실제 `kadan swap` 명령(격리 홈·격리 tmux·가짜 실행기)으로 감독 인계 뒤 업무 책임(F29)과 오래된 미확정 재안내(F19)를 재현한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {readMailBody} from '../src/ledger.mjs';
import {runStaleNotices} from '../src/watch-stale-notice.mjs';
import {hasTmux, swapRig, IDLE} from './helpers/swap-rig.mjs';

delete process.env.TMUX;delete process.env.TMUX_PANE;
const options = {skip: !hasTmux, timeout: 90_000};
const OLD = 'qa-감독', NEXT = 'qa-감독-2', WORKER = 'qa-작업자', WORK = 'qa/work';
const parents = () => ({[WORKER]: OLD, [OLD]: 'qa-상위', 'qa-상위': '@user'});

test('F29 실제 swap: 작업자 우편의 회신 대상(완료 통지 수신자)과 책임 owner, 후임의 프로필이 확정 뒤에만 후임이 된다', options, async () => {
  const rig = swapRig({parents: parents(), by: 'qa-상위'}), works = new WorkStore(rig.home);
  try {
    await rig.start(OLD, IDLE, 'conductor');
    await rig.start(WORKER);
    works.create({key: WORK, title: '업무', goal: '목표', scope: '범위', acceptance: '조건', owner: OLD, repoPath: rig.home});
    const expect = (owner, step) => {
      rig.run(['mail', WORKER, '--work', WORK, `안내 ${step}`]);
      const body = readMailBody(rig.mails(WORKER, new RegExp(`안내 ${step}`)).at(-1).digest, rig.home);
      assert.match(body, new RegExp(`확인된 직속 회신 대상: ${owner} \\(근거: 연결 업무 owner\\)`), step);
      assert.match(body, new RegExp(`책임 owner: ${owner};`), step);
    };
    expect(OLD, '인계전');
    rig.beforeAccept = () => expect(OLD, '수락전');
    rig.beforeTransfer = () => expect(OLD, '확정전');
    const s = await rig.prepareSwap(OLD, NEXT);
    assert.equal(rig.finish(s).phase, 'complete');
    expect(NEXT, '확정뒤');
    // 후임이 업무를 고친 뒤에도 후임이다(업무의 마지막 갱신 시각이 인계보다 늦다).
    works.change(WORK, 'update', {progress: '이어받음'}, {revision: works.get(WORK).revision, by: NEXT, note: '진척'});
    expect(NEXT, '갱신뒤');
    assert.equal(works.get(WORK).owner, OLD, '저장된 owner는 그대로다');
  } finally { rig.cleanup(); }
});

test('F19 실제 swap: 선임이 발령한 오래된 미확정 실행의 재안내가 후임 창에 한 번 간다', options, async () => {
  const rig = swapRig({parents: parents(), by: 'qa-상위'}), cards = new CardStore(rig.home);
  const added = [];
  // 발령 사건의 by가 그 감독이 되도록 감독 이름으로 배정하고 보낸다.
  const assign = (id, by, round) => {
    cards.create({repo: 'qa', id, repoPath: rig.home, body: `# ${id}\n\n## 읽고 시작할 것\n- ${rig.context} — 기준\n`});
    rig.json(['card', 'update', `qa/${id}`, '--revision', '1', '--status', 'assigned', '--scope', '격리 시험',
      '--board', 'qa', '--role', WORKER, '--note', '배정', '--rally-id', 'r1', '--rally-title', '묶음',
      '--rally-round', round, '--rally-step', 'implementation'], by);
    rig.run(['send', WORKER, '--task', id, '시험 지시'], by);
    return `qa/${id}`;
  };
  const scan = () => runStaleNotices({cards: cards.list(), entries: [...rig.ledger(), ...added], works: [],
    now: Date.now(),
    liveSessions: new Set([OLD, NEXT, WORKER].filter(rig.alive).map(role => `kadan-${role}`)),
    record: entry => added.push(entry), send: (role, message) => rig.run(['send', role, '--raw', message], 'watch')});
  try {
    await rig.start(OLD, IDLE, 'conductor');
    await rig.start(WORKER);
    const old = assign('old-card', OLD, '1');
    const s = await rig.prepareSwap(OLD, NEXT);
    assert.equal(rig.finish(s).phase, 'complete');
    assert.equal(rig.alive(OLD), false);
    assign('next-card', NEXT, '2'); // 같은 업무의 뒤 라운드가 나가 앞 실행이 오래된 미확정이 된다
    assert.equal(scan().sent, 1);
    assert.deepEqual(added.map(e => [e.recipient, e.executionKeys]), [[NEXT, [old]], [NEXT, [old]]]);
    assert.equal(rig.mails(NEXT, /오래된 미확정 실행 1개/).length, 1);
    assert.equal(scan().sent, 0, '실행당 한 번');
  } finally { rig.cleanup(); }
});
