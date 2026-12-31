// kadan autopilot on/off/status — Autopilot 명령. 단계표: docs/autopilot-levels.md. 설계: docs/daily/research/2026-10-23_나이트-모드.md
// 새 권한이 아니다: kyle의 현재 말을 기록하고 슈퍼감독에게 나눠 줄 뿐, 승인·머지·결정 답은 대신하지 않는다.
import {appendLedger, readLastAutopilotEvent, readLedger} from '../ledger.mjs';
import {isUserActor, isSupervisorActor} from '../actors.mjs';
import {superProfiles} from '../super-role.mjs';
import {WorkStore} from '../work-store.mjs';
import {
  autopilotState, autopilotTargets, currentTargets, resolveEnd, buildAutopilotMessage, sendAutopilotMail, finishAutopilot, readDecisionEvents, clock, endOf, NO_END_TEXT, AUTO_CHECKLIST, parseDecideAfter, storedDecideAfterMs, decideAfterText,
} from '../autopilot.mjs';
import {buildAutopilotNote, noteLine} from '../autopilot-note.mjs';
import {summarizeAutopilot} from '../autopilot-summary.mjs';
import {readMailBody} from '../ledger.mjs';
import {picksCommand} from '../autopilot-picks.mjs';
import {readDefaultWingman, setDefaultWingman, clearDefaultWingman, wingmanPath, NO_WINGMAN} from '../autopilot-wingman.mjs';
import {setRepoPolicy, evaluateGithub, listRepos, policyPath, normalizeGithub} from '../autopilot-repo-policy.mjs';
import {lateRoles, receivedRoles, lateMessage, finishDelivery} from '../autopilot-late.mjs';
import {LEVELS, LEVEL_CRUISE, LEVEL_AUTOPILOT, LEVEL_FULL, LEVEL_LABEL, atLeast} from '../autopilot-terms.mjs';

export const MAX_TEXT = 4000;
// 저장소 정책의 "Autopilot 중 자동 머지" 명령줄 플래그 이름(2026-11-17 별칭). 새 이름을 먼저 보이고 옛 이름도 같은 뜻으로 받는다.
// 최종 이름은 사용자가 머지 때 정한다. 저장 칸(nightMerge)·온톨로지 칸(night_merge)·보류 이유(night-merge-forbidden)는 그대로다.
const AUTO_MERGE_FLAG = 'auto-merge';
const AUTO_MERGE_FLAG_LEGACY = 'night-merge';
const CHECKS_FLAG = 'required-checks';
const GATE_FLAG = 'merge-gate';
const REPO_FLAGS = new Set(['help', 'deploy-branch', AUTO_MERGE_FLAG, AUTO_MERGE_FLAG_LEGACY, CHECKS_FLAG, GATE_FLAG, 'clear', 'quote']);
const ON_FLAGS = new Set(['help', 'until', 'for', 'quote', 'level', 'allow', 'wingman', 'decide-after', 'discord-message']);
const USAGE = 'kadan autopilot on "<문구>" [--until HH:MM | --for 8h (둘 다 없으면 끝 시각 없음: off로 끌 때까지)] [--quote "<kyle 원문>"] [--level cruise [--allow <소유자/이름>]… | --level autopilot [--allow <소유자/이름>]… [--wingman <슈퍼감독>|없음] | --level full [--allow …] [--wingman …] [--decide-after 2h(기본 2h, 30m~24h)]] [--discord-message <글 id>] | off [--reason 이유] | status | deliver [<슈퍼감독>] (켜진 뒤 못 받은 슈퍼감독에게 켜짐 우편 한 번) | repo [<소유자/이름> --deploy-branch <브랜치|없음> --' + AUTO_MERGE_FLAG + ' 허용|금지 (옛 이름 --' + AUTO_MERGE_FLAG_LEGACY + '도 받음) --' + CHECKS_FLAG + ' <검사 이름>… --' + GATE_FLAG + ' strict|relaxed | --clear deployBranch|nightMerge|requiredChecks|mergeGate] [--quote "<kyle 원문>" (역할 세션이 쓸 때)] | repo list | repo show <소유자/이름> | wingman [<슈퍼감독> | --clear] | picks --todo <절대경로>… [--json] | summary [--json] | note <decision|hold|gate|merge|start> "<한 줄>" [--work 키] [--pr 저장소#번호] [--sha …] [--reason …] [--hold-kind decision|gate|deploy-repo] [--verdict pass|reject]';

