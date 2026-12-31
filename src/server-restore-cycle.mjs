// Why: 감독 복원의 판단·저장 실패가 기존 기반 프로세스 되살리기를 막지 않게 한다.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {serverState, prepareServerRestore, finishServerRestore} from './server-restore.mjs';
import {writeServerSessions, readServerSessions, describeLostSessions} from './server-sessions.mjs';
import {bufferBaseNotices} from './server-restore-notices.mjs';

export function runServerRestoreCycle({listSessions, runBase, warn = console.error, ...options}, ops) {
  options.now ??= Date.now();
  let observation;
  try { observation = listSessions(); } catch { observation = null; }
  const state = serverState(observation);
  // 서버 관찰 외 모든 복원 준비는 기존 기반 실행 뒤다. 기반 오류는 원래대로 전달한다.
  const baseNotices = state === 'missing' ? bufferBaseNotices(warn) : null;
  let result;
  try { result = runBase({serverLoss: state === 'missing', deferNotices: baseNotices?.wrap}); }
  catch (error) { baseNotices?.flush(); throw error; }
  if (state === 'unknown') {
    warn('tmux 서버 존재 조회 실패 — 기반 실행만 수행, 감독 복원·세션 저장 건너뜀');
    return result;
  }
  if (state === 'present') {
    reportRestoreRecovery(options, ops, warn);
    try {
      writeServerSessions(options.home, String(observation.stdout ?? '').split('\n'), options.now);
    } catch {
      reportSaveFailure(options, ops, warn);
      return result;
    }
    reportSaveRecovery(options, ops, warn);
    return result;
  }
  const loss = {};
  try {
    const plan = prepareServerRestore({...options, loss});
    finishServerRestore(plan, ops, baseNotices);
    // 계획이 있거나 감독 목록까지 만든 주기만 풀린 것이다. 복원이 꺼져 있거나 이미 처리한 관찰이라 건너뛴 주기는 아니다.
    if (plan || loss.supervisorSessions) reportRestoreRecovery(options, ops, warn);
  } catch (error) {
    reportRestoreError(error, options, ops, warn, loss);
  } finally { baseNotices?.flush(); }
  return result;
}

// 세션 목록 저장 실패는 복원을 건너뛴 것이 아니다(서버는 살아 있다). 이어지는 실패는 표시 파일 하나로 묶어
// 처음 한 번, 다시 저장된 때 한 번만 남긴다(KDN-TODO-231). 주기마다 새 프로세스라 메모리에는 기억할 수 없다.
// 표시 파일에는 원장 기록과 알림을 해냈는지 {recorded, notified}로 적어, 실패한 쪽만 다음 실패 주기에 보완한다(KDN-TODO-1181).
// 표시 파일도 쓰지 못하면(디스크 가득 등) 이미 알렸는지 모르므로 조용히 넘기지 않고 알린다. 이때만 주기마다 다시 남을 수 있다.
// 10배 데이터: 정상 주기에 드는 것은 없는 파일 읽기와 지우기 한 번씩이고, 원장 크기와 무관하다.
const saveFailedFile = home => path.join(home, 'server-sessions-save-failed');
const SAVE_KEY = 'server-sessions-save', SAVE_SUBJECT = '서버 세션 목록 저장 상태';

// 이어지는 저장 실패를 어디까지 남겼는가. 옛 판의 표시는 성공 여부 없이 시각뿐이라, 다시 울리지 않게 다 남긴 것으로 본다.
// 비었거나 깨졌거나 읽지 못한 표시는 이미 알렸는지 모르므로 남기지 않은 것으로 본다.
const OLD_SAVE_MARK = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
function saveFailureTold(home) {
  try {
    const text = fs.readFileSync(saveFailedFile(home), 'utf8').trim();
    if (OLD_SAVE_MARK.test(text)) return {recorded: true, notified: true};
    const told = {...JSON.parse(text)};
    return {recorded: told.recorded === true, notified: told.notified === true};
  } catch { return {recorded: false, notified: false}; }
}

