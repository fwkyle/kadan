// 슈퍼 먼저: 판정 함수·경로 표·"변경 없음" 고정·15분 장부·복원. 함수 호출만 쓴다(CI는 ubuntu).
// 기대값 표 T1~T16은 감독 카드 exec-edd05caa. 러너 한 판을 도는 시험(T1·T2·T4·T6~T10·T16)은 watch-super-first-runner.test.mjs.
// 역할 이름은 가짜다. `kadan-x-…`는 슈퍼 먼저가 걸리는 접두어, `other-x-…`는 다른 레포 사슬이다.
import test from 'node:test';
import assert from 'node:assert/strict';
import {explainAlertRoute, failureEscalation} from '../src/watch.mjs';
import {
  chainSuper, bundleSuper, lastKnownSuper, SuperHandoffs, handOffSuperFirst, SUPER_HANDOFF_MS, isTopRole, handoffPostId,
  observedAlerts,
} from '../src/watch-super-first.mjs';
import {seedAlertState, recordAlert} from '../src/watch-alert-body.mjs';
import {shouldCopyToSecretary} from '../src/secretary-copy.mjs';
import {NO_SECRETARY_COPY_KINDS} from '../src/notify-policy.mjs';
import {ACCOUNT_USER_ALERT_ID} from '../src/watch-choice-dialog.mjs';

const W = 'kadan-x-작업자', BOSS = 'kadan-x-감독', SUP = 'kadan-x-슈퍼감독';
const OW = 'other-x-작업자', OBOSS = 'other-x-감독', OSUP = 'other-x-슈퍼감독';
const SEC = '비서';
const parents = new Map([
  [W, BOSS], [BOSS, SUP], [SUP, SEC], [SEC, '@user'], [OW, OBOSS], [OBOSS, OSUP], [OSUP, '@user'],
]);
const live = (...roles) => new Set(roles.map(role => `kadan-${role}`));
const ALL = [W, BOSS, SUP, OW, OBOSS, OSUP];
const route = (alert, liveSessions = live(...ALL), tree = parents, superRole = OSUP) =>
  explainAlertRoute(alert, new Map(), liveSessions, superRole, tree);
const bundle = dialogRoles => ({id: ACCOUNT_USER_ALERT_ID, kind: '선택창', dialog: 'account-user', dialogRoles});
const judge = role => ({id: `ai-call:${role}`, kind: '감시AI오류', level: 'AMBER', role});

test('S 판정: 사슬에서 비서·@user 바로 아래 최상위, kadan- 접두어일 때만, 대상 자신이면 없음', () => {
  assert.equal(chainSuper(W, parents), SUP);
  assert.equal(chainSuper(BOSS, parents), SUP);
  assert.equal(chainSuper(SUP, parents), null, 'T5: 대상이 S 자신');
  assert.equal(chainSuper(OW, parents), null, 'T15: 다른 레포 사슬은 접두어가 달라 대상 아님');
  assert.equal(chainSuper('모르는-역할', parents), null, '관계표 밖');
  assert.equal(chainSuper(SEC, parents), null, '비서는 S 후보가 아니다');
  assert.equal(chainSuper(W, new Map([[W, BOSS], [BOSS, W]])), null, '순환은 판정하지 않는다');
  assert.equal(chainSuper(W, new Map([[W, SUP], [SUP, '@user']])), SUP, '비서 없이 @user 바로 아래여도 같다');
});

test('S 판정: 묶음은 모든 역할의 S가 같을 때만', () => {
  assert.equal(bundleSuper([W, BOSS], parents), SUP);
  assert.equal(bundleSuper([W, OW], parents), null);
  assert.equal(bundleSuper([W, SUP], parents), null, 'S 자신이 섞임');
  assert.equal(bundleSuper([W, '모르는-역할'], parents), null);
  assert.equal(bundleSuper([], parents), null);
  const two = new Map([...parents, ['kadan-y-작업자', 'kadan-y-슈퍼감독'], ['kadan-y-슈퍼감독', SEC]]);
  assert.equal(bundleSuper([W, 'kadan-y-작업자'], two), null, '서로 다른 kadan 사슬');
});