function describeOn(state, now, missing, lateDelivered = []) {
  const on = state.start, end = endOf(on), ended = end.kind === 'at', untilMs = ended ? end.ms : null;
  return {
    on: true, text: on.text, by: on.by, viaChat: on.viaChat === true, ...(on.quote ? {quote: on.quote} : {}),
    startedAt: on.t, until: ended ? on.until : null, untilLocal: ended ? clock(untilMs) : NO_END_TEXT,
    remainingMinutes: ended ? Math.max(0, Math.round((untilMs - now) / 60_000)) : null,
    level: on.level ?? LEVEL_CRUISE, allow: on.allow ?? [],
    ...(atLeast(on.level, LEVEL_FULL) ? {decideAfterMs: storedDecideAfterMs(on), decideAfter: storedDecideAfterMs(on) == null ? '값 없음/깨짐 — 추천대로 넘어가지 않음' : decideAfterText(storedDecideAfterMs(on))} : {}),
    wingman: on.wingman ?? null, wingmanSource: on.wingmanSource ?? 'none', ...(on.wingmanNote ? {wingmanNote: on.wingmanNote} : {}),
    to: on.to ?? [], delivered: on.delivered ?? [], ...(lateDelivered?.length ? {lateDelivered} : {}), missing,
  };
}

// 열린 업무를 가진 슈퍼감독 중 문구를 받지 못한 이름({missing, unclear}). 관계표나 업무를 못 읽으면 모른다(null).
// 인계를 끝낸 이름은 지금 담당으로 본다. unclear는 지금 담당을 하나로 정하지 못한 이름과 이유다(보내지 않는다).
// 넘기기 전에 받은 기록이 있어도 unclear면 missing에 남긴다: 지금 담당이 받았는지 모른다.
function missingSupers(home, entries, on, deps = {}) {
  try {
    const {to, unclear} = autopilotTargets({works: deps.readWorks ? deps.readWorks() : new WorkStore(home).list(), entries, by: on.by});
    const received = receivedRoles(entries, on);
    return {missing: to.filter(role => unclear.has(role) || !received.has(role)), unclear};
  } catch { return null; }
}

// 지금 담당을 하나로 정하지 못해 보내지 않은 결과. 확실히 안 간 것(not-sent)이라 deliver로 다시 시도할 수 있다.
const unclearResult = (role, error) => ({role, ok: false, delivery: 'not-sent', error});

// 가장 최근 켜짐의 원문. 원장의 마지막 `on` 사건과 그 뒤 끝 사건에서 읽는다(새 저장소 없음). 켠 적이 없으면 null.
function lastRun(entries, state) {
  let end = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.kind !== 'autopilot') continue;
    if (e.phase !== 'on') { end ??= e; continue; }
    const endedAt = end ? end.endedAt : (state.pending ? new Date(state.pending.endedAt).toISOString() : undefined);
    return {phase: end?.phase ?? state.pending?.phase ?? 'on', t: (end ?? e).t, startedAt: e.t, ...(endedAt ? {endedAt} : {}),
      by: e.by, viaChat: e.viaChat === true, text: e.text, ...(e.quote ? {quote: e.quote} : {})};
  }
  return null;
}

// `status --text`의 글: 문구·kyle 원문을 줄바꿈 그대로 보인다. 켜 있으면 지금 문구와 끝 시각, 켠 적이 없으면 한 줄 안내.
export function autopilotOriginalText(result) {
  const run = result?.on ? result : result?.last;
  if (!run?.text) return '켠 적이 없습니다. 원문이 없습니다.';
  return [`--- ${result?.on ? '지금 켜진' : '마지막'} 위임 원문 (${run.by}${run.viaChat ? ', kyle 채팅을 옮겨 적음' : ''}) ---`, run.text,
    ...(run.quote ? ['--- kyle 채팅 원문 ---', run.quote] : []),
    ...(result?.on ? [`--- Wingman: ${result.wingman ?? 'Wingman 없음'}${result.wingmanNote ? ` (${result.wingmanNote})` : ''} ---`] : []),
    `--- ${result?.on ? `끝: ${result.until ? result.untilLocal : '직접 끌 때까지'}` : `${run.startedAt} ~ ${run.endedAt ?? '끝 시각 미기록'}`} ---`].join('\n');
}

// 등록 검사 이름 목록. 이름에 쉼표가 들어갈 수 있어(`test (a, b)`) 가운뎃점으로 잇는다.
const checksText = names => (names?.length ? names.join(' · ') : '(미설정)');
const gateText = value => value ?? '(미설정=relaxed)';

