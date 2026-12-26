// 역할 노드마다 "이 역할이 대체한 이전 세대" 식별자 목록(supersedes)을 만든다.
// Why: 로티는 재부팅 복원 때 옛 역할 탭을 숨기려 하는데, restart·adopt·handover는 새 대화나 새 pane을 써서
//   "같은 pane·같은 대화" 기준에 걸리지 않는다. 옛 → 새 교체 관계를 원장에 이미 적힌 값으로 내준다.
//   로티는 이 목록으로 옛 탭을 지우므로, 엉뚱한 값이 들어가는 쪽이 빠지는 쪽보다 나쁘다.
// 새 원장 기록도, 원장 추가 읽기도 없다. tree가 이미 읽은 사건 배열을 한 번 훑는다(start·stop·adopt·handover만 본다).
//
// 사슬 규칙: "지금 그 역할의 마지막 start"에서 출발해 명시적 연결만 따라 거슬러 올라간다. 연결되지 않은 과거는 담지 않는다.
//   - restart: start의 restartOf 지문 → 그 지문의 옛 start
//   - adopt: 사슬 위 start 이후~같은 역할의 다음 start 이전에 받은 adopt accepted의 sourceTerminalId
//   - handover: 사슬 위 start 이후~다음 start 이전에 그 역할로 들어온 handover의 from 역할이 그 시점에 가진 마지막 start (거기서 다시 거슬러 올라감)
// 살아 있는 역할에 kadan start를 다시 친 기록(명령 없음·끈 적 없음·PID와 바닥 같음)은 새 start로 세지 않고 띄운 start에 합친다
// (세대 규칙은 lifecycle-tail.mjs advanceStart). 위에서 말하는 start는 모두 이렇게 합친 세대 하나다.
// 이름이 같아도 위 연결이 없으면 남이다. 새 독립 start는 빈 목록에서 시작한다.
import { startDigest } from "./secretary-resume.mjs";
import { roleFromSession } from "./cli-tree.mjs";
import { advanceStart, hasLaunchCmd } from "./lifecycle-tail.mjs";

export const LINEAGE_LIMIT = 10;

const text = (value) => (value == null || value === "" ? null : String(value));

// 옛 start 하나에서 로티가 대조할 값만 꺼낸다. 원장에 없으면 null이다(추측하지 않는다).
// terminals: 그 세대의 탭 ID들(다시 친 기록의 것 포함). 마지막 것이 그 세대가 끝까지 쓰던 탭이다.
function identifiers({ entry: start, terminals }, conversation) {
  return {
    rottieTerminalId: terminals.at(-1) ?? null,
    panePid: text(start?.panePid),
    // fork의 conversationRef는 부모 대화라서 이 세션의 대화가 아니다. resume일 때만 쓴다.
    conversation: text(conversation ?? (start?.conversationMode === "resume" ? start.conversationRef : null)),
  };
}
const hasAny = ({ rottieTerminalId, panePid, conversation }) => [rottieTerminalId, panePid, conversation].some((value) => value !== null);

// 마지막으로 order보다 앞에 있는 start의 위치(없으면 -1). starts는 order 오름차순이다.
function lastBefore(starts, order) {
  let lo = 0;
  let hi = starts.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid].order < order) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

