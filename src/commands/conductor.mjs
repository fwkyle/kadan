// kadan conductor — 지금 폴더의 레포 감독을 한 마디로 새로 연다(2026-12-28 [kyle] 요청).
// kadan super와 달리 살아 있는 감독에 붙지 않는다: 칠 때마다 `kadan start <레포>-감독(-N) --profile conductor`와 같은 경로로 새로 띄운다.
// 이름·상위는 `kadan take --profile conductor`가 정하는 값 그대로다. 자리 규칙을 여기 다시 적지 않고 planSuper·planTake를 부른다.
import { floor } from "../floor.mjs";
import { ledgerHome, readLedger } from "../ledger.mjs";
import { die, sessionName } from "../cli-basics.mjs";
import { ADOPT_USAGE } from "../adopt.mjs";
import { CONDUCTOR_NAME_LIMIT, NAME_FAILURES, planTake } from "../take-plan.mjs";
import { REASON_TEXT, gitRootOf, planSuper } from "./super.mjs";
import { SESSION_EXISTS, cmdStart } from "./start.mjs";

export const CONDUCTOR_USAGE = "사용: kadan conductor — 지금 폴더(git 최상위)의 레포 감독을 새로 연다. 칠 때마다 `<레포>-감독`(이미 쓴 이름이면 `-2`, `-3` …)을 --profile conductor로 새로 띄운다. 상위는 이 레포의 살아 있는 슈퍼감독이고, 없으면 사용자(@user)다. 인자 없음. 창·모델은 기계 설정(kadan window · kadan runners)을 따른다. 옵션은 `--as 실행기:모델[:강도] [--reason 이유]`뿐이다: 그 등록 모델로 띄운다(역할 세션은 --reason 필수).";

// planTake가 자리를 정하지 못했을 때 planSuper 결과를 그대로 돌려주는 경우. 그 밖의 거절은 삼키지 않는다.
const SUPER_STOPS = ["inside-home", "multiple", "conflict"];

// 무엇을 할지만 정한다(부작용 없음). action: start | inside-home | multiple | conflict | names-used | name-unusable.
// "항상 새로"는 여기 한 곳의 판단이다: start는 늘 아직 안 쓴 이름(role)과 상위(parent)를 갖는다.
export function planConductor({ cwd, home, entries, alive, livePid, rootOf = gitRootOf }) {
  const plan = planSuper({ cwd, home, entries, alive, livePid, rootOf });
  try {
    const { role, parent } = planTake({ flags: { profile: "conductor" }, plan, entries, alive, sessionName });
    return { action: "start", root: plan.root, role, parent };
  } catch (error) {
    if (error?.code !== ADOPT_USAGE) throw error;
    if (Object.values(NAME_FAILURES).includes(error.reason)) return { action: error.reason, root: plan.root, role: error.role };
    if (!SUPER_STOPS.includes(plan.action)) throw error;
    return plan;
  }
}

const roleOfStart = start => start.role ?? String(start.session).replace(/^kadan-/, "");
const BY_HAND = "`kadan start <이름> --profile conductor --parent <역할 또는 @user>`";

export function cmdConductor(argv, flags, deps = {}) {
  // 잘못 친 호출은 원장을 읽기 전에 거절한다(아래 기본값이 원장 전체를 읽는다).
  const unknown = Object.keys(flags).filter(name => name !== "as" && name !== "reason");
  if (argv.length > 0 || unknown.length > 0 || (flags.reason !== undefined && flags.as === undefined)) die(CONDUCTOR_USAGE, 2);
  const { start = cmdStart, alive = name => floor.alive(name), livePid = name => floor.pid(name), cwd = process.cwd(),
    home = ledgerHome(), entries = readLedger(home), rootOf = gitRootOf } = deps;
  const plan = planConductor({ cwd, home, entries, alive, livePid, rootOf });
  const stop = (message, lines = []) => {
    console.error(`오류: ${message}`);
    for (const line of lines) console.error(line);
    process.exitCode = 1;
  };
  switch (plan.action) {
    case "start":
      try {
        return start([plan.role], { profile: "conductor", parent: plan.parent, ...(flags.as !== undefined ? { as: flags.as } : {}),
          ...(flags.reason !== undefined ? { reason: flags.reason } : {}) }, { createOnly: true, unusedOnly: true });
      } catch (error) {
        if (error?.code !== SESSION_EXISTS) throw error;
        return die(`${plan.role}은(는) 방금 다른 곳에서 쓰기 시작한 이름이다 — 다시 치세요`, 2);
      }
    case "inside-home":
      return die(plan.message, 2);
    case "multiple":
      return stop(`이 레포(${plan.root})의 슈퍼감독이 ${plan.matches.length}개 살아 있어 새 감독을 어디에 붙일지 모른다 — `
        + `하나를 골라 직접 ${BY_HAND}로 띄우세요.`,
      plan.matches.map(s => `  ${roleOfStart(s)}  (세션 ${s.session}, 시작 폴더 ${s.cwd})`));
    case "conflict": {
      const detail = plan.reason === "other-root" && plan.otherCwd ? ` (시작 폴더 ${plan.otherCwd})` : "";
      return stop(`같은 이름 ${plan.session}이 살아 있지만 이 레포(${plan.root})의 슈퍼감독으로 확인되지 않는다 — `
        + `${REASON_TEXT[plan.reason]}${detail}. 새 감독을 어디에 붙일지 몰라 띄우지 않고 멈춘다. 상위를 정해 직접 ${BY_HAND}로 띄우세요.`);
    }
    case NAME_FAILURES.used:
      return stop(`${plan.role} 이름을 ${CONDUCTOR_NAME_LIMIT}개까지 모두 썼다. 이름을 정해 직접 ${BY_HAND}로 띄우세요.`);
    case NAME_FAILURES.unusable:
      return stop(`이 폴더 이름으로 만든 역할 이름(${plan.role})을 쓸 수 없다. 이름을 정해 직접 ${BY_HAND}로 띄우세요.`);
    default:
      throw new Error(`모르는 판정: ${plan.action}`);
  }
}