// 저장소 정책 한 줄 묶음을 사람이 읽는 줄로. 온톨로지 문서는 ontology/ 기준 상대 경로만 보인다(절대 경로 없음).
function repoLines(info) {
  const {settings: s, card, effective: e, verdict: v} = info;
  const name = info.github ?? info.repo ?? '(이름 모름)';
  const word = v.action === 'merge' ? 'Autopilot 중 자동 머지' : 'Autopilot 중 자동 머지 안 함';
  const where = info.repo && info.github && info.repo !== info.github ? ` [업무 ${info.repo}]` : '';
  const from = x => (x.from === 'kadan' ? '카단 설정' : x.from === 'ontology' ? '온톨로지 문서' : '값 없음');
  return [
    `${name}${where}: 카단 설정 deployBranch ${s.deployBranch ?? '(미설정)'}, nightMerge ${s.nightMerge ?? '(미설정)'}, requiredChecks ${checksText(s.requiredChecks)}, mergeGate ${gateText(s.mergeGate)}${s.at ? ` (${s.at}, ${s.by})` : ''}`,
    `${name}: 온톨로지 문서 ${card ? `${card.path}${card.deploy ? ` (deploy: ${card.deploy})` : ''}` : '없음'}`,
    `${name}: 적용값 deployBranch ${e.deployBranch.value ?? '(비어 있음)'} [${from(e.deployBranch)}], Autopilot 중 자동 머지(nightMerge) ${e.nightMerge.value ?? '(비어 있음=허용)'} [${from(e.nightMerge)}]`,
    `${name}: 최종 판정 ${word} (${v.reason}${v.detail ? `, ${v.detail}` : ''}${v.exceptBranch ? `, ${v.exceptBranch}으로 가는 PR만 보류` : ''})`,
  ];
}

// `autopilot wingman`: 기본 Wingman 보기·저장·지우기. 쓰기는 Autopilot 중 역할 세션에서 autopilot-guard가 거절한다. 원장은 읽지 않는다.
function wingmanCommand(args, flags, {home, by, deps}) {
  const [name, extra] = args, usage = 'kadan autopilot wingman [<슈퍼감독> | --clear]';
  if (extra !== undefined) throw new Error(`Wingman 이름은 하나만 줄 수 있습니다. ${usage}`);
  const now = (deps.now ?? Date.now)();
  // 쓰기(저장·지우기)는 사람만 한다: 행위자가 역할이면 Autopilot이 꺼져 있어도 거절한다. 보기는 누구나.
  if ((name !== undefined || flags.clear !== undefined) && !isUserActor(by)) throw new Error(`기본 Wingman 저장·지우기는 사람만 할 수 있습니다(행위자: ${by})`);
  if (flags.clear !== undefined) {
    if (flags.clear !== true || name !== undefined) throw new Error(`--clear는 이름 없이 혼자 씁니다. ${usage}`);
    const r = clearDefaultWingman(home, {by, now});
    return `기본 Wingman 지움 (이전 ${r.before ?? '없음'})`;
  }
  if (name === undefined) {
    const cur = readDefaultWingman(home);
    return [`기본 Wingman: ${cur.wingman ?? '없음'}${cur.at ? ` (${cur.at}, ${cur.by})` : ''}`, ...(cur.corrupt ? [`경고: ${cur.corrupt}`] : []), `저장 파일: ${wingmanPath(home)}`].join('\n');
  }
  const r = setDefaultWingman(home, {wingman: name, by, now,
    ...(deps.readEntries ? {profiles: () => superProfiles(deps.readEntries())} : {})});
  return `기본 Wingman 저장: ${r.wingman} (이전 ${r.before ?? '없음'}). 켤 때 --level autopilot 이상이면 이 슈퍼감독이 Wingman이 됩니다`;
}

// 이미 읽은 원장 entries에서 슈퍼 프로필 표를 만드는 지연 함수(이름 규칙에 걸리지 않는 이름만 부른다).
const superTable = entries => () => superProfiles(entries);

const flagText = v => (typeof v === 'string' ? v : undefined);

