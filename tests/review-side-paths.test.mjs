// Why: 담당을 그대로 둔 채 업무 연결·단계·범위·상태·종류를 바꾸거나 다시 발령해도, 맡긴 검수의 판정이 빠져 머지·기각이 열렸다
// (TODO:KDN-TODO-1147). 쓰는 두 곳(CardStore·WorkStore)에서 거절하고 다음에 칠 명령을 알린다. 담당 변경은 review-role-lock이 본다.
// 문구는 2026-12-30 설계 확인에서 정한 것이라 구현의 상수를 가져오지 않고 여기 다시 적는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {appendStream} from '../src/storage.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {closeCardAfterDone} from '../src/card-command.mjs';
import {indexCardsByKey, loadCenter, mergeCheck, reviewRoster} from '../src/merge-check.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {inferDispatchTask} from '../src/work-mail.mjs';
import {guardedSend} from '../src/cli-guarded-send.mjs';
import {mergeGate} from '../src/merge-gate.mjs';
import {setRepoPolicy} from '../src/autopilot-repo-policy.mjs';
import {stage} from '../src/review-flow.mjs';
import {A, B, HEAD, RALLY, SUP, WORK, X, cliRig, countReads, exactly, fixture, raced, typed}
  from './helpers/review-lock-fixture.mjs';
import {hasTmux, until, IDLE} from './helpers/swap-rig.mjs';

delete process.env.TMUX;
delete process.env.TMUX_PANE;

const NO_RALLY = {rallyId: null, rallyTitle: null, rallyRound: null, rallyStep: null};
const BROKEN = '원장 손상: 발령 확인 불가';
const rev = (f, key) => f.cards.get(key).revision;

// ── 정한 문구 ──
const move = (key, n, status) => `kadan card update ${key} --revision ${n} --status ${status} --note <이유>`;
const stopOrDrop = (key, n) => `잠시 멈추려면 ${move(key, n, 'hold')}, 그만두려면 ${move(key, n, 'cancelled')}`;
const MADE = '--title <제목> --body-file <파일>';
// 새 실행 명령. 끝난 업무는 reopen부터라 revision이 하나 오른다. 배정까지 하는 명령만 판을 먼저 적는다.
function execute(f, {phase = 'review', round = 1, assign = phase === 'review'} = {}) {
  const work = f.works.get(WORK), closed = work.status === 'done' || work.status === 'cancelled';
  const boardless = assign && !work.board;
  return (closed ? `kadan work reopen ${WORK} --revision ${work.revision} --note <이유> 다음에 ` : '')
    + (boardless
      ? `kadan work update ${WORK} --revision ${work.revision + closed} --board <판> --note <이유> 다음에 ` : '')
    + `kadan work execute ${WORK} --revision ${work.revision + closed + boardless} --phase ${phase} `
    + `--round ${round} ${MADE}`
    + (assign ? ' --assign <새 검수자> --dispatch <지시>' : '') + ' --note <이유>';
}
const newCard = (f, tail = '') => `kadan card create qa/<새ID> --repo-path '${f.home}' --source <파일>${tail}`;
const instead = key => ` --supersedes ${key}`;
const LOCK = '이미 맡겼거나 결과가 있는 검수';
const TEXT = {
  unlink: (f, key) => `${LOCK}는 업무에서 뗄 수 없다 (${key}). ${stopOrDrop(key, rev(f, key))}`,
  unlinkEnded: (key, status) =>
    `${LOCK}는 업무에서 뗄 수 없다 (${key}, 이미 ${status}). 연결 기록은 업무에 그대로 둔다`,
  link: (f, key, phase, round) => `${LOCK}는 ${phase} 단계로 바꿀 수 없다 (${key}). `
    + `이 검수를 연결·정정하려면 --phase review를 써라: kadan work link ${WORK} --revision ${f.works.get(WORK).revision} `
    + `--execution ${key} --phase review --round ${round} --note <이유>. 새 ${phase} 실행은 `
    + execute(f, {phase, round, assign: false}),
  step: (key, next) => `${LOCK}의 단계는 review 밖으로 바꿀 수 없다 (${key}). `
    + `묶음·라운드만 고치려면 --rally-step review를 유지하라. 다른 단계 작업은 새로 맡겨라: ${next}`,
  scope: (key, next) => `${LOCK}는 범위를 바꿀 수 없다 (${key}). 메모·마감만 하려면 --scope를 빼고 저장하라. `
    + `범위가 달라져 다시 검수하려면 새로 맡겨라: ${next}`,
  draft: (f, key) => `${LOCK}라 초안으로 되돌릴 수 없다 (${key}). ${stopOrDrop(key, rev(f, key))}`,
  ready: (f, key) => `${LOCK}라 설계완료로 되돌릴 수 없다 (${key}). ${stopOrDrop(key, rev(f, key))}`,
  reopen: (f, key, next) => `이미 결과가 있는 검수는 작업대기(assigned)로 다시 열 수 없다 (${key}). `
    + (f.cards.get(key).status === 'done' ? '' : `실수로 바꿨으면 ${move(key, rev(f, key), 'done')}. `)
    + `다시 검수하려면 새로 맡겨라: ${next}`,
  resend: (key, outcome, link, next) => `이미 결과가 등록된 검수 카드는 다시 발령할 수 없다 (${key}, 결과 ${outcome}). `
    + `묻기만 하려면 kadan mail ${A} ${link} '<내용>'. 다시 검수하려면 새로 맡겨라: ${next}`,
  coordination: (f, key) => `${LOCK}는 관리·조율(coordination) 카드로 바꿀 수 없다 (${key}). `
    + `조율 기록이 필요하면 새 카드로 만들어라: ${newCard(f, ' --work-type coordination')}`,
};
// 업무의 세 입구(저장소·명령·대시보드 폼)가 같은 글자로 거절하고 업무·카드는 그대로다.
async function refusesWork(f, action, fields, text, label = JSON.stringify(fields)) {
  const before = [f.works.get(WORK), f.cards.get(fields.execution)];
  const plain = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v)]));
  assert.throws(() => f.change(action, fields), exactly(text), label);
  assert.throws(() => f.workCli(action, plain), exactly(text), label);
  const page = await f.postWork(action, plain);
  assert.deepEqual([page.status, page.body], [409, text], label);
  assert.deepEqual([f.works.get(WORK), f.cards.get(fields.execution)], before, label);
}

