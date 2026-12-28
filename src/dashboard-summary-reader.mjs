// Why: 상단 숫자를 읽으려고 본문·자원·카드 판정·화면 모델까지 계산하지 않는다.
// 원장은 전체를 올리지 않는다: 마지막 autopilot 사건과 비서 판정 예외 세션은 조회 캐시가 새 행을 적용할 때 meta에
// 적어 둔 값을 읽는다(ledger-view-summary.mjs). 원장을 따로 훑지 않는다.
// 2026-12-18 격리 실측(원장 사본 21.6만 건): 원장 전체 적재가 새 프로세스 첫 요약 5.1초·GC 뒤 힙 약 340MB 상주를 만들었다.
// 비서 예외 세션이 지금 살아 있을 때만 슬림 트리 입력(대시보드 상태표)으로 buildTree를 정확히 계산한다(원장 배열 상주 없음).
// 저장소가 없는 홈만 옛 경로(readLedgerIncremental + buildTree)를 그대로 쓴다.
import {createWatchStoreReaders} from './watch-store-cache.mjs';
import {readLedgerIncremental} from './ledger-incremental.mjs';
import {storageSnapshot} from './storage.mjs';
import {readTreeInputs, slimTree} from './dashboard-ledger-inputs.mjs';
import {DecisionStore, decisionSkipWarning} from './decisions.mjs';
import {withMailboxView, mailboxWaitingCount} from './mail-view.mjs';
import {buildTree, roleFromSession} from './cli-tree.mjs';
import {createTreeInputCache} from './dashboard-tree-inputs.mjs';
import {sidebarRepos} from './dashboard/repo-view.mjs';
import {autopilotStrip} from './dashboard/autopilot-view.mjs';
import {summaryFacts} from './ledger-view-summary.mjs';