test('관계표 못 읽음용 S: 비서·@user 바로 아래 kadan- 역할이 정확히 하나일 때만', () => {
  assert.equal(lastKnownSuper(parents), SUP);
  assert.equal(lastKnownSuper(new Map()), null, '시작 직후 등 읽어 둔 표가 없음');
  assert.equal(lastKnownSuper(new Map([...parents, ['kadan-y-슈퍼감독', SEC]])), null, '후보가 둘');
  assert.equal(lastKnownSuper(new Map([[OW, OBOSS], [OBOSS, '@user']])), null, '후보 0');
  assert.equal(lastKnownSuper(undefined), null);
});

test('T1 계정 창 묶음이 전부 kadan 사슬이고 S가 살아 있으면 S에게', () => {
  assert.deepEqual(route(bundle([W, BOSS])), {recipient: SUP, basis: 'super-first', skipped: []});
  assert.equal(route(bundle([W, BOSS]), null).recipient, SUP, '생존을 모르면(조회 실패) 적힌 이름으로 보낸다');
});

test('T2 묶음에 다른 레포 역할·S 자신이 섞이면 지금처럼 @user', () => {
  assert.deepEqual(route(bundle([W, OW])), {recipient: '@user', basis: 'account-dialog', skipped: []});
  assert.equal(route(bundle([W, SUP])).recipient, '@user');
  assert.equal(route(bundle([OW, OBOSS])).basis, 'account-dialog', 'T15');
});

test('T3 슈퍼로 분류된 감시AI오류는 대상이 kadan 사슬이면 S에게(순회 길). 역할이 아닌 대상은 kyle 직행', () => {
  assert.deepEqual(route(judge(W)), {recipient: SUP, basis: 'super-first', skipped: []});
  assert.equal(route(judge(BOSS)).recipient, SUP);
  assert.equal(route({id: 'watch-ai:store', kind: '감시AI오류', role: '감시 보고 저장소'}).basis, 'judge-failure', 'Q2');
  assert.equal(route({id: 'ai-call:all', kind: '감시AI오류', role: '점검 도구'}).recipient, '@user');
  assert.equal(route({id: 'ai-call:none', kind: '감시AI오류'}).recipient, '@user', '대상 없음');
});

test('T3 끊김·정체·감시AI 보고(직행)는 이미 사슬을 따라 올라가 바뀌지 않는다: 감독이 죽으면 S, 다 죽으면 @user', () => {
  const alerts = [
    {id: 'disconnect:x', kind: '끊김', role: W}, {id: 'stall:x', kind: '정체', role: W}, {id: 'progress:x', role: W},
  ];
  for (const alert of alerts) {
    assert.deepEqual(route(alert), {recipient: BOSS, basis: 'hierarchy', skipped: []}, alert.id);
    assert.deepEqual(route(alert, live(SUP, SEC)), {recipient: SUP, basis: 'hierarchy', skipped: [BOSS]}, alert.id);
    assert.equal(route(alert, live()).recipient, '@user', 'T4: 슈퍼도 죽었다');
  }
});

test('T4 S가 죽었거나(선택창에 멈춰 살아 있는 목록에서 빠진 것 포함) 지금처럼 @user', () => {
  assert.equal(route(bundle([W, BOSS]), live(W, BOSS, OW)).recipient, '@user');
  assert.equal(route(judge(W), live(W, BOSS)).basis, 'judge-failure');
});

test('T5 대상이 S 자신이면 바뀌지 않는다', () => {
  assert.equal(route(judge(SUP)).basis, 'judge-failure');
  assert.equal(route(bundle([SUP])).basis, 'account-dialog');
  const own = {id: 'resp', kind: '정체', role: SUP};
  assert.deepEqual(route(own, live(...ALL, SEC)), {recipient: SEC, basis: 'hierarchy', skipped: []}, '비서가 먼저');
  assert.equal(route(own, live(SUP)).recipient, '@user', '비서도 못 받으면 kyle');
});

