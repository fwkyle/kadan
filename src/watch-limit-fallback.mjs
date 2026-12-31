// 한도 경보에 붙이는 교대 명령 한 줄 (kadan/work-limit-fallback PR B).
// Why: 작업자·검수자가 실제 한도로 멈췄을 때 감독이 대체 후보가 있는지, 칠 명령이 무엇인지 경보에서 바로 받게 한다.
// 감시기는 세션을 끄거나 띄우지 않는다(잠긴 규칙 3) — 안내 문장만 만든다. 이 모듈은 읽기 함수를 갖지 않는다:
// 감시가 순회마다 이미 읽은 원장 항목(entries)과 설정(settings)을 받아서만 계산한다(새 원장 읽기 없음).
// 경보 중복 판정 키(alert.id)에는 넣지 않는다 — 호출부가 경보 객체의 별도 칸으로만 붙인다.
// 감독·슈퍼감독의 한도 경보(`supervisor-limit:`)에는 시작 명령이 아니라 맥락을 이어받는 `kadan swap` 한 줄을 붙인다(아래 supervisorSwapLine).
import { launchIdentityOf } from "./ai-identity.mjs";
import {
  HARD_ROLE, PRESET_NAME, PROFILE_ROLES, findBlocked, lacksEffort, launchForFallback, modelFamily, runnerChoices,
} from "./runner-settings.mjs";
import { fillTemplate, runnerTemplate } from "./runner-table.mjs";
import { describeCommand, summarizeCommand } from "./command-summary.mjs";
import { findPrivate } from "./runner-export.mjs";
import { slotHome } from "./runner-slots.mjs";
import { shellQuote } from "./mail-instructions.mjs";
import { activeReviewerModels, ledgerIdentityOf, reviewerBoard } from "./reviewer-launch.mjs";
import { codexBasis, generationStart, ocxStillLimited } from "./ocx-refresh.mjs";
import { phraseOfLine } from "./watch-stop-phrases.mjs";
import { watchEntries } from "./watch-ledger-handle.mjs";
import { effectiveCardRole } from "./handover-state.mjs";
import { taskIdentity } from "./task-identity.mjs";

const SLOT_PROFILES = new Set(["worker", "reviewer"]);
const SUPERVISOR_PROFILES = new Set(["conductor", "super"]);
const MAX_REASON = 80;

