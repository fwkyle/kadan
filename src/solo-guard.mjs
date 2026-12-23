// Why: 자유 세션(solo)은 kyle이 조직 규칙 없이 여는 세션이다. 바닥 기능(우편·읽기·계정 창·재개·끄기/깨우기)만 받고
// 조직 쪽(이름·관계표·배정·발령·승격)으로는 새지 않아야 한다. "solo인가"의 판정과 조직 입구의 거절 문구를 여기 한 곳에 둔다.
// 새 규칙을 만드는 모듈이 아니다: 입구마다 한 줄 검사가 같은 판정·같은 문구를 쓰게 하는 것이 전부다(docs/role-instructions.md "자유 세션").
// 이 데이터가 10배면? isSoloRoleAt은 시작 기록만 좁게 읽는다(시작 기록 수에 비례). 이름 검사의 카드·업무 목록은 부르는 쪽이
// solo를 새로 띄울 때만 읽어 넘긴다. 감시기는 이 모듈로 원장을 읽지 않는다(접어 둔 프로필 표를 쓴다).
import {readRecoveryLedger} from './ledger.mjs';
import {isUserActor} from './actors.mjs';
import {TARGETS} from './revive.mjs';
import {canonicalRoleName} from './cli-basics.mjs';
import {SOLO_PROFILE} from './solo-profile.mjs';

export {SOLO_PROFILE};
export const SOLO_REFUSED = 'KADAN_SOLO_REFUSED';

const roleOf = e => e.role ?? String(e.session ?? '').replace(/^kadan-/, '');
const startsOf = (entries, role) => (entries ?? []).filter(e => e?.kind === 'start' && roleOf(e) === role);

// 그 역할의 가장 최근 시작 기록이 solo인가. 꺼진 뒤에도 본다: 끈 solo의 이름도 조직에 넣지 않는다(깨우면 다시 solo다).
// entries는 부르는 쪽이 이미 읽은 원장 배열이다(추가 읽기 없음).
export function isSoloRole(entries, role) {
  return typeof role === 'string' && startsOf(entries, role).at(-1)?.roleProfile === SOLO_PROFILE;
}

// 원장을 아직 읽지 않은 입구(배정)용: 시작 기록만 좁게 읽어 같은 판정을 한다.
export function isSoloRoleAt(home, role) {
  return isSoloRole(soloStartEntries(home), role);
}
// 한 번의 저장에서 이름 여럿을 볼 때 쓰는 좁은 읽기(시작 기록만). 받은 배열을 assertNotSoloAssignee의 entries로 넘긴다.
export function soloStartEntries(home) {
  return readRecoveryLedger(home, ['start']);
}

const refusal = message => Object.assign(new Error(message), {code: SOLO_REFUSED, exitCode: 2, delivery: 'not-sent'});

// 배정 입구(업무 책임자·실행 배정·카드 담당·자동 전달 배정) 공용 거절. what은 "…할 수 없다" 앞에 올 말이다.
export function soloAssignMessage(role, what) {
  return `자유 세션(solo) ${role}에게는 ${what} 수 없다 — 자유 세션은 카드·업무·발령을 받지 않는다. 조직 역할(감독·작업자·검수자)을 지정하라`;
}
export function assertNotSoloAssignee({home, role, entries = null, what}) {
  const name = typeof role === 'string' ? role.trim() : '';
  if (!name) return;
  if (entries ? isSoloRole(entries, name) : isSoloRoleAt(home, name)) throw refusal(soloAssignMessage(name, what));
}

// 전송 직전(두 번째 문): 배정과 전송 사이에 그 이름이 solo로 바뀐 경우를 잡는다.
export function assertNotSoloDispatch(entries, role) {
  if (isSoloRole(entries, role)) throw refusal(`자유 세션(solo) ${role}에게는 카드 발령을 보내지 않는다 — 자유 세션은 발령을 받지 않는다(일반 우편은 kadan mail)`);
}

