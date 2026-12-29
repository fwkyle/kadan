// 새 카드 양식·결정 목록·실행 도구 설정 화면(DS-1-impl: dashboard-api.mjs에서 옮김).
import { createForm } from "../dashboard-forms.mjs";
import { decisionContent } from "../decision-wall.mjs";
import { withoutAuditFields } from "../decisions.mjs";
import { decisionBodyContent } from "../decision-body.mjs";
import { page, withLedgerEntries } from "./shared.mjs";
import {
  readSettings,
  runnerChoices,
  launchFor,
  launchForHard,
  watchJudgeCommand,
  explainCommand,
  fallbackCommands,
  PROFILE_ROLES,
  WATCH_RUNNER,
  SENIOR_SAFE_RUNNERS,
  SENIOR_MAX,
  WATCH_MAX_ATTEMPTS,
  EXPLAIN_MAX_ATTEMPTS,
  SECRETARY_ROLE,
  SECRETARY_RUNNER,
  secretaryRunners,
} from "../runner-settings.mjs";
import { secretaryCommandLabel } from "../secretary-settings.mjs";
import { MACHINE_FALLBACK_ROLES, MACHINE_ROLES, hasMachine, slotView } from "../runner-slots.mjs";
import { TABLE_KEYS } from "../runner-table.mjs";
import { RUNNER_ROLE_LABELS } from "../runner-settings-wall.mjs";
import { seniorCommandLabel, seniorCommandLines } from "../senior.mjs";
import { describeWindowSetting } from "../window-setting.mjs";
import { idleRolesSummary } from "../idle-roles-setting.mjs";

export function createData(snapshot, url, stamp) {
  return { ...stamp, form: createForm(url.searchParams.get("kind")) };
}

// 기본은 열린 결정만, 지난 결정(답변·취소)은 ?past=1&page=N 으로 나눠 받는다(2026-10-14: 140건 441KB를 매번 보냈다).
// 정렬은 ?sort=newest(기본 오래된 순), 기준은 요청 시각(at)이다. 전에 화면이 하던 정렬과 같다.
export function decisionsData(snapshot, url, stamp) {
  if (snapshot.decisionError) throw new Error(snapshot.decisionError);
  const all = snapshot.decisions || [];
  // 읽지 못해 건너뛴 결정이 있으면 그 사실을 함께 싣는다(없으면 칸도 없다).
  const base = snapshot.decisionWarning ? { ...stamp, warning: snapshot.decisionWarning } : stamp;
  // 원격 답변의 감사 필드(이메일·sub·IP)는 기록에만 두고 화면 응답에는 싣지 않는다.
  const withContent = (d) => {
    return { ...withoutAuditFields(d), ...decisionContent(d) };
  };
  // ?id=<결정 ID>: 알림 링크가 연 결정 하나의 상태. 없으면 item이 null이다.
  if (url.searchParams.has("id")) {
    const found = all.find((d) => d.id === url.searchParams.get("id"));
    return { ...base, item: found ? {...withContent(found), ...decisionBodyContent(snapshot.home, found)} : null };
  }
  if (url.searchParams.get("past") === "1") {
    const sign = url.searchParams.get("sort") === "newest" ? -1 : 1, at = (d) => Date.parse(d.at);
    const past = all.filter((d) => d.status !== "open").sort((x, y) => (at(x) - at(y)) * sign);
    const selected = page(past, url);
    return { ...base, ...selected, items: selected.items.map(withContent) };
  }
  return {
    ...base,
    items: all.filter((d) => d.status === "open").map(withContent),
    answered: all.filter((d) => d.status === "answered").length,
    past: all.filter((d) => d.status !== "open").length,
  };
}

// 화면에 보이는 실행기 명령 표: spawn과 표 칸, conversation(JSON). catalog 실행기는 모델을 직접 등록하지 않는다.
const tableView = (spec) => ({
  spawn: spec.spawn,
  needsEffort: spec.spawn.includes("{effort}"),
  catalog: Boolean(spec.catalog),
  table: Object.fromEntries(TABLE_KEYS.map((key) => [key, spec[key] ?? ""])),
  conversation: spec.conversation ? JSON.stringify(spec.conversation, null, 2) : "",
  canListModels: !spec.catalog && typeof spec.listModels === "string" && Boolean(spec.listModels.trim()),
});