// `autopilot repo`: 읽기(인자 없음·list·show)와 쓰기(<소유자/이름> --deploy-branch/--auto-merge(옛 --night-merge)/--required-checks/--merge-gate/--clear). 원장은 읽지 않고 업무 목록만 읽는다.
function repoCommand(args, flags, {home, by, deps}) {
  const [name, value] = args;
  const works = () => (deps.readWorks ?? (() => new WorkStore(home).list()))();
  const usage = `kadan autopilot repo <소유자/이름> [--deploy-branch <브랜치|없음>] [--${AUTO_MERGE_FLAG} 허용|금지 (옛 이름 --${AUTO_MERGE_FLAG_LEGACY}도 받음)] [--${CHECKS_FLAG} <검사 이름>]…(이름마다 반복, 준 목록으로 바꿈) [--${GATE_FLAG} strict|relaxed] [--clear deployBranch|nightMerge|requiredChecks|mergeGate] [--quote "<kyle 원문>" (역할 세션이 쓸 때 필수)] | list | show <소유자/이름>`;
  if (name === undefined) return `정책 파일: ${policyPath(home)}\n사용법: ${usage}`;
  const listOpts = deps.origin ? {origin: deps.origin} : {};
  if (name === 'list') {
    const {corrupt, repos, legacy, unreadable} = listRepos(home, works(), listOpts);
    return [...(corrupt ? [`경고: ${corrupt} — 읽기는 Autopilot 중 자동 머지 안 함으로 봅니다`] : []),
      ...unreadable.map(u => `읽지 못함: ${u.path ?? '온톨로지 폴더'} — ${u.reason}`),
      ...(repos.length ? repos.flatMap(repoLines) : ['저장된 값도 온톨로지 문서도 업무 저장소도 없습니다']),
      ...legacy.map(l => `옛 형식 저장값(판정에 쓰지 않음): ${l.name} = ${l.value} — kadan autopilot repo ${l.name.includes('/') ? l.name : '<소유자/이름>'} --deploy-branch … 로 다시 설정하세요`)].join('\n');
  }
  if (name === 'show') {
    if (!value) throw new Error('저장소 이름이 필요합니다: kadan autopilot repo show <소유자/이름>');
    if (!normalizeGithub(value)) throw new Error(`저장소 키는 GitHub 소유자/이름이어야 합니다: ${value}`);
    return repoLines(evaluateGithub(home, value)).join('\n');
  }
  // 새 이름과 옛 이름을 함께 주면 어느 쪽이 이긴다는 조용한 규칙 없이 거절한다(종료 코드 2).
  const reject = message => { const error = new Error(`${message} ${usage}`); error.exitCode = 2; throw error; };
  if (flags[AUTO_MERGE_FLAG] !== undefined && flags[AUTO_MERGE_FLAG_LEGACY] !== undefined) {
    reject(`--${AUTO_MERGE_FLAG}와 옛 이름 --${AUTO_MERGE_FLAG_LEGACY}는 같은 뜻이라 함께 줄 수 없습니다. 하나만 쓰세요.`);
  }
  // 모르는 옵션(오타)은 무시하지 않고 쓰기 전에 거절한다. 공통 해석기는 `--이름=값`을 `이름=값`이라는 키로 만들므로 등호 문법도 모두 여기서 걸린다.
  const unknown = Object.keys(flags).find(key => !REPO_FLAGS.has(key));
  if (unknown?.includes('=')) {
    const flag = unknown.split('=')[0];
    reject(`--${flag}=값 형태는 받지 않습니다. 띄어 쓰세요(--${flag} <값>).`);
  }
  if (unknown !== undefined) reject(`autopilot repo가 모르는 옵션: --${unknown}.`);
  if (value !== undefined) throw new Error(`예전 merge|hold 쓰기는 없어졌습니다. ${usage}`);
  const autoMergeKey = flags[AUTO_MERGE_FLAG] !== undefined ? AUTO_MERGE_FLAG : AUTO_MERGE_FLAG_LEGACY;
  const [deployBranch, nightMerge, mergeGate, clear] = ['deploy-branch', autoMergeKey, GATE_FLAG, 'clear'].map(key => flagText(flags[key]));
  for (const key of ['deploy-branch', autoMergeKey, GATE_FLAG, 'clear']) if (flags[key] !== undefined && typeof flags[key] !== 'string') throw new Error(`--${key}에는 값이 하나 필요합니다. ${usage}`);
  // 검사 이름은 반복해서 준다. 쉼표로 나누지 않는다: GitHub Actions 매트릭스 이름(`test (a, b)`)에 쉼표가 들어간다.
  let requiredChecks;
  if (flags[CHECKS_FLAG] !== undefined) {
    const names = [flags[CHECKS_FLAG]].flat();
    if (names.some(v => typeof v !== 'string')) throw new Error(`--${CHECKS_FLAG}에는 검사 이름이 하나씩 필요합니다. ${usage}`);
    requiredChecks = [...new Set(names)];
  }
  // 역할 세션(사람 아님)이 --quote로 kyle 원문을 가져오면 사건에 원문을 남긴다. 사람 쓰기는 그대로다.
  const quote = !isUserActor(by) && typeof flags.quote === 'string' ? flags.quote.trim() : '';
  if (quote.length > MAX_TEXT) throw new Error(`kyle 원문이 ${MAX_TEXT}자를 넘습니다(${quote.length}자): 줄여서 다시 쓰세요`);
  // 등록 검사는 브랜치 보호를 대신하는 승인이고 지우면 완화 저장소가 검사 없이 통과할 수 있어,
  // 역할 세션은 Autopilot이 꺼져 있어도 등록과 지우기 모두 kyle 원문이 있어야 한다(켜짐일 때의 거절은 autopilot-guard).
  if ((requiredChecks || clear === 'requiredChecks') && !isUserActor(by) && !quote) {
    reject(`역할 세션이 등록 검사(--${CHECKS_FLAG}, --clear requiredChecks)를 바꾸려면 kyle이 말한 그대로 --quote "<kyle 원문>"이 필요합니다.`);
  }
  // 관문 기준도 같다: strict를 풀면 검사 없는 PR이 통과할 수 있어, 바꾸기와 지우기 모두 kyle 원문이 있어야 한다.
  if ((mergeGate !== undefined || clear === 'mergeGate') && !isUserActor(by) && !quote) {
    reject(`역할 세션이 관문 기준(--${GATE_FLAG}, --clear mergeGate)을 바꾸려면 kyle이 말한 그대로 --quote "<kyle 원문>"이 필요합니다.`);
  }
  const saved = setRepoPolicy(home, {repo: name, deployBranch, nightMerge, requiredChecks, mergeGate, clear, by, ...(quote ? {quote} : {}), record: deps.record ?? (entry => appendLedger(entry, home))});
  return [`저장: ${saved.repo} deployBranch ${saved.deployBranch ?? '(미설정)'}, nightMerge ${saved.nightMerge ?? '(미설정)'}, requiredChecks ${checksText(saved.requiredChecks)}, mergeGate ${gateText(saved.mergeGate)}`
    + ` (이전 deployBranch ${saved.before.deployBranch ?? '(미설정)'}, nightMerge ${saved.before.nightMerge ?? '(미설정)'}, requiredChecks ${checksText(saved.before.requiredChecks)}, mergeGate ${gateText(saved.before.mergeGate)})`,
    ...repoLines(evaluateGithub(home, saved.repo))].join('\n');
}

