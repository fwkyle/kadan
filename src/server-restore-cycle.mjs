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
  try { finishServerRestore(prepareServerRestore({...options, loss}), ops, baseNotices); }
  catch (error) { reportRestoreError(error, options, ops, warn, loss); }
  finally { baseNotices?.flush(); }
  return result;
}

// 세션 목록 저장 실패는 복원을 건너뛴 것이 아니다(서버는 살아 있다). 이어지는 실패는 표시 파일 하나로 묶어
// 처음 한 번, 다시 저장된 때 한 번만 남긴다(KDN-TODO-231). 주기마다 새 프로세스라 메모리에는 기억할 수 없다.
// 표시 파일도 쓰지 못하면(디스크 가득 등) 이미 알렸는지 모르므로 조용히 넘기지 않고 알린다. 이때만 주기마다 다시 남을 수 있다.
// 10배 데이터: 정상 주기에 드는 것은 없는 파일 지우기 한 번이고, 원장 크기와 무관하다.
const saveFailedFile = home => path.join(home, 'server-sessions-save-failed');
const SAVE_KEY = 'server-sessions-save';

function reportSaveFailure({home, now}, ops, warn) {
  try { fs.writeFileSync(saveFailedFile(home), new Date(now).toISOString() + '\n', {flag: 'wx', mode: 0o600}); }
  catch (error) {
    if (error.code === 'EEXIST') return;
    warn('서버 세션 목록 저장 실패 표시 저장 실패');
  }
  const previous = readServerSessions(home, now).snapshot;
  tell(ops, warn, now, {result: 'save-failed', detail: '서버 세션 목록 저장 실패',
    observedAt: previous?.observedAt ?? null, observedSessions: previous?.sessions ?? [], supervisorSessions: null},
  '서버 세션 목록 저장 실패: 지금 떠 있는 세션은 그대로입니다. 이어지면 tmux 서버가 꺼졌을 때 감독을 자동으로 되살리지 못합니다. ' +
    '디스크 여유와 카단 홈 폴더 권한을 확인하세요', `${SAVE_KEY}-failed`);
}

function reportSaveRecovery({home, now}, ops, warn) {
  try { fs.unlinkSync(saveFailedFile(home)); }
  catch (error) {
    if (error.code !== 'ENOENT') warn('서버 세션 목록 저장 실패 표시 정리 실패');
    return;
  }
  tell(ops, warn, now, {result: 'save-recovered', detail: '서버 세션 목록 다시 저장됨'},
    '서버 세션 목록이 다시 저장됩니다', `${SAVE_KEY}-recovered`);
}

function tell(ops, warn, now, fields, message, key) {
  try {
    ops.record({kind: 'revive', reason: 'server-restore-error', by: 'autostart', t: new Date(now).toISOString(), ...fields});
  } catch { warn('서버 세션 목록 저장 상태 원장 기록 실패'); }
  try { ops.notify(message, {ring: true, key}); }
  catch { warn('서버 세션 목록 저장 상태 알림 전달 실패'); }
}

const errorKey = text => 'server-restore-error-' + createHash('sha256').update(text).digest('hex');

function reportRestoreError(error, options, ops, warn, loss) {
  // 오류 원문에는 명령·비밀값이 섞일 수 있다. 알려진 사유와 시스템 코드만 통지한다.
  const reason = error?.restoreReason ?? (error?.code ? `복원 처리 실패 (${error.code})` : '복원 처리 실패');
  // 사건은 손실(관찰 시각)마다, 알림은 사유마다 한 시간에 한 번이다. 손실이 이어지는 동안 매분 쌓지 않는다.
  const key = errorKey(reason), recordKey = errorKey(`${reason}\n${loss.observedAt ?? ''}`);
  let fresh = new Set([key, recordKey]);
  try { fresh = claimErrors(options.home, [key, recordKey], options.now); }
  catch { warn('서버 복원 오류 알림 중복 방지 저장 실패'); }
  if (fresh.has(recordKey)) {
    try {
      ops.record({kind: 'revive', reason: 'server-restore-error', by: 'autostart',
        t: new Date(options.now ?? Date.now()).toISOString(), result: 'skipped', detail: reason, ...loss});
    } catch { warn('서버 복원 실패 사유 원장 기록 실패'); }
  }
  if (fresh.has(key)) {
    try {
      ops.notify(`감독 자동 복원 건너뜀: ${reason}. 수동 확인 필요\n${describeLostSessions(loss)}`, {ring: true, key});
    }
    catch { warn('서버 복원 실패 알림 전달 실패'); }
  }
}

// 기존 notifyUser의 키 중복 제거는 디코 전송에만 적용된다. OS 알림도 한 시간 한 번으로 제한한다.
// revive 잠금 안에서 예약하며 한 시간 안의 오류 키만 보존한다. 실패한 알림도 자동 재전송하지 않는다.
// 반환: 이번에 새로 예약한 키(한 시간 안에 이미 예약했으면 빠진다).
function claimErrors(home, keys, now) {
  const file = path.join(home, 'server-restore-errors.json');
  let previous = {};
  try { previous = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 첫 기록 또는 손상 */ }
  const recent = Object.fromEntries(Object.entries(previous ?? {}).filter(([name, at]) =>
    /^server-restore-error-[a-f0-9]{64}$/.test(name) && Number.isFinite(at) && now - at < 3600_000));
  const fresh = new Set(keys.filter(key => !Object.hasOwn(recent, key)));
  if (!fresh.size) return fresh;
  for (const key of fresh) recent[key] = now;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(home, {recursive: true, mode: 0o700});
  fs.writeFileSync(tmp, JSON.stringify(recent) + '\n', {mode: 0o600});
  fs.renameSync(tmp, file);
  return fresh;
}