// ── 관문이 열리던 장면 ──
// 검수자 두 명 가운데 A가 changes, B가 pass를 낸 커밋. A의 카드를 어떻게 바꿔도 changes가 남아야 한다.
const SIDE_PATHS = {
  '업무에서 떼기': (f, key) => f.change('unlink', {execution: key}),
  '업무와 카드의 단계를 함께 구현으로': (f, key) => {
    f.change('link', {execution: key, phase: 'implementation', round: 1});
    f.set(key, {...RALLY, rallyStep: 'implementation'});
  },
  '카드와 업무의 단계를 함께 수정으로': (f, key) => {
    f.set(key, {...RALLY, rallyStep: 'fix'});
    f.change('link', {execution: key, phase: 'fix', round: 1});
  },
  '범위 바꾸기': (f, key) => f.set(key, {scope: '넓힌 범위'}),
  '초안으로': (f, key) => f.set(key, {status: 'draft'}),
  '설계완료로': (f, key) => f.set(key, {status: 'ready'}),
  '멈췄다가 다시 배정': (f, key) => { f.set(key, {status: 'hold'}); f.set(key, {status: 'assigned'}); },
  '닫았다가 다시 배정': (f, key) => { f.set(key, {status: 'done'}); f.set(key, {status: 'assigned'}); },
  '결과 뒤 다시 발령': (f, key) => { f.cards.checkSend(key, A); f.send(key); },
};
const agree = f => {
  const key = f.create('agree');
  f.assign(key, {role: B}); f.link(key); f.send(key, {role: B}); f.report(key);
};
for (const [name, act] of Object.entries(SIDE_PATHS)) {
  test(`KDN-TODO-1147 관문: changes를 낸 검수는 담당을 안 바꿔도 풀리지 않는다 — ${name}`, () => {
    const f = fixture(), against = f.review('against', {at: 'reported', outcome: 'changes'});
    agree(f);
    const verdict = () => mergeCheck(WORK, {head: HEAD}, {home: f.home}).result;
    assert.equal(verdict(), '같은 커밋 검수 changes');
    let refused = null;
    try { act(f, against); } catch (error) { refused = error.message; }
    assert.equal(verdict(), '같은 커밋 검수 changes');
    assert.match(refused ?? '거절하지 않았다', /^이미 (맡겼거나 결과가 있는|결과가 있는|결과가 등록된) 검수/);
  });
}

// ── 업무 연결 ──
test('떼기: 발령했거나 결과가 있는 검수는 업무의 세 입구 모두 뗄 수 없고, 닫은 카드는 연결을 그대로 둔다고 알린다', async () => {
  const f = fixture();
  for (const [id, options] of [['sent', {}], ['passed', {at: 'reported'}],
    ['changes', {at: 'reported', outcome: 'changes'}], ['linked-only', {step: 'implementation'}]]) {
    const key = f.review(id, options);
    await refusesWork(f, 'unlink', {execution: key}, TEXT.unlink(f, key), id);
    f.set(key, {status: 'done'});
    await refusesWork(f, 'unlink', {execution: key}, TEXT.unlink(f, key), id + ' 완료 뒤');
  }
  for (const status of ['cancelled', 'superseded']) {
    const key = f.review(status);
    f.set(key, {status, ...(status === 'superseded' ? {replacedByText: '이어받은 일'} : {})});
    await refusesWork(f, 'unlink', {execution: key}, TEXT.unlinkEnded(key, status), status);
  }
  // 업무에는 구현으로 연결됐어도 카드가 검수면 검수다(옛 연결).
  const mislinked = f.create('mislinked');
  f.assign(mislinked); f.link(mislinked, 'implementation'); f.send(mislinked);
  await refusesWork(f, 'unlink', {execution: mislinked}, TEXT.unlink(f, mislinked), '구현으로 연결된 검수');
});

test('떼기: 검수로 연결된 카드를 읽지 못하면 확인하지 못했다고 거절하고, 다른 단계 연결은 지금처럼 뗀다', () => {
  const f = fixture(), review = f.review('broken'), impl = f.create('impl');
  f.link(impl, 'implementation');
  for (const key of [review, impl]) appendStream(f.home, `cards/${key}/events.jsonl`, {key, revision: 99});
  assert.throws(() => f.change('unlink', {execution: review}), exactly(`검수 카드 확인 불가 (${review}): 카드 이력 손상`));
  assert.equal(f.change('unlink', {execution: impl}).executions.length, 1);
});

test('연결: 맡긴 검수는 다른 단계로 바꾸거나 새로 연결할 수 없고, 검수 연결·라운드 정정은 된다', async () => {
  const f = fixture(), linked = f.review('linked');
  for (const phase of ['implementation', 'fix', 'release', 'research', 'other']) {
    await refusesWork(f, 'link', {execution: linked, phase, round: 2}, TEXT.link(f, linked, phase, 2), phase);
  }
  assert.equal(f.link(linked, 'review', 2).executions[0].round, 2);
  const alone = f.review('alone', {work: false, at: 'reported', outcome: 'changes'});
  await refusesWork(f, 'link', {execution: alone, phase: 'fix', round: 1}, TEXT.link(f, alone, 'fix', 1), '새 연결');
  assert.equal(f.link(alone).executions.length, 2);
});

test('연결: 맡기기 전인 검수와 비검수 카드는 떼기·단계 변경이 지금처럼 된다', () => {
  const f = fixture(), fresh = f.review('fresh', {at: 'assigned'});
  assert.equal(f.link(fresh, 'fix').executions[0].phase, 'fix');
  assert.deepEqual(f.change('unlink', {execution: fresh}).executions, []);
  const impl = f.create('impl');
  f.assign(impl, {step: 'implementation'}); f.link(impl, 'implementation'); f.send(impl); f.report(impl, 'implemented');
  assert.equal(f.link(impl, 'fix', 2).executions[0].phase, 'fix');
  assert.deepEqual(f.change('unlink', {execution: impl}).executions, []);
});

test('연결: 원장에 깨진 줄이 있으면 발령이 안 보이는 검수는 확인하지 못했다고, 결과가 있으면 정한 문구로 거절한다', async () => {
  const f = fixture(), fresh = f.review('fresh', {at: 'assigned'}), passed = f.review('passed', {at: 'reported'});
  const impl = f.create('impl');
  f.link(impl, 'implementation');
  appendStream(f.home, 'ledger.jsonl', {broken: true, raw: '{'});
  await refusesWork(f, 'unlink', {execution: fresh}, BROKEN);
  await refusesWork(f, 'link', {execution: fresh, phase: 'fix', round: 1}, BROKEN);
  await refusesWork(f, 'unlink', {execution: passed}, TEXT.unlink(f, passed));
  assert.equal(f.change('unlink', {execution: impl}).executions.length, 2, '비검수는 원장을 보지 않는다');
});

