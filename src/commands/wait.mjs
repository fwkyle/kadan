// kadan wait (HW-3-impl: cli.mjs에서 옮김)
import { floor } from "../floor.mjs";
import { ledgerHome, readLedger } from "../ledger.mjs";
import { die, sessionName } from "../cli-basics.mjs";
import { runWaitLoop, hookTaskMatcher, markerCardKey, waitBaseSend, waitMarkerLines } from "../cli-wait-done.mjs";
import { CardStore } from "../card-store.mjs";
import { taskSend } from "../ledger-domains.mjs";

export const WAIT_USAGE =
  "사용법: kadan wait <역할> [--timeout 초] [--quiet 초] [--interval 초]";

// 오래 쓴 세션에는 끝난 카드의 표시가 여럿 남는다. 최근 것 몇 개만 적고 나머지는 수로 줄인다.
const OTHERS_SHOWN = 3;

export function cmdWait(argv, flags) {
  const role = argv[0];
  if (!role) {
    die(WAIT_USAGE);
  }
  const session = sessionName(role);
  if (!floor.alive(session)) die(`세션 없음: ${session}`);
  const interval = (Number(flags.interval) || 2) * 1000;
  const timeout = (Number(flags.timeout) || 600) * 1000;
  const quietMs = (Number(flags.quiet) || 120) * 1000;

  const cards = new CardStore(ledgerHome()).listSummaries();
  const base = waitBaseSend({ entries: readLedger(), session, role, cards });
  const cardKey = markerCardKey(cards);
  let result;
  try {
    result = runWaitLoop({
      floor,
      session,
      role,
      intervalMs: interval,
      timeoutMs: timeout,
      quietMs,
      since: base?.outputCursor,
      baselineMarkers: base?.baselineMarkers,
      snapshotHome: ledgerHome(),
      cardKey,
      // 발령 때의 화면 기준선이 없으면 이미 있던 마커가 이번 일의 완료인지 가릴 수 없다. 기록하지 않고 있었다는 사실만 알린다.
      noteExisting: !(base && taskSend(base) && base.baselineMarkers),
      hook: base?.t && base.taskId
        ? { home: ledgerHome(), since: base.t, taskMatches: hookTaskMatcher({ cards, dispatch: base }) }
        : null,
    });
  } catch (error) {
    die(error.message, error.exitCode || 1);
  }
  if (result.code === 0) {
    for (const line of waitMarkerLines(result.final)) console.log(line);
  } else if (result.reason === "gap") {
    console.log(
      `출력 누락 보고: ${result.gap.from}→${result.gap.to}, 마커를 놓쳤을 수 있음 — 사람 확인 필요`
    );
  } else if (result.reason === "quiet") {
    console.log(
      `정지 보고: ${Math.round(quietMs / 1000)}초간 출력 없음, ${result.existing?.length ? "새 마커" : "마커"} 없음 — 사람 확인 필요`
    );
  } else {
    console.log("제한 시간 도달: 아직 진행 중일 수 있음");
  }
  // 다른 카드의 표시는 아래 줄이 맡는다. 같은 표시를 두 줄로 말하지 않는다.
  const others = result.others ?? [];
  for (const { taskId, result: outcome } of result.existing ?? []) {
    if (others.some((marker) => cardKey(marker.taskId) === cardKey(taskId))) continue;
    console.log(`시작 전부터 있던 마커: taskId=${taskId} 결과=${outcome} — 이번 대기에서 새로 나온 것이 아님, 완료로 기록하지 않음`);
  }
  for (const { taskId, result: outcome } of others.slice(-OTHERS_SHOWN)) {
    console.log(`다른 카드 마커: taskId=${taskId} 결과=${outcome} — 대기 대상이 아님, 완료로 기록하지 않음`);
  }
  if (others.length > OTHERS_SHOWN) console.log(`다른 카드 마커: 외 ${others.length - OTHERS_SHOWN}개`);
  process.exit(result.code);
}
