// 실제 `kadan swap` 명령(격리 홈·격리 tmux·가짜 실행기)으로 인계 미종결(F01)과 인계 뒤 카드 담당(F06·F07)을 재현한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {CardStore} from '../src/card-store.mjs';
import {buildCardCenter, liveSessionTree} from '../src/card-center.mjs';
import {cardTurn} from '../src/card-turn.mjs';
import {handoverInProgress} from '../src/idle-roles.mjs';
import {hasTmux, swapRig, working, IDLE} from './helpers/swap-rig.mjs';

const options = {skip: !hasTmux, timeout: 60_000};
const ACTIVATION = /인계 전환 완료/;

test('F01 실제 swap: 후임 창에 사람이 입력 중이면 멈췄다가, 손을 떼면 같은 finish가 편지 한 번으로 닫는다', options, async () => {
  const rig = swapRig({parents: {'qa-감독': 'qa-상위', 'qa-작업자': 'qa-감독', 'qa-상위': '@user'}, by: 'qa-상위'});
  try {
    await rig.start('qa-감독', IDLE, 'conductor');
    await rig.start('qa-작업자');
    const s = await rig.prepareSwap('qa-감독', 'qa-감독-2');
    rig.typing('qa-감독-2');
    for (let i = 0; i < 2; i++) {
      const held = rig.raw(['swap', 'finish', s.id, '--timeout', '0']);
      assert.notEqual(held.status, 0); assert.match(held.stderr, /최근 입력함/);
      assert.equal(rig.json(['swap', 'status', s.id]).phase, 'stopped');
    }
    assert.equal(rig.alive('qa-감독'), false); assert.equal(rig.alive('qa-감독-2'), true);
    assert.equal(rig.mails('qa-감독-2', ACTIVATION).length, 0);
    assert.doesNotMatch(rig.received('qa-감독-2'), ACTIVATION);
    assert.equal(handoverInProgress(rig.home, 'qa-감독-2'), true);
    rig.idle('qa-감독-2');
    const done = rig.finish(s);
    assert.equal(done.phase, 'complete');
    assert.deepEqual(done.childNotices, [{role: 'qa-작업자', sent: true}]);
    rig.finish(s);
    assert.equal(rig.mails('qa-감독-2', ACTIVATION).length, 1, '원장의 전환 완료 편지 한 번');
    assert.equal(rig.received('qa-감독-2').split('인계 전환 완료').length - 1, 1, '후임 창이 실제로 받은 것도 한 번');
    assert.equal(rig.mails('qa-작업자', /직속 감독 인계/).length, 1);
    assert.equal(rig.ledger().filter(e => e.kind === 'stop' && e.role === 'qa-감독').length, 1);
    assert.equal(handoverInProgress(rig.home, 'qa-감독-2'), false);
  } finally { rig.cleanup(); }
});

test('F06·F07 실제 swap: 확정 전에는 선임, 확정 뒤에는 후임이 카드 담당·hold 확인·현재 차례에 나온다', options, async () => {
  const rig = swapRig({parents: {'qa-작업자': 'qa-감독', 'qa-감독': '@user'}, by: 'qa-감독'});
  const store = new CardStore(rig.home);
  const roles = key => [rig.json(['card', 'list']).find(c => c.key === key).role, rig.card(key).role];
  // 대시보드가 쓰는 카드 센터와 차례 계산. 세션 생존은 실제 tmux에서 읽는다.
  const turn = key => {
    const live = new Set(['qa-작업자', 'qa-작업자-2'].filter(rig.alive).map(role => `kadan-${role}`));
    const cards = store.list(), center = buildCardCenter({cards, entries: rig.ledger(),
      tree: liveSessionTree([...cards, {role: 'qa-작업자-2'}], live)});
    return cardTurn(center.cards.find(c => c.key === key));
  };
  try {
    await rig.start('qa-작업자');
    const memoCard = rig.assign('card-memo', 'qa-작업자'), holdCard = rig.assign('card-hold', 'qa-작업자');
    { const first = turn(memoCard); assert.equal(first.owner, 'qa-작업자', first.reason); }
    const before = [memoCard, holdCard].map(key => store.get(key));
    rig.beforeAccept = rig.beforeTransfer = () => { for (const key of [memoCard, holdCard]) assert.deepEqual(roles(key), ['qa-작업자', 'qa-작업자']); };
    const s = await rig.prepareSwap('qa-작업자', 'qa-작업자-2', working());
    assert.deepEqual(s.taskIds, ['card-hold', 'card-memo']);
    assert.equal(rig.finish(s).phase, 'complete');
    assert.equal(rig.alive('qa-작업자'), false);
    // F06: 담당 표시와 hold 화면 확인. 저장된 기록은 그대로다.
    for (const key of [memoCard, holdCard]) assert.deepEqual(roles(key), ['qa-작업자-2', 'qa-작업자-2']);
    assert.deepEqual([memoCard, holdCard].map(key => store.get(key)), before);
    const held = rig.json(['card', 'update', holdCard, '--revision', String(before[1].revision), '--status', 'hold', '--note', '잠시 멈춤']);
    assert.equal(held.holdCheck, '미확인(아직 작업 중)');
    assert.match(held.note, /화면 확인: 미확인\(아직 작업 중\)$/);
    // F07: 메모 앞뒤로 후임 차례가 같다.
    assert.equal(turn(memoCard).owner, 'qa-작업자-2');
    rig.json(['card', 'note', memoCard, '--revision', String(before[0].revision), '--note', '진행 상황 메모']);
    assert.equal(store.get(memoCard).role, 'qa-작업자-2');
    const after = turn(memoCard);
    assert.equal(after.owner, 'qa-작업자-2', after.reason); assert.equal(after.source, '지시 전달');
    // 명시 재배정은 전처럼 차례 확인 필요다.
    rig.json(['card', 'update', memoCard, '--revision', String(before[0].revision + 1), '--role', 'qa-다른작업자', '--note', '재배정']);
    assert.equal(turn(memoCard).label, '차례 확인 필요');
  } finally { rig.cleanup(); }
});
