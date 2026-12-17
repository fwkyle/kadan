// Why: 상단 숫자를 읽으려고 본문·자원·카드 판정·화면 모델까지 계산하지 않는다.
// 10배 이력에서 정상 조회는 현재 heads와 새 사건만 읽는다. 원장 상시 보관은 별도 개선 대상이다.
import {createWatchStoreReaders} from './watch-store-cache.mjs';
import {readLedgerIncremental} from './ledger-incremental.mjs';
import {databaseIdentity, storageMode, storageSnapshot, streamHeads} from './storage.mjs';
import {DecisionStore, decisionSkipWarning} from './decisions.mjs';
import {withMailboxView, mailboxWaitingCount} from './mail-view.mjs';
import {buildTree} from './cli-tree.mjs';
import {createTreeInputCache} from './dashboard-tree-inputs.mjs';
import {sidebarRepos} from './dashboard/repo-view.mjs';
import {autopilotStrip} from './dashboard/autopilot-view.mjs';

// readCards·readWorks·treeInputs: 호출한 쪽이 이미 가진 읽기를 같이 쓴다(대시보드 서버는 카드·업무 기억을 한 벌만 둔다).
// 없으면 감시 읽기 도우미와 자기 트리 입력 기억을 쓴다(시험·옛 호출자).
export function createDashboardSummaryReader(home, {listSessions, runtime = null, now = Date.now,
  readCards, readWorks, treeInputs = createTreeInputCache()}) {
  const own = readCards && readWorks ? null : createWatchStoreReaders(home);
  const cardsOf = readCards ?? (() => own.cards.read()), worksOf = readWorks ?? (() => own.works.read());
  let decisionCache, countCache, treeCache, sidebarCache;
  return () => {
    const errors = [];
    // 조회 DB 잠금 뒤 원본 snapshot을 연다. OS 조회·트리 계산 전에 둘 다 닫는다.
    const data = withMailboxView(home, store => storageSnapshot(home, () => {
      const entries = readLedgerIncremental(home);
      const waiting = mailboxWaitingCount(store);
      const cards = cardsOf(), works = worksOf();
      const heads = streamHeads(home, ['decisions/events.jsonl']);
      const identity = storageMode(home) === 'none' ? 'none' : databaseIdentity(home);
      const key = JSON.stringify([identity, heads.get('decisions/events.jsonl') ?? null]);
      let decisions = null;
      try {
        if (decisionCache?.key !== key) decisionCache = {key, ...new DecisionStore(home).readList()};
        decisions = decisionCache.decisions;
        const warning = decisionSkipWarning(decisionCache.skipped);
        if (warning) errors.push(warning);
      } catch (error) { decisionCache = null; errors.push(error.message); }
      return {entries, waiting, cards, works, decisions};
    }), {domain:'mailbox'});
    const {cards, works, entries, waiting, decisions} = data;
    const treeEntries = treeInputs(entries).entries;
    if (countCache?.cards !== cards || countCache?.works !== works) {
      const linked = new Set(works.flatMap(work => work.executions.map(e => e.key)));
      countCache = {cards, works, value: {work: works.length, executions: cards.length,
        unlinked: cards.filter(card => !linked.has(card.key)).length}};
    }
    // 사이드 탭 재료(PR2 검수 S2): 이미 읽은 카드·워크 키와 결정 목록만으로 만든다. 입력이 그대로면 다시 세지 않는다.
    if (sidebarCache?.cards !== cards || sidebarCache?.works !== works || sidebarCache?.decisions !== decisions)
      sidebarCache = {cards, works, decisions, value: sidebarRepos({rows: [...cards, ...works],
        decisions: decisions === null ? null : decisions.filter(d => d.status === 'open'), supervisors: null})};
    let secretary = null;
    try {
      const sessions = listSessions().filter(s => s.alive !== false);
      const key = JSON.stringify(sessions.map(s => [s.session, s.pid ?? null]));
      if (treeCache?.entries !== treeEntries || treeCache?.cards !== cards || treeCache?.key !== key) {
        const alive = Object.fromEntries(sessions.map(s => [s.session, s]));
        const tree = buildTree(treeEntries, alive, cards);
        treeCache = {entries: treeEntries, cards, key,
          secretary: tree.some(b => b.roles.some(r => r.role === '비서' && r.life.state === 'alive'))};
      }
      secretary = treeCache.secretary;
    } catch (error) { errors.push(`생존 못 읽음(죽음이 아니라 모름): ${error.message}`); }
    return {collectedAt: new Date(now()), runtime, secretary,
      decisions: decisions?.filter(d => d.status === 'open').length ?? null,
      waiting, counts: countCache.value,
      // Autopilot 상태(PR3 검수): 이미 이어 읽은 원장 사건·결정만 쓴다. 뒤에서부터 마지막 autopilot 사건 하나만 찾는다(재읽기·model 계산 없음).
      autopilot: autopilotStrip({entries, ledgerLines: entries.length, decisions, decisionError: decisions === null ? 'error' : null}, now()),
      sidebar: sidebarCache.value, errors};
  };
}