test('T6 관계표 못 읽음: 직전 표에서 S가 하나고 살아 있으면 S, 아니면 kyle', () => {
  const unreadable = {id: 'hierarchy:unreadable', kind: '모름', level: 'AMBER'};
  assert.deepEqual(route(unreadable), {recipient: SUP, basis: 'super-first', skipped: []});
  assert.equal(route(unreadable, live(W, BOSS)).basis, 'hierarchy-unreadable', 'S가 죽음');
  assert.equal(route(unreadable, live(...ALL), new Map()).basis, 'hierarchy-unreadable', '읽어 둔 표 없음');
  const two = new Map([...parents, ['kadan-y-슈퍼감독', SEC]]);
  assert.equal(route(unreadable, live(...ALL), two).recipient, '@user', '후보 둘');
  assert.equal(route(unreadable, live(...ALL), parents, null).recipient, SUP, '감시기 superRole은 쓰지 않는다');
});

test('감시기 superRole은 S 판정에 쓰이지 않는다(운영 값은 다른 레포 슈퍼)', () => {
  assert.equal(route(bundle([W, BOSS]), live(...ALL), parents, OSUP).recipient, SUP);
  assert.equal(route(bundle([W, BOSS]), live(...ALL), parents, null).recipient, SUP);
  assert.equal(route(bundle([OW, OBOSS]), live(...ALL), parents, SUP).recipient, '@user');
});

test('이미 kyle에게 넘긴 경보는 다시 슈퍼로 돌리지 않는다(superFirst=false)', () => {
  assert.equal(explainAlertRoute(bundle([W, BOSS]), new Map(), live(...ALL), OSUP, parents, false).recipient, '@user');
  assert.equal(explainAlertRoute(judge(W), new Map(), live(...ALL), OSUP, parents, false).basis, 'judge-failure');
});

test('T11 Wingman 길은 그대로: 정체가 @user까지 가는 경로 판정(basis hierarchy)이 바뀌지 않는다', () => {
  // 러너는 baseRoute.recipient가 @user인 정체·놀고 있음 2단만 applyWingmanRoute로 돌린다(watch-runner.mjs). 이 PR은 그 줄을 건드리지 않고,
  // 위 경로 판정이 그대로여서 Wingman 입력도 그대로다.
  const stall = {id: 'stall:x', kind: '정체', role: SUP};
  assert.deepEqual(route(stall, live()), {recipient: '@user', basis: 'hierarchy', skipped: [SEC]});
  assert.deepEqual(route({id: 'idle:x:상위', kind: '놀고 있음', role: SUP, stage: 2}, live()).recipient, '@user');
});

test('T12 전달실패: 실패한 받는 쪽이 S면 위로(비서→kyle) 올라가고 S로 되돌리지 않는다', () => {
  assert.equal(failureEscalation(SUP, new Map(), live(SEC), OSUP, parents), SEC);
  assert.equal(failureEscalation(SUP, new Map(), live(W, BOSS), OSUP, parents), '@user');
  assert.equal(failureEscalation(BOSS, new Map(), live(SUP), OSUP, parents), SUP, '감독이 못 받으면 한 칸 위');
  assert.equal(failureEscalation(SUP, new Map(), live(SUP, SEC), OSUP, parents), SEC, 'S로 되돌리지 않는다');
  // 전달실패 경보 자체는 순회 경로에서 종류별 규칙에 걸리지 않고 대상 역할 없이 상신 수신자로 간다(러너가 failureEscalation으로 정한다).
});

test('T13 kyle 직행 종류(한도·인증·훅신뢰·신뢰 창)는 대상이 kadan 사슬이어도 그대로', () => {
  assert.equal(route({id: 'stop-hook:untrusted', kind: '훅신뢰'}).basis, 'stop-hook-trust');
  assert.equal(route({id: 'stop-hook:untrusted', kind: '훅신뢰'}).recipient, '@user');
  const trust = {id: 'notify-held:x', kind: '알림밀림', role: W, holdCode: 'KADAN_TRUST_PROMPT'};
  assert.equal(route(trust).basis, 'notify-held');
  const limit = {id: 'rate-limit:x', kind: '한도', role: W};
  assert.deepEqual(route(limit), {recipient: BOSS, basis: 'hierarchy', skipped: []});
  assert.deepEqual(route({id: 'disconnect:x', kind: '인증', role: W}).recipient, BOSS);
  assert.equal(route({id: 'disconnect:x', kind: '인증', role: W}, live()).recipient, '@user', '다 죽으면 지금처럼 kyle');
});

