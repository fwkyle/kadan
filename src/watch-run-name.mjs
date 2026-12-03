// Why: 감시기 본체(runWatch)를 home 없이 부르면 프로세스 이름이 운영 감시기와 같은 "kadan-watch"가 됐다. 2026-12-04 시험 밖
// 탐침이 그렇게 남았고, restart watch가 그것을 살아 있는 운영 감시기로 보고 새로 띄우지 않아 운영 감시가 잠시 비었다.
// 감시기 본체가 쓸 이름은 여기서 정한다: home이 명시돼야만 그 홈의 이름(기본 홈이면 kadan-watch)을 쓴다.
// (watch-system.mjs에 두지 않는 이유: 그 모듈을 통째로 가짜로 바꿔 넣는 시험이 있고, 거기서도 이 규칙은 그대로 돌아야 한다.)
import { watchProcessName } from "./watch-system.mjs";

const BASE_NAME = "kadan-watch";

// 감시기 본체가 쓸 프로세스 이름. home은 인자가 먼저이고, 인자를 주지 않았으면(undefined) 환경(KADAN_HOME → KADAN_LITE_HOME)이다.
// 운영 이름(kadan-watch)은 **home 인자를 받은 호출만** 쓴다(운영 진입점 kadan watch가 그렇게 부른다). 인자 없이 환경만으로 기본 홈이
// 풀리는 것은 명시가 아니다 — 역할 세션의 셸에는 KADAN_HOME=운영 홈이 들어 있어, 거기서 home 없이 부른 탐침이 운영 이름을 쓰게 된다.
// 환경이 다른 홈을 가리키면 그 홈의 이름을 쓴다(운영 이름이 아니다).
// home이 없거나 위처럼 명시가 아니면 운영 이름을 쓰지 않는다:
// - 시험 실행 중(tests/run.mjs가 넣는 KADAN_TEST_RUN=1)에는 시험용 이름 "kadan-watch:test-<PID>"를 쓴다. 운영 이름과 같을 수 없다.
// - 그 밖에는 던진다. 부르는 쪽(runWatch)은 프로세스 이름을 바꾸기 전에 이 함수를 부른다.
export function watchRunName({ home, env = process.env, pid = process.pid } = {}) {
  const explicit = home !== undefined;
  const chosen = explicit ? home : (env.KADAN_HOME || env.KADAN_LITE_HOME);
  if (chosen) {
    const name = watchProcessName(chosen);
    if (explicit || name !== BASE_NAME) return name;
  }
  if (env.KADAN_TEST_RUN === "1") return `${BASE_NAME}:test-${pid}`;
  throw new Error("감시기를 띄울 home이 없다 — runWatch에 home을 명시하라(또는 KADAN_HOME). home 없이 띄우면 운영 감시기와 같은 이름(kadan-watch)을 쓰게 된다");
}

// 재시작(kadan restart watch)이 새 감시기에게 넘기는 "kadan-watch 세션 밖의 같은 이름 프로세스" PID 목록. 새 감시기는 이 PID만
// 중복 확인에서 건너뛴다. 이번 재시작이 새 감시기 **명령에 직접 붙이는 내부 인자**(kadan watch --outside-pids 1,2)로만 받는다.
// 환경 변수로 받지 않는다 — 셸·tmux 세션 환경은 상속되므로, 예전 값이 남아 있으면 손으로 친 kadan watch나 kadan up이 띄운 감시기도
// 같은 이름 프로세스를 건너뛰어 감시기가 둘이 된다. kadan up과 손으로 친 kadan watch는 이 인자를 붙이지 않아 빈 목록이다.
export const OUTSIDE_PIDS_FLAG = "outside-pids";
// 예전에 쓰던 환경 변수 이름. 받지 않고, 감시기가 뜰 때 남아 있으면 지운다(자식에게 넘어가지 않게).
export const STALE_OUTSIDE_PIDS_ENV = "KADAN_WATCH_OUTSIDE_PIDS";
// 인자 값(쉼표로 이은 글)에서 양의 정수 PID만 읽는다. 값이 없거나 글이 아니면 빈 목록.
export function parseOutsidePids(value) {
  if (typeof value !== "string") return [];
  return value.split(",").map((text) => text.trim()).filter((text) => /^[1-9]\d*$/.test(text)).map(Number);
}
// kadan watch가 받은 옵션에서 내부 인자를 꺼내고 지운다. 지워야 "옵션이 하나도 없으면 기본 감시 프로필 적용"이 지금처럼 돈다.
export function takeOutsidePids(flags) {
  const list = parseOutsidePids(flags[OUTSIDE_PIDS_FLAG]);
  delete flags[OUTSIDE_PIDS_FLAG];
  return list;
}