// ── 카드 단계 ──
test('단계: 맡긴 검수는 review 밖으로 바꾸거나 비울 수 없고, 다른 단계는 새로 맡기라고 안내한다', async () => {
  const f = fixture(), linked = f.review('linked', {at: 'reported', outcome: 'changes'});
  for (const step of ['implementation', 'fix']) {
    await f.refuses(linked, {...RALLY, rallyRound: '2', rallyStep: step},
      TEXT.step(linked, execute(f, {phase: step})));
  }
  const research = {...RALLY, rallyRound: '0', rallyStep: 'research'};
  await f.refuses(linked, research, TEXT.step(linked, execute(f, {phase: 'research'})));
  await f.refuses(linked, NO_RALLY, TEXT.step(linked, execute(f, {phase: '<단계>'})), '묶음 비우기');
  const flags = {'rally-id': 'r', 'rally-title': '묶음', 'rally-round': '1', 'rally-step': 'fix'};
  assert.throws(() => f.cli(linked, flags, 'note'),
    exactly(TEXT.step(linked, execute(f, {phase: 'fix'}))), 'card note');
  const alone = f.review('alone', {work: false});
  await f.refuses(alone, {...RALLY, rallyStep: 'fix'}, TEXT.step(alone, newCard(f)), '업무 밖');
  // 라운드는 업무에 연결된 라운드다. 끝난 업무는 다시 여는 명령부터 안내한다.
  f.set(linked, {status: 'done'}); f.done(linked);
  f.link(linked, 'review', 3);
  f.change('complete', {result: '끝'});
  const closed = execute(f, {phase: 'fix', round: 3});
  assert.match(closed, /^kadan work reopen /);
  await f.refuses(linked, {...RALLY, rallyStep: 'fix'}, TEXT.step(linked, closed), '끝난 업무');
});

test('단계: 검수로 둔 채 묶음·라운드만 고치는 것, 검수로 바로잡는 것, 맡기기 전·비검수 카드의 변경은 된다', () => {
  const f = fixture(), key = f.review('review', {at: 'reported', outcome: 'changes'});
  const fixed = f.set(key, {rallyId: 'other', rallyTitle: '바로잡은 묶음', rallyRound: '3', rallyStep: 'review'});
  assert.deepEqual([fixed.rallyId, fixed.rallyRound, fixed.rallyStep], ['other', '3', 'review']);
  const odd = f.review('odd', {step: 'fix'});
  assert.equal(f.set(odd, {...RALLY, rallyStep: 'review'}).rallyStep, 'review');
  const fresh = f.review('fresh', {at: 'assigned'});
  assert.equal(f.set(fresh, {...RALLY, rallyStep: 'fix'}).rallyStep, 'fix');
  const impl = f.review('impl', {work: false, step: 'implementation', at: 'reported', outcome: 'implemented'});
  assert.equal(f.set(impl, NO_RALLY).rallyStep, null);
});

// ── 범위 ──
test('범위: 맡긴 검수의 범위는 담당이 있든 없든 바꾸거나 비울 수 없다', async () => {
  const f = fixture(), linked = f.review('linked', {at: 'reported'}), alone = f.review('alone', {work: false});
  for (const scope of ['넓힌 범위', '범위 2']) await f.refuses(linked, {scope}, TEXT.scope(linked, execute(f)), scope);
  await f.refuses(alone, {scope: '넓힌 범위'}, TEXT.scope(alone, newCard(f, instead(alone))));
  f.set(alone, {status: 'cancelled'});
  await f.refuses(alone, {scope: ''}, TEXT.scope(alone, newCard(f)), '닫은 카드는 --supersedes 없이');
  const unnamed = f.create('unnamed');
  f.link(unnamed, 'review', 2); f.report(unnamed, 'changes');
  await f.refuses(unnamed, {scope: '새 범위'}, TEXT.scope(unnamed, execute(f, {round: 2})), '담당 없음');
  f.change('update', {board: ''});
  assert.match(execute(f), /work update .* --board <판>/);
  await f.refuses(linked, {scope: '넓힌 범위'}, TEXT.scope(linked, execute(f)), '판 없는 업무');
});

test('범위: 줄바꿈 꼴과 앞뒤 공백만 다르면 같은 범위다. 저장된 글자를 지켜 판정이 낡지 않는다', async t => {
  for (const scope of ['한 줄 범위', '첫 줄\n둘째 줄\n', '  첫 줄\r\n둘째 줄  ']) {
    const f = fixture(), key = f.create('review');
    f.set(key, {status: 'assigned', scope, board: 'qa', role: A, ...RALLY, rallyStep: 'review'});
    f.link(key); f.send(key); f.report(key, 'changes'); agree(f);
    const crlf = scope.replace(/\r\n|\r|\n/g, '\r\n');
    for (const [sent, name] of [[scope, '그대로'], [crlf, '화면의 줄바꿈'], [` ${crlf.trim()}\r\n`, '앞뒤 공백']]) {
      const page = await f.post(key, {scope: sent, title: '제목 ' + name});
      assert.notEqual(page.status, 409, page.body);
      const saved = f.cards.get(key);
      assert.deepEqual([saved.title, saved.scope], ['제목 ' + name, scope], name);
      assert.equal(mergeCheck(WORK, {head: HEAD}, {home: f.home}).result, '같은 커밋 검수 changes', name);
    }
    const {works, ledger} = countReads(t, () => f.set(key, {scope: crlf}));
    assert.deepEqual([works, ledger], [0, 1]);
  }
});

test('범위: 맡기기 전인 검수와 비검수 카드는 범위를 바꿀 수 있다', () => {
  const f = fixture(), fresh = f.review('fresh', {at: 'assigned'});
  assert.equal(f.set(fresh, {scope: '넓힌 범위'}).scope, '넓힌 범위');
  const impl = f.review('impl', {work: false, step: 'implementation', at: 'reported', outcome: 'implemented'});
  assert.equal(f.cli(impl, {scope: '넓힌 범위'}).scope, '넓힌 범위');
});

// ── 상태 ──
test('상태: 맡긴 검수는 담당이 있든 없든 초안·설계완료로 되돌릴 수 없다', async () => {
  const f = fixture(), sent = f.review('sent'), passed = f.review('passed', {at: 'reported'});
  const unnamed = f.create('unnamed');
  f.set(unnamed, {scope: '범위'}); f.link(unnamed); f.report(unnamed, 'changes'); f.set(unnamed, {status: 'hold'});
  for (const key of [sent, passed, unnamed]) {
    for (const status of ['draft', 'ready']) await f.refuses(key, {status}, TEXT[status](f, key), `${key} ${status}`);
  }
  f.set(sent, {status: 'done'});
  await f.refuses(sent, {status: 'draft'}, TEXT.draft(f, sent), '완료에서 초안으로');
});