// `autopilot summary`: 가장 최근 켜짐 구간의 요약을 원장에서 다시 계산한다(읽기 전용: 저장·새 사건 없음, 원장 한 번 읽기).
// 끝난 구간 = 마지막 `on`과 그 뒤 첫 끝 사건(끝 사건의 옛 `summary` 칸은 읽지 않고 다시 계산하므로 옛·새 끝 사건이 같은 경로다).
// 켜져 있으면 지금까지, 명시한 끝 시각이 지났지만 아직 끝 사건이 없으면 그 시각까지로 본다. 켠 적이 없으면 그 사실을 말하고 정상 종료한다.
function summaryCommand(flags, {home, deps}) {
  const now = (deps.now ?? Date.now)();
  const entries = (deps.readEntries ?? (() => readLedger(home)))();
  const state = autopilotState(entries, now);
  let startIndex = -1;
  for (let i = entries.length - 1; i >= 0; i--) if (entries[i]?.kind === 'autopilot' && entries[i].phase === 'on') { startIndex = i; break; }
  const none = {state: 'none', text: '요약할 켜짐 구간이 없습니다(켠 적이 없음)'};
  if (startIndex < 0) return flags.json === true ? none : none.text;
  const start = entries[startIndex];
  const endEvent = entries.slice(startIndex + 1).find(e => e?.kind === 'autopilot' && e.phase !== 'on') ?? null;
  let phase, endedAt, kind;
  if (endEvent) { kind = 'ended'; phase = endEvent.phase; endedAt = Date.parse(endEvent.endedAt ?? endEvent.t); }
  else if (state.pending) { kind = 'ended'; phase = state.pending.phase; endedAt = state.pending.endedAt; }
  else { kind = 'running'; phase = 'running'; endedAt = now; }
  if (!Number.isFinite(endedAt)) endedAt = Date.parse(endEvent?.t) || now;
  const decisionEvents = (deps.readDecisions ?? (() => readDecisionEvents(home)))();
  const summary = summarizeAutopilot({start, phase, endedAt, entries, decisionEvents, readBody: deps.readBody ?? (digest => readMailBody(digest, home))});
  const head = kind === 'running' ? '(켜져 있는 중: 지금까지의 요약)' : '(가장 최근에 끝난 구간의 요약, 원장에서 다시 계산)';
  if (flags.json !== true) return `${head}\n${summary.text}`;
  return {state: kind, phase, startedAt: start.t, endedAt: new Date(endedAt).toISOString(), counts: summary.counts, text: summary.text};
}