// readCards·readWorks·treeInputs: 호출한 쪽이 이미 가진 읽기를 같이 쓴다(대시보드 서버는 카드·업무 기억을 한 벌만 둔다).
// 없으면 감시 읽기 도우미와 자기 트리 입력 기억을 쓴다(시험·옛 호출자). treeInputs는 옛 경로(예외)에서만 쓴다.
// listSessions: 살아 있는 세션 목록. 읽지 못하면 던져야 한다(빈 목록은 "세션 없음"으로 확인된 것이다).
// Promise를 주면 요약도 Promise다(대시보드 서버: 느린 tmux가 다른 요청을 막지 않게).
export function createDashboardSummaryReader(home, {listSessions, runtime = null, now = Date.now,
  readCards, readWorks, treeInputs = createTreeInputCache()}) {
  const own = readCards && readWorks ? null : createWatchStoreReaders(home);
  const cardsOf = readCards ?? (() => own.cards.read()), worksOf = readWorks ?? (() => own.works.read());
  let countCache, treeCache, sidebarCache;
  return () => {
    const errors = [];
    // 조회 DB 잠금 뒤 원본 snapshot을 연다. OS 조회·트리 계산 전에 둘 다 닫는다.
    const data = withMailboxView(home, store => storageSnapshot(home, () => {
      const facts = summaryFacts(store?.db ?? null);
      // 옛 경로는 저장소 없음(null)뿐이다. 그 밖에는 원장 사건 배열을 만들지 않는다.
      const entries = facts === null ? readLedgerIncremental(home) : null;
      const waiting = mailboxWaitingCount(store);
      const cards = cardsOf(), works = worksOf();
      let decisions = null;
      try {
        // 결정이 바뀌지 않았으면 대시보드 공용 기억에서 같은 배열을 받는다(dashboard-decisions.mjs).
        const read = new DecisionStore(home).readList({dashboard: true});
        decisions = read.decisions;
        const warning = decisionSkipWarning(read.skipped);
        if (warning) errors.push(warning);
      } catch (error) { errors.push(error.message); }
      return {facts, entries, waiting, cards, works, decisions};
    }), {domain:'mailbox'});
    const {facts, cards, works, entries, waiting, decisions} = data;
    if (countCache?.cards !== cards || countCache?.works !== works) {
      const linked = new Set(works.flatMap(work => work.executions.map(e => e.key)));
      countCache = {cards, works, value: {work: works.length, executions: cards.length,
        unlinked: cards.filter(card => !linked.has(card.key)).length}};
    }
    // 사이드 탭 재료(PR2 검수 S2): 이미 읽은 카드·워크 키와 결정 목록만으로 만든다. 입력이 그대로면 다시 세지 않는다.
    if (sidebarCache?.cards !== cards || sidebarCache?.works !== works || sidebarCache?.decisions !== decisions)
      sidebarCache = {cards, works, decisions, value: sidebarRepos({rows: [...cards, ...works],
        decisions: decisions === null ? null : decisions.filter(d => d.status === 'open'), supervisors: null})};
    // 세션을 기다리는 동안 다음 요청이 기억을 바꿀 수 있어, 이 요청이 읽은 값을 붙잡아 둔다.
    const counts = countCache.value, sidebar = sidebarCache.value;
    const secretaryOf = listed => {
      const sessions = listed.filter(s => s.alive !== false);
      const alive = Object.fromEntries(sessions.map(s => [s.session, s]));
      if (entries) {
        const treeEntries = treeInputs(entries).entries;
        const key = JSON.stringify(sessions.map(s => [s.session, s.pid ?? null]));
        if (treeCache?.entries !== treeEntries || treeCache?.cards !== cards || treeCache?.key !== key) {
          const tree = buildTree(treeEntries, alive, cards);
          treeCache = {entries: treeEntries, cards, key,
            secretary: tree.some(b => b.roles.some(r => r.role === '비서' && r.life.state === 'alive'))};
        }
        return treeCache.secretary;
      } else if (facts.secretarySessions.some(session => Object.hasOwn(alive, session))) {
        // 비서 예외에 걸린 세션이 살아 있다: 슬림 트리 입력(대시보드 상태표, 오늘 패널과 공용)으로 정확히 판정한다.
        // 상태표를 쓸 수 없으면 원장을 한 번 읽어 판정하고 들고 있지 않는다(dashboard-ledger-inputs.mjs readTreeInputs).
        // 캐시 잠금은 위 우편함 잠금·원본 snapshot을 닫은 뒤에 잡는다(잠금 순서 지킴).
        // 데이터가 10배면? 슬림 입력의 새 꼬리만 이어 읽는다(처음 한 번은 작업·수명 사건 수에 비례).
        treeCache = null;
        const tree = slimTree(readTreeInputs(home), alive, cards);
        return tree.some(b => b.roles.some(r => r.role === '비서' && r.life.state === 'alive'));
      } else {
        // 예외 세션이 살아 있지 않으면 살아 있는 세션의 트리 칸 역할은 세션 이름에서 나온 역할이다(ledger-view-summary.mjs).
        // buildTree처럼 객체 열쇠(문자열)로 본다.
        treeCache = null;
        return Object.keys(alive).some(session => roleFromSession(session) === '비서');
      }
    };
    const unknown = error => { errors.push(`생존 못 읽음(죽음이 아니라 모름): ${error.message}`);return null; };
    // autopilotStrip은 마지막 autopilot 사건 하나만 쓴다. 옛 경로면 원장 배열, 아니면 meta에 적힌 그 사건 하나를 넘긴다.
    const autopilotEntries = entries ?? (facts.autopilot ? [facts.autopilot] : []);
    const finish = secretary => ({collectedAt: new Date(now()), runtime, secretary,
      decisions: decisions?.filter(d => d.status === 'open').length ?? null,
      waiting, counts,
      autopilot: autopilotStrip({entries: autopilotEntries, ledgerLines: autopilotEntries.length, decisions,
        decisionError: decisions === null ? 'error' : null}, now()),
      sidebar, errors});
    let secretary;
    try {
      const listed = listSessions();
      if (typeof listed?.then === 'function') return listed.then(secretaryOf).catch(unknown).then(finish);
      secretary = secretaryOf(listed);
    } catch (error) { secretary = unknown(error); }
    return finish(secretary);
  };
}