// 업무·실행에 연결한 우편(--work·--execution)은 solo에게 보내지 않는다. 연결 없는 단건 우편과 --expect-reply는 그대로다.
// work·execution은 최종 연결 값이다: 답장(--reply-to)이 원래 우편에서 물려받은 연결도 같은 검사를 받는다. 없는 값은 undefined·null·''.
// by: 보내는 역할. solo가 보내는 연결 우편도 거절한다 — 받은 쪽의 답장은 그 연결을 물려받아 위 규칙에 걸리므로,
// 보내게 두면 solo의 연결 질문은 답을 받을 수 없어 답 대기에 갇힌다.
export function assertNotSoloLinkedMail(entries, role, {work, execution, by} = {}) {
  if ((work == null || work === '') && (execution == null || execution === '')) return;
  if (isSoloRole(entries, by)) throw refusal(`자유 세션(solo) ${by}는 업무·실행에 연결한 우편(--work·--execution)을 보낼 수 없다 — 연결 없이 kadan mail ${role} <본문>으로 보내라`);
  if (isSoloRole(entries, role)) throw refusal(`자유 세션(solo) ${role}에게는 업무·실행에 연결한 우편(--work·--execution)을 보낼 수 없다 — 연결 없이 kadan mail ${role} <본문>으로 보내라`);
}

export const soloSuccessorMessage = role =>
  `--existing 후임이 자유 세션(solo)이다: ${role} — 자유 세션은 교대 후임으로 조직에 들이지 않는다. 선임·후임·관계표는 그대로`;

const CONDUCTOR_NAME = /(^|-)(슈퍼)?감독(?:-\d+)?$/u;
const DUTY = /감독|작업자|검수자|비서/u;
const FINISHED_CARD = ['done', 'cancelled', 'superseded'];

// solo로 새로 띄울 이름의 검사(여섯 가지 + 카단 기반 세션 이름). 쓸 수 없으면 사람이 읽을 이유 문장, 괜찮으면 null.
// 카단은 여러 곳에서 프로필보다 이름을 먼저 본다(actors.mjs·board.mjs). 그래서 조직 이름·조직에 묶인 이름은 처음부터 받지 않는다.
// hierarchy: 지금 관계표({역할: 상위}) 또는 null(관계표 없음). cards·works: 카드 요약·업무 최신 목록. 관계표는 고치지 않고 거절만 한다.
export function soloNameRefusal({role, entries = [], hierarchy = null, cards = [], works = [], env = process.env}) {
  const no = why => `자유 세션(solo) 이름으로 쓸 수 없다: '${role}' — ${why}. 다른 이름을 골라라`;
  // 세션 이름은 정규화한 이름으로 만든다. 적은 이름과 다르면 창 안의 역할 값(KADAN_ROLE)·세션이 시작 기록의 이름과 어긋나
  // 아래 검사와 solo 판정을 모두 비켜 간다('watch!' → kadan-watch, 'qa.note' → qa-note). 그래서 맨 앞에서 거절한다.
  if (canonicalRoleName(role) !== role) return no('이름에는 글자·숫자·_·-만 쓸 수 있다(다른 글자는 세션 이름에서 -로 바뀌어 다른 이름이 된다)');
  if (CONDUCTOR_NAME.test(role)) return no('이름이 …감독·…슈퍼감독 꼴이면 프로필과 무관하게 감독으로 읽힌다');
  if (DUTY.test(role)) return no('이름에 감독·작업자·검수자·비서가 들어가면 판 분류와 경보 경로가 조직 역할로 읽는다');
  if (isUserActor(role, env) || role.startsWith('@')) return no('사용자 주소는 저장 전용이다');
  if (TARGETS.includes(role)) return no('카단 기반 세션(비서·대시보드·디코·watch)의 이름이다');
  if (hierarchy && (Object.hasOwn(hierarchy, role) || Object.values(hierarchy).includes(role)))
    return no('관계표에 상위나 하위로 올라 있는 이름이다(관계표는 고치지 않았다)');
  if (startsOf(entries, role).some(e => e.roleProfile !== SOLO_PROFILE))
    return no('자유 세션이 아닌 프로필로 쓴 적이 있는 이름이다');
  // 차례(turnOwner)로 먼저 적힌 이름도 같다: 그 이름으로 solo를 띄우면 조직의 현재 차례를 떠맡는다. 같은 목록만 본다(추가 읽기 없음).
  const card = cards.find(c => (c?.role === role || c?.turnOwner === role) && !FINISHED_CARD.includes(c.status));
  if (card) return no(`끝나지 않은 카드 ${card.key}의 ${card.role === role ? '담당자' : '차례(turnOwner)'}로 적힌 이름이다`);
  const work = works.find(w => (w?.owner === role || w?.turnOwner === role) && ['open', 'hold'].includes(w.status));
  if (work) return no(`열린 업무 ${work.key}의 ${work.owner === role ? '책임자' : '차례(turnOwner)'}로 적힌 이름이다`);
  return null;
}

