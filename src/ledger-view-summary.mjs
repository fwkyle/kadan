// Why: 대시보드 요약은 원장에서 마지막 autopilot 사건 하나와 "비서 생존 판정에 예외인 세션이 어느 것인가"만 쓴다.
// 조회 캐시가 이미 모든 새 행을 한 번씩 적용하므로, 그때 두 값을 조회 캐시 meta에 같이 적어 둔다.
// 요약은 원장을 따로 훑지 않고 meta 두 값만 읽는다(첫 호출도 0ms대). 값은 cacheStamp(signature)에 포함된다.
// 10배 이력: 적용하는 행마다 속성 몇 개만 본다. 재생·증분 비용에 비례하고 보관하는 것은 사건 하나와
// 비서 예외 세션 목록(어긋난 사건의 세션 이름만, 없으면 빈 목록)이다.
//
// 비서 판정(buildTree와 같게): 역할 트리의 칸은 세션 이름(없으면 kadan-<역할>)이 열쇠이고, 그 칸의 역할은 처음 본 사건의 역할이다.
// 원장 사건의 역할이 세션 이름에서 나온 역할(roleFromSession)과 늘 같으면, 살아 있는 세션 S의 칸 역할은 roleFromSession(S)다
// (인계가 다시 쓰는 send·done도 세션과 역할을 같이 바꿔 어긋나지 않는다). 어긋난 사건이 비서에 걸리면(역할이 비서인데 세션이
// kadan-비서가 아님, 또는 세션이 kadan-비서·비서인데 역할이 다름) 그 사건의 세션 이름을 모아 둔다. 부르는 쪽은 그 세션이
// 지금 살아 있을 때만 원장을 한 번 읽어(상주 없음) buildTree로 정확히 판정한다. 모은 세션이 하나도 살아 있지 않으면
// 살아 있는 세션 S의 칸 역할이 비서인지는 roleFromSession(S)와 같다(비서와 무관한 어긋남은 둘 다 비서가 아니다).
// 2026-12-18 사본에는 어긋난 사건이 6건이고 비서에 걸린 것은 0건이다.
import {metaGet, metaSet} from './ledger-view-store.mjs';

const SECRETARY = '비서';
const SECRETARY_SESSIONS = ['kadan-비서', '비서'];
const AUTOPILOT = 'summaryAutopilot', SECRETARY_SESSIONS_KEY = 'summarySecretarySessions';
const roleFromSession = s => typeof s === 'string' && s.startsWith('kadan-') ? s.slice('kadan-'.length) : s;

// 비서에 걸린 어긋난 사건인가(보수적으로 판정: 우편 투영에서 빠지는 사건도 센다 — 표시면 정확한 옛 경로로 갈 뿐이다).
export function touchesSecretary(entry) {
  if (!entry || !entry.role || !entry.session) return false;
  if (entry.role === roleFromSession(entry.session)) return false;
  return entry.role === SECRETARY || SECRETARY_SESSIONS.includes(entry.session);
}

// 조회 캐시에 적용하는 행마다 부른다. 적용 순서(옛 원문 전체 → 도메인 순번)가 원장 전체 읽기의 순서와 같아
// 마지막에 적힌 autopilot이 원장 전체 읽기의 마지막 autopilot이다. 도메인 사건은 원장 읽기처럼 _ledgerOrder를 뺀다.
export function rememberSummaryFacts(cache, value, legacy) {
  if (value?.kind === 'autopilot') {
    const entry = legacy ? value : {...value};
    if (!legacy) delete entry._ledgerOrder;
    metaSet(cache, AUTOPILOT, JSON.stringify(entry));
  }
  if (touchesSecretary(value)) {
    const sessions = JSON.parse(metaGet(cache, SECRETARY_SESSIONS_KEY) ?? '[]');
    if (!sessions.includes(value.session)) {
      metaSet(cache, SECRETARY_SESSIONS_KEY, JSON.stringify([...sessions, value.session].sort()));
    }
  }
}

// {autopilot: 사건 또는 null, secretarySessions: 비서 예외에 걸린 세션 이름들}. 조회 캐시가 없으면(저장소 없음) null.
export function summaryFacts(cache) {
  if (!cache) return null;
  const autopilot = metaGet(cache, AUTOPILOT);
  return {autopilot: autopilot === undefined ? null : Object.freeze(JSON.parse(autopilot)),
    secretarySessions: JSON.parse(metaGet(cache, SECRETARY_SESSIONS_KEY) ?? '[]')};
}