test('상태: 이미 초안·설계완료인 맡긴 검수의 메모는 더 읽지 않고 저장된다. 맡기기 전이면 되돌릴 수 있다', t => {
  for (const status of ['draft', 'ready']) {
    const f = fixture(), key = f.review('old', {at: 'reported'});
    f.old(key, {status, ...(status === 'ready' ? {role: null, board: null} : {})});
    const {works, ledger} = countReads(t, () => f.set(key, {status, title: '메모'}));
    assert.deepEqual([f.cards.get(key).title, works, ledger], ['메모', 0, 1], status);
    const fresh = f.review('fresh', {at: 'assigned'});
    assert.equal(f.set(fresh, {status}).status, status);
  }
});

test('상태: 결과가 있는 검수는 다시 배정으로 열 수 없고, 결과가 없으면 멈췄다가 이어 갈 수 있다', async () => {
  const f = fixture();
  const ended = {hold: {}, done: {}, cancelled: {}, superseded: {replacedByText: '이어받은 일'}};
  for (const [status, more] of Object.entries(ended)) {
    const key = f.review('linked-' + status, {at: 'reported', outcome: 'changes'});
    f.set(key, {status, ...more});
    await f.refuses(key, {status: 'assigned'}, TEXT.reopen(f, key, execute(f)), status);
    const alone = f.review('alone-' + status, {at: 'reported', work: false});
    f.set(alone, {status, ...more});
    const next = newCard(f, status === 'hold' ? instead(alone) : '');
    await f.refuses(alone, {status: 'assigned'}, TEXT.reopen(f, alone, next), '업무 밖 ' + status);
  }
  const archived = f.review('archived', {at: 'reported'});
  f.old(archived, {status: 'archived'});
  await f.refuses(archived, {status: 'assigned'}, TEXT.reopen(f, archived, execute(f)), '옛 보류');
  const open = f.review('open');
  f.set(open, {status: 'hold'});
  assert.equal(f.set(open, {status: 'assigned'}).status, 'assigned');
  const impl = f.review('impl', {work: false, step: 'implementation', at: 'reported', outcome: 'implemented'});
  f.set(impl, {status: 'done'});
  assert.equal(f.set(impl, {status: 'assigned'}).status, 'assigned', '비검수는 지금처럼 다시 연다');
});

test('상태: 실수로 멈추거나 닫은 검수를 done으로 되돌리면 머지·기각 판정이 그대로 살아난다', () => {
  for (const [outcome, result] of [['pass', '같음'], ['changes', '같은 커밋 검수 changes']]) {
    for (const status of ['hold', 'cancelled', 'superseded']) {
      const f = fixture(), key = f.review('review', {at: 'reported', outcome});
      if (outcome === 'changes') agree(f);
      const verdict = () => mergeCheck(WORK, {head: HEAD}, {home: f.home}).result;
      // 기각(review-dismiss)이 검수자 명단에서 읽는 판정.
      const listed = () => reviewRoster(f.works.get(WORK), indexCardsByKey(loadCenter(f.home).center.cards))
        .find(row => row.key === key)?.outcome;
      assert.deepEqual([verdict(), listed()], [result, outcome]);
      f.set(key, {status, ...(status === 'superseded' ? {replacedByText: '이어받은 일'} : {})});
      assert.equal(f.set(key, {status: 'done'}).status, 'done');
      assert.deepEqual([verdict(), listed()], [result, outcome], `${outcome} ${status}`);
    }
  }
});

// ── 종류 ──
test('종류: 맡긴 검수는 관리·조율 카드로 바꿀 수 없고, 맡기기 전·비검수 카드는 된다', async () => {
  const f = fixture(), linked = f.review('linked', {at: 'reported'}), alone = f.review('alone', {work: false});
  for (const key of [linked, alone]) await f.refuses(key, {workType: 'coordination'}, TEXT.coordination(f, key), key);
  const fresh = f.review('fresh', {at: 'assigned'});
  assert.equal(f.set(fresh, {workType: 'coordination'}).workType, 'coordination');
  const impl = f.review('impl', {work: false, step: 'implementation'});
  assert.equal(f.set(impl, {workType: 'coordination'}).workType, 'coordination');
});

// ── 여러 칸을 함께 바꿀 때 ──
test('순서: 여러 칸을 함께 바꾸면 되돌리기 → 다시 배정 → 담당 → 단계 → 범위 → 종류 순으로 하나만 알린다', () => {
  const f = fixture(), key = f.review('review', {at: 'reported'});
  const fields = {status: 'draft', role: X, ...RALLY, rallyStep: 'fix', scope: '새 범위', workType: 'coordination'};
  const says = text => assert.throws(() => f.set(key, fields), exactly(text));
  says(TEXT.draft(f, key));
  f.set(key, {status: 'hold'});
  fields.status = 'assigned'; says(TEXT.reopen(f, key, execute(f)));
  delete fields.status; says(f.linkedText(key));
  delete fields.role; says(TEXT.step(key, execute(f, {phase: 'fix'})));
  Object.assign(fields, {rallyStep: 'review'}); says(TEXT.scope(key, execute(f)));
  delete fields.scope; says(TEXT.coordination(f, key));
  // 보류(archived)로 바꾸는 요청은 먼저 있던 문구가 앞선다.
  assert.throws(() => f.set(key, {status: 'archived', scope: '새 범위'}), /^Error: 발령한 카드는 보류\(archived\)로 바꿀 수 없다/);
});

test('확인 불가: 업무나 원장을 읽지 못하면 이미 맡겼다고 하지 않고 확인하지 못했다고 거절한다', async () => {
  const changes = [{scope: '새 범위'}, {status: 'draft'}, {...RALLY, rallyStep: 'fix'}, {workType: 'coordination'}];
  const f = fixture(), fresh = f.review('fresh', {at: 'assigned'});
  appendStream(f.home, 'ledger.jsonl', {broken: true, raw: '{'});
  for (const fields of changes) await f.refuses(fresh, fields, BROKEN);
  const g = fixture(), passed = g.review('passed', {at: 'reported'});
  appendStream(g.home, 'works/qa/bad/events.jsonl', {key: 'qa/bad', revision: 9, executions: [], mailRefs: []});
  const text = '업무 연결 확인 불가: 업무 이력 손상';
  for (const fields of changes) await g.refuses(passed, fields, text);
  assert.throws(() => g.cards.checkSend(passed, A), exactly(text));
  assert.equal(g.set(passed, {status: 'done'}).status, 'done');
});