export function runnersData(snapshot, url, stamp) {
  const settings = readSettings(snapshot.home);
  // 창 선택은 이 프로세스의 환경변수가 아니라 기계 설정(KADAN_HOME/window-setting.json) 값을 보여 준다.
  const window = describeWindowSetting(snapshot.home);
  if (!settings)
    return {
      ...stamp,
      window,
      idleRoles: idleRolesSummary(snapshot.home),
      settings: null,
      catalog: {},
      roles: RUNNER_ROLE_LABELS,
      history: [],
    };
  const catalog = Object.fromEntries(
    Object.entries(settings.runners).map(([name, spec]) => {
      try {
        return [
          name,
          {
            ...tableView(spec),
            models: [...runnerChoices(settings, name)].map(
              ([model, efforts]) => ({ model, efforts }),
            ),
          },
        ];
      } catch (error) {
        return [
          name,
          {
            ...tableView(spec),
            models: [],
            error: error.message,
          },
        ];
      }
    }),
  );
  const commands = Object.fromEntries(
    Object.keys(PROFILE_ROLES).map((role) => {
      try {
        return [role, launchFor(settings, role, undefined, { home: snapshot.home })?.cmd || "미설정"];
      } catch (error) {
        return [role, "모름: " + error.message];
      }
    }),
  );
  // 어려운 일 작업자 자리는 값이 있을 때만 명령을 채운다(비어 있으면 작업자와 같다).
  if (settings.presets[settings.activePreset].roles["worker-hard"])
    try {
      commands["worker-hard"] = launchForHard(settings, undefined, { home: snapshot.home })?.cmd || "미설정";
    } catch (error) {
      commands["worker-hard"] = "모름: " + error.message;
    }
  // 다섯 자리(슈퍼감독·감시 AI·시니어·설명 AI·비서)는 machine 칸이 있으면 기계 공통에서, 없으면 지금처럼 활성 프리셋에서 읽는다.
  const view = slotView(settings);
  commands.watch =
    watchJudgeCommand(view.roles.watch) ||
    "미설정 — 감시 프로필의 KADAN_JUDGE_MODEL 사용";
  commands.senior =
    seniorCommandLabel(view.roles.senior) ||
    "미설정 — kadan senior가 거절한다";
  commands.explain =
    explainCommand(settings, view.roles.explain) ||
    "미설정 — 설명 AI는 아무것도 하지 않는다";
  // 비서 자리는 띄우는 명령이 아니라 비서를 같은 대화로 다시 열 때 모델·강도만 바꾸는 값이다.
  commands[SECRETARY_ROLE] =
    secretaryCommandLabel(view.roles[SECRETARY_ROLE]) ||
    "비어 있음 — 저장된 명령 그대로 다시 연다";
  return {
    ...stamp,
    window,
    // 쉬는 역할 정리 후보: 기준 시간(설정값)과 마지막 실행의 후보 수.
    idleRoles: idleRolesSummary(snapshot.home),
    settings,
    catalog,
    commands,
    // 줄마다 여는 '발령 명령 보기' 팝업 재료: 역할별 대체 후보 명령(순서대로, kadan runners show와 같은 값)과 시니어 한 명씩의 명령.
    fallbackCommands: fallbackCommands(settings, { home: snapshot.home }),
    seniorCommands: seniorCommandLines(view.roles.senior),
    // 기계 공통 다섯 자리 묶음. present는 설정 파일에 machine 칸이 있는가다. 없으면(이주 전) 값은 활성 프리셋에서 읽은 것이다.
    machine: {
      present: hasMachine(settings),
      roles: Object.fromEntries(MACHINE_ROLES.filter((role) => view.roles[role] != null).map((role) => [role, view.roles[role]])),
      fallback: Object.fromEntries(
        MACHINE_FALLBACK_ROLES.filter((role) => view.fallback[role] != null).map((role) => [role, view.fallback[role]]),
      ),
      commands: Object.fromEntries(MACHINE_ROLES.map((role) => [role, commands[role]])),
    },
    // 감시 AI는 codex만 고를 수 있고, 1순위 포함 최대 N개를 자동으로 차례로 시도한다.
    watch: { runner: WATCH_RUNNER, maxAttempts: WATCH_MAX_ATTEMPTS },
    // 시니어는 안전 허용 목록의 실행기(codex·agy)에서 최대 N명을 등록하고, 질문하면 전원에게 동시에 묻는다. 폴백은 없다.
    senior: { runners: SENIOR_SAFE_RUNNERS, max: SENIOR_MAX },
    // 설명 AI는 실행기 표에 exec 틀이 있는 실행기만 고를 수 있고, 1순위 포함 최대 N개를 차례로 시도한다.
    explain: {
      runners: Object.entries(settings.runners)
        .filter(([, spec]) => typeof spec.exec === "string" && spec.exec.trim())
        .map(([name]) => name),
      maxAttempts: EXPLAIN_MAX_ATTEMPTS,
    },
    // 비서 자리는 같은 대화로 다시 열 수 있는 실행기(실행기 표에 resume 틀·conversation 방식이 있는 실행기)만 고를 수 있다.
    // runners가 고를 수 있는 목록이다. runner는 옛 화면이 읽던 칸이라 그대로 둔다(늘 codex). 대체 후보는 없다.
    secretary: { runner: SECRETARY_RUNNER, runners: secretaryRunners(settings) },
    roles: RUNNER_ROLE_LABELS,
    history: (withLedgerEntries(snapshot).entries || [])
      .filter((e) => e.kind === "runner-settings")
      .slice(-10)
      .reverse(),
  };
}
