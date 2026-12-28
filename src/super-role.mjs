// Why: "슈퍼감독이 누구인가"를 관계표의 위치(상위가 @user)로만 알아보면, 비서가 세운 슈퍼감독이나 총괄 아래의
// 레포 슈퍼감독을 놓친다. 시작할 때 기록한 프로필(roleProfile)을 기준으로 삼고, 프로필 기록이 하나도 없는
// 옛 역할만 예전 기준(상위가 @user)으로 본다. "최상위인가"(위치)를 묻는 곳은 이 함수를 쓰지 않는다.
import { readRecoveryLedger } from './ledger.mjs';
import {watchLedgerFold} from './watch-ledger-handle.mjs';

const roleOf = e => e.role ?? String(e.session ?? '').replace(/^kadan-/, '');

// 역할별로 roleProfile을 기록한 가장 최근 start의 프로필. 프로필 기록이 있는 start가 없는 역할은 맵에 없다.
// 감시 수집 손잡이가 붙은 배열이면 접힌 표를 그대로 돌려준다(읽기 전용으로 쓴다). 없으면 예전처럼 start를 훑는다.
// 이 데이터가 10배면? 손잡이 길은 역할 수 크기의 표를 한 번 읽을 뿐이다. 배열 길은 start 전체를 훑는다.
export const profilesFold = {
  name: 'profiles', view: 'both', kinds: ['start'],
  init: () => new Map(),
  clone: state => new Map(state),
  apply(state, e) {
    if (typeof e.roleProfile === 'string' && e.roleProfile) state.set(roleOf(e), e.roleProfile);
  },
  dump: state => [...state].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
};
export function superProfiles(entries) {
  const fold = watchLedgerFold(entries, 'profiles');
  if (fold) return fold;
  const profiles = new Map();
  for (const e of entries ?? []) {
    if (e?.kind !== 'start' || typeof e.roleProfile !== 'string' || !e.roleProfile) continue;
    profiles.set(roleOf(e), e.roleProfile);
  }
  return profiles;
}

// 홈의 원장에서 start 사건만 좁게 읽어(readRecoveryLedger) 프로필 표를 만든다. 못 읽으면 null(호출한 쪽은 이름 규칙만 쓴다).
export function homeSuperProfiles(home) {
  try { return superProfiles(readRecoveryLedger(home, ['start'])); } catch { return null; }
}

const asMap = value => value instanceof Map ? value : new Map(Object.entries(value ?? {}));

// profiles가 null이면(원장을 못 읽음) 프로필을 모르므로 예전 기준으로 돌아간다.
export function isSuperRole(role, parents, profiles = null) {
  const table = asMap(parents);
  if (profiles?.has(role)) return profiles.get(role) === 'super';
  return table.get(role) === '@user';
}

// 자기 자신부터 위로 올라가며 처음 만나는 슈퍼감독. 관계표에 없거나 끊기거나 순환이면 null.
export function nearestSuper(role, parents, profiles = null) {
  const table = asMap(parents);
  let r = role;
  for (let i = 0; i < 64 && typeof r === 'string'; i++) {
    if (!table.has(r)) return null;
    if (isSuperRole(r, table, profiles)) return r;
    r = table.get(r);
  }
  return null;
}