// `autopilot deliver [<슈퍼감독>]`: 켜진 Autopilot을 아직 못 받은 슈퍼감독(status의 missing)에게 켜짐 우편을 한 번 보내고 전달 사건을 남긴다.
// 새 감시 주기를 만들지 않는다: 켜진 뒤 업무를 받았거나 첫 안내가 못 간 슈퍼감독을 사람이나 슈퍼감독이 이 명령 한 번으로 채운다.
// 같은 켜짐에 이미 받은 역할(켤 때 우편·첫 안내·앞선 deliver)은 건너뛴다. 확실히 안 간 것(not-sent)만 기록하지 않아 다시 시도할 수 있다.
function deliverCommand(args, {home, by, now, entries, state, deps}) {
  const usage = 'kadan autopilot deliver [<슈퍼감독>]';
  if (args.length > 1) throw new Error(`슈퍼감독 이름은 하나만 줄 수 있습니다. ${usage}`);
  if (!isUserActor(by) && !isSupervisorActor(by, superTable(entries)))
    throw new Error('켜짐 안내 전달은 사람 또는 슈퍼감독만 합니다');
  if (!state.on) throw Object.assign(new Error('Autopilot이 켜져 있을 때만 전달할 수 있습니다'), {exitCode: 2});
  const on = state.start, found = missingSupers(home, entries, on, deps);
  if (found === null) throw new Error('관계표나 업무를 읽지 못해 받지 못한 슈퍼감독을 정할 수 없습니다: 보내지 않았습니다');
  const [only] = args;
  if (only !== undefined && !isSupervisorActor(only, superTable(entries)))
    throw new Error(`슈퍼감독 이름이 아닙니다: ${only}. ${usage}`);
  // 이름을 주면 업무가 없어도 그 슈퍼감독(인계를 끝냈으면 지금 담당)에게 보낸다(이미 받았으면 건너뜀). 안 주면 missing 전체.
  const named = only !== undefined ? currentTargets([[only, Infinity]], entries) : null;
  const targets = named ? [...named.to, ...named.unclear.keys()] : found.missing;
  const {unclear} = named ?? found;
  const send = deps.sendMail ?? sendAutopilotMail(home, by);
  const record = deps.record ?? (entry => appendLedger(entry, home));
  // 보내기 직전에 원장을 한 번 다시 읽어 이미 받았으면 건너뛰고, 아니면 보낸 뒤 실제 결과를 기록한다(예약·잠금 없음).
  // 순서대로 도는 두 번은 1건이다. 정확히 동시에 겹친 두 실행의 중복 1통은 받아들인다.
  const readNow = deps.readEntries ?? (() => readLedger(home));
  const results = [], skipped = [];
  for (const role of targets) {
    if (!unclear.has(role) && receivedRoles(readNow(), on).has(role)) { skipped.push(role); continue; }
    let result;
    if (unclear.has(role)) result = unclearResult(role, unclear.get(role));
    else try { result = {role, ...send(role, lateMessage(on, role))}; } catch (error) { result = {role, ok: false, delivery: error.delivery ?? 'unknown', error: String(error.message).slice(0, 200)}; }
    finishDelivery({on, role, via: 'deliver', by, result, now, record});
    results.push(result);
  }
  return {on: true, delivered: results, skipped};
}

// 켜져 있을 때만 받는다. 끝났지만 요약 전인 켜짐도 꺼짐으로 보고 거절한다(마무리는 on/off/감시기 몫). 역할 세션·사람 모두 쓸 수 있다.
// 켜졌는지는 마지막 autopilot 한 건이 정하므로 원장 전체를 읽지 않는다(원장이 10배여도 한 줄이다).
function noteCommand(words, flags, {home, by, now, deps}) {
  const entries = deps.readEntries ? deps.readEntries() : [readLastAutopilotEvent(home)];
  if (!autopilotState(entries, now).on) {
    throw Object.assign(new Error('Autopilot이 켜져 있을 때만 기록할 수 있습니다'), {exitCode: 2});
  }
  const event = buildAutopilotNote({words, flags, by, now});
  (deps.record ?? (entry => appendLedger(entry, home)))(event);
  return noteLine(event);
}