// 사건을 한 번 훑어 start 구간별 색인을 만들고(비용: 사건 수에 비례), 역할마다 사슬을 올라간다(길이 상한 10).
// 반환: chains(이전 세대), current(마지막 세대 {entry: 띄운 start, terminals}), firstStartedAt(이름별 첫 start의 t 또는 null) Map.
export function buildLineage(entries) {
  const startsByRole = new Map(); // 역할 → [{ entry, order }]
  const firstStartedAt = new Map();
  const byDigest = new Map(); // 지문 → { entry, role, index }
  const seenHandover = new Set();
  const generations = new Map(); // 역할 → advanceStart 상태
  entries.forEach((entry, order) => {
    if (entry?.kind === "start") {
      // tree와 같은 함수·규칙으로 이름을 읽는다. 교체 계보의 role 판정은 바꾸지 않는다.
      const role = entry.role || roleFromSession(entry.session);
      if (role && !firstStartedAt.has(role)) {
        const t = entry.t;
        firstStartedAt.set(role, typeof t === "string" && Number.isFinite(Date.parse(t)) ? t : null);
      }
    }
    let retyped = false; // 앞 start와 같은 세대인가
    if (entry?.kind === "start" || entry?.kind === "stop") {
      const role = entry.role || roleFromSession(entry.session);
      const state = advanceStart(generations.get(role), entry);
      generations.set(role, state);
      retyped = entry.kind === "start" && !hasLaunchCmd(entry) && state.launch !== null
        && startsByRole.get(entry.role)?.at(-1).entry === state.launch;
    }
    if (retyped) {
      const list = startsByRole.get(entry.role);
      const terminal = text(entry.rottieTerminalId);
      if (terminal !== null) list.at(-1).terminals.push(terminal);
      // 다음 재시작의 restartOf는 이 기록의 지문일 수 있다(restart.mjs는 마지막 start의 지문을 적는다).
      byDigest.set(startDigest(entry), { role: entry.role, index: list.length - 1 });
    } else if (entry?.kind === "start" && entry.role) {
      if (!startsByRole.has(entry.role)) startsByRole.set(entry.role, []);
      const list = startsByRole.get(entry.role);
      // adopts·handovers: 이 start 이후~같은 역할의 다음 start 이전에 받은 사건. 훑으며 직전 start에 한 번만 붙인다.
      const terminal = text(entry.rottieTerminalId);
      list.push({ entry, order, terminals: terminal === null ? [] : [terminal], adopts: [], handovers: [] });
      byDigest.set(startDigest(entry), { role: entry.role, index: list.length - 1 });
    } else if (entry?.kind === "adopt" && entry.phase === "accepted" && entry.role) {
      startsByRole.get(entry.role)?.at(-1).adopts.push({ order, terminal: text(entry.sourceTerminalId) });
    } else if (entry?.kind === "handover" && ["transferred", "complete"].includes(entry.phase)
      && entry.from && entry.to && !seenHandover.has(entry.handoverId ?? order)) {
      seenHandover.add(entry.handoverId ?? order);
      startsByRole.get(entry.to)?.at(-1).handovers.push({ order, from: entry.from });
    }
  });

  const chainOf = (role) => {
    const found = [];
    const visited = new Set();
    // 대기열: 아직 따라가지 않은 사슬 위 start. 상한 10개를 모으면 멈춘다.
    const queue = [{ role, index: startsByRole.get(role).length - 1 }];
    for (let head = 0; head < queue.length && found.length < LINEAGE_LIMIT; head++) {
      const { role: r, index } = queue[head];
      const list = startsByRole.get(r);
      const node = list[index];
      if (visited.has(node)) continue; // 순환(같은 start가 다시 나옴)
      visited.add(node);
      if (node.entry.restartOf) {
        const old = byDigest.get(node.entry.restartOf);
        // 옛 start는 같은 역할의 앞선 start여야 한다.
        if (old && old.role === r && old.index < index) {
          found.push({ order: node.order, item: { source: "restart", ...identifiers(list[old.index], text(node.entry.restartConversation)) } });
          queue.push({ role: r, index: old.index });
        }
      }
      for (const adopt of node.adopts) {
        found.push({ order: adopt.order, item: { source: "adopt", rottieTerminalId: adopt.terminal, panePid: null, conversation: null } });
      }
      for (const handover of node.handovers) {
        const fromList = startsByRole.get(handover.from);
        const at = fromList ? lastBefore(fromList, handover.order) : -1;
        if (at < 0) continue;
        found.push({ order: handover.order, item: { source: "handover", ...identifiers(fromList[at], null) } });
        queue.push({ role: handover.from, index: at });
      }
    }
    return found.filter(({ item }) => hasAny(item)).sort((a, b) => b.order - a.order)
      .slice(0, LINEAGE_LIMIT).map(({ item }) => item);
  };

  const chains = new Map();
  const current = new Map();
  for (const [role, list] of startsByRole) {
    const { entry, terminals } = list.at(-1);
    current.set(role, { entry, terminals });
    const chain = chainOf(role);
    if (chain.length) chains.set(role, chain);
  }
  return { chains, current, firstStartedAt };
}

// 현재 살아 있는 세대의 값은 옛 세대 목록에서 뺀다(로티가 살아 있는 탭을 지우지 않게).
// liveRoles: tree 역할 노드({role, life}). 세 값이 모두 null이 된 항목은 뺀다.
// restart는 같은 대화를 이어 쓰므로 conversation은 대개 현재와 겹쳐 null이 된다.
export function lineageFor(built, liveRoles = []) {
  const pids = new Set();
  const terminals = new Set();
  const conversations = new Set();
  for (const live of liveRoles) {
    const generation = built.current.get(live.role);
    const own = generation ? identifiers(generation, null) : {};
    for (const [set, value] of [[pids, own.panePid], [pids, text(live.life?.currentPid)], [conversations, own.conversation]]) {
      if (value != null) set.add(value);
    }
    // 다시 친 기록이 탭을 새로 갖거나 비워도, 띄울 때의 탭까지 모두 살아 있는 세대의 것이다.
    generation?.terminals.forEach((terminal) => terminals.add(terminal));
  }
  const result = new Map();
  for (const [role, chain] of built.chains) {
    const kept = chain.map((item) => ({
      ...item,
      rottieTerminalId: terminals.has(item.rottieTerminalId) ? null : item.rottieTerminalId,
      panePid: pids.has(item.panePid) ? null : item.panePid,
      conversation: conversations.has(item.conversation) ? null : item.conversation,
    })).filter(hasAny);
    if (kept.length) result.set(role, kept);
  }
  return result;
}

// 반환: Map<역할, [{source, rottieTerminalId, panePid, conversation}]> 가까운 것(최근 교체)부터, 역할당 최대 10개.
export const roleLineage = (entries, liveRoles = []) => lineageFor(buildLineage(entries), liveRoles);