test('T14 프로세스·기기 메모리·최상위 놀고 있음은 kyle 알림은 그대로, 비서 사본만 없다', () => {
  assert.equal(route({id: 'process:memory', kind: '프로세스'}).recipient, '@user');
  assert.equal(route({id: 'resource', kind: '자원', recipient: '@user'}).recipient, '@user');
  const copy = alertKind => shouldCopyToSecretary({kind: 'alert', alertKind, key: `alert:${alertKind}:x`}, {});
  assert.equal(copy('프로세스'), false);
  assert.equal(copy('자원'), false);
  assert.equal(copy('기기메모리'), false);
  assert.deepEqual([...NO_SECRETARY_COPY_KINDS].sort(), ['기기메모리', '자원', '프로세스'].sort());
  // 놀고 있음은 최상위 감독일 때만 사본이 없다(R7). 상위가 없어 kyle까지 간 일반 감독은 사본이 그대로다.
  const idle = extra => shouldCopyToSecretary({kind: 'alert', alertKind: '놀고 있음', key: 'alert:idle:x', ...extra}, {});
  assert.equal(idle({topSupervisor: true}), false);
  assert.equal(idle({}), true);
  assert.equal(idle({topSupervisor: false}), true);
  // 다른 종류는 사본이 그대로다.
  for (const kind of ['알림밀림', '훅신뢰', '선택창', '감시AI오류', '모름']) assert.equal(copy(kind), true, kind);
  // 프로세스 AMBER의 정책(새 글 아님)·겹알림 규칙은 별개로 그대로다.
  assert.equal(shouldCopyToSecretary({kind: 'alert', alertKind: '프로세스', level: 'AMBER'}, {}), false);
});

test('T15 대상이 다른 레포 사슬이면 모든 종류가 지금 그대로', () => {
  assert.equal(route(judge(OW)).basis, 'judge-failure');
  assert.equal(route(bundle([OW, OBOSS])).basis, 'account-dialog');
  const cut = {id: 'disconnect:x', kind: '끊김', role: OW};
  assert.deepEqual(route(cut), {recipient: OBOSS, basis: 'hierarchy', skipped: []});
  assert.deepEqual(route(cut, live(OW)), {recipient: '@user', basis: 'hierarchy', skipped: [OBOSS, OSUP]});
  const other = new Map([[OW, OBOSS], [OBOSS, '@user']]);
  assert.equal(route({id: 'hierarchy:unreadable', kind: '모름'}, live(...ALL), other).basis, 'hierarchy-unreadable');
});

test('장부: 경보 수명에 한 번, 15분 또는 슈퍼 부재 때만 due, 풀리면 지운다', () => {
  const h = new SuperHandoffs();
  h.sent('a', SUP, 1000);
  h.sent('a', SUP, 9999_000);  // 같은 경보를 다시 알려도 시계는 이어진다
  assert.deepEqual(h.due(1000 + SUPER_HANDOFF_MS - 1, () => true), []);
  assert.deepEqual(h.due(1000 + SUPER_HANDOFF_MS, () => true).map(x => x.id), ['a']);
  assert.deepEqual(h.due(2000, () => false).map(x => x.id), ['a'], 'T10: 슈퍼 부재');
  assert.deepEqual(h.due(2000, () => null), [], '생존을 모르면 시간만 본다');
  h.markHandedOff('a');
  assert.deepEqual(h.due(9e12, () => false), [], 'T8: 한 번뿐');
  assert.equal(h.handedOff('a'), true);
  h.drop('a');
  assert.equal(h.open.size, 0, '풀린 경보는 지운다');
});

