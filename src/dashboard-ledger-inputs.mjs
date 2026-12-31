// Why: 역할 트리·카드 센터(buildTree·buildCardCenter·workEntries)를 계산하려고 원장 21만 건을 프로세스에 올리지 않는다.
// 그 함수들이 실제로 읽는 사건만 골라 "슬림 트리 입력" 배열을 만들고, 계산 함수는 옛 경로와 같은 것을 그대로 쓴다.
//
// 배열에 드는 것(원장 순서 그대로):
//  - 실제 행: taskId가 있는 plan·send·done(ROW.task, 읽는 칸만 남긴 허용 목록), start·stop·잠든 역할 알림(ROW.lifecycle,
//    원문 그대로 — 계보의 startDigest가 원문 전체 지문이다), 확정 인계(ROW.transferred), 계보가 더 읽는 사건
//    (ROW.lineage: 받아들인 adopt·끝난 인계 — role-lineage.mjs buildLineage).
//  - 합성 활동 행: 위가 아닌 role/session 사건(감시 호출·우편 읽음 등)을 세션 키마다 접은 1행({kind:'dash-activity'}).
//    그 키의 첫 위치에 끼워 buildTree의 역할 Map 첫 삽입 순서를 지키고, t는 접힌 사건들의 가장 늦은 시각이다.
//    taskId 없는 send 수(untrackedSends)는 행으로 늘어놓지 않고 slimTree가 결과에 더한다.
// 같은 계산 함수에 넣으므로 인계 재작성·별칭 해석·첫 완료 규칙(카드 주소표에 달림)은 읽을 때 옛 경로와 같이 적용된다.
// 카드가 새로 생겨도 상태표를 다시 만들지 않는다.
//
// 프로세스 기억: 홈마다 {상태표 build, 적용 위치, 배열}. 새 사건이 오면 새 배열을 만들고 revision을 올린다(제자리 수정 금지 —
// 배열 정체성·길이로 무효화하는 기억들이 있다). 바뀐 것이 없으면 같은 배열·같은 revision이다.
// 상태표를 쓸 수 없으면(캐시 잠금·저장 실패, 손상 원장, 문자열 아닌 시각) 비상주 전체 읽기로 옛 계산을 한 번 돌린다
// (원장 증분 판독기를 올리지 않는다 — incrementalInfo(home)는 null 그대로).
//
// 데이터가 10배면? 프로세스에 남는 것은 작업 사건(카드 수와 같은 차수)·수명 사건·세션 수만큼의 합성 행이다. 이력에 비례해
// 늘지만 원장 전체(감시 주기·감시 요청·우편 본문)는 들지 않는다. 평소 갱신은 새 꼬리 행 + 바뀐 세션 키 수에 비례하고,
// 배열 복사(슬림 배열 길이)가 한 번 든다. 처음 적재는 슬림 행 수만큼 원문 기본키 조회다.
import path from 'node:path';
import {ROW, withDashState, yieldToWriter} from './dashboard-state-store.mjs';
import {createUniqueDone} from './ledger-domains.mjs';
import {buildTree} from './cli-tree.mjs';
import {createTreeInputCache} from './dashboard-tree-inputs.mjs';
import {readLedger} from './ledger.mjs';
import {storageMode} from './storage.mjs';

// 작업 사건에서 트리·카드 센터·인계 재작성·첫 완료 판정이 읽는 칸(cli-tree.mjs buildTree, card-center.mjs, handover-state.mjs
// workEntries, task-identity.mjs project·projectedCompletionKey). 큰 칸(본문 미리보기·역할 지침 등)은 남기지 않는다.
// 새 소비자가 다른 칸을 읽으면 여기에 더하고 동등성 시험(tests/dashboard-ledger-inputs.test.mjs)을 늘린다.
const TASK_FIELDS = ['kind', 'role', 'session', 'taskId', 'executionKey', 'rawTaskId', 'taskConnection', 't', 'by',
  'result', 'board', 'about', 'title', 'transport', 'inheritedFrom', 'handoverId', 'ownedAt', 'startReportAt', 'broken'];
