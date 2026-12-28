// 사람 손이 필요해 보이는 kadan 사슬 경보를 kyle보다 먼저 슈퍼감독에게 보내는 판정과 15분 넘김 장부.
// 규칙·표: docs/user-notify.md "슈퍼 먼저", docs/flows.md 경보 문단.
// 슈퍼(S)는 감시기 superRole이 아니다: 운영 superRole은 다른 레포의 슈퍼라서 kadan 사슬은 그 하위가 아니다.
// S는 대상 역할의 관계표 사슬에서 비서·@user 바로 아래에 있는 최상위 역할이고, 이름이 `kadan-`로 시작할 때만 쓴다.
import {SECRETARY} from './mailbox.mjs';
import {USER_RECIPIENT} from './hierarchy.mjs';

export const SUPER_FIRST_PREFIX = 'kadan-';
export const SUPER_FIRST_BASIS = 'super-first';
export const SUPER_HANDOFF_BASIS = 'super-handoff';
// 15분이 아니라 슈퍼 세션이 없어져 일찍 넘긴 경우의 근거(화면에서 15분 경과와 구분한다).
export const SUPER_GONE_BASIS = 'super-gone';
// 슈퍼에게 간 경보가 이 시간 안에 풀리지 않으면 kyle과 비서에게 한 번 넘긴다. 읽음 확인은 없다(2026-10-05 기록용 알림 결정 유지).
export const SUPER_HANDOFF_MS = 15 * 60_000;
export const SUPER_HANDOFF_NOTE = '슈퍼가 15분 안에 풀지 못해 넘김';
export const SUPER_GONE_NOTE = '슈퍼 세션이 없어 넘김';

const isTop = (parents, role) => parents.get(role) === USER_RECIPIENT || parents.get(role) === SECRETARY;
// 관계표 상위가 비서·@user인 최상위 역할인가(관계표에 없거나 상위가 다른 역할이면 아니다).
export const isTopRole = (parents, role) => parents instanceof Map && isTop(parents, role);

// 넘김 글의 장부 id. 슈퍼에게 처음 간 시각이 사고 수명을 구분해(풀렸다 다시 열린 새 사고는 새 글) 중복 키에 막히지 않는다.
// 원장의 넘김 행(route.post)에 저장해 두므로 재시작 뒤에도 같은 글을 찾아 '해결됨'으로 고친다.
export const handoffPostId = (id, since) => `alert:${id}:handoff:${since}`;

// 대상 역할의 S. 관계표에 없거나, 이름이 kadan-가 아니거나, 대상이 S 자신이면 null(지금 경로 그대로).
export function chainSuper(role, parents) {
  if (!(parents instanceof Map) || typeof role !== 'string' || !parents.has(role)) return null;
  const seen = new Set();
  let current = role;
  while (!isTop(parents, current)) {
    const next = parents.get(current);
    if (seen.has(current) || !parents.has(next)) return null;
    seen.add(current);
    current = next;
  }
  return current !== role && current.startsWith(SUPER_FIRST_PREFIX) ? current : null;
}

// 계정 창 묶음: 묶음 역할마다 S를 구해 모두 같은 S일 때만 그 S. 하나라도 다르거나 없으면(S 자신·다른 레포·관계표 밖) null.
export function bundleSuper(roles, parents) {
  if (!Array.isArray(roles) || roles.length === 0) return null;
  const supers = new Set(roles.map(role => chainSuper(role, parents)));
  return supers.size === 1 && !supers.has(null) ? [...supers][0] : null;
}

// 관계표를 못 읽은 주기: 대상이 없으니 감시기가 직전에 읽어 둔 표에서 비서·@user 바로 아래의 kadan- 역할이 정확히 하나일 때만 그 역할.
export function lastKnownSuper(parents) {
  if (!(parents instanceof Map)) return null;
  const tops = [...parents.keys()].filter(role => isTop(parents, role) && role.startsWith(SUPER_FIRST_PREFIX));
  return tops.length === 1 ? tops[0] : null;
}