test('넘김 전송이 실패하면 장부를 그대로 두고 다음 주기에 다시 시도한다', () => {
  const h = new SuperHandoffs();
  h.sent('a', SUP, 0);
  const alert = {id: 'a', kind: '선택창'};
  const lines = [], recorded = [];
  let fail = true;
  const args = () => ({handoffs: h, now: SUPER_HANDOFF_MS, openAlerts: [alert], aliveSuper: () => true,
    print: line => lines.push(line), record: (a, state) => recorded.push([a.id, state.superRole]),
    send: () => { if (fail) throw new Error('전송 실패(시험)'); }});
  handOffSuperFirst(args());
  assert.equal(h.handedOff('a'), false);
  assert.equal(lines.length, 1);
  assert.deepEqual(recorded, []);
  fail = false;
  handOffSuperFirst(args());
  assert.equal(h.handedOff('a'), true);
  assert.deepEqual(recorded, [['a', SUP]]);
  handOffSuperFirst(args());
  assert.equal(recorded.length, 1, '두 번 넘기지 않는다');
  // 이번 주기에 열려 있지 않은 경보는 넘기지 않는다.
  const g = new SuperHandoffs();
  g.sent('b', SUP, 0);
  handOffSuperFirst({...args(), handoffs: g, openAlerts: []});
  assert.equal(g.handedOff('b'), false);
});

test('T16 복원: 원장의 슈퍼 먼저 기록에서 첫 전달 시각·넘김 여부를 이어받고, 풀린 경보는 뺀다', () => {
  const base = {kind: 'alert', alertKind: '선택창', level: 'AMBER', by: 'watch'};
  const toSuper = {recipient: SUP, basis: 'super-first', skipped: []};
  const first = {...base, id: 'a', recipient: SUP, delivered: true, route: toSuper, t: '2026-12-06T04:00:00.000Z'};
  const again = {...first, t: '2026-12-06T04:05:00.000Z'};
  const handoffRoute = {recipient: '@user', basis: 'super-handoff', skipped: [`${SUP}(15분 넘김)`]};
  const at15 = '2026-12-06T04:15:00.000Z';
  const handoff = {...base, id: 'b', recipient: '@user', delivered: true, route: handoffRoute, t: at15};
  const kyle = {recipient: '@user', basis: 'account-dialog', skipped: []};
  const entries = [first, again, {...first, id: 'b'}, handoff, {...first, id: 'c'}, {...first, id: 'c', resolved: true},
    {...first, id: 'd'}, {...base, id: 'd', recipient: '@user', delivered: true, route: kyle}];
  const {superFirst} = seedAlertState(entries);
  assert.deepEqual([...superFirst.keys()].sort(), ['a', 'b', 'd']);
  const expected = {superRole: SUP, since: Date.parse(first.t), handedOff: false};
  assert.deepEqual(superFirst.get('a'), expected, '두 번째 기록이 아니라 첫 전달 시각');
  assert.equal(superFirst.get('d').handedOff, true, '다른 길로 이미 kyle에게 간 경보는 넘긴 것으로 친다');
  assert.equal(superFirst.get('b').handedOff, true);
  const h = new SuperHandoffs();
  h.seed(superFirst, 0);
  assert.deepEqual(h.due(Date.parse(first.t) + SUPER_HANDOFF_MS, () => true).map(x => x.id), ['a']);
  // 넘김 뒤에 다른 길 기록이 이어져도 넘김 여부는 사용자 전달이면 유지된다.
  const afterHandoff = [{...base, id: 'e', recipient: '@user', delivered: true, route: handoffRoute, t: first.t},
    {...base, id: 'e', recipient: '@user', delivered: true, route: kyle, t: again.t}];
  assert.equal(seedAlertState(afterHandoff).superFirst.get('e').handedOff, true);
  // 전달에 실패한 기록(delivered:false)은 슈퍼에게 간 것이 아니므로 시계를 시작하지 않는다.
  assert.equal(seedAlertState([{...first, delivered: false}]).superFirst.size, 0);
});

test('원장 기록: 넘김 행은 route.basis super-handoff로 남는다', () => {
  const rows = [];
  const route = {recipient: '@user', basis: 'super-handoff', skipped: []};
  recordAlert(e => rows.push(e), {id: 'a', kind: '선택창', route}, '@user', true);
  assert.equal(rows[0].route.basis, 'super-handoff');
  assert.equal(rows[0].recipient, '@user');
});

