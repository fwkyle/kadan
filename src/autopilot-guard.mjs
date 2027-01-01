// Autopilot이 켜진 동안 역할 세션(KADAN_ROLE 있음)이 부르면 거절하는 카단 명령 목록. 설계 갈래 A.
// 한계: KADAN_ROLE은 스스로 밝히는 값이라 `env -u KADAN_ROLE kadan …`로 우회된다. 이 거절은 실수 방지이지 보안 경계가 아니고,
// 끌 때의 요약(사후 드러냄)과 짝이다. 꺼져 있거나 사람이 직접 치면 동작은 그대로다.
import {ledgerHome, readLedger} from './ledger.mjs';
import {autopilotState} from './autopilot.mjs';
import {TARGETS} from './revive.mjs';
import {INFRA_RESTART_TARGETS} from './infra-restart.mjs';
import {LEVEL_FULL} from './autopilot-terms.mjs';

// 허용 목록 방식(2026-11-02 PR #327 검수 F2): 막을 쓰기 목록이 아니라 읽기만 하는 하위 명령 목록이다.
// 새 쓰기 하위 명령이 생겨도 여기 넣지 않는 한 켜진 동안 역할 세션에서 자동으로 거절된다.
// - `window`: 하위 명령 없음(사용법 출력)·`show`만 통과. `set`·`unset`과 모르는 것은 거절.
// - `trash`: `window`와 같다. 하위 명령 없음(사용법 출력)·`show`만 통과. `set`·`clear`와 모르는 것은 거절(휴지통 자리를 KADAN_HOME 밖으로 바꾸지 못하게).
// - `runners`: 하위 명령 없음(사용법)·`show`·`report`·`compare show`·`--out` 없는 `export`·`migrate --dry-run`만 통과.
//   `migrate`(이주·`--undo`)는 쓰기다. `--dry-run`은 값 없이 쓴 것만 읽기로 본다(`--dry-run false` 같은 값은 읽기가 아니다).
//   `set`·`runner`·`model`·`block`·`unblock`·`preset`·`import`·`fallback`·`favorite`·`init`·`compare on|off`·`export --out`은 거절.
//   예외(2026-11-24 kyle): `export --out`을 뺀 쓰기는 `--quote "<kyle 원문>"`이 비어 있지 않으면 통과하고, 명령이 설정 변경 사건(`runner-settings`)에
//   원문·`viaChat: true`·쓴 역할(by)을 남긴다. `export --out`은 원장 사건이 없어 원문을 남길 수 없으므로 `--quote`로도 거절한다.
// - `limit`: `run`·`status`·사용법은 통과. `set`(기준 개수 등 기계 설정 쓰기)은 거절.
// - `stop`: 기반 프로세스(TARGETS 중 비서를 뺀 대시보드·디코·watch)만 거절. 작업자·검수자 세션 종료는 감독의 정상 정리라 통과.
//   예외(2026-12-01 kyle): `stop 비서`는 통과. 비서 실행기를 바꾸는 정상 작업이고, 성공하면 stop 명령이 다시 띄울 길을 알린다.
//   (`restart 비서`는 원래 `--force`만 거절이라 이 가드가 막은 적이 없다.)
// - `restart watch|대시보드`: 통과(끄고 같은 명령 안에서 다시 띄운다). `restart --force`는 그대로 거절.
// - `restart`: `--force`만 거절.
// - `autopilot wingman`: 인자 없음(보기)만 통과. 이름 저장·`--clear`는 거절.
// - `autopilot summary`·`status`·`picks`: 읽기 전용이라 통과(목록에 없는 것만 거절하는 것이 아니라 위 쓰기 항목만 거절한다).
// - `autopilot repo`: 인자 없음·`list`·`show`만 통과. `autopilot repo <저장소> …`(쓰기)는 거절(저장소 이름이 list·show면 읽기로 본다).
//   예외(2026-11-23 kyle): `--quote "<kyle 원문>"`이 비어 있지 않으면 통과하고 명령이 원장에 원문과 쓴 역할을 남긴다.
// 거절 검사는 `--help`와 상관없이 먼저 한다(명령 함수가 --help를 무시하고 실행하던 길이 샜다, F1).
const SECRETARY = '비서';
const hasQuoteFlag = flags => typeof flags.quote === 'string' && flags.quote.trim() !== '';
// `kadan runners migrate --dry-run`인가. 가드(읽기 통과)와 명령(쓰지 않음)이 같은 판정을 쓴다: 가드는 읽기로 통과시켰는데
// 명령은 쓰는 틈이 없게.
export const runnersMigrateDryRun = flags => flags?.['dry-run'] === true;