// 슈퍼에게 보낸 열린 경보의 장부: 경보 id → {since, superRole, handedOff}. 열린 경보 수만큼만 메모리에 두고 풀리면 지운다.
export class SuperHandoffs {
  constructor() { this.open = new Map(); }
  // 슈퍼에게 전달됐을 때. 경보 수명에 처음 한 번만 시작 시각을 잡는다(같은 경보를 다시 알려도 시계는 이어진다).
  sent(id, superRole, at) {
    if (!this.open.has(id)) this.open.set(id, {since: at, superRole, handedOff: false});
  }
  // 재시작 복원: seedAlertState가 원장의 경보 기록에서 읽은 값. 새 원장 읽기는 없다.
  seed(superFirst, at) {
    for (const [id, state] of superFirst ?? []) this.open.set(id, {...state, since: state.since ?? at});
  }
  handedOff(id) { return this.open.get(id)?.handedOff === true; }
  postOf(id) { return this.open.get(id)?.post; }
  // 사고 시각의 한 출처: 넘김 키·글 id는 이 값으로 만들고, 원장 슈퍼 경보 행에도 같은 값을 저장해 재시작 때 그대로 복원한다.
  sinceOf(id) { return this.open.get(id)?.since; }
  markHandedOff(id, post) {
    const state = this.open.get(id);
    if (state) { state.handedOff = true; if (post) state.post = post; }
  }
  // 슈퍼 먼저 전달이 장부 없이 kyle로 올라간 경보도 넘김 끝으로 남긴다(뒤에 슈퍼에게 다시 갔다 두 번째 글이 나가지 않게).
  handOffDone(id, at) {
    if (!this.open.has(id)) this.open.set(id, {since: at, superRole: null, handedOff: true});
    else this.markHandedOff(id);
  }
  drop(id) { this.open.delete(id); }
  // 이번 주기에 열려 있는 경보 id 집합에 없는 항목을 지운다(열린 경보 수만큼만 유지).
  prune(openIds) { for (const id of [...this.open.keys()]) if (!openIds.has(id)) this.open.delete(id); }
  // 넘길 때가 된 경보: 15분이 지났거나 슈퍼 세션이 없어졌다. aliveSuper(S)가 null을 돌려주면 생존을 모름으로 보고 시간만 본다.
  due(now, aliveSuper) {
    const out = [];
    for (const [id, state] of this.open) {
      if (state.handedOff) continue;
      if (now - state.since >= SUPER_HANDOFF_MS) out.push({id, note: SUPER_HANDOFF_NOTE, basis: SUPER_HANDOFF_BASIS});
      else if (state.superRole && aliveSuper(state.superRole) === false) {
        out.push({id, note: SUPER_GONE_NOTE, basis: SUPER_GONE_BASIS});
      }
    }
    return out;
  }
}

// 이번 주기에 관찰한 경보만 고른다: 원장 읽기 실패로 이월한 항목은 집합으로 걸러 비교 횟수가 이월 수에 비례한다.
export function observedAlerts(nextAlerts, carriedOver) {
  if (carriedOver.length === 0) return nextAlerts;
  const carried = new Set(carriedOver);
  return nextAlerts.filter(alert => !carried.has(alert));
}

// 주기마다 한 번: 넘길 때가 된 경보를 kyle에게 보낸다. 보내기에 실패하면 장부를 그대로 두어 다음 주기에 다시 시도한다.
// openAlerts는 이번 주기에 실제로 관찰한 경보만이다(원장 읽기 실패 주기에 이월한 것은 제외 — 모름을 열림으로 보지 않는다).
// 배열이거나 배열을 만드는 함수다: 장부가 비어 있으면 함수를 부르지 않아 열린 경보 배열을 만들지 않는다.
// send(alert, note, post)는 사용자에게 가는 경보 한 통(본문 끝에 note 한 줄)을 보내고 notifyUser 결과를 돌려주며 실패하면 던진다.
// 결과가 duplicate·skipped면 새 글이 나가지 않은 것이라 넘김 성공으로 기록하지 않는다(장부는 닫아 다시 시도하지 않는다).
// record(alert, state, {basis, post})는 원장 기록이다.
export function handOffSuperFirst({handoffs, now, openAlerts, aliveSuper, send, record, print}) {
  if (handoffs.open.size === 0) return;
  const byId = new Map((typeof openAlerts === 'function' ? openAlerts() : openAlerts).map(alert => [alert.id, alert]));
  for (const {id, note, basis} of handoffs.due(now, aliveSuper)) {
    const alert = byId.get(id);
    if (!alert) continue;
    const state = {...handoffs.open.get(id)};
    const post = handoffPostId(id, state.since);
    let sent;
    try {
      sent = send(alert, note, post);
    } catch (error) {
      print(`[감시sh] 슈퍼 먼저 넘김 실패(다음 주기에 다시 한다): ${id} ${error.message}`);
      continue;
    }
    if (sent?.duplicate || sent?.skipped) {
      handoffs.markHandedOff(id);
      print(`[감시sh] 슈퍼 먼저 넘김 글이 나가지 않았다(${sent.duplicate ? '같은 키로 이미 보냄' : '알림 정책 비대상'}): ${id}`);
      continue;
    }
    handoffs.markHandedOff(id, post);
    record(alert, state, {basis, post});
  }
}
