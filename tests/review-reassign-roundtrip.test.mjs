// Why: 결과를 등록한 뒤 새 발령 없이 담당을 다른 역할로 바꿨다가 되돌리면 기존 검수 판정이 되살아난다.
// 바꾼 동안 pass는 빠지지만 changes는 계속 머지를 막는다(2026-12-29 결정, TODO:KDN-TODO-1124).
// 2026-12-29 슈퍼감독 결정(kyle 위임)으로 이 동작을 그대로 두기로 해, 실제 CLI·원장·카드로 고정한다(TODO:KDN-TODO-1106).
// 판정은 검수한 커밋에 묶여 있고 새 발령이 없으면 검수 대상도 바뀌지 않는다. 영구 무효로 닫으면 머지를 막던 changes까지 사라진다.
// 지금 명령은 그런 담당 변경을 거절한다(KDN-TODO-1145). 옛 카드는 이력을 심어 보고, 거절과 kadan swap 인계는 실제 CLI로 본다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {hasTmux, swapRig, IDLE} from './helpers/swap-rig.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {operationsFlowDetail} from '../src/operations-flow.mjs';
import {mergeCheck} from '../src/merge-check.mjs';
import {plantReassign} from './helpers/old-reassign.mjs';

delete process.env.TMUX;
delete process.env.TMUX_PANE;

const SUP = 'qa-감독', A = 'qa-검수자', B = 'qa-검수자-2', X = 'qa-검수자-9', OTHER = 'qa-다른검수자';
const WORK = 'qa/work', HEAD = 'a'.repeat(40);

for (const outcome of ['pass', 'changes']) {
  for (const handed of [false, true]) {
    const route = handed ? `인계 있음(${A}→${B}→${X}→${B})` : `인계 없음(${A}→${X}→${A})`;
    test(`${outcome} · ${route}: ${outcome === 'pass' ? '다른 역할에 있는 동안만 판정이 빠진다' : '다른 역할에 있는 동안에도 막는다'}`,
      {skip: !hasTmux, timeout: 120_000}, async () => {
        const rig = swapRig({parents: {[A]: SUP, [OTHER]: SUP, [SUP]: '@user'}, by: SUP});
        try {
          await rig.start(A, IDLE, 'reviewer');
          const works = new WorkStore(rig.home);
          works.create({key: WORK, title: '업무', goal: '목표', scope: '범위', acceptance: '조건', owner: SUP,
            repoPath: fs.realpathSync.native(rig.home)});
          const review = (id, role) => {
            const key = rig.assign(id, role);
            works.change(WORK, 'link', {execution: key, phase: 'review', round: 1},
              {revision: works.get(WORK).revision, by: SUP, note: '연결'});
            return key;
          };
          const report = (key, role, result) => {
            const card = rig.card(key);
            fs.writeFileSync(card.resultPath, `검수 결과 ${key}`);
            rig.json(['card', 'report', key, '--revision', String(card.revision), '--outcome', result, '--sha', HEAD], role);
          };
          // changes만 있으면 머지 판정이 늘 '검수 pass 없음'이라 빠졌는지 되살아났는지 가릴 수 없다. 다른 검수자의 pass를 함께 둔다.
          if (outcome === 'changes') {
            await rig.start(OTHER, IDLE, 'reviewer');
            report(review('card-other', OTHER), OTHER, 'pass');
          }
          const key = review('card-review', A);
          report(key, A, outcome);

          const look = () => {
            const row = operationsFlowDetail(rig.home, WORK).executions.find(item => item.key === key);
            const judged = mergeCheck(WORK, {head: HEAD}, {home: rig.home});
            return {role: row.role, quality: row.quality, merge: judged.result, by: judged.review?.key ?? null};
          };
          // 저장소가 막기 전에 담당만 바꾼 옛 카드(KDN-TODO-1145). 지금 명령은 아래 시험처럼 거절한다.
          const reassign = role => plantReassign(rig.home, key, {role}, {by: SUP, note: '재배정'});
          const standing = role => (outcome === 'pass'
            ? {role, quality: 'pass', merge: '같음', by: key}
            : {role, quality: 'changes', merge: '같은 커밋 검수 changes', by: key});
          const absent = outcome === 'pass'
            ? {role: X, quality: null, merge: '검수 pass 없음', by: null}
            : standing(X);

          // 지금 명령은 새 발령·인계 없이 담당만 바꾸는 것을 거절하고 판정은 그대로다(KDN-TODO-1145).
          const locked = (role, label) => {
            const revision = String(rig.card(key).revision), before = look();
            const out = rig.raw(['card', 'update', key, '--revision', revision, '--role', role, '--note', '재배정']);
            assert.notEqual(out.status, 0, label);
            assert.match(out.stderr, new RegExp(`이미 맡겼거나 결과가 있는 검수라 담당을 바꿀 수 없다 \\(${key}, 담당 ${holder}\\)`));
            assert.deepEqual([String(rig.card(key).revision), look()], [revision, before], label);
          };
          assert.deepEqual(look(), standing(A), '등록 직후');
          let holder = A;
          if (handed) {
            rig.finish(await rig.prepareSwap(A, B));
            holder = B;
            assert.deepEqual(look(), standing(B), '인계 뒤');
            locked(A, '인계 뒤 선임으로 되돌리기');
          }
          locked(X, '제3 역할로 바꾸기');
          reassign(X);
          assert.deepEqual(look(), absent, '다른 역할로 바꾼 동안');
          reassign(holder);
          assert.deepEqual(look(), standing(holder), '되돌린 뒤');
        } finally {
          rig.cleanup();
        }
      });
  }
}