const TREE_BITS = [ROW.task, ROW.lifecycle, ROW.transferred, ROW.lineage];
const isTask = entry => ['plan', 'send', 'done'].includes(entry?.kind) && Boolean(entry.taskId);
function slimTask(entry) {
  const out = {};
  for (const field of TASK_FIELDS) if (Object.hasOwn(entry, field)) out[field] = entry[field];
  return out;
}
const activityRow = item => ({kind: 'dash-activity', role: item.role, session: item.session,
  ...(item.maxT ? {t: item.maxT} : {})});

const states = new Map();
let counter = 0;
// 모든 슬림 입력(상태표 경로·비상주 폴백)이 함께 쓰는 revision. 서로 다른 배열이 같은 번호를 갖지 않는다.
export const nextRevision = () => ++counter;

// withDashState 안에서 부른다(같은 캐시 잠금·같은 원본 시점). 상태표를 믿을 수 없으면 null(부르는 쪽이 폴백한다).
// 반환 {entries, revision, untracked}: untracked는 세션 키(JSON) → taskId 없는 send 수.
// limit: 예열용. 실제 행을 limit개까지만 읽어 버퍼에 쌓고(첫 완료 판정도 그 순서로) 남았으면 null이다. 배열은 마지막
// 청크(limit 없이 부른 조회 포함)에서 한 번에 만든다 — 중간 상태가 판독기에 보이지 않는다.
export function slimTreeInputs(home, view, {limit = Infinity} = {}) {
  if (view.corrupt || view.activityOdd) return null;
  const id = path.resolve(home);
  let state = states.get(id);
  if (!state || state.build !== view.build || view.position < state.position) {
    state = {build: view.build, position: -1, entries: [], slots: new Map(), unique: createUniqueDone(),
      untracked: new Map(), revision: nextRevision(), loaded: -1, buffer: []};
    states.set(id, state);
  }
  if (state.position === view.position) return state;
  // 중간에 던지면(캐시 조회 실패 등) 이 홈의 기억을 버린다. 버퍼·적재 위치를 반쯤 옮긴 채 남기면 다음 조회가 그 사이 작업·인계
  // 사건을 영구히 빠뜨린다(2라운드 034409a3-1). 다음 조회는 처음부터 다시 적재한다.
  try {
    return advance(id, state, view, limit);
  } catch (error) {
    states.delete(id);
    throw error;
  }
}
function advance(id, state, view, limit) {
  const bounded = Number.isFinite(limit);
  // 한 개 더 읽어 남은 행이 있는지 본다(SQL LIMIT, 청크마다 남은 전체를 읽지 않음).
  const positions = view.positionsAfter(TREE_BITS, Math.max(state.position, state.loaded), bounded ? limit + 1 : -1);
  const take = bounded && positions.length > limit ? positions.slice(0, limit) : positions;
  // 전체 읽기(projectLedger)의 uniqueDone과 같은 규칙: 같은 (역할, taskId, 실행 주소)의 done은 처음 것만 남긴다.
  for (const [index, entry] of view.load(take).entries()) {
    if (state.unique(entry)) state.buffer.push([take[index], isTask(entry) ? slimTask(entry) : entry, null]);
  }
  if (take.length) state.loaded = take.at(-1);
  if (take.length < positions.length) return null;
  const fresh = state.buffer;
  state.buffer = [];
  const changed = view.activityAfter(state.position);
  if (!fresh.length && !changed.length) {
    state.position = view.position;
    return state;
  }
  // 여기부터는 새 배열을 만들 뿐 던질 일이 없다. 확정(states.set)은 끝에서 한 번.
  const entries = state.entries.slice(), slots = new Map(state.slots), untracked = new Map(state.untracked);
  for (const item of changed) {
    const key = JSON.stringify(item.session);
    if (item.untracked) untracked.set(key, item.untracked);
    if (slots.has(key)) entries[slots.get(key)] = activityRow(item);
    else fresh.push([item.firstPosition, activityRow(item), key]);
  }
  fresh.sort((a, b) => a[0] - b[0]);
  for (const [, entry, key] of fresh) {
    if (key !== null) slots.set(key, entries.length);
    entries.push(entry);
  }
  const next = {...state, position: view.position, entries, slots, untracked, revision: nextRevision()};
  states.set(id, next);
  return next;
}

