// kadan stop (HW-3-impl: cli.mjs에서 옮김). 본체는 ../role-stop.mjs — 여기는 인자·출력·종료 코드만 맡는다.
import { ledgerHome } from "../ledger.mjs";
import { die, sessionName } from "../cli-basics.mjs";
import { stopRole } from "../role-stop.mjs";
import { createSelfStop, runSelfStopTail } from "../self-stop.mjs";
import { recheckWorkClose } from "../work-role-cleanup.mjs";

export const STOP_USAGE = "사용법: kadan stop <역할>";

// 비서를 끈 뒤 다시 띄우는 길. 사람이 카단 역할 창 밖에서 친 `kadan up`은 저장된 같은 대화로 다시 연다
// (secretary-resume.mjs resumeStopped). 역할 창의 up·`up --auto`는 거절하고, `kadan wake`은 기반 프로세스를 거절한다(reopen.mjs).
// 저장된 복원 정보가 지금 비서와 다르거나(손으로 실행기를 바꿈) 없으면 `up`이 이유를 내고 거절한다. 그때와 실행기를 바꿀 때의 길은 `kadan start`다.
// `kadan restart 비서`는 살아 있는 비서만 다시 띄우므로(restart.mjs) 끈 뒤의 길이 아니다.
// 안내 명령은 docs/recovery.md "실행기를 바꾸는 절차"와 같은 것이다:
// - `--inherit-mail`: 꺼져 있던 동안 온 미확인 우편과 책임을 새 비서가 이어받는다(없으면 이전 세대 것으로 끊긴다).
// - `--hidden`은 넣지 않는다: 사람이 직접 치는 명령이라 기계 창 설정(`kadan window`, 로티면 탭)을 따른다. 창 설정이 없으면(none) 어차피 창을 열지 않고,
//   KADAN_WINDOW=rottie에서는 프로필 세션의 `--hidden` 시작이 거절된다(cli-start-support.mjs inspectHiddenStartPolicy).
// - `kadan start`는 "사람이 끔" 표시를 풀지 않는다. 자동 되살리기 대상으로 되돌리는 것은 사람이 친 `kadan up`이다(revive.mjs clearForUp).
export function secretaryStopHint(role) {
  return role === "비서"
    ? "같은 대화로 다시 띄우려면: 사람이 카단 역할 창 밖의 터미널에서 `kadan up` (역할 창에서 친 `kadan up`·자동 실행·`kadan wake`은 직접 끈 비서를 복원하지 않습니다). "
      + "`kadan up`이 거절하거나 실행기를 바꾸려면: `kadan start 비서 --profile secretary --inherit-mail --cmd \"<띄울 실행기 명령>\"` "
      + "(새 비서와 첫 대화를 한 뒤 `kadan up`을 한 번 치면 자동 되살리기 대상으로 돌아옵니다)"
    : null;
}

export function cmdStop(argv, flags = {}) {
  const role = argv[0];
  if (!role) die(STOP_USAGE);
  // 첫 역할만 끄고 나머지를 말없이 버리지 않는다(kadan restart와 같은 거절).
  if (argv.length > 1) die(`역할은 하나만 받는다(받은 낱말: ${argv.join(" ")})\n${STOP_USAGE}`);
  const home = ledgerHome();
  const session = sessionName(role);
  // 내부용: 자기 세션 종료를 넘겨받은 분리된 프로세스. 일반 stop보다 힘이 세지 않다 — 역할은 명령 인자에서, 세션·주인·PID는
  // 원장과 바닥에서 다시 정하고, 끄기는 stopRole의 같은 확인을 거친다(self-stop.mjs). 자기 세션 판정은 하지 않는다(고리 없음).
  if (flags["self-stop-tail"] !== undefined) {
    let body;
    try { body = JSON.parse(flags["self-stop-tail"]); } catch { die(STOP_USAGE); }
    const result = runSelfStopTail(body, { role, session, home }, { recheckWorkClose });
    if (!result.ok || result.windowIncomplete) process.exitCode = 1;
    return;
  }
  // 세션이 이미 없는 역할은 꺼짐 기록만 남긴다(recordGone). 기반 프로세스·시작 기록 없는 이름은 예전처럼 거절한다.
  const result = stopRole({ role, session, home, selfStop: createSelfStop(home), recordGone: true });
  // 세션을 끈 뒤의 예외(창 정리·원장 기록)는 예전처럼 그대로 올린다.
  if (result.error) throw result.error;
  if (!result.ok) die(result.message, result.code);
  if (result.windowIncomplete) process.exitCode = 1;
  const hint = secretaryStopHint(role);
  if (hint) console.log(hint);
}
