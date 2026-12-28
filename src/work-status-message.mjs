// 업무 글의 "상태 메시지" 본문 — WorkStore·카드·원장에서만 만든다(AI 호출 없음). 고정 틀, 2,000자 안.
// 디스코드 포럼 업무 글에 하나만 두고, 바뀔 때마다 이 본문으로 그 메시지를 고쳐 쓴다(user-notify.mjs의 refreshWorkStatus).
import {createRequire} from 'node:module';
import {WorkStore, workPhases, closableExecution} from './work-store.mjs';
import {CardStore} from './card-store.mjs';
import {buildCardCenter, reportedActivity} from './card-center.mjs';
import {readLedgerState,projectLedger} from './ledger-domains.mjs';
import {withEffectiveOwner,isTurnCurrent} from './handover-state.mjs';
import {statusLabel} from './status-labels.mjs';

// 후속 판정 모듈은 쓸 때 읽는다. 맨 위에서 import하면 바닥(floor-tmux) → 알림 → 이 파일 → 후속 판정 → 바닥으로 도는 순환이 생겨
// watch.mjs를 먼저 읽는 프로세스가 시작하지 못한다.
const require = createRequire(import.meta.url);

const LIMIT = 2000;
const MAX_LISTED = 8;
const WORK_STATE = {open: '열림', hold: '일시정지', done: '완료', cancelled: '취소'};
// 저장된 시작·대기 보고(card progress)는 그 시점 보고일 뿐 실시간 생존이 아니다. 문구에 '보고 기준'을 붙여 구분한다.
const REPORTED = {running: '시작함(보고 기준)', waiting: '결과 대기(보고 기준)'};
// 카드 상태 계산(card-center.mjs)과 같은 reportedActivity 판정이다. 생존은 모르므로 alive:false. 조건을 못 채우면 '발령됨'(statusLabel).
const stateText = card => {
  if (!card) return '카드 없음';
  const reported = card.displayState === 'unconfirmed' ? reportedActivity(card, card.runs ?? [], {alive: false}) : null;
  return reported ? REPORTED[reported] : statusLabel(card.displayState);
};
const cut = (text, max) => { const t = String(text ?? '').replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };
const minute = iso => (Number.isFinite(Date.parse(iso)) ? new Date(iso).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '모름');

// 반환: {content, title, ended(업무가 완료·취소면 true — 포럼 글 보관 판단)} 또는 업무를 못 읽으면 null(상태 메시지를 만들지 않는다).
// 현재 차례·다음 행동은 적어 둔 뒤 실행이 움직이지 않았을 때만 적은 그대로다. 그 밖에는 대시보드와 같은 후속 판정(followup)을 쓴다.
// 데이터가 10배면? 원장은 지금처럼 한 번만 읽는다. 후속 판정은 그 읽은 원장을 메모리에서 한 번 더 훑어 시간·메모리가 원장 줄 수에
// 비례하고, 차례가 지난 업무일 때만 돈다.
// summary: 나중에 설명 AI 요약 한 줄이 들어갈 자리. 지금은 비워 둔다.
export function buildWorkStatus(home, workKey, {summary = ''} = {}) {
  let work, turn, next, running = [], hidden = 0, failed = 0;
  try {
    // 카드 상태·책임 감독·후속 판정이 한 번 읽은 원장을 함께 쓴다
    const ledgerState = readLedgerState(home), entries = projectLedger(ledgerState);
    const stored = new WorkStore(home).get(workKey);
    work = withEffectiveOwner(stored, entries);
    const center = buildCardCenter({cards: new CardStore(home).list(), entries, tree: [], runtimeKnown: false});
    // 열린 실행 판정은 업무 완료 확인(work-store.mjs)과 같은 closableExecution이다: 원장 결과 failed로 끝난 실행은 열려 있지 않다.
    const all = work.executions.map(x => ({x, card: center.cards.find(c => c.key === x.key)}));
    ({turnOwner: turn, nextAction: next} = work);
    if (!isTurnCurrent(work, all.map(x => x.card).filter(Boolean))) {
      const {operationsFlowSummaries} = require('./operations-flow.mjs');
      const {followup} = operationsFlowSummaries(home, [stored], {ledgerState, cards: center.cards}).get(work.key);
      turn = followup.owner === '@user' ? '사용자' : followup.owner;
      next = followup.next;
    }
    const isOpen = ({card}) => !card || card.ambiguous || !closableExecution(card);
    const open = all.filter(isOpen);
    // 실패 수는 실행 기록(runs) 기준이다: 업무 마감이 실패한 실행 카드를 done으로 닫아도 남는다. 취소·대체로 정리한 카드는 세지 않는다.
    failed = all.filter(x => !isOpen(x) && ['done', 'failed'].includes(x.card.displayState)
      && x.card.runs.some(r => r.state === 'failed')).length;
    hidden = Math.max(0, open.length - MAX_LISTED);
    running = open.slice(0, MAX_LISTED).map(({x, card}) =>
      `- ${workPhases[x.phase] ?? x.phase} ${x.round}라운드 · ${cut(card?.role || '역할 미정', 60)} · ${stateText(card)}`);
  } catch { return null; }
  const lines = [
    `**업무 상태** · ${work.key}`,
    `제목: ${cut(work.title, 150)}`,
    `상태: ${WORK_STATE[work.status] ?? work.status} · revision ${work.revision}`,
    running.length ? `열린 실행 ${running.length + hidden}건:\n${running.join('\n')}${hidden ? `\n- 외 ${hidden}건` : ''}` : '열린 실행: 없음',
    ...(failed ? [`실패로 끝난 실행: ${failed}건`] : []),
    `현재 차례: ${cut(turn, 100) || '없음'}`,
    `다음 행동: ${cut(next, 300) || '없음'}`,
    ...(summary ? [`요약: ${cut(summary, 300)}`] : []),
    `책임 감독: ${cut(work.owner, 100)}`,
    `갱신: ${minute(work.at)}`,
  ];
  return {content: lines.join('\n').slice(0, LIMIT), title: work.title ?? '', ended: work.status === 'done' || work.status === 'cancelled'};
}
