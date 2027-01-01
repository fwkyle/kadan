// Why: 서버 전체 손실에서만 직전 감독을 복원한다. 개별 역할 사망은 기존대로 사람이 판단한다.
// 10배 데이터: 정상 주기는 list-sessions 한 번과 고정 크기 상태. 손실 때만 원장·대화 파일을 훑는다.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {readReviveState} from './revive.mjs';
import {launchStart} from './role-conversation.mjs';
import {withoutLateStops} from './lifecycle-tail.mjs';
import {restoreCommand} from './server-restore-command.mjs';
import {readServerSessions, describeLostSessions} from './server-sessions.mjs';
import {readSettings as readRunnerSettings} from './runner-settings.mjs';
import {AS_MODEL_BLOCKED, assertAsRelaunchAllowed, isAsStart, settingsFallbackHint} from './start-as.mjs';

export const RESTORE_WINDOW_MS = 60 * 60 * 1000;
export const RESTORE_NOTICE = '서버 통째 종료 뒤 자동 복원됨. ' +
  '직전 명령(머지·push·파일 쓰기)이 끝났는지 실제 상태로 확인하라.';
const statePath = home => path.join(home, 'server-restore-state.json');

export function serverState(result) {
  if (result?.error || result?.signal || result?.status == null) return 'unknown';
  if (result.status === 0) return 'present';
  const error = String(result.stderr ?? '').trim();
  return /^no server running on [^\n]+$/.test(error)
    || /^error connecting to [^\n]+ \(No such file or directory\)$/.test(error) ? 'missing' : 'unknown';
}

// 생존 근거는 up --auto의 세션 관찰뿐이다. start는 실행 명령·프로필을 찾는 데만 쓴다.
// 후보의 start는 그 세대를 실제로 띄운 start(명령·폴더·프로필·시작 시각), lastStart는 마지막 start 기록이다(시작 직전 세대 대조용).
// 살아 있는 감독에 kadan start를 다시 치면 명령이 없고 작업 폴더가 다른 기록이 마지막에 붙는다. 띄운 기록이 없으면 둘이 같다.
// ignoreStops: 끈 기록이 있어도 후보에서 빼지 않는다(직전 생존 목록용). stop은 세대 경계라 entries에서 빼고 넘기지 않는다.
export function restoreCandidates(entries, parents, snapshot, {ignoreStops = false} = {}) {
  entries = withoutLateStops(entries);
  const events = new Map();
  for (const entry of entries) {
    if (!entry.session || !(entry.kind === 'stop' || (entry.kind === 'start' && entry.role))) continue;
    if (!events.has(entry.session)) events.set(entry.session, []);
    events.get(entry.session).push(entry);
  }
  const children = new Set(Object.values(parents));
  const found = [];
  for (const session of new Set(snapshot.sessions)) {
    if (['kadan-비서', 'kadan-대시보드', 'kadan-디코', 'kadan-watch'].includes(session)) continue;
    const own = events.get(session) ?? [], lastStart = own.findLast(e => e.kind === 'start');
    const start = launchStart(own) ?? lastStart, role = start?.role ?? session.slice('kadan-'.length);
    if (!ignoreStops && entries.some(e => e.kind === 'stop' && (e.session === session || e.role === role)
      && (!Number.isFinite(Date.parse(e.t)) || Date.parse(e.t) > Date.parse(snapshot.observedAt)))) continue;
    if (!start) {
      found.push({role, session, result: 'skipped', reason: '시작 기록 없음'});
      continue;
    }
    if (start.floor && start.floor !== 'tmux') continue;
    const profile = start.roleProfile ?? (children.has(start.role)
      ? (parents[start.role] === '@user' ? 'super' : 'conductor') : null);
    if (!['super', 'conductor'].includes(profile)) continue;
    // 옛 이름 정규화 충돌이나 다른 주소를 같은 역할로 되살리지 않는다.
    if (!/^[\p{L}\p{N}\p{Extended_Pictographic}_-]+$/u.test(start.role)
      || start.session !== `kadan-${start.role}`) continue;
    found.push({start, lastStart, profile, role, session, observedAt: snapshot.observedAt});
  }
  return found;
}