// ---- 1라운드 수정(감독 카드 exec-801541a8) ----
test('넘김 글 id는 경보 id와 슈퍼에게 처음 간 시각으로 정해 사고마다 다르다', () => {
  assert.equal(handoffPostId('a', 10), 'alert:a:handoff:10');
  assert.notEqual(handoffPostId('a', 10), handoffPostId('a', 20));
});

test('넘김 근거는 15분 경과와 슈퍼 부재 둘로 나뉜다', () => {
  const g = new SuperHandoffs();
  g.sent('a', SUP, 0);
  g.sent('b', SUP, 0);
  const alive = name => name !== SUP;
  assert.deepEqual(g.due(60_000, alive).map(d => [d.id, d.basis]), [['a', 'super-gone'], ['b', 'super-gone']]);
  const elapsed = g.due(SUPER_HANDOFF_MS, () => true).map(d => [d.id, d.basis]);
  assert.deepEqual(elapsed, [['a', 'super-handoff'], ['b', 'super-handoff']]);
});

test('새 글이 나가지 않았으면(duplicate·skipped) 넘김 성공으로 기록하지 않고 다시 시도하지도 않는다', () => {
  for (const result of [{duplicate: true}, {skipped: true}]) {
    const g = new SuperHandoffs();
    g.sent('a', SUP, 0);
    const recorded = [], printed = [];
    handOffSuperFirst({handoffs: g, now: SUPER_HANDOFF_MS, openAlerts: [{id: 'a'}], aliveSuper: () => true,
      send: () => result, record: row => recorded.push(row), print: line => printed.push(line)});
    assert.deepEqual(recorded, [], JSON.stringify(result));
    assert.equal(g.handedOff('a'), true, '더 시도하지 않는다');
    assert.equal(printed.length, 1);
  }
  // 새 글이 나갔으면 기록하고 글 장부 id를 장부에 남긴다.
  const g = new SuperHandoffs();
  g.sent('a', SUP, 5);
  const recorded = [];
  handOffSuperFirst({handoffs: g, now: 5 + SUPER_HANDOFF_MS, openAlerts: [{id: 'a'}], aliveSuper: () => true,
    send: (alert, note, post) => ({posted: true, post}), print: () => {},
    record: (alert, state, extra) => recorded.push(extra)});
  assert.deepEqual(recorded, [{basis: 'super-handoff', post: 'alert:a:handoff:5'}]);
  assert.equal(g.postOf('a'), 'alert:a:handoff:5');
});

test('이번 주기에 관찰하지 않은 경보(열린 목록에 없음)는 시간이 지나도 넘기지 않는다', () => {
  const g = new SuperHandoffs();
  g.sent('a', SUP, 0);
  const sent = [];
  handOffSuperFirst({handoffs: g, now: SUPER_HANDOFF_MS * 2, openAlerts: [], aliveSuper: () => null,
    send: alert => sent.push(alert.id), record: () => {}, print: () => {}});
  assert.deepEqual(sent, []);
  assert.equal(g.handedOff('a'), false);
});

test('다른 길로 kyle에게 갔으면 장부 없이도 넘김 끝으로 남긴다', () => {
  const g = new SuperHandoffs();
  g.handOffDone('a', 7);
  assert.equal(g.handedOff('a'), true);
  assert.deepEqual(g.due(SUPER_HANDOFF_MS * 3, () => false), []);
  g.sent('a', SUP, 99);
  assert.equal(g.handedOff('a'), true, '다시 슈퍼에게 가도 되돌리지 않는다');
});

test('최상위 판정: 관계표 상위가 비서·@user인 역할만', () => {
  assert.equal(isTopRole(parents, SUP), true);
  assert.equal(isTopRole(parents, OSUP), true);
  assert.equal(isTopRole(parents, BOSS), false);
  assert.equal(isTopRole(parents, 'unregistered'), false);
  assert.equal(isTopRole(null, SUP), false);
});