// 서버 시작 예열: 슬림 트리 입력의 실제 행을 chunk개씩 캐시 잠금을 나눠 쥐고 읽고 청크마다 양보한다(첫 today 요청이
// 수 초 적재를 떠안지 않게). 데이터가 10배면? 청크 수만 늘고 청크당 잠금 시간은 같다. 손상·이상 시각이면 바로 끝낸다.
// stop()이 참이면(서버가 닫힘) 다음 청크 전에 멈춘다. 저장소가 없는 홈은 withDashState가 null이라 바로 끝낸다.
export const SLIM_CHUNK = 3000;
const slimChunk = (home, chunk) => withDashState(home, view => view.corrupt || view.activityOdd ||
  slimTreeInputs(home, view, {limit: chunk}) !== null);
export async function prewarmSlimInputs(home, {chunk = SLIM_CHUNK, pause = yieldToWriter, stop = () => false} = {}) {
  for (let chunks = 1; ; chunks++) {
    if (stop()) return {chunks: chunks - 1, stopped: true};
    if (slimChunk(home, chunk) !== false) return {chunks};
    await pause(chunks);
  }
}


// buildTree에 슬림 입력을 넣고, 행으로 늘어놓지 않은 taskId 없는 send 수를 더한다(옛 배열 입력이면 그대로 buildTree).
export function slimTree(inputs, aliveBySession, cards) {
  const tree = buildTree(inputs.entries, aliveBySession, cards);
  if (!inputs.untracked?.size) return tree;
  for (const board of tree) {
    for (const role of board.roles) role.untrackedSends += inputs.untracked.get(JSON.stringify(role.session)) ?? 0;
  }
  return tree;
}

// 비상주 폴백: 원장을 한 번 읽어 옛 트리 입력 거르기를 하고 버린다(원장 증분 판독기를 올리지 않는다).
export function transientTreeInputs(entries) {
  return {entries: createTreeInputCache()(entries).entries, revision: nextRevision()};
}

let warned = null;
// 폴백 경고: 같은 이유는 한 번만 적는다(요청마다 같은 줄이 쌓이지 않게).
export function warnFallback(reason, log = console.error) {
  if (warned === reason) return;
  warned = reason;
  log(`[대시보드 상태표] 비상주 전체 읽기로 계산: ${reason}`);
}

// 한 번에 읽기(요약의 비서 예외 경로 등): 캐시 잠금을 잡고 슬림 입력을 받는다. 쓸 수 없으면 비상주 전체 읽기.
// 덜 적재된 처음·예열 중에는 SLIM_CHUNK마다 잠금을 따로 쥐고 커밋한다(긴 쓰기 잠금 하나를 쥐지 않음, 034409a3-4).
// 원본 snapshot 안에서 부르지 않는다(캐시 잠금 → 원본 순서). 데이터가 10배면? 청크 수만 늘고 청크당 잠금은 같다.
export function readTreeInputs(home, {log = console.error} = {}) {
  if (storageMode(home) !== 'none') {
    try {
      let value;
      do {
        value = withDashState(home, view => (view.corrupt || view.activityOdd
          ? {fallback: view.corrupt ? '원장 손상 줄' : '문자열이 아닌 시각'}
          : slimTreeInputs(home, view, {limit: SLIM_CHUNK}) ?? {more: true}));
      } while (value?.more);
      if (value && !value.fallback) return value;
      if (value) warnFallback(value.fallback, log);
    } catch (error) { warnFallback(`조회 캐시를 쓸 수 없음: ${error.message}`, log); }
  }
  return transientTreeInputs(readLedger(home));
}

// 시험·진단용.
export function slimInputsInfo(home) {
  const state = states.get(path.resolve(home));
  return state ? {position: state.position, rows: state.entries.length, revision: state.revision} : null;
}
export function resetSlimInputs() { states.clear();warned = null; }