// 명령에 그대로 붙여 넣는 글이라 따옴표·셸 기호·이메일 꼴을 지우고 짧게 줄인다.
const safeReason = (line) => String(line ?? "")
  .replace(/\S+@\S+/gu, "").replace(/["'`$\\\r\n]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, MAX_REASON);

// 고정 프리셋 이름. 명령에는 저장 규칙(PRESET_NAME)을 지키고 옵션으로 읽히지 않으며 개인 경로·토큰 꼴이 아닌 이름만 넣는다.
// 대괄호는 셸이 파일 이름 꼴로 풀 수 있어 인용한다. 넣을 수 없으면 null이다.
const presetArg = (name) => (PRESET_NAME.test(name) && !name.startsWith("-") && findPrivate(name).length === 0
  ? (/[[\]]/u.test(name) ? shellQuote(name) : name) : null);
// 안내 글에 보일 이름. 개인 경로·토큰 꼴이면 null(가린다), 저장 규칙 밖 이름은 따옴표·셸 기호를 지워 보인다.
const presetLabel = (name) => (findPrivate(name).length ? null : PRESET_NAME.test(name) ? name : safeReason(name) || null);

// 조립한 명령에서 읽은 모델(actual)이 후보 설정과 같고, 그 모델이 실행기의 모델 목록에 있는가. `kadan start --for`·`--as`와
// 같은 기준(runnerChoices)이고, 목록을 못 읽으면 그쪽처럼 쓰지 않는다. codex 목록(파일)은 여기서 읽지 않고 감시기가 읽어 넘긴
// 값(codexModels)만 본다.
const inModelList = (settings, value, actual, codexModels) => {
  if (actual !== value.model) return false;
  try { return runnerChoices(settings, value.runner, { readCodexModels: () => codexModels }).has(value.model); }
  catch { return false; }
};

const identityOf = (cmd) => { const got = launchIdentityOf(cmd); return got.ok && got.model ? got : null; };

// 이 역할이 지금 담당인(확정 인계 반영) 열린 업무(status open)의 고정 프리셋. 한도 안내와 `kadan restart --model-from-settings`가
// 같은 규칙을 쓴다(KDN-TODO-497, 작업자·검수자만). 받은 업무·카드만 보고 아무것도 읽지 않는다.
// 반환: null(맡은 업무 없음·모두 고정 없음 → 기본 프리셋) | {preset} | {conflict: [{work, preset}]}(서로 다름, 고정·고정 없음이 섞인 것 포함).
// 비용: 열린 업무의 실행 카드 수에 비례한다. 카드 번호표(taskIdentity)는 확정 인계가 있을 때만 만든다.
export function assignedPreset({ role, works, cards, entries }) {
  const byKey = new Map((cards ?? []).map((card) => [card.key, card]));
  const identity = entries.some((e) => e?.kind === "handover" && e.phase === "transferred") ? taskIdentity(cards ?? []) : null;
  const mine = (works ?? []).filter((work) => work.status === "open" && (work.executions ?? []).some((link) => {
    const card = byKey.get(link.key);
    return card && effectiveCardRole(card, entries, identity) === role;
  })).map((work) => ({ work: work.key, preset: work.preset ?? null }));
  const presets = new Set(mine.map((item) => item.preset));
  if (presets.size > 1) return { conflict: mine };
  const [preset = null] = presets;
  return preset ? { preset } : null;
}

// 반환: 경보 본문에 덧붙일 한 줄(문자열) 또는 null(붙이지 않음).
// alert: {kind, role, line}. ocx: 그 경보에서 받은 ocx 새로고침 결과(codex가 아니면 null).
// works·cards: 감시가 이 순회에 이미 읽은 업무·카드. 못 읽은 주기(cards null)에는 기본 프리셋 규칙 그대로다.
// codexModels: 감시가 이 순회에 읽은 codex 모델 목록(`catalog: codex-models-cache` 실행기용). 못 읽었으면 null이고 그 후보를 건너뛴다.
export function limitFallbackLine({ alert, entries, settings, ocx, codexModels = null, works = null, cards = null }) {
  if (alert?.kind !== "한도" || !settings) return null;
  // 일시적 429(자동 재개 대상)는 재개 경로가 먼저다 — 교대 안내는 실제 사용 한도 줄과, 재개를 포기한 경보
  // (watch-rate-limit.mjs가 만드는 `rate-limit:` 경보: 명시 한도·재개 3회 소진·재개 전달 실패)에만 붙인다.
  // 읽지 못한 Retry-After(`rate-limit-unread:`)는 한도인지 몰라 붙이지 않는다.
  if (phraseOfLine(alert.line)?.id !== "usage-limit" && !String(alert.id ?? "").startsWith("rate-limit:")) return null;
  // 아래 계산은 start·stop·인계만 읽고, 같은 목록 안의 자리(앞뒤 순서)로 세대를 거슬러 오른다.
  // 감시 수집 손잡이면 그 종류만 한 번 읽어 같은 목록을 끝까지 쓴다(한도 경보를 만들 때만 불린다).
  // 원장이 10배면 읽는 start·stop·인계 건수가 10배다.
  entries = watchEntries(entries, ["start", "stop", "handover"]);
  // 지금 세대를 띄운 start(재사용 기록 제외) — ocx 대상 판단(codexBasis)과 같은 기록이다. 명령이 없으면 대조할 수 없어 줄을 붙이지 않는다.
  const start = generationStart(entries, alert.role);
  const profile = start?.roleProfile;
  // 감독·슈퍼감독은 시작 명령 대신 맥락을 이어받는 swap 한 줄이다(감시기는 교대하지 않고 안내만 한다).
  if (SUPERVISOR_PROFILES.has(profile)) return supervisorSwapLine({ alert, entries, settings, ocx, codexModels, start, profile });
  // 비서 세션, 프로필 기록이 없는 옛 세션에는 붙이지 않는다.
  if (!SLOT_PROFILES.has(profile)) return null;
  // codex(openai 경유)는 사용량을 새로 받은 결과가 '아직 한도'일 때만 — 가짜 한도·확인 실패·대상 아님이면 붙이지 않는다.
  if (codexBasis(entries, alert.role).reason !== "not-codex" && !ocxStillLimited(ocx)) return null;
  const mine = identityOf(start.cmd);
  if (!mine) return null;
  const hard = profile === "worker" && start.difficulty === "hard";
  const slot = hard ? HARD_ROLE : PROFILE_ROLES[profile];
  const recorded = start.presetSource && start.settingsPreset ? start.settingsPreset : null;
  const assigned = recorded || start.compareMode || !works || !cards ? null : assignedPreset({ role: alert.role, works, cards, entries });
  if (assigned?.conflict) return null; // 업무마다 맞는 프리셋이 달라 한 명령으로 권할 수 없다.
  const pinnedPreset = recorded ?? assigned?.preset ?? null;
  const preset = pinnedPreset ?? settings.activePreset;
  const list = settings.presets?.[preset]?.fallback?.[slot] ?? [], count = list.length;
  const first = Number.isInteger(start.fallbackIndex) && start.fallbackIndex >= 1 ? start.fallbackIndex + 1 : 1;
  const reviewFor = profile === "reviewer" && start.reviewFor?.family ? start.reviewFor : null;
  const pick = (n) => {
    let candidate;
    try { candidate = launchForFallback(settings, hard ? HARD_ROLE : profile, n, preset); } catch { return null; }
    const got = identityOf(candidate.cmd);
    if (!got) return null;
    return { n, got, family: modelFamily(got.model, settings.families) };
  };
  const same = (got) => got.harness === mine.harness && got.model === mine.model;
  // 틀이 강도를 받는데 강도가 빈 후보는 kadan start --fallback N이 거절하므로 권하지 않는다.
  // 명령에 실린 모델이 설정과 다르거나 실행기 모델 목록에 없는 후보도 권하지 않는다(KDN-TODO-089).
  // pick(n)이 명령을 만든 후보에만 부른다: 틀이 잘못된(손편집) 후보는 pick이 먼저 거른다.
  const unusable = ({ n, got }) => lacksEffort(settings, slot, list[n - 1])
    || !inModelList(settings, list[n - 1], got.model, codexModels);
  let found = null;
  if (profile === "reviewer") {
    // 같은 판의 다른 활성 검수자가 쓰는 모델, 검수자 자리에서 막은 모델, 지금 세션과 같은 모델은 건너뛰고 다음 후보를 본다.
    // 검수 대상(reviewFor)이 기록돼 있으면 작업자와 같은 계열·계열을 모르는 후보도 건너뛴다. 1차 --fallback 교대 후임·--for 없이 뜬 검수자도 같다.
    // 새 읽기 없이 이미 받은 entries만 한 번 훑는다(다른 판 세션은 훑기 전에 거른다).
    const usedModels = activeReviewerModels({ entries, selfRole: alert.role, board: reviewerBoard(alert.role),
      workerRole: reviewFor?.role, identityOf: ledgerIdentityOf });
    for (let n = first; n <= count && !found; n++) {
      const item = pick(n);
      if (item && !same(item.got) && !usedModels.has(item.got.model) && !findBlocked(settings, "reviewer", item.got.model) && !unusable(item)
        && (!reviewFor || (item.family && item.family !== reviewFor.family))) found = item;
    }
  } else {
    // 명령을 못 읽는 후보, 지금 세션과 같은 실행기·모델, 이 자리에서 막은 모델, 강도가 빈 후보, 모델 목록에 없는 후보는 건너뛰고
    // 다음 후보를 본다.
    for (let n = first; n <= count && !found; n++) {
      const item = pick(n);
      if (item && !same(item.got) && !findBlocked(settings, slot, item.got.model) && !unusable(item)) found = item;
    }
  }
  if (!found) return null;
  const presetWord = pinnedPreset === null ? null : presetArg(pinnedPreset);
  const command = `cd <선임 작업 폴더> && kadan start <새 이름> --profile ${profile}${hard ? " --difficulty hard" : ""}`
    + `${presetWord ? ` --preset ${presetWord}` : ""}`
    + ` --fallback ${found.n} --reason "한도: ${safeReason(alert.line)}"`;
  const note = profile !== "reviewer" ? ""
    : reviewFor
      ? ` (검수 대상 ${reviewFor.role ?? "작업자"} ${reviewFor.model}(${reviewFor.family})와 다른 계열 ${found.family} 후보 · --for와는 함께 못 씀)`
      : " (검수 대상 작업자와 계열이 같아지지 않는지 확인 · --for와는 함께 못 씀)";
  // 순서의 원문은 감독 지침 상세(skills/kadan-conductor/references/role-templates/reference/conductor-details.md#한도-교대-절차) 한 곳이다 —
  // 후임을 먼저 띄우고 폴더·브랜치를 확인한 뒤 선임을 끈다(후임 시작이 실패하면 선임을 보존). 여기서는 그 순서를 가리키고 명령 줄만 구체적으로 둔다.
  const steps = "감독 지침 한도 교대 절차대로(교대 전 화면 재확인, 계정 전환 뒤면 원래 세션에 이어가기 1회 먼저 → 후임 시작 → 폴더·브랜치 확인 → 선임 stop)";
  if (pinnedPreset !== null && presetWord === null) {
    // 명령에 넣을 수 없는 프리셋 이름: --preset을 빼면 다른 목록의 번호가 되므로 명령을 권하지 않고 어느 프리셋인지만 알린다(KDN-TODO-094).
    const label = presetLabel(pinnedPreset);
    const why = label === null ? "고정 프리셋 이름이 개인 경로·토큰 꼴이라 이름과 시작 명령을 싣지 않는다"
      : `고정 프리셋 ${label} — 명령에 안전하게 넣을 수 없는 이름이라 시작 명령을 싣지 않는다`;
    return `대체 후보 ${found.n}번 있음 — ${why}. 대시보드 '실행 모델' 또는 runner-settings.json에서 그 프리셋을 확인하고 ${steps}${note}`;
  }
  return `대체 후보 ${found.n}번 있음 — ${steps}: ${command}${note}`;
}

// 감독·슈퍼감독 한도 경보의 교대 한 줄. 받는 쪽이 이 줄을 그대로 쳐서 맥락을 이어받는 후임으로 바꾼다.
// - 실제 사용 한도 결정식 경보(`supervisor-limit:`)에만 붙는다. 후보는 conductor는 프리셋의 fallback.conductor,
//   super는 기계 공통(machine 칸이 있으면) 또는 활성 프리셋의 fallback.super 목록이다(slotHome이 갈래를 정한다).
// - 프리셋: 일반감독은 시작 기록에 고정 프리셋이 있으면 그것, 없으면 인계(swap)로 이어받은 선임의 고정 프리셋, 없으면 활성 프리셋이다.
//   슈퍼감독은 시작 때 프리셋에 묶이지 않고 늘 활성 프리셋(machine 칸이 있으면 machine)이다.
// - 시작 번호: 폴백 번호로 띄운 세션(fallbackIndex)이면 그다음 번호. 아니면 지금 세션의 (실행기, 모델, 강도)와 정확히 같은 마지막 후보
//   다음 번호, 그런 후보가 없으면 같은 (실행기, 모델)의 마지막 후보 다음 번호(이미 swap --cmd로 후보로 바뀐 감독이 다시 걸려도 되돌아가지
//   않는다), 둘 다 없으면 1번부터다.
// - 지금 세션과 같은 실행기·모델, 이 자리에서 차단한 모델, 명령에 실린 모델이 설정과 다르거나 실행기 모델 목록에 없는 후보,
//   틀이 강도를 받는데 강도가 빈 후보, 명령을 못 읽는 후보(값이 빠진 손편집 항목 포함)는 건너뛰고 다음을 본다.
//   쓸 후보가 없으면 null(문구만).
// - 지금 세션의 시작 명령에서 실행기·모델을 못 읽으면 같은 후보인지 가릴 수 없어 줄을 붙이지 않는다(실패 닫힘).
// - --cmd는 설정의 spawn 틀을 채운 원본이다. stop 훅·인라인 화면 옵션은 `kadan swap`→`kadan start --cmd`가 직접 붙이므로 넣지 않는다
//   (훅 명령은 이 기계의 홈 경로를 품어 경보·디스코드에 새어 나간다). 단 허용 목록 요약(summarizeCommand)이 실행기·모델·강도 말고는
//   아무것도 못 찾고 개인 경로·토큰 꼴(findPrivate)도 없을 때만 원문을 싣는다. 환경변수 대입·추가 값이 있으면 원문 대신
//   후보 번호·요약과 로컬 조회 안내만 낸다(경보는 디스코드까지 간다).
const SAFE_WORD = /^[\p{L}\p{N}_.-]+$/u;
const word = (value) => SAFE_WORD.test(value) ? value : shellQuote(value);

// 인계(swap)로 이어받은 세션이 고정 프리셋을 잃지 않게, 선임의 고정 프리셋을 거슬러 찾는다. start 기록을 건드리지 않고 원장 항목만 본다.
// 현재 세대 start 뒤의 완료·전환 인계(to가 이 역할)만 보고, 인계 시점 이전의 선임 세대 start로 올라간다(같은 이름 새 세대는 옛 인계를 잇지 않는다).
// `kadan restart`로 다시 뜬 세대(restartOf), 잠들었다 다시 연 세대(reopenOf), 복원된 세대(restoredFrom·recoverySource,
// tmux 서버가 통째로 사라져 자동 복원되면 serverRestoreOf)는 같은 세션의 연속이라 그 앞 세대로 올라가 이어 찾는다(KDN-TODO-1174).
// 설정값으로 바꾼 세대(modelFromSettings)는 활성 프리셋 값으로 옮긴 것이라 잇지 않는다. 배열을 복사하지 않고 상한(upto)만 줄여 거꾸로 훑는다.
const continuesSession = ({ restartOf, reopenOf, restoredFrom, recoverySource, serverRestoreOf }) =>
  Boolean(restartOf || reopenOf || restoredFrom || recoverySource || serverRestoreOf);
function pinnedPresetOf(entries, role, start) {
  const seen = new Set([role]);
  let current = role, currentStart = start, upto = entries.length;
  while (currentStart) {
    if (currentStart.presetSource && currentStart.settingsPreset) return currentStart.settingsPreset;
    const after = entries.lastIndexOf(currentStart);
    let at = -1;
    for (let i = upto - 1; i > after && at < 0; i--) {
      const e = entries[i];
      if (e?.kind === "handover" && (e.phase === "complete" || e.phase === "transferred") && e.to === current) at = i;
    }
    if (at >= 0) {
      current = entries[at].from;
      if (typeof current !== "string" || seen.has(current)) return null;
      seen.add(current);
      upto = at;
    } else if (continuesSession(currentStart) && !currentStart.modelFromSettings) upto = after;
    else return null;
    currentStart = generationStart(entries, current, upto);
  }
  return null;
}

const validItem = (value) => value !== null && typeof value === "object"
  && typeof value.runner === "string" && value.runner !== "" && typeof value.model === "string" && value.model !== ""
  && (value.effort == null || typeof value.effort === "string");

function supervisorSwapLine({ alert, entries, settings, ocx, codexModels, start, profile }) {
  if (!String(alert.id ?? "").startsWith("supervisor-limit:")) return null;
  // ocx 결과가 실제로 왔을 때만 '아직 한도'를 따진다. 감독 한도는 감시기가 ocx를 새로 받지 않으므로 보통 null이고, null이면 막지 않는다.
  if (ocx != null && codexBasis(entries, alert.role).reason !== "not-codex" && !ocxStillLimited(ocx)) return null;
  const mine = summarizeCommand(start.cmd ?? "");
  if (!mine.ok) return null;
  const slot = PROFILE_ROLES[profile];
  const preset = profile === "conductor" ? pinnedPresetOf(entries, alert.role, start) ?? settings.activePreset : settings.activePreset;
  let list;
  try { list = slotHome(settings, slot, preset).fallback[slot]; } catch { return null; }
  if (!Array.isArray(list) || !list.length) return null;
  const raws = list.map((value) => {
    try { return validItem(value) ? fillTemplate(runnerTemplate(settings, value.runner, "spawn"), value) : null; }
    catch { return null; }
  });
  const sums = raws.map((raw) => (raw ? summarizeCommand(raw) : null));
  const known = (sum) => sum?.ok === true;
  const sameModel = (sum) => sum.harness === mine.harness && sum.model === mine.model;
  let first = 1;
  if (Number.isInteger(start.fallbackIndex) && start.fallbackIndex >= 1) first = start.fallbackIndex + 1;
  else {
    let at = sums.findLastIndex((sum) => known(sum) && sameModel(sum) && sum.effort === mine.effort);
    if (at < 0) at = sums.findLastIndex((sum) => known(sum) && sameModel(sum));
    if (at >= 0) first = at + 2;
  }
  for (let n = first; n <= list.length; n++) {
    const sum = sums[n - 1];
    if (!known(sum) || sameModel(sum) || findBlocked(settings, slot, sum.model)
      || lacksEffort(settings, slot, list[n - 1]) || !inModelList(settings, list[n - 1], sum.model, codexModels)) continue;
    const raw = raws[n - 1];
    const plain = sum.others.length === 0 && findPrivate(raw).length === 0;
    // 비활성 고정 프리셋(활성 프리셋과 다른 감독 고정값)은 `kadan runners show`(활성 프리셋만 보여 줌)로 못 찾으므로 그 프리셋을 가리킨다.
    const inactive = profile === "conductor" && preset !== settings.activePreset;
    const where = inactive ? `프리셋 ${presetLabel(preset) ?? "고정"} 설정(대시보드 '실행 모델' 또는 runner-settings.json)에서` : "kadan runners show로";
    const cmd = plain ? shellQuote(raw) : `'<${where} 확인한 ${slot} 대체 후보 ${n}번 명령>'`;
    // 요약에도 모델 이름이 그대로 실리므로, 요약에 개인 경로·토큰 꼴이 남으면 요약을 빼고 사유만 낸다.
    const summary = describeCommand(raw);
    const note = plain ? "" : ` (${findPrivate(summary).length === 0 ? `${summary} — ` : ""}명령 원문에 환경변수·추가 값·개인 경로 꼴이 있어 싣지 않는다)`;
    return `대체 후보 ${n}번 있음${note} — 감독 지침 한도 교대 절차대로(실제 멈춤·화면 재확인, 계정 전환 뒤면 원래 세션에 이어가기 1회 먼저 → 맥락 이어받는 교대): `
      + `kadan swap ${word(alert.role)} --to <새 이름> --at-boundary --hierarchy <관계표 절대경로> --context <인계 기준 문서 절대경로> `
      + `--cmd ${cmd}`;
  }
  return null;
}
