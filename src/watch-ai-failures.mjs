// Why: 점검 AI 호출이 한 번 실패한 것은 점검 도구의 문제이고 사람이 할 일이 없다. 한 번 실패로 사람을 부르지 않고,
// 같은 대상에서 이어지거나 여러 대상이 잇달아 실패할 때만 올린다. 횟수는 새 저장 상태 없이 원장의 호출 기록(watch-ai-call)에서 센다.
// 데이터가 10배여도: 주기마다 세지 않는다. 실패 결과가 도착한 주기에만, 이미 읽은 원장 배열을 뒤에서부터 최근 구간만 훑는다.

import {watchEntries} from './watch-ledger-handle.mjs';

// 같은 대상: 점검이 연속 2번 실패하고 첫 실패부터 30분이 지났을 때. 감독 응답 점검은 빨라야 1시간에 한 번이라 두 번째 실패는
// 1시간 이상 뒤다(감독이 일하는 중이면 점검이 미뤄져 더 늦다). 그동안 그 대상의 점검 결과는 없는 채로 지나간다.
// 화면이 바뀔 때마다 5분 간격으로 다시 불리는 작업 점검은 짧은 장애 한 번에 여러 번 실패해도 30분 전에는 올라가지 않는다.
export const TARGET_FAILS = 2, TARGET_SPAN_MS = 30 * 60_000;
// 도구 전체: 성공 없이 점검이 연속 3번, 서로 다른 대상 2개 이상에서 실패하고 첫 실패부터 15분이 지났을 때.
// 대상마다 한 번씩만 실패해 아무 대상도 기준에 닿지 않는 경우를 잡는다.
export const ALL_FAILS = 3, ALL_TARGETS = 2, ALL_SPAN_MS = 15 * 60_000;
// 이보다 오래된 기록은 보지 않는다(뒤에서부터 훑다가 여기서 멈춘다).
export const LOOKBACK_MS = 24 * 60 * 60_000;

// 실패로도 성공으로도 세지 않는 사유: 취소, 맥북 잠자기, 인터넷 없음(인터넷 없음은 러너의 기존 3번 규칙이 따로 본다).
const NEUTRAL = new Set(['cancelled', 'slept', 'network']);
export const aiTargetKey = call => `${call.source}:${call.role}:${call.taskId || ''}`;
// 줄이 가리키는 정식 실행 주소. 주소 칸(executionKey)이 없던 옛 줄도 taskId가 정식 주소면 안다. 짧은 ID뿐이면 모른다(null).
const addressOf = row => row.executionKey || (row.taskId?.includes('/') ? row.taskId : null);

// entries: 이번 주기에 이미 읽은 원장(시간 순). extra: 아직 그 배열에 없는 이번 호출 기록(있으면 맨 뒤에 붙여 센다).
// 점검 하나는 대체 후보 시도까지 묶어 한 번으로 센다: 뒤 시도의 previousRequestId가 가리키는 앞 시도는 세지 않는다.
// 카드가 완료되면(done) 그 카드의 진행 점검 연속 실패를 거기서 끊는다: 다시 발령된 카드도 기준을 처음부터 센다. 완료한 역할은 가리지 않는다 —
// 같은 역할의 재발령은 발령 검사가 막고(card-store.mjs checkSend), 다른 역할이 완료한 카드가 앞 역할로 돌아오는 길이 남는다.
// 진행 점검의 대상은 정식 실행 주소로 묶는다: 같은 역할에 다른 저장소의 같은 짧은 ID 카드가 겹치면 같은 실행의 표기(taskId)가
// `a`에서 `r/a`로 바뀐다. 주소를 모르는 옛 줄은 뒤에 같은 표기로 남은 줄의 실행으로 잇고, 그런 줄이 없으면 표기 그대로 센다.
// 돌려주는 값: target(key) → {count, since} (그 대상의 끝에서부터 연속 실패), all → {count, targets, since} (대상 무관 연속 실패).
export function aiFailureRuns(entries, now, extra = []) {
  const targets = new Map(), closed = new Set(), continued = new Set();
  const groups = new Map(), addresses = new Map(); // 대상 키(aiTargetKey) → 마지막 줄의 묶음 / 가장 가까운 뒤 줄의 정식 주소
  // 완료: 정식 주소를 아는 것 / 짧은 ID뿐인 것 / 적힌 표기 전부(주소를 모르는 옛 호출과 맞춘다)
  const finished = {addresses: new Set(), unaddressed: new Set(), names: new Set()};
  const all = {count: 0, targets: new Set(), since: null};
  let allOpen = true;
  const visit = call => {
    const name = aiTargetKey(call), progress = call.source === 'progress';
    if (progress && addressOf(call)) addresses.set(name, addressOf(call));
    const address = progress ? addresses.get(name) : null;
    const key = address ? aiTargetKey({...call, taskId: address}) : name;
    if (!groups.has(name)) groups.set(name, key);
    if (call.previousRequestId) continued.add(call.previousRequestId);
    if (call.requestId && continued.has(call.requestId)) return; // 같은 점검의 앞 시도
    if (NEUTRAL.has(call.reason)) return;
    const at = Date.parse(call.t), failed = call.reason !== 'reported';
    if (!failed) {
      allOpen = false; closed.add(key);
      // 진행 점검이 성공하면 감시기가 같은 역할의 정체 점검 오류도 닫는다. 그 앞의 실패를 이어 세면 한 번 실패로 바로 다시 열린다.
      if (progress) closed.add(aiTargetKey({source: 'stall', role: call.role}));
      return;
    }
    if (allOpen) { all.count += 1; all.targets.add(key); if (Number.isFinite(at)) all.since = at; }
    const ended = progress && (address ? finished.addresses.has(address) || finished.unaddressed.has(call.taskId)
      : finished.names.has(call.taskId));
    if (!closed.has(key) && !ended) {
      const run = targets.get(key) ?? {count: 0, since: null};
      run.count += 1; if (Number.isFinite(at)) run.since = at;
      targets.set(key, run);
    }
  };
  for (let i = extra.length - 1; i >= 0; i--) visit(extra[i]);
  // 감시 수집 손잡이면 호출·완료 기록만 종류 색인으로 읽는다(점검이 실패한 주기에만 불린다). 이 데이터가 10배면 그 기록 수가 10배다.
  const list = watchEntries(entries, ['watch-ai-call', 'done']);
  for (let i = (list?.length ?? 0) - 1; i >= 0; i--) {
    const entry = list[i];
    if (entry?.kind === 'done') {
      const address = addressOf(entry);
      if (address) finished.addresses.add(address); else finished.unaddressed.add(entry.taskId);
      finished.names.add(entry.taskId);
    }
    // 구간 끝은 호출 기록의 시각으로만 안다. 다른 사건은 옛 시각을 달고 뒤쪽에 섞여 있을 수 있다.
    if (entry?.kind !== 'watch-ai-call') continue;
    if (now - Date.parse(entry.t) > LOOKBACK_MS) break;
    visit(entry);
  }
  return {target: key => targets.get(groups.get(key) ?? key) ?? {count: 0, since: null}, all};
}

// 올릴 때가 됐는가. since를 모르면(시각 없는 기록) 시간 조건을 채우지 못한 것으로 본다.
export const targetFailureDue = (run, now) => run.count >= TARGET_FAILS && run.since !== null && now - run.since >= TARGET_SPAN_MS;
export const allFailureDue = (all, now) => all.count >= ALL_FAILS && all.targets.size >= ALL_TARGETS && all.since !== null && now - all.since >= ALL_SPAN_MS;