function readState(home) {
  try {
    const state = JSON.parse(fs.readFileSync(statePath(home), 'utf8'));
    if (!Number.isFinite(state.attemptedAt)) throw new Error('bad state');
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw Object.assign(new Error('서버 복원 상한 상태 손상'), {restoreReason: '서버 복원 상한 상태 손상'});
  }
}

function writeState(home, state) {
  const file = statePath(home), tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(home, {recursive: true, mode: 0o700});
  fs.writeFileSync(tmp, JSON.stringify(state) + '\n', {mode: 0o600});
  fs.renameSync(tmp, file);
}

// 최초 관찰이 missing인 주기에서만, 기반 프로세스를 실행한 뒤 호출한다.
// 직접 지정(--as)으로 뜬 감독의 모델이 지금 설정에서 막혔는가. 막혔으면 구조화한 이유와 대체 안내, 아니면 null(--as가 아니어도 null).
// 쓰는 곳은 둘이다: 복원 전 사전 검사(prepareServerRestore)와, 수동 안내에 저장 명령을 내기 직전의 재검사(finishServerRestore).
// 시작 단계의 거절을 "모델 막힘"으로 분류하는 데는 쓰지 않는다 — 그 분류는 자식 start가 낸 사유로만 한다(server-restore-runtime.mjs).
// 대체 안내: 설정값이 멀쩡하면 설정값으로 새로 띄우는 명령, 설정값도 막혔으면 설정을 바꾸라는 문구(막힌 모델의 저장 명령은 권하지 않는다).
export {AS_MODEL_BLOCKED};
function readOrNull(readSettings) { try { return readSettings(); } catch { return null; /* 못 읽으면 다시 검사할 수 없어 막힘으로 본다 */ } }
function asRestoreGuide(settings, start, profile) {
  const fresh = `cd ${shellQuote(start.cwd)} && kadan start '${start.role}' --profile ${profile} — 설정값으로 새로 띄운다(대화는 새로 시작된다)`;
  return {fresh, manual: settingsFallbackHint(settings, start, fresh)};
}
export function asRestoreBlock({start, profile, home, readSettings = () => readRunnerSettings(home)}) {
  if (!isAsStart(start)) return null;
  const settings = readOrNull(readSettings);
  const {fresh, manual} = asRestoreGuide(settings, start, profile);
  try { assertAsRelaunchAllowed(settings, start, manual === fresh ? '설정값으로 새로 띄우세요' : manual); }
  catch (error) { return {code: AS_MODEL_BLOCKED, reason: error.message, manual}; }
  return null;
}