test('복원: 슈퍼 먼저 전달 실패로 사용자에게 상신한 행은 넘김 끝으로 읽는다', () => {
  const base = {kind: 'alert', id: 'a', alertKind: '선택창', level: 'AMBER', by: 'watch', recipient: SUP};
  const delivered = {...base, delivered: true, t: '2026-12-06T04:00:00.000Z',
    route: {recipient: SUP, basis: 'super-first'}};
  const failed = {...base, delivered: false, t: '2026-12-06T04:03:00.000Z',
    route: {recipient: SUP, basis: 'super-first', escalatedTo: '@user'}};
  assert.equal(seedAlertState([delivered, failed]).superFirst.get('a').handedOff, true);
  assert.equal(seedAlertState([failed]).superFirst.get('a').handedOff, true, '장부 없이 바로 상신한 경우도');
  assert.equal(seedAlertState([delivered]).superFirst.get('a').handedOff, false);
});

test('복원: 슈퍼 부재 넘김 행도 넘김으로 읽고 글 장부 id를 이어받는다', () => {
  const base = {kind: 'alert', id: 'a', alertKind: '선택창', level: 'AMBER', by: 'watch'};
  const entries = [
    {...base, recipient: SUP, delivered: true, t: '2026-12-06T04:00:00.000Z',
      route: {recipient: SUP, basis: 'super-first'}},
    {...base, recipient: '@user', delivered: true, t: '2026-12-06T04:02:00.000Z',
      route: {recipient: '@user', basis: 'super-gone', post: 'alert:a:handoff:1'}},
  ];
  const seeded = seedAlertState(entries);
  const state = seeded.superFirst.get('a');
  assert.equal(state.handedOff, true);
  assert.equal(state.post, 'alert:a:handoff:1');
  assert.equal(state.since, Date.parse('2026-12-06T04:00:00.000Z'));
});

// ---- 2라운드 수정(감독 카드 exec-e8b14aa1) ----
test('Q4 장부가 비면 열린 경보 배열을 만들지 않고, 이월 N개는 집합으로 걸러 비교가 N에 비례한다', () => {
  let built = 0;
  handOffSuperFirst({handoffs: new SuperHandoffs(), now: 0, openAlerts: () => { built += 1; return []; },
    aliveSuper: () => true, send: () => ({}), record: () => {}, print: () => {}});
  assert.equal(built, 0, '장부가 비었으니 배열 생성 0');
  // 이월이 없으면 같은 배열을 그대로 쓴다(새 배열 없음).
  const next = [{id: 'a'}, {id: 'b'}];
  assert.equal(observedAlerts(next, []), next);
  // 이월 항목 N개: includes·indexOf 같은 선형 검색 없이 집합 한 번으로 걸러낸다.
  const carried = Array.from({length: 500}, (_, i) => ({id: `c${i}`}));
  const guard = new Proxy(carried, {get(target, key) {
    if (['includes', 'indexOf', 'find', 'some'].includes(key)) throw new Error(`선형 검색 ${String(key)}`);
    return Reflect.get(target, key);
  }});
  const fresh = [{id: 'x'}, {id: 'y'}];
  assert.deepEqual(observedAlerts([...carried, ...fresh], guard).map(alert => alert.id), ['x', 'y']);
});

test('Q3 복원: 슈퍼에게 보낸 행의 route.since가 원장 시각(t)보다 우선한다', () => {
  const exact = Date.parse('2026-12-06T04:00:00.000Z'), stored = Date.parse('2026-12-06T04:00:00.250Z');
  const row = {kind: 'alert', id: 'a', alertKind: '선택창', level: 'AMBER', by: 'watch', recipient: SUP, delivered: true,
    t: '2026-12-06T04:00:00.250Z', route: {recipient: SUP, basis: 'super-first', since: exact}};
  assert.equal(seedAlertState([row]).superFirst.get('a').since, exact);
  const old = {...row, route: {recipient: SUP, basis: 'super-first'}};
  assert.equal(seedAlertState([old]).superFirst.get('a').since, stored, 'since 없는 옛 행은 t');
});
