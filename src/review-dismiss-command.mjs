// `kadan review-dismiss`: 검수자 한 명의 changes를 지적별 파일:줄 근거와 함께 기각한 기록을 남긴다.
// 칠 수 있는 쪽: 그 업무의 현재 책임 감독, 슈퍼 프로필, 사용자. 작업자·검수자·검수 본인은 거절하고 아무것도 기록하지 않는다.
// 기록하기 전에 머지 판정과 같은 조건(review-dismissal.mjs judgeDismissal)을 지금 채우는지 본다. 채우지 못하면 기록하지 않는다.
// 기록은 지우거나 고치지 않는다. 그 역할이 pass로 바꾸거나 새 changes·새 커밋이 오면 옛 기록은 저절로 쓰이지 않는다.
import {WorkStore} from './work-store.mjs';
import {isSupervisorActor, isUserActor} from './actors.mjs';
import {superProfiles} from './super-role.mjs';
import {effectiveWorkOwner} from './handover-state.mjs';
import {indexCardsByKey, loadCenter, resultBodyOf, reviewRoster} from './merge-check.mjs';
import {FILE_LINE, appendDismissal, judgeDismissal, readDismissals} from './review-dismissal.mjs';

const usage = message => Object.assign(new Error(message), {exitCode: 2});
const refusal = message => Object.assign(new Error(message), {exitCode: 1});
const USAGE = '사용: kadan review-dismiss <저장소/업무ID> --execution <검수 실행키> --sha <40자리> '
  + '--finding <지적번호>=<파일:줄> [--finding …] [--note "<한 줄 이유>"]';
const NOTE_LIMIT = 200;

// --finding은 한 번이면 문자열, 여러 번이면 배열, 값이 없으면 true로 온다.
function parseFindingFlags(value) {
  const items = value === undefined ? [] : Array.isArray(value) ? value : [value];
  if (!items.length) throw usage(`--finding이 필요합니다(지적마다 하나씩). ${USAGE}`);
  return items.map(item => {
    const cut = typeof item === 'string' ? item.indexOf('=') : -1;
    const id = cut > 0 ? item.slice(0, cut).trim() : '', at = cut > 0 ? item.slice(cut + 1).trim() : '';
    if (!id || !FILE_LINE.test(at)) {
      throw usage(`--finding은 <지적번호>=<파일:줄> 꼴이어야 합니다(받은 값: ${String(item)}). ${USAGE}`);
    }
    return {id, at};
  });
}

export function recordDismissal(workKey, flags, {home, by, now = Date.now}) {
  if (typeof workKey !== 'string' || !workKey.includes('/')) throw usage(`업무 키(저장소/업무ID)가 필요합니다. ${USAGE}`);
  let work;
  try {
    work = new WorkStore(home).get(workKey);
  } catch (error) {
    throw usage(`업무를 찾지 못했습니다: ${workKey} (${error.message})`);
  }
  const {center, entries} = loadCenter(home);
  const allowed = isUserActor(by) || by === effectiveWorkOwner(work, entries)
    || isSupervisorActor(by, superProfiles(entries));
  if (!allowed) {
    throw refusal(`기각 기록은 업무 책임 감독·슈퍼감독·사용자만 남깁니다(받은 이름: ${by}). 기록하지 않았습니다`);
  }
  const execution = flags.execution, sha = flags.sha;
  if (typeof execution !== 'string' || !execution.includes('/')) throw usage(`--execution(검수 실행키)이 필요합니다. ${USAGE}`);
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
    throw usage(`--sha는 소문자 40자리 커밋이어야 합니다. ${USAGE}`);
  }
  const note = flags.note === undefined ? '' : flags.note;
  if (typeof note !== 'string' || /[\r\n]/.test(note) || [...note].length > NOTE_LIMIT) {
    throw usage(`--note는 ${NOTE_LIMIT}자 이하 한 줄이어야 합니다`);
  }
  const findings = parseFindingFlags(flags.finding);
  const byKey = indexCardsByKey(center.cards), roster = reviewRoster(work, byKey);
  const target = roster.find(entry => entry.key === execution);
  const row = {
    kind: 'review-dismiss', work: workKey, execution, role: target?.role ?? null, sha, findings, by, note,
    at: new Date(now()).toISOString(),
  };
  const judged = judgeDismissal({roster, head: sha, records: [row], readBody: resultBodyOf(byKey)});
  if (!judged.ok) throw refusal(`기각 기록을 남기지 않았습니다: ${judged.reason}`);
  if (judged.dismissal.role === by) {
    throw refusal('검수 본인은 자기 changes를 기각 기록할 수 없습니다. 기록하지 않았습니다');
  }
  appendDismissal(home, row);
  return {row, earlier: readDismissals(home, workKey).length - 1};
}

export function formatDismissal({row, earlier}) {
  return [
    `기각 기록을 남겼습니다: ${row.work}`,
    `검수 실행: ${row.execution} (역할 ${row.role}, SHA ${row.sha})`,
    ...row.findings.map(f => `  지적 ${f.id} 기각 근거 ${f.at}`),
    `기록: ${row.by} ${row.at}${earlier > 0 ? ` (이 업무의 앞선 기각 기록 ${earlier}건)` : ''}`,
    `머지 요청 전에 kadan merge-check ${row.work} --head ${row.sha} 결과가 같음(기각 있음)인지 확인하세요.`,
  ].join('\n');
}

export function reviewDismissCommand(argv, flags, {home, by, now}) {
  if (flags.help) return USAGE;
  return formatDismissal(recordDismissal(argv[0], flags, {home, by, now}));
}