export function prepareServerRestore({home, read, hierarchy, bootTime, projectsDir, loss = {},
  now = Date.now(), id = randomUUID(), readSettings = () => readRunnerSettings(home)}) {
  if (fs.existsSync(path.join(home, 'server-restore.off'))) return null;
  const observed = readServerSessions(home, now);
  Object.assign(loss, {observedAt: observed.snapshot?.observedAt ?? null,
    observedSessions: observed.snapshot?.sessions ?? [], supervisorSessions: null});
  const plan = {id, now, items: [], attempted: false, blocked: observed.reason, loss};
  if (!observed.snapshot || observed.reason === '세션 관찰 시각이 미래') {
    const saved = readState(home);
    if (saved?.snapshotKey === observed.key) return null;
    writeState(home, {attemptedAt: saved?.attemptedAt ?? 0, id, snapshotKey: observed.key});
    return plan;
  }
  // 서버를 끝내 못 만들면 같은 손실을 매분 다시 본다. 이미 처리한 관찰인지 먼저 보고 원장을 읽는다(KDN-TODO-231).
  // 상한 상태가 손상됐으면 여기서 던지지 않는다: 아래에서 직전 감독 목록을 만든 뒤 같은 오류로 끝낸다.
  let saved = null, stateError = null;
  try { saved = readState(home); } catch (error) { stateError = error; }
  if (saved?.snapshotKey === observed.key) return null;
  let entries;
  try {
    entries = read();
    if (!Array.isArray(entries) || entries.some(entry => entry.broken)) throw new Error('invalid');
  } catch {
    throw Object.assign(new Error('복원 원장 조회 실패'), {restoreReason: '복원 원장 조회 실패'});
  }
  const parents = hierarchy(entries) ?? {};
  // 수동 복원을 위한 직전 생존 목록은 그 뒤 stop·상한에 걸려도 보존한다. 명령·본문은 담지 않는다.
  loss.supervisorSessions = restoreCandidates(entries, parents, observed.snapshot, {ignoreStops: true})
    .filter(item => item.start).map(item => item.session);
  if (stateError) throw stateError;
  const candidates = restoreCandidates(entries, parents, observed.snapshot);
  if (!candidates.length && !observed.reason) return null;
  const reviveState = readReviveState(home);
  const last = Math.max(saved?.attemptedAt ?? 0, ...entries
    .filter(e => e.kind === 'revive' && e.reason === 'server-loss' && e.attempted === true)
    .map(e => Date.parse(e.t)).filter(Number.isFinite));
  const boot = bootTime();
  const blocked = reviveState.corrupt ? '되살리기 상태 손상'
    : !Number.isFinite(boot) || boot < 0 ? '시스템 부팅 시각 불명'
    : boot > Date.parse(observed.snapshot.observedAt) ? '세션 관찰 이후 재부팅됨'
    : observed.reason ? observed.reason
    : last > 0 && now - last < RESTORE_WINDOW_MS ? '60분 복원 상한' : null;
  const items = candidates.map(base => {
    if (base.result) return base;
    const {start} = base;
    const stopped = reviveState.targets[start.role]?.state === 'stopped';
    const reason = stopped ? '수동 정지' : blocked;
    // 직접 지정(--as)으로 뜬 감독은 복원 전에 그 모델을 지금 설정으로 다시 검사한다(등록·강도·차단). 띄운 뒤 막았거나 목록에서 뺀 모델은
    // 저장 명령으로 다시 띄우지 않는다: 그 역할만 건너뛰고 이유를 남긴다(다른 후보의 복원은 계속). --as가 아닌 감독은 설정을 읽지 않는다.
    const block = asRestoreBlock({start, profile: base.profile, readSettings});
    if (block) {
      return {...base, result: 'skipped', reasonCode: block.code, asManual: block.manual,
        reason: [reason, block.reason].filter(Boolean).join(' · ')};
    }
    // 건너뛰는 경우에도 확인 가능한 명령은 수동 안내에 쓴다. 실행 허용과는 별개다.
    try {
      return {...base, ...restoreCommand({start, projectsDir, now}),
        ...(reason ? {result: 'skipped', reason} : {})};
    }
    catch (error) {
      // 파일 오류의 원문에는 파일 내용·명령이 섞일 수 있어 시스템 오류는 코드만 남긴다.
      return {...base, result: 'skipped', reason: [reason, error.code ?? error.message].filter(Boolean).join(' · ')};
    }
  });
  const attempted = items.some(item => !item.result);
  // 먼저 예약한다. 시작 중 프로세스가 죽어도 다음 손실에서 상한을 잃지 않는다.
  writeState(home, {attemptedAt: attempted ? now : (saved?.attemptedAt ?? 0), id,
    snapshotKey: observed.key});
  // readSettings: 결과 처리부가 수동 안내를 만드는 그때의 설정을 읽는 길(직접 지정 항목에만 쓴다).
  return {id, now, items, attempted, blocked, loss, readSettings};
}