// deps(시험용 주입): now, sendMail(role, message), readWorks, readEntries, readDecisions, record, notify, readBody.
export function autopilotCommand(args, flags, {home, by, deps = {}}) {
  const [sub, ...rest] = args;
  if (flags.help || !sub) return USAGE;
  if (sub === 'repo') return repoCommand(rest, flags, {home, by, deps});
  if (sub === 'wingman') return wingmanCommand(rest, flags, {home, by, deps});
  if (sub === 'picks') return picksCommand(flags, {home, deps}, rest);
  if (sub === 'summary') return summaryCommand(flags, {home, deps});
  const now = (deps.now ?? Date.now)();
  if (sub === 'note') return noteCommand(rest, flags, {home, by, now, deps});
  const entries = (deps.readEntries ?? (() => readLedger(home)))();
  const state = autopilotState(entries, now);

  if (sub === 'status') {
    if (state.on) {
      const found = missingSupers(home, entries, state.start, deps);
      return describeOn(state, now, found?.missing ?? null, lateRoles(entries, state.start));
    }
    return {on: false, ...(state.pending ? {pendingEnd: state.pending.phase, note: '끝났지만 아직 요약 전입니다(감시기 다음 주기나 다음 autopilot 명령이 마무리합니다)'} : {}),
      last: lastRun(entries, state)};
  }
  if (sub === 'deliver') return deliverCommand(rest, {home, by, now, entries, state, deps});
  if (!['on', 'off'].includes(sub)) throw new Error(`알 수 없는 autopilot 명령. ${USAGE}`);

  const actor = isUserActor(by) ? 'human' : isSupervisorActor(by, superTable(entries)) ? 'super' : null;
  if (!actor) throw new Error('Autopilot은 사람 또는 슈퍼감독만 켜고 끕니다');

  // on이 받는 옵션. 그 밖(없앤 --only-running 포함)은 모르는 옵션으로 거절한다. 마무리·기록 전에 본다.
  const unknown = sub === 'on' ? Object.keys(flags).find(name => !ON_FLAGS.has(name)) : undefined;
  if (unknown) throw Object.assign(new Error(`autopilot on이 모르는 옵션: --${unknown}. ${USAGE}`), {exitCode: 2});

  // 끝났는데 기록이 없는 켜짐(명시한 끝 시각이 지남)은 먼저 마무리한다. 이 마무리가 요약을 한 번 보낸다.
  let settled = null;
  if (state.pending) settled = finishAutopilot({home, by, deps});

  if (sub === 'off') {
    if (settled) return {on: false, already: settled.phase, summary: settled.summary.text, ...(settled.warnings ? {warnings: settled.warnings} : {})};
    if (!state.on) throw new Error('이미 꺼져 있습니다');
    const event = finishAutopilot({home, by, phase: 'off', reason: typeof flags.reason === 'string' ? flags.reason : null, deps});
    if (!event) throw new Error('이미 꺼져 있습니다');
    return {on: false, phase: event.phase, summary: event.summary.text, ...(event.warnings ? {warnings: event.warnings} : {})};
  }

  if (state.on) throw new Error(`이미 켜져 있습니다 — 문구는 덮어쓰지 않습니다. 바꾸려면 autopilot off 뒤 다시 켜세요. ${JSON.stringify(describeOn(state, now, null))}`);
  const text = rest.join(' ').trim();
  if (!text) throw new Error(`위임 문구가 필요합니다. ${USAGE}`);
  const quote = typeof flags.quote === 'string' ? flags.quote.trim() : '';
  // 원장에 무한 길이를 쓰지 않는다. 긴 글은 요약 알림에서 접어 보이지만 원문 전체는 on 사건에 남으므로 상한을 둔다.
  for (const [name, value] of [['문구', text], ['kyle 원문', quote]])
    if (value.length > MAX_TEXT) throw new Error(`${name}이(가) ${MAX_TEXT}자를 넘습니다(${value.length}자): 줄여서 다시 켜세요`);
  const viaChat = actor === 'super';
  if (viaChat && !quote) throw new Error('슈퍼감독이 켤 때는 kyle의 채팅 원문이 필요합니다: kyle이 말한 그대로 --quote "<원문>"으로 옮기세요');
  if (flags['discord-message'] !== undefined && (typeof flags['discord-message'] !== 'string' || !flags['discord-message'])) throw new Error('--discord-message는 디코 글 id 하나여야 합니다');

  // 단계: 없으면 cruise(켜진 모든 단계의 고정 줄만, 원장에도 cruise로 적는다). 단계는 순서라 위 단계는 아래 단계를 모두 포함한다(atLeast).
  const level = flags.level ?? LEVEL_CRUISE;
  if (!LEVELS.includes(level)) throw new Error(`--level은 ${LEVELS.join('|')}만 쓸 수 있습니다. ${USAGE}`);
  const auto = atLeast(level, LEVEL_AUTOPILOT), full = atLeast(level, LEVEL_FULL);
  // --decide-after: 완전자율에서만. 기본 2시간을 켤 때 정해 on 사건에 저장한다(하한 30분·상한 24시간, 벗어나면 종료 코드 2).
  let decideAfterMs;
  if (flags['decide-after'] !== undefined && !full) throw Object.assign(new Error(`--decide-after는 --level ${LEVEL_FULL}과 함께만 쓸 수 있습니다`), {exitCode: 2});
  if (full) {
    try { decideAfterMs = parseDecideAfter(flags['decide-after']); } catch (error) { throw Object.assign(error, {exitCode: 2}); }
  }

  // --allow: 이번 켜짐 동안만 정책 보류(금지·배포 브랜치·자동 배포인데 배포 브랜치 미설정) 세 가지를 푸는 kyle의 허용. 켜진 모든 단계(Cruise 포함)에서 받는다. 값마다 올바른 키, kyle 원문 필수.
  let allow;
  if (flags.allow !== undefined) {
    const keys = (Array.isArray(flags.allow) ? flags.allow : [flags.allow]).map(v => {
      const key = typeof v === 'string' ? normalizeGithub(v) : null;
      if (!key) throw new Error(`--allow에는 GitHub 소유자/이름 값이 필요합니다(받은 값: ${typeof v === 'string' ? v : '없음'}). ${USAGE}`);
      return key;
    });
    if (!quote) throw new Error('--allow를 쓰려면 kyle이 말한 그대로 --quote "<원문>"이 필요합니다: 누가 켜든 같습니다');
    allow = [...new Set(keys)];
  }

  // --wingman: Autopilot 단계의 Wingman 슈퍼감독. 이름은 --wingman <이름>, 안 쓰려면 --wingman 없음, 안 주면 저장된 기본 Wingman이다(자동 고르기 없음).
  const wingmanFlag = flags.wingman;
  if (wingmanFlag !== undefined) {
    if (typeof wingmanFlag !== 'string' || !wingmanFlag.trim()) throw new Error(`--wingman에는 슈퍼감독 이름 하나 또는 ${NO_WINGMAN}가 필요합니다. ${USAGE}`);
    if (wingmanFlag !== NO_WINGMAN && !auto) throw new Error('--wingman <이름>은 --level autopilot 이상과 함께만 쓸 수 있습니다');
  }
  const explicit = typeof wingmanFlag === 'string' && wingmanFlag !== NO_WINGMAN ? wingmanFlag : null;

  const until = resolveEnd({until: flags.until, for: flags.for}, now);
  const works = deps.readWorks ? deps.readWorks() : new WorkStore(home).list();
  const {to, unreachable, unclear} = autopilotTargets({works, entries, by});
  let wingman = explicit, wingmanSource = 'flag', wingmanNote;
  if (!wingman && wingmanFlag === undefined && auto) {
    const saved = readDefaultWingman(home);
    wingman = saved.wingman; wingmanSource = 'default';
    if (saved.corrupt) wingmanNote = `기본 Wingman 파일을 읽지 못함(${saved.corrupt}) — Wingman 없음`;
  }
  if (wingman) {
    const [heir = wingman] = currentTargets([[wingman, Infinity]], entries).to;
    const why = !isSupervisorActor(wingman, superTable(entries)) ? '슈퍼감독 이름이 아님'
      : heir !== wingman ? `인계를 끝낸 옛 이름, 지금 담당은 ${heir}` : !to.includes(wingman) ? '이번 문구를 받는 슈퍼감독이 아님(열린 업무 없음)' : null;
    if (why && explicit) throw new Error(`Wingman ${wingman}을(를) 쓸 수 없습니다(${why}): 켜지 않았습니다`);
    if (why) { wingmanNote = `기본 Wingman ${wingman} 못 씀(${why}) — Wingman 없음`; wingman = null; }
  }
  const send = deps.sendMail ?? sendAutopilotMail(home, by);
  const attempt = (role, isWingman) => {
    if (unclear.has(role)) return unclearResult(role, unclear.get(role));
    const message = buildAutopilotMessage({text, quote, viaChat, by, untilMs: until ? Date.parse(until) : null, level, allow, isWingman, decideAfterMs});
    // 던진 오류도 결과로 바꾼다. 전달 상태를 모르는 실패는 unknown(갔을 수 있음)이다.
    try { return {role, ...send(role, message)}; } catch (error) { return {role, ok: false, delivery: error.delivery ?? 'unknown', error: String(error.message).slice(0, 200)}; }
  };
  // Wingman에게 먼저 보낸다. 불변식: Wingman이 켜짐 우편을 받았을 수 있으면 원장은 켜짐이다(2026-11-10).
  // 확실히 안 간 경우(not-sent)만 지금처럼 멈춘다(명시면 아무에게도 알리지 않고 실패, 기본이면 Wingman 없이 켬).
  // 전달됨·기록 실패(sent)·불명확(unknown, 시간 초과·전달 상태 없는 실패 포함)은 켜고 Wingman을 유지하며 wingmanNote에 남긴다.
  const results = new Map();
  if (wingman) {
    const r = attempt(wingman, true);
    results.set(wingman, r);
    if (!r.ok) {
      const delivery = r.delivery ?? 'unknown';
      if (delivery === 'not-sent') {
        if (explicit) throw new Error(`Wingman ${wingman}에게 우편이 가지 않아 켜지 않았습니다(${r.error ?? '전달 실패'})`);
        wingmanNote = `기본 Wingman ${wingman} 못 씀(우편 전달 실패) — Wingman 없음`; wingman = null;
      } else {
        wingmanNote = `Wingman ${wingman} 우편 전달 불명확(${delivery === 'sent' ? '전달됨·기록 실패' : '갔는지 모름'}) — Wingman 유지`;
      }
    }
  }
  for (const role of to) if (!results.has(role)) results.set(role, attempt(role, false));
  const delivered = to.map(role => results.get(role));
  const wingmanFields = {wingman, wingmanSource: wingman ? wingmanSource : 'none', ...(wingmanNote ? {wingmanNote} : {})};
  const event = {
    kind: 'autopilot', phase: 'on', by, text, ...(quote ? {quote} : {}), viaChat,
    ...(flags['discord-message'] ? {discordMessageId: flags['discord-message']} : {}),
    level, ...(full ? {decideAfterMs} : {}), ...(allow ? {allow} : {}), ...wingmanFields,
    ...(until ? {until} : {}), to, delivered, ...(unreachable.length ? {unreachable} : {}), t: new Date(now).toISOString(),
  };
  (deps.record ?? (entry => appendLedger(entry, home)))(event);
  return {on: true, level, ...(full ? {decideAfterMs, decideAfter: decideAfterText(decideAfterMs)} : {}), checklist: AUTO_CHECKLIST, ...(allow ? {allow} : {}), ...wingmanFields, until: until ?? null, untilLocal: until ? clock(Date.parse(until)) : NO_END_TEXT, to, delivered, ...(unreachable.length ? {unreachable} : {}), ...(settled ? {previousEnded: settled.phase} : {})};
}