// 거울 규칙: 마지막 시작 기록이 solo인 이름은 solo로만 다시 띄운다(끄고 같은 이름으로 감독·작업자를 띄우는 우회를 막는다).
// 프로필 없이 띄우는 것도 "다른 프로필"로 본다 — 통과시키면 최신 시작 기록이 solo가 아니게 되어 배정 입구가 다시 열린다.
export function soloNameReuseRefusal({role, entries = [], profile}) {
  if (profile === SOLO_PROFILE || !isSoloRole(entries, role)) return null;
  return `'${role}'은 자유 세션(solo)으로 쓴 이름이다 — ${profile ? `--profile ${profile}로` : '프로필 없이'} 새로 띄울 수 없다. 다른 이름을 쓰거나 --profile solo로 띄워라`;
}

// 관계표 등록을 건너뛴 이유(시작·깨우기의 등록 결과 칸). 화면에는 내지 않는다.
export const SOLO_UNREGISTERED = '자유 세션(solo)은 관계표에 올리지 않음';
// 사람이 직접 더하는 등록(kadan hierarchy add)의 거절 이유. 역할 자리든 상위 자리든 같다.
export const soloHierarchyRefusal = name => `자유 세션(solo) ${name}은(는) 관계표에 올리지 않음`;
export const soloParentMessage = '--profile solo는 --parent를 받지 않는다 — 자유 세션은 관계표에 올리지 않는다';
export const soloCmdMessage = '--profile solo는 --cmd <명령>이 필요하다 — 자유 세션은 실행 모델 설정에서 명령을 고르지 않는다';

// solo 창 안에서 부른 kadan take(adopt·promote). take accept·status는 이 검사를 거치지 않는다.
export function soloTakeInsideRefusal(entries, caller) {
  if (!caller || !isSoloRole(entries, caller)) return null;
  return `자유 세션(solo) ${caller} 안에서는 kadan take(adopt·promote)를 쓸 수 없다 — 자유 세션을 감독으로 올리는 승격은 아직 지원하지 않는다`;
}

// 밖에서 대화 번호로 가리킨 take: 그 solo가 연 대화와의 대조(설계 7절 4행 판정표).
// trace: role-conversation.mjs paneConversationTrace의 결과. 거절이면 이유 문장, 통과면 null.
//   확정 + 같은 번호 → 거절 / 확정 + 다른 번호 → 통과
//   미확정 + 본 흔적에 요청 번호 없음(흔적 없음 포함) → 통과 / 미확정 + 본 흔적에 요청 번호 있음 → 거절(확정될 때까지 보류)
//   흔적을 읽지 못함(unreadable) → 통과(요청 번호와 이어 줄 근거가 없다)
export function soloTakeConflict({role, harness, requested, trace}) {
  if (trace?.state === 'confirmed') {
    return trace.id === requested
      ? `그 대화(${harness} ${requested})는 살아 있는 자유 세션(solo) ${role}의 대화다 — 원본 확인 없이 감독으로 복제하지 않는다. 자유 세션의 승격은 아직 지원하지 않는다`
      : null;
  }
  if (trace?.state === 'undetermined' && (trace.seen ?? []).includes(requested)) {
    return `그 대화(${harness} ${requested})의 흔적을 살아 있는 자유 세션(solo) ${role}가 열고 있지만 대화를 하나로 확정하지 못했다 — 그 자유 세션의 대화일 수 있어 들이지 않는다(확정될 때까지 보류)`;
  }
  return null;
}