export function finishServerRestore(plan, {startRole, send, notify, record}, baseNotices) {
  if (!plan) return null;
  const count = plan.items.filter(item => !item.result).length;
  if (count) notify(`서버 통째 종료 감지 — 감독 ${count}명 복원 시작`, {ring: true});
  const results = [];
  for (const item of plan.items) {
    const result = {role: item.role, session: item.session,
      ...(item.transcript ? {transcript: {path: item.transcript.path, mtime: item.transcript.mtime}} : {})};
    let asManual = item.asManual, childBlocked = false;
    if (item.result) {
      Object.assign(result, {result: 'skipped', reason: item.reason, ...(item.reasonCode ? {reasonCode: item.reasonCode} : {})});
    } else {
      try {
        const started = startRole(item, plan.id);
        Object.assign(result, {result: 'started', hidden: Boolean(started?.hidden)});
        try { send(item.role, RESTORE_NOTICE); result.mail = 'accepted'; }
        catch { result.mail = 'failed'; }
      } catch (error) {
        // 시작 단계가 막힌 모델을 거절한 경우(자식이 낸 사유를 복원 실행부가 restoreBlock으로 올린다): 사전 검사에서 막힌 것과
        // 같은 결과 낱말·이유 코드로 남긴다. 그 밖의 시작 실패는 지금처럼 일반 실패다(여기서 설정으로 원인을 추정하지 않는다).
        const block = error?.restoreBlock;
        if (block?.code === AS_MODEL_BLOCKED) {
          Object.assign(result, {result: 'skipped', reasonCode: block.code, reason: block.reason});
          childBlocked = true;
        } else Object.assign(result, {result: 'failed', reason: '역할 시작 실패 — 자동 재시도 없음'});
      }
    }
    // 수동 안내의 저장 명령은 안내를 만드는 지금의 설정으로 다시 검사한다(직접 지정 항목만 — 그 밖은 설정을 읽지 않는다).
    // 자식이 막힘이라 했으면 지금 설정이 허용이어도, 지금 설정이 막혔으면 실패 이유가 달라도 저장 명령 대신 대체 안내를 낸다.
    if (!asManual && result.result !== 'started' && isAsStart(item.start)) {
      const readSettings = plan.readSettings ?? (() => { throw new Error('설정 읽는 길 없음'); });
      asManual = childBlocked
        ? asRestoreGuide(readOrNull(readSettings), item.start, item.profile).manual
        : asRestoreBlock({start: item.start, profile: item.profile, readSettings})?.manual;
    }
    if (asManual) {
      // 막힌 모델의 저장 명령을 수동 안내로도 권하지 않는다.
      result.manual = asManual;
    } else if (result.result !== 'started') {
      // 앞붙임 환경 변수의 값은 알림·원장에 남기지 않는다. 그런 명령은 명령 없는 안내를 쓴다.
      result.manual = item.command && !item.hasEnv
        ? `cd ${shellQuote(item.start.cwd)} && kadan start '${item.role}'` +
          ` --cmd ${shellQuote(item.command)} --profile ${item.profile} --reason server-restore --no-prompt`
        : `kadan read '${item.role}' — 대화 ID·작업 폴더 확인 뒤 start --cmd '<실행기 resume 명령>' --no-prompt`;
    }
    results.push(result);
  }
  const baseResults = baseNotices?.lines() ?? [];
  const message = ['tmux 서버 전체 손실 복원 결과', describeLostSessions(plan.loss ?? {}),
    ...(baseResults.length ? [`기반: ${baseResults.join(' / ')}`] : []), ...results.map(item =>
    `${item.role}: ${item.result}${item.reason ? ` (${item.reason})` : ''}` +
    `${item.hidden ? ` · kadan attach '${item.role}'로 열기` : ''}` +
    `${item.mail === 'failed' ? ' · 복원 안내 전달 실패, 직전 명령 완료 여부 직접 확인' : ''}` +
    `${item.manual ? `\n수동: ${item.manual}` : ''}`),
  ...(results.length ? [] : [`${plan.blocked ?? '확인된 복원 후보 없음'} — 수동 확인 필요`])].join('\n');
  // 원장 쓰기 실패를 숨긴 채 성공 알림을 보내지 않는다. 손실당 결과 사건 하나만 남긴다.
  const event = {kind: 'revive', reason: 'server-loss', by: 'autostart', restoreId: plan.id,
    t: new Date(plan.now).toISOString(), attempted: plan.attempted,
    candidateBasis: 'server-sessions-snapshot', blocked: plan.blocked, results,
    ...plan.loss, baseResults};
  record(event);
  const receipt = notify(message, {ring: true});
  baseNotices?.flush({id: plan.id, receipt});
  return event;
}

function shellQuote(value) { return `'${value.replace(/'/g, `'"'"'`)}'`; }