// ── 재발령 ──
test('재발령: 결과가 있는 검수 카드는 다시 발령할 수 없고, 결과가 없거나 비검수면 지금처럼 간다', () => {
  const f = fixture();
  for (const outcome of ['pass', 'changes', 'exception']) {
    const linked = f.review('linked-' + outcome, {at: 'reported', outcome});
    assert.throws(() => f.cards.checkSend(linked, A),
      exactly(TEXT.resend(linked, outcome, `--work ${WORK}`, execute(f))));
    const alone = f.review('alone-' + outcome, {at: 'reported', outcome, work: false});
    assert.throws(() => f.cards.checkSend(alone, A),
      exactly(TEXT.resend(alone, outcome, `--execution ${alone}`, newCard(f, instead(alone)))));
  }
  const open = f.review('open');
  assert.equal(f.cards.checkSend(open, A).key, open);
  const impl = f.review('impl', {work: false, step: 'implementation', at: 'reported', outcome: 'implemented'});
  assert.equal(f.cards.checkSend(impl, A).key, impl);
  // 완료까지 확정한 실행은 전부터 있던 문구가 앞선다.
  const finished = f.review('finished', {at: 'reported'});
  f.done(finished);
  assert.throws(() => f.cards.checkSend(finished, A), /이미 완료 확정된 실행은 다시 발령할 수 없다/);
});

test('재발령: 답장과 답을 기다리는 질문은 결과 뒤에도 발령으로 추론하지 않는다', () => {
  const f = fixture(), key = f.review('review', {at: 'reported', outcome: 'changes'});
  const infer = more => inferDispatchTask(f.home, {executionKey: key, role: A, ...more});
  assert.equal(infer({}), 'review');
  assert.deepEqual([infer({expectReply: true}), infer({replyTo: 'm'})], [null, null]);
});