function reportSaveFailure({home, now}, ops, warn) {
  const before = saveFailureTold(home);
  if (before.recorded && before.notified) return;
  const previous = readServerSessions(home, now).snapshot;
  const after = tell(ops, warn, now, {result: 'save-failed', detail: '서버 세션 목록 저장 실패',
    observedAt: previous?.observedAt ?? null, observedSessions: previous?.sessions ?? [], supervisorSessions: null},
  '서버 세션 목록 저장 실패: 지금 떠 있는 세션은 그대로입니다. 이어지면 tmux 서버가 꺼졌을 때 감독을 자동으로 되살리지 못합니다. ' +
    '디스크 여유와 카단 홈 폴더 권한을 확인하세요', `${SAVE_KEY}-failed`, SAVE_SUBJECT, before);
  // 새로 해낸 것이 없으면 표시를 바꾸지 않는다. 한 번도 남기지 못한 실패는 표시가 없어 회복도 알리지 않는다.
  if (after.recorded === before.recorded && after.notified === before.notified) return;
  // 표시는 남긴 뒤에 쓴다. 먼저 쓰면 그 사이 프로세스가 죽었을 때 아무 기록 없이 뒤의 실패까지 묻힌다.
  // 주기는 revive.lock2 안에서 하나씩만 돌아 확인과 쓰기 사이에 다른 주기가 끼어들지 않는다.
  // 디스크가 가득 차면 쓰다 만 빈 파일이 남을 수 있어, 임시 파일에 다 쓴 뒤 바꾼다.
  const file = saveFailedFile(home), tmp = `${file}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(after) + '\n', {mode: 0o600});
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch {
    warn('서버 세션 목록 저장 실패 표시 저장 실패');
    try { fs.unlinkSync(tmp); } catch { /* 만들지 못했거나 지우지 못함: 다음 쓰기가 같은 이름을 덮는다 */ }
  }
}

function reportSaveRecovery({home, now}, ops, warn) {
  const told = saveFailureTold(home);
  try { fs.unlinkSync(saveFailedFile(home)); }
  catch (error) {
    if (error.code !== 'ENOENT') warn('서버 세션 목록 저장 실패 표시 정리 실패');
    return;
  }
  tell(ops, warn, now, {result: 'save-recovered', detail: '서버 세션 목록 다시 저장됨'},
    '서버 세션 목록이 다시 저장됩니다', `${SAVE_KEY}-recovered`, SAVE_SUBJECT,
    // 실패를 남긴 쪽에만 회복을 남긴다. 원장에 실패 없이 회복만 남지 않는다.
    {recorded: !told.recorded, notified: !told.notified});
}

// 이미 해낸 쪽(recorded·notified)은 건너뛰고, 이번까지 해낸 쪽을 돌려준다.
function tell(ops, warn, now, fields, message, key, subject, {recorded = false, notified = false} = {}) {
  if (!recorded) {
    try {
      ops.record({kind: 'revive', reason: 'server-restore-error', by: 'autostart', t: new Date(now).toISOString(), ...fields});
      recorded = true;
    } catch { warn(`${subject} 원장 기록 실패`); }
  }
  if (!notified) {
    // 실제 알림 함수는 실패해도 던지지 않고 {error}를 돌려준다.
    try { notified = !ops.notify(message, {ring: true, key})?.error; } catch { /* 아래에서 함께 알린다 */ }
    if (!notified) warn(`${subject} 알림 전달 실패`);
  }
  return {recorded, notified};
}

// 복원 오류도 이어지는 동안 사유마다 처음 한 번, 풀린 때 한 번만 남긴다(KDN-TODO-1177). 표시 파일에는 사유마다
// 원장 기록과 알림을 해냈는지 {recorded, notified}로 적어, 실패한 쪽만 다음 주기에 보완한다.
// 여러 사유를 함께 적어 두어 두 사유가 번갈아 나도 주기마다 쌓이지 않는다. 표시는 기록·알림만 줄이고 복원 시도에는 쓰지 않는다.
// 10배 데이터: 표시 처리는 정상 주기에 파일이 있는지 보기 한 번, 오류 주기에 사유 몇 개 읽기라 원장 크기와 무관하다.
// (서버가 없는 주기의 복원 준비가 원장을 읽는 것은 전과 같다.)
const restoreFailedFile = home => path.join(home, 'server-restore-failed');
const RESTORE_KEY = 'server-restore-error';

function reportRestoreError(error, {home, now}, ops, warn, loss) {
  // 오류 원문에는 명령·비밀값이 섞일 수 있다. 알려진 사유와 시스템 코드만 통지한다.
  const reason = error?.restoreReason ?? (error?.code ? `복원 처리 실패 (${error.code})` : '복원 처리 실패');
  let told = {};
  try { told = {...JSON.parse(fs.readFileSync(restoreFailedFile(home), 'utf8'))}; }
  catch { /* 첫 오류이거나 읽지 못함: 이미 알렸는지 모르므로 알린다 */ }
  const before = {recorded: told[reason]?.recorded === true, notified: told[reason]?.notified === true};
  if (before.recorded && before.notified) return;
  const after = tell(ops, warn, now, {result: 'skipped', detail: reason, ...loss},
    `감독 자동 복원 건너뜀: ${reason}. 수동 확인 필요\n${describeLostSessions(loss)}`,
    `${RESTORE_KEY}-${createHash('sha256').update(reason).digest('hex')}`, '서버 복원 실패 사유', before);
  // 새로 해낸 것이 없으면 표시를 바꾸지 않는다. 한 번도 남기지 못한 오류는 표시가 없어 회복도 알리지 않는다.
  if (after.recorded === before.recorded && after.notified === before.notified) return;
  // 표시는 남긴 뒤에 쓴다(위 저장 실패와 같은 이유). 임시 파일 이름을 고정해 쓰기가 계속 실패해도 하나만 남는다.
  const file = restoreFailedFile(home), tmp = `${file}.tmp`;
  try {
    fs.mkdirSync(home, {recursive: true, mode: 0o700});
    fs.writeFileSync(tmp, JSON.stringify({...told, [reason]: after}) + '\n', {mode: 0o600});
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch { warn('감독 자동 복원 오류 표시 저장 실패'); }
}

function reportRestoreRecovery({home, now}, ops, warn) {
  if (!fs.existsSync(restoreFailedFile(home))) return;
  // 복원이 꺼져 있으면 풀렸는지 알 수 없다. 표시를 남겨 두고, 다시 켠 뒤의 정상 주기에 알린다.
  if (fs.existsSync(path.join(home, 'server-restore.off'))) return;
  try { fs.unlinkSync(restoreFailedFile(home)); }
  catch (error) {
    if (error.code !== 'ENOENT') warn('감독 자동 복원 오류 표시 정리 실패');
    return;
  }
  // 서버만 돌아오고 감독은 꺼진 채일 수 있다. 되살렸다고 말하지 않는다.
  tell(ops, warn, now, {result: 'restore-recovered', detail: '감독 자동 복원 오류 풀림'},
    '감독 자동 복원 오류가 풀렸습니다. 아직 꺼져 있는 감독이 있는지 확인하세요', `${RESTORE_KEY}-recovered`, '서버 복원 오류 풀림');
}