function runnersIsReadOnly(args, flags) {
  const [action, sub] = args;
  if (action === undefined || action === 'show' || action === 'report') return true;
  if (action === 'compare') return sub === 'show';
  if (action === 'export') return flags.out == null;
  if (action === 'migrate') return runnersMigrateDryRun(flags);
  return false;
}

// 켜진 동안 역할 세션에서 막을 명령이면 이유 한 줄, 아니면 null. 원장을 읽지 않는 싼 검사다.
export function guardedReason(command, args = [], flags = {}) {
  const [first] = args;
  if (command === 'restart' && flags.force) return 'restart --force';
  if (command === 'stop' && TARGETS.includes(first) && first !== SECRETARY) return `stop ${first}`;
  if (command === 'window' && first !== undefined && first !== 'show') return `window ${first}`;
  if (command === 'trash' && first !== undefined && first !== 'show') return `trash ${first}`;
  if (command === 'runners' && !runnersIsReadOnly(args, flags) && !(hasQuoteFlag(flags) && first !== 'export')) return `runners ${first}`;
  // `limit`: 실행(run)·보기(status)는 통과. 기계 설정을 바꾸는 `set`만 거절한다.
  if (command === 'limit' && first === 'set') return 'limit set';
  if (command === 'autopilot' && first === 'on' && flags.level === LEVEL_FULL) return `autopilot on --level ${LEVEL_FULL}`;
  // `autopilot repo`: 인자 없음·list·show만 읽기다. 저장소 이름 뒤 값(쓰기)과 모르는 모양은 거절한다.
  if (command === 'autopilot' && first === 'repo' && ![undefined, 'list', 'show'].includes(args[1]) && !hasQuoteFlag(flags)) return `autopilot repo ${args[1]}`;
  // `autopilot wingman`: 인자 없음이 읽기다. 이름을 주거나 --clear를 주는 쓰기는 거절한다.
  if (command === 'autopilot' && first === 'wingman' && (args[1] !== undefined || flags.clear !== undefined)) return 'autopilot wingman 저장';
  return null;
}

// 거절하면 exitCode 2로 던진다. 원장은 거절 대상일 때만, 역할 세션일 때만 한 번 읽는다(entries를 주면 재사용).
export function autopilotGuard({command, args, flags, home, env = process.env, now = Date.now(), entries}) {
  const what = guardedReason(command, args, flags);
  if (!what || !String(env.KADAN_ROLE ?? '').trim()) return;
  // home을 안 주면 여기서야 읽는다: 거절 대상·역할 세션이 아니면 홈을 건드리지 않는다(--help·홈 없는 시험도 그대로).
  const where = home ?? ledgerHome();
  const state = autopilotState(entries ?? readLedger(where), now);
  if (!state.on) return;
  const base = `Autopilot이 켜져 있어 역할 세션에서는 \`kadan ${what}\`를 쓸 수 없습니다. kyle이 직접 치거나 Autopilot을 끈 뒤 하세요`;
  // 기반 프로세스를 끄고 끝내는 것은 막는다(자리를 비운 동안 끄고 못 살리면 아무도 못 본다). 감시기·대시보드는 끄고 다시 띄우는 한 명령이 있다.
  const infra = command === 'stop' && TARGETS.includes(args?.[0]);
  const hint = infra ? ` — 기반 프로세스를 끄고 끝내면 자리를 비운 동안 아무도 못 봅니다.${INFRA_RESTART_TARGETS.includes(args[0]) ? ` 다시 띄우려면 \`kadan restart ${args[0]}\`(끄고 같은 명령 안에서 다시 띄웁니다)를 쓰세요` : ' 이 대상은 역할 세션이 재시작할 수 없습니다'}` : '';
  const quoteHint = command === 'autopilot' && args?.[0] === 'repo' ? ' — kyle이 말한 그대로 `--quote "<kyle 원문>"`을 붙이면 역할 세션도 저장소 설정을 쓸 수 있습니다'
    : command === 'runners' && args?.[0] !== 'export' ? ' — kyle이 말한 그대로 `--quote "<kyle 원문>"`을 붙이면 역할 세션도 실행 모델 설정을 쓸 수 있습니다' : '';
  const error = new Error(base + hint + quoteHint);
  error.exitCode = 2;
  throw error;
}