// 발령 검사 뒤 실제로 보내는 길(guardedSend). 창은 가짜다. onAlive·onSend: 보내기 전·보내는 도중에 끼는 일.
const PID = '54321', SESSION = 'kadan-' + A;
function sender(f, {onAlive = () => {}, onSend = () => {}} = {}) {
  appendLedger({kind: 'start', role: A, session: SESSION, floor: 'tmux', panePid: PID, cmd: 'codex --model test-model'},
    f.home);
  const out = {sent: 0, rows: () => readLedger(f.home).filter(e => e.kind === 'send' && e.session === SESSION)};
  const floor = {name: 'tmux', pid: () => PID, alive: () => { onAlive(); return true; },
    send: () => { out.sent++; onSend(); return {}; }};
  out.go = (key, {work = true} = {}) => guardedSend({floor, session: SESSION, role: A, taskId: key,
    roleProfile: 'reviewer', recordedPid: PID, message: '검수하라', home: f.home,
    env: {KADAN_HOME: f.home, KADAN_ROLE: SUP},
    mailContext: {...(work ? {workKey: WORK} : {}), executionKey: key}});
  return out;
}
const caught = act => { try { act(); } catch (error) { return error; } return null; };
const PR = JSON.stringify({files: [{filename: 'src/a.mjs', status: 'modified'}],
  requiredChecks: [{name: 'ci', state: 'SUCCESS', bucket: 'pass'}],
  repo: {mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true},
  pr: {url: 'https://github.com/acme/qa/pull/7', number: 7, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN', headRefOid: HEAD, baseRefName: 'main', changedFiles: 1}});

// [결과가 등록된 때, 창에 보낸 횟수, 오류의 delivery(null이면 오류 없음)].
for (const [when, sent, delivery] of [['before', 0, 'not-sent'], ['between', 0, 'not-sent'], ['delivery', 1, 'sent'],
  ['after', 1, null]]) {
  test(`재발령 경합: changes가 발령의 ${when}에 등록돼도 머지는 계속 막힌다`, t => {
    t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-12-01T00:00:00Z')});
    const f = fixture(), key = f.review('against');
    agree(f);
    setRepoPolicy(f.home, {repo: 'acme/qa', deployBranch: '없음', nightMerge: '허용', by: 'test', record: () => {}});
    const report = () => { t.mock.timers.tick(100); f.report(key, 'changes'); t.mock.timers.tick(100); };
    const at = name => () => { if (when === name) report(); };
    const run = sender(f, {onAlive: at('between'), onSend: at('delivery')});
    at('before')();
    const error = caught(() => run.go(key));
    at('after')();
    assert.equal(run.sent, sent);
    if (delivery === null) assert.equal(error, null);
    else {
      assert.equal(error.message, TEXT.resend(key, 'changes', `--work ${WORK}`, execute(f)));
      assert.equal(error.delivery, delivery);
    }
    const rows = run.rows();
    assert.equal(rows.length, sent);
    if (when === 'delivery') {
      // 전달 사실만 남는다: 발령 표시(taskId)가 없고, 정상 발령 줄에 없던 칸도 없다.
      const g = fixture(), normal = g.review('against');
      const known = Object.keys(sender(g).go(normal));
      assert.deepEqual(['taskId', 'rawTaskId', 'dispatchId'].filter(name => name in rows[0]), []);
      assert.deepEqual(Object.keys(rows[0]).filter(name => !known.includes(name) && name !== 't'), []);
      assert.equal(rows[0].executionKey, key);
    }
    const {cards} = loadCenter(f.home).center;
    assert.equal(stage(cards.find(c => c.key === key)).stale, false);
    const gate = mergeGate(WORK, PR, {home: f.home, by: SUP, deps: {origin: () => 'acme/qa'}});
    assert.deepEqual([gate.verdict, mergeCheck(WORK, {head: HEAD}, {home: f.home}).result],
      ['reject', '같은 커밋 검수 changes']);
  });
}

test('재발령 경합: 도중에 결과가 붙었는데 맡긴 검수인지 확인하지 못해도 발령으로 적지 않는다', () => {
  const spoil = {
    '원장 손상': f => appendStream(f.home, 'ledger.jsonl', {broken: true, raw: '{'}),
    '업무 읽기 실패': f =>
      appendStream(f.home, 'works/qa/bad/events.jsonl', {key: 'qa/bad', revision: 9, executions: [], mailRefs: []}),
    '카드 이력 손상': (f, key) => appendStream(f.home, `cards/${key}/events.jsonl`, {key, revision: 99}),
  };
  for (const [name, act] of Object.entries(spoil)) for (const when of ['onAlive', 'onSend']) {
    const f = fixture(), key = f.review('review');
    const run = sender(f, {[when]: () => { f.report(key, 'exception'); act(f, key); }});
    const error = caught(() => run.go(key));
    assert.match(error?.message ?? '', /확인 불가|다시 발령할 수 없다/, `${name} ${when}`);
    assert.deepEqual([run.sent, error.delivery], when === 'onAlive' ? [0, 'not-sent'] : [1, 'sent'], `${name} ${when}`);
    const rows = run.rows();
    assert.deepEqual([rows.length, rows.some(row => 'taskId' in row)], [run.sent, false], `${name} ${when}`);
  }
});

test('재발령 경합: 비검수 카드는 도중에 결과가 붙어도 지금처럼 발령으로 적는다', () => {
  for (const when of ['onAlive', 'onSend']) {
    const f = fixture(), key = f.review('impl', {step: 'implementation', work: false});
    const run = sender(f, {[when]: () => f.report(key, 'implemented')});
    run.go(key, {work: false});
    assert.deepEqual([run.sent, run.rows()[0].taskId], [1, 'impl'], when);
  }
});

// ── 정상 마감 ──
test('정상 마감: 결과가 있는 검수도 실행 확정과 함께 닫기, 업무 완료·취소의 카드 닫기가 된다', () => {
  for (const action of ['complete', 'cancel']) {
    const f = fixture(), key = f.review('review', {at: 'reported'});
    const alone = f.review('alone', {at: 'reported', work: false});
    for (const target of [key, alone]) f.done(target);
    assert.equal(closeCardAfterDone(alone, {home: f.home, by: SUP}).state, 'closed');
    const {cardClose} = f.change(action, {result: '확인함'});
    assert.deepEqual([cardClose.closed.map(c => c.key), cardClose.failed], [[key], []], action);
    assert.equal(f.cards.get(key).status, 'done');
  }
});

test('정상 교대: 결과를 낸 검수를 새 검수 실행에 넘기고 옛 카드를 대체·취소로 닫는다', () => {
  for (const status of ['superseded', 'cancelled']) {
    const f = fixture(), old = f.review('old', {at: 'reported', outcome: 'changes'});
    const next = f.create('next');
    f.assign(next, {role: B}); f.link(next); f.send(next, {role: B}); f.report(next);
    f.set(old, {status, ...(status === 'superseded' ? {replacedBy: next} : {})});
    assert.equal(mergeCheck(WORK, {head: HEAD}, {home: f.home}).result, '같음', status);
  }
});

// ── 경합 ──
test('경합: 준비한 뒤 붙은 발령도 놓치지 않고 카드·업무 양쪽에서 거절한다', () => {
  const cases = [[{scope: '새 범위'}, (f, key) => TEXT.scope(key, execute(f))], [{status: 'draft'}, TEXT.draft],
    [{...RALLY, rallyStep: 'fix'}, (f, key) => TEXT.step(key, execute(f, {phase: 'fix'}))],
    [{workType: 'coordination'}, TEXT.coordination]];
  for (const [fields, text] of cases) {
    const f = fixture(), key = f.review('race', {at: 'assigned'}), before = f.cards.get(key);
    assert.throws(() => raced(f, key, () => f.send(key), fields), exactly(text(f, key)));
    assert.deepEqual(f.cards.get(key), before);
  }
  const links = [['unlink', {}, TEXT.unlink],
    ['link', {phase: 'fix', round: 1}, (f, key) => TEXT.link(f, key, 'fix', 1)]];
  for (const [action, more, text] of links) {
    const f = fixture(), key = f.review('race', {at: 'assigned'});
    const store = new WorkStore(f.home), before = f.works.get(WORK), options = {by: SUP, note: '경합'};
    store.locked = fn => { f.send(key); return WorkStore.prototype.locked.call(store, fn); };
    assert.throws(
      () => store.change(WORK, action, {execution: key, ...more}, {...options, revision: before.revision}),
      exactly(text(f, key)), action);
    assert.deepEqual(f.works.get(WORK), before);
  }
});

// ── 조회 횟수 ──
test('조회 횟수: 그대로 다시 저장·검수 연결·비검수 연결은 원장과 업무를 더 읽지 않는다', t => {
  const f = fixture(), review = f.review('review', {at: 'reported'});
  const impl = f.review('impl', {step: 'implementation', at: 'reported', outcome: 'implemented', work: false});
  const {rallyId, rallyTitle, rallyRound, rallyStep, scope, board, title} = f.cards.get(review);
  const resend = {title, status: 'assigned', scope, board, role: A, rallyId, rallyTitle, rallyRound, rallyStep,
    workType: 'execution'};
  const reads = act => { const {works, ledger} = countReads(t, act); return [works, ledger]; };
  assert.deepEqual(reads(() => f.set(review, resend)), [0, 1], '화면이 채운 값 그대로 저장');
  assert.deepEqual(reads(() => f.set(review, {...resend, rallyRound: '2'})), [0, 1], '검수로 둔 채 라운드만');
  // work link는 전부터 다른 업무에 연결됐는지 한 번 본다. 원장은 읽지 않는다.
  assert.deepEqual(reads(() => f.link(review, 'review', 2)), [1, 0], '검수 라운드 정정');
  assert.deepEqual(reads(() => f.link(impl, 'implementation')), [1, 0], '비검수 연결');
  assert.deepEqual(reads(() => f.change('unlink', {execution: impl})), [0, 0], '비검수 떼기');
  const refused = act => reads(() => assert.throws(act));
  assert.deepEqual(refused(() => f.set(review, {scope: '새 범위'})), [1, 1], '거절: 업무 한 번, 원장은 그대로 한 번');
  assert.deepEqual(refused(() => f.change('unlink', {execution: review})), [0, 1], '거절: 원장 한 번');
});

test('조회 횟수: 결과가 없는 발령 검사는 업무·원장을 더 읽지 않는다', t => {
  const f = fixture(), open = f.review('open');
  const impl = f.review('impl', {step: 'implementation', at: 'reported', outcome: 'implemented', work: false});
  const cards = f.cards.listSummaries(), entries = readLedger(f.home);
  const look = key => countReads(t, () => f.cards.checkSend(key, A, cards, entries));
  const seen = look(open);
  assert.deepEqual([seen.works, seen.ledger], [0, 0]);
  assert.ok(!seen.sql.some(sql => /ledger|works/.test(sql)), seen.sql.join('\n'));
  // 검수였던 적이 없는 카드는 발령 때의 단계를 가리려고 원장의 발령 줄을 훑지 않는다.
  const ordered = ({sql}) => sql.filter(text => text.includes('instr(payload,?)')).length;
  const seenImpl = look(impl);
  assert.deepEqual([seenImpl.ledger, ordered(seenImpl)], [0, 0]);
  for (const fields of [{scope: '새 범위'}, {role: B}]) {
    assert.equal(ordered(countReads(t, () => f.set(impl, fields))), 0, JSON.stringify(fields));
  }
  // 대조: 검수였던 적이 있고 연결·판정으로 가릴 수 없으면 훑는다.
  const once = f.review('once', {at: 'reported', outcome: 'exception', work: false});
  assert.equal(ordered(countReads(t, () => assert.throws(() => f.set(once, {scope: '새 범위'})))), 1);
});

test('조회 횟수: 결과가 없는 정상 발령은 보내기 직전과 기록 직전에 그 카드만 다시 본다', t => {
  const f = fixture(), key = f.review('open'), run = sender(f);
  const {works, ledger, sql} = countReads(t, () => run.go(key));
  assert.deepEqual([run.sent, works, ledger], [1, 1, 1], '발령이 전부터 읽던 업무·원장 한 번씩뿐');
  assert.equal(sql.filter(text => text.includes('instr(payload,?)')).length, 0);
  // 전부터 결과가 있던 비검수 카드의 재발령: 발령 검사가 업무를 한 번 보고, 보내면서 다시 보지는 않는다.
  const impl = f.review('impl', {step: 'implementation', at: 'reported', outcome: 'implemented', work: false});
  const again = sender(f), checked = countReads(t, () => f.cards.checkSend(impl, A, f.cards.listSummaries(), []));
  const resent = countReads(t, () => again.go(impl, {work: false}));
  assert.deepEqual([again.sent, checked.works, resent.ledger], [1, 1, 1]);
  const lookups = ({sql}) => sql.filter(text => text.includes("stream GLOB '*/events.jsonl'")).length;
  assert.equal(lookups(resent), lookups(checked), '업무·주소 목록 조회가 발령 검사의 몫뿐');
  // 보내는 도중 결과가 붙으면 원장을 한 번 더 읽는다. 기록하는 쓰기 잠금 안에서는 처음부터 다시 읽지 않는다.
  // 시험이 끼워 넣은 결과 등록이 읽는 몫은 따로 세어 뺀다.
  const late = f.review('late');
  let reporting = null;
  const racing = sender(f, {onSend: () => { reporting = countReads(t, () => f.report(late, 'changes')).ledger; }});
  const racingReads = countReads(t, () => assert.throws(() => racing.go(late), /다시 발령할 수 없다/)).ledger;
  assert.deepEqual([reporting, racingReads - reporting], [1, 2]);
});

test('조회 횟수: 업무에만 검수로 연결된 카드도 원장을 쓰기 잠금 밖에서 미리 읽는다', t => {
  for (const [action, more] of [['unlink', {}], ['link', {phase: 'fix', round: 1}]]) {
    for (const [at, refused] of [['sent', true], ['assigned', false]]) {
      const f = fixture(), key = f.review('linked-only', {step: 'implementation', at});
      const store = new WorkStore(f.home), {revision} = f.works.get(WORK);
      const reads = {inside: null};
      store.locked = fn => WorkStore.prototype.locked.call(store, () => {
        let error = null, out;
        reads.inside = countReads(t, () => { try { out = fn(); } catch (thrown) { error = thrown; } }).ledger;
        if (error) throw error;
        return out;
      });
      const {ledger} = countReads(t, () => {
        const error = caught(() => store.change(WORK, action, {execution: key, ...more},
          {revision, by: SUP, note: '미리 읽기'}));
        assert.equal(Boolean(error), refused, `${action} ${at} ${error?.message}`);
      });
      assert.deepEqual([ledger, reads.inside], [1, 0], `${action} ${at}`);
    }
  }
});

// ── 거절 문구의 명령을 그대로 친다 ──
// 실패한 명령이 낸 거절 문구 한 줄.
const refusedLine = (rig, args) => {
  const out = rig.raw(args);
  assert.notEqual(out.status, 0, out.stdout);
  const line = out.stderr.split('\n').find(text => /이미 (맡겼거나|결과가)/.test(text));
  assert.ok(line, out.stderr);
  return line;
};
const NOTE = '--note <이유>';
const statusCommand = (rig, text, key, status) =>
  typed(text, `card update ${key} --revision ${rig.card(key).revision} --status ${status}`, NOTE, rig.fill);

test('안내 명령: 업무 밖 검수의 멈춤·취소·완료 복원·새 카드 명령이 적힌 그대로 된다',
  {skip: !hasTmux, timeout: 240_000}, () => {
    const rig = cliRig({[A]: SUP, [SUP]: '@user'});
    let made = 0;
    try {
      const review = id => {
        const {key, resultPath} = rig.json(['card', 'create', `qa/${id}`, '--repo-path', rig.home,
          '--source', rig.body]);
        rig.json(rig.update(key, '--status', 'assigned', '--scope', '범위', '--board', 'qa', '--role', A,
          '--rally-id', 'r1', '--rally-title', '묶음', '--rally-round', '1', '--rally-step', 'review'));
        fs.writeFileSync(resultPath, '# 결과');
        rig.json(['card', 'report', key, '--revision', '2', '--outcome', 'pass', '--sha', HEAD], A);
        return key;
      };
      const create = (text, end) => {
        const id = `card-new-${++made}`;
        const card = rig.json(typed(text, 'card create', end, {...rig.fill, 새ID: id}));
        assert.equal(card.key, `qa/${id}`);
        return card;
      };
      // 5번: 초안·설계완료 → 멈춤·취소. 6번: 멈춘 카드의 완료 복원, 끝난 카드의 새 카드.
      const back = review('card-back');
      for (const status of ['draft', 'ready']) {
        const text = refusedLine(rig, rig.update(back, '--status', status));
        assert.equal(rig.json(statusCommand(rig, text, back, 'hold')).status, 'hold');
        const again = refusedLine(rig, rig.update(back, '--status', 'assigned'));
        assert.equal(rig.json(statusCommand(rig, again, back, 'done')).status, 'done');
      }
      const reopened = refusedLine(rig, rig.update(back, '--status', 'assigned'));
      assert.ok(!reopened.includes('--status done'), reopened);
      create(reopened, '--source <파일>');
      const drop = refusedLine(rig, rig.update(back, '--status', 'ready'));
      assert.equal(rig.json(statusCommand(rig, drop, back, 'cancelled')).status, 'cancelled');
      // 3번: 다른 단계. 8번: 조율 카드. 4번: 범위(옛 카드를 대체로 닫는다). 7번: 재발령.
      const open = review('card-open');
      create(refusedLine(rig, rig.update(open, '--rally-id', 'r1', '--rally-title', '묶음', '--rally-round', '1',
        '--rally-step', 'fix')), '--source <파일>');
      const coordinate = refusedLine(rig, rig.update(open, '--work-type', 'coordination'));
      assert.equal(create(coordinate, '--work-type coordination').workType, 'coordination');
      const rescope = refusedLine(rig, rig.update(open, '--scope', '새 범위'));
      assert.equal(create(rescope, instead(open).trim()).superseded.key, open);
    } finally { rig.cleanup(); }
  });

test('안내 명령: 업무에 연결된 검수의 떼기·단계·범위·재발령 거절이 알린 명령이 적힌 그대로 되고, 우편은 판정을 바꾸지 않는다',
  {skip: !hasTmux, timeout: 300_000}, async () => {
    const rig = cliRig({[A]: SUP, [B]: SUP, [SUP]: '@user'});
    try {
      for (const role of [SUP, A, B]) await rig.start(role, IDLE, role === SUP ? 'conductor' : 'reviewer');
      rig.json(['work', 'create', WORK, '--title', '업무', '--goal', '목표', '--scope', '범위', '--acceptance', '조건',
        '--owner', SUP, '--repo-path', rig.home, '--board', 'qa']);
      const revision = () => String(rig.json(['work', 'show', WORK]).revision);
      const {card} = rig.json(['work', 'execute', WORK, '--revision', '1', '--phase', 'review', '--round', '1',
        '--title', '검수', '--body-file', rig.body, '--assign', A, '--dispatch', '검수하라', '--note', '첫 검수']);
      const key = card.key, fill = {...rig.fill, 내용: '결과 뒤 묻는 말', 단계: 'fix'};
      fs.writeFileSync(rig.card(key).resultPath, '# 결과');
      const report = (target, outcome, role) => rig.json(['card', 'report', target,
        '--revision', String(rig.card(target).revision), '--outcome', outcome, '--sha', HEAD], role);
      report(key, 'changes', A);
      // 다른 검수자의 pass. A의 changes가 빠지면 관문이 '같음'으로 열린다.
      const agreed = rig.json(['work', 'execute', WORK, '--revision', revision(), '--phase', 'review', '--round', '1',
        '--title', '검수 2', '--body-file', rig.body, '--assign', B, '--note', '둘째 검수']).card;
      fs.writeFileSync(rig.card(agreed.key).resultPath, '# 결과');
      report(agreed.key, 'pass', B);
      const verdict = () => mergeCheck(WORK, {head: HEAD}, {home: rig.home}).result;
      const execute = (text, assigned) => {
        const made = rig.json(typed(text, 'work execute', NOTE, fill));
        if (assigned) assert.deepEqual([made.card.role, made.card.rallyStep], [B, 'review']);
        return made;
      };
      // 7번: 세 발령 명령 모두 거절된다. 안내한 우편과 질문은 간다.
      const task = key.split('/')[1];
      const resends = [['dispatch', A, '--task', task, '다시 하라'], ['send', A, '--task', task, '다시 하라'],
        ['send', A, '--execution', key, '다시 하라']];
      for (const args of resends) {
        const text = refusedLine(rig, args);
        assert.ok(text.includes(`(${key}, 결과 changes)`), text);
        rig.run(typed(text, 'mail', "'<내용>'", fill));
        assert.equal(verdict(), '같은 커밋 검수 changes');
      }
      await until(() => rig.received(A).includes('결과 뒤 묻는 말'), '결과 뒤 우편');
      assert.ok(!rig.received(A).includes('다시 하라'), '거절된 발령은 창에 들어가지 않는다');
      rig.run(['mail', A, '--execution', key, '실행 주소로 묻는 말']);
      rig.run(['send', A, '--execution', key, '--expect-reply', '답을 기다리는 질문']);
      const question = readLedger(rig.home).filter(e => e.kind === 'send' && e.expectReply).at(-1);
      rig.run(['send', SUP, '--reply-to', question.mailId, '답'], A);
      assert.equal(verdict(), '같은 커밋 검수 changes');
      execute(refusedLine(rig, resends[0]), true);
      // 7번, 업무 밖 검수: 실행 주소로 보내는 우편과, 옛 카드를 대체로 닫는 새 카드 명령.
      const outside = rig.json(['card', 'create', 'qa/card-outside', '--repo-path', rig.home, '--source', rig.body]);
      rig.json(rig.update(outside.key, '--status', 'assigned', '--scope', '범위', '--board', 'qa', '--role', A,
        '--rally-id', 'r2', '--rally-title', '묶음', '--rally-round', '1', '--rally-step', 'review'));
      rig.run(['dispatch', A, '--task', 'card-outside', '업무 밖 검수']);
      fs.writeFileSync(outside.resultPath, '# 결과');
      report(outside.key, 'changes', A);
      for (const args of [['dispatch', A, '--task', 'card-outside', '또 하라'],
        ['send', A, '--execution', outside.key, '또 하라']]) {
        const text = refusedLine(rig, args), before = rig.card(outside.key);
        rig.run(typed(text, `mail ${A} --execution ${outside.key}`, "'<내용>'", {...fill, 내용: '업무 밖에 묻는 말'}));
        assert.deepEqual(rig.card(outside.key), before);
      }
      await until(() => rig.received(A).includes('업무 밖에 묻는 말'), '업무 밖 우편');
      assert.ok(!rig.received(A).includes('또 하라'));
      const replaced = rig.json(typed(refusedLine(rig, ['dispatch', A, '--task', 'card-outside', '또 하라']),
        'card create', instead(outside.key).trim(), {...fill, 새ID: 'card-outside-next'}));
      assert.equal(replaced.superseded.key, outside.key);
      // 4번 범위, 3번 단계(카드), 2번 단계(업무): 검수로 정정하는 명령과 새 실행 명령.
      execute(refusedLine(rig, rig.update(key, '--scope', '새 범위')), true);
      const step = execute(refusedLine(rig, rig.update(key, '--rally-id', 'r', '--rally-title', '묶음',
        '--rally-round', '1', '--rally-step', 'fix')));
      assert.equal(step.executions.at(-1).phase, 'fix');
      const cleared = execute(refusedLine(rig, rig.update(key, '--rally-id', '', '--rally-title', '',
        '--rally-round', '', '--rally-step', '')));
      assert.equal(cleared.executions.at(-1).phase, 'fix');
      const relink = () => refusedLine(rig, ['work', 'link', WORK, '--revision', revision(), '--execution', key,
        '--phase', 'fix', '--round', '2', '--note', '단계 변경']);
      const linked = rig.json(typed(relink(), 'work link', NOTE, fill));
      assert.deepEqual(linked.executions[0], {key, phase: 'review', round: 2});
      assert.equal(execute(relink()).executions.at(-1).phase, 'fix');
      // 1번 떼기: 멈춤·취소 명령, 취소한 뒤에는 연결을 그대로 둔다.
      const unlink = () => refusedLine(rig, ['work', 'unlink', WORK, '--revision', revision(), '--execution', key,
        '--note', '떼기']);
      assert.equal(rig.json(statusCommand(rig, unlink(), key, 'hold')).status, 'hold');
      // 6번: 멈춘 카드의 완료 복원과 새 실행.
      const reopened = refusedLine(rig, rig.update(key, '--status', 'assigned'));
      execute(reopened, true);
      assert.equal(rig.json(statusCommand(rig, reopened, key, 'done')).status, 'done');
      assert.equal(verdict(), '같은 커밋 검수 changes');
      assert.equal(rig.json(statusCommand(rig, unlink(), key, 'cancelled')).status, 'cancelled');
      assert.ok(unlink().endsWith(TEXT.unlinkEnded(key, 'cancelled')));
    } finally { rig.cleanup(); }
  });
