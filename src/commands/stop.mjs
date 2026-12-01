// kadan stop (HW-3-impl: cli.mjs에서 옮김). 본체는 ../role-stop.mjs — 여기는 인자·출력·종료 코드만 맡는다.
import { ledgerHome } from "../ledger.mjs";
import { die, sessionName } from "../cli-basics.mjs";
import { stopRole } from "../role-stop.mjs";
import { createSelfStop, runSelfStopTail } from "../self-stop.mjs";

export const STOP_USAGE = "사용법: kadan stop <역할>";

// 비서를 끈 뒤 다시 띄우는 길. `kadan up`은 직접 끈 비서를 복원하지 않고(secretary-resume.mjs secretaryStart),
// `kadan reopen`은 기반 프로세스를 거절한다(reopen.mjs). 남는 길은 저장된 대화 명령으로 `kadan start`다. 켜 둔 채 바꾸려면 `kadan restart 비서`가 한 번에 한다.
export function secretaryStopHint(role) {
  return role === "비서"
    ? "다시 띄우려면: 데이터 폴더 secretary-resume.json의 command를 넣어 `kadan start 비서 --profile secretary --hidden --cmd \"<command>\"` (`kadan up`·`kadan reopen`은 직접 끈 비서를 복원하지 않습니다. 켜진 채 바꿀 때는 `kadan restart 비서`)"
    : null;
}

export function cmdStop(argv, flags = {}) {
  const role = argv[0];
  if (!role) die(STOP_USAGE);
  const home = ledgerHome();
  const session = sessionName(role);
  // 내부용: 자기 세션 종료를 넘겨받은 분리된 프로세스. 일반 stop보다 힘이 세지 않다 — 역할은 명령 인자에서, 세션·주인·PID는
  // 원장과 바닥에서 다시 정하고, 끄기는 stopRole의 같은 확인을 거친다(self-stop.mjs). 자기 세션 판정은 하지 않는다(고리 없음).
  if (flags["self-stop-tail"] !== undefined) {
    let body;
    try { body = JSON.parse(flags["self-stop-tail"]); } catch { die(STOP_USAGE); }
    const result = runSelfStopTail(body, { role, session, home });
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
