// kadan status (HW-3-impl: cli.mjs에서 옮김)
import { floor } from "../floor.mjs";
import { SOCKET } from "../floor-tmux.mjs";
import { die, recordedPid } from "../cli-basics.mjs";
import { startDisplay } from "../cli-family.mjs";
import { readRecoveryLedger } from "../ledger.mjs";
import { advanceStart, shownStart } from "../lifecycle-tail.mjs";

export function cmdStatus() {
  let sessions;
  try {
    sessions = floor.list();
  } catch (error) {
    die(error.message, error.exitCode || 1);
  }
  if (sessions.length === 0) {
    console.log(`카단 구획(${SOCKET})에 세션 없음`);
    return;
  }
  // 원장은 세션 수와 상관없이 한 번만, start·stop·window만 읽는다(세션마다 전체를 두 번 읽어 38개에 76번이었다).
  // 원장이 10배면: 읽기는 여전히 1회이고, 종류 색인(idx_events_system_kind)으로 고른 start·stop·window 행 수에 비례한다.
  // 좁은 읽기라 전체 읽기가 잡던 원장 손상(순번·연결)은 여기서 보고하지 않는다.
  const entries = readRecoveryLedger();
  // 세션별 세대 상태도 그 행들을 한 번 훑어 만든다: 다시 친 start에는 실행기·모델이 없어 띄운 기록을 보인다.
  const generations = new Map();
  for (const entry of entries) generations.set(entry.session, advanceStart(generations.get(entry.session), entry));
  for (const item of sessions) {
    const generation = generations.get(item.session);
    const recorded = recordedPid(generation?.last ?? null);
    const pidState = !recorded
      ? "기록없음"
      : recorded === item.pid
        ? "PID일치"
        : `PID변경(${recorded}→${item.pid})`;
    const started = shownStart(generation);
    const shown = startDisplay(started);
    // 띄울 때 적은 값이다. 창에서 /model로 바꾼 것은 원장에 없어 지금 모델과 다를 수 있다.
    const basis = started ? " (시작 기록 기준)" : "";
    const modelBit = `  ${shown.harness} · ${shown.model} · ${shown.family}${basis}`;
    if (floor.name === "herdr") {
      console.log(
        `${item.session}  herdr=${item.terminalId}  상태=${item.state}  ${pidState}${modelBit}`
      );
    } else {
      console.log(
        `${item.session}  ${Number(item.attached) ? "창붙음" : "백그라운드"}  시작=${new Date(
          item.created * 1000
        ).toISOString()}  ${pidState}${modelBit}`
      );
    }
  }
}
