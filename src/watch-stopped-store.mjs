// Why: "지금 사람이 볼 멈춤이 있는가"를 로티·CLI가 파일 하나만 읽고 알게 한다. 원장·대시보드·tmux를 열지 않는다.
// stopped-status.json은 밖에 보이는 결과, stopped-state.json은 감시기가 재시작 뒤에도 같은 멈춤을 알아보는 내부 상태다.
// 내부 상태가 없거나 깨지면 처음 켠 것으로 본다. 공개 파일이 깨지면 problem을 채운 같은 모양을 돌려준다(던지지 않는다).
import fs from 'node:fs';
import path from 'node:path';

export const STATUS_FILE = 'stopped-status.json';
export const STATE_FILE = 'stopped-state.json';
export const STOPPED_VERSION = 1;
export const STOPPED_AFTER_MS = 30 * 60_000;
export const REALERT_EVERY_MS = 2 * 60 * 60_000;
export const WAKE_GRACE_SEC = 180;
export const MAX_UNREADABLE_CARRY_CYCLES = 2;
// 순회 한 번이 가장 길 때(대기 60초 + 순회 281초 = 341초)에도 "오래된 기록"으로 보이지 않는 값이다.
export const staleAfterSec = intervalMs => Math.max(600, Math.round(intervalMs / 1000) * 10);

// 앞에 있을수록 먼저 보여 줄 사유다.
export const STOP_REASONS = ['usage-limit', 'login', 'account', 'api-error', 'session-dead', 'unread-mail',
  'no-progress', 'unknown'];
export const UNREADABLE_REASONS = ['screen-unreadable', 'sessions-unreadable', 'ledger-unreadable',
  'cards-unreadable', 'decisions-unreadable', 'hierarchy-unreadable'];

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.length > 0;
const isTime = value => isText(value) && Number.isFinite(Date.parse(value));
const isCount = value => Number.isInteger(value) && value >= 0;
// Date가 다룰 수 있는 범위의 밀리초. 벗어난 값은 toISOString에서 던진다.
export const isMoment = ms => Number.isFinite(ms) && Math.abs(ms) <= 8.64e15;

// 임시 파일에 쓰고 이름을 바꾼다(반쯤 써진 파일을 읽지 않게).
function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, {mode: 0o600});
  fs.renameSync(tmp, file);
}

export function fileStore(home) {
  const statePath = path.join(home, STATE_FILE), statusPath = path.join(home, STATUS_FILE);
  return {
    load() {
      try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return null; }
    },
    save(state, status) {
      writeJson(statePath, state);
      writeJson(statusPath, status);
    },
  };
}

export const emptyStatus = (problem, intervalMs = 60_000) => ({version: STOPPED_VERSION, problem, checkedAt: null,
  staleAfterSec: staleAfterSec(intervalMs), wakeGraceSec: WAKE_GRACE_SEC, items: [], unreadable: []});

// 사유는 글자이기만 하면 받는다: 같은 버전에 새 사유가 더해져도 읽는 쪽은 text를 보이면 된다.
const validItem = item => isObject(item) && isText(item.id) && isText(item.repo)
  && ['repo', 'role'].includes(item.kind) && isTime(item.since) && isText(item.reason)
  && (item.resetsAt === null || isTime(item.resetsAt)) && Array.isArray(item.roles) && item.roles.every(isText)
  && isText(item.text) && Number.isInteger(item.alertSeq) && item.alertSeq > 0 && isTime(item.alertedAt);
const validUnreadable = row => isObject(row) && isText(row.repo) && UNREADABLE_REASONS.includes(row.reason);
const validStatus = value => isObject(value) && value.version === STOPPED_VERSION
  && (value.problem === null || isText(value.problem))
  && (value.checkedAt === null ? value.problem !== null : isTime(value.checkedAt))
  && Number.isFinite(value.staleAfterSec) && Number.isFinite(value.wakeGraceSec)
  && Array.isArray(value.items) && value.items.every(validItem)
  && Array.isArray(value.unreadable) && value.unreadable.every(validUnreadable);

// 밖에 내는 칸만 골라 담는다. 내부 상태나 모르는 칸이 섞여 나가지 않는다.
export const publicItem = ({id, repo, kind, since, reason, resetsAt, roles, text, alertSeq, alertedAt}) =>
  ({id, repo, kind, since, reason, resetsAt, roles, text, alertSeq, alertedAt});
export const publicStatus = value => ({version: STOPPED_VERSION, problem: value.problem, checkedAt: value.checkedAt,
  staleAfterSec: value.staleAfterSec, wakeGraceSec: value.wakeGraceSec, items: value.items.map(publicItem),
  unreadable: value.unreadable.map(({repo, reason}) => ({repo, reason}))});

export function readStoppedStatus(home) {
  let text, value;
  try { text = fs.readFileSync(path.join(home, STATUS_FILE), 'utf8'); } catch (error) {
    return emptyStatus(error?.code === 'ENOENT'
      ? '멈춤 기록이 아직 없습니다. 감시기가 켜져 있는지 확인하세요' : '멈춤 기록 파일을 읽지 못했습니다');
  }
  try { value = JSON.parse(text); } catch { return emptyStatus('멈춤 기록 파일이 깨졌습니다'); }
  if (isObject(value) && value.version !== undefined && value.version !== STOPPED_VERSION) {
    return emptyStatus('멈춤 기록 파일의 버전이 다릅니다');
  }
  return validStatus(value) ? publicStatus(value) : emptyStatus('멈춤 기록 파일이 깨졌습니다');
}

// ---- 내부 상태 ----
const isReset = value => value === null
  || (isObject(value) && isText(value.resetSourceLine) && isTime(value.resetsAt));
const isBlock = value => value === null || (isObject(value) && Number.isFinite(value.ms) && isMoment(value.since)
  && STOP_REASONS.includes(value.reason) && isReset(value.reset));
const stateItem = item => isObject(item) && isText(item.id) && isText(item.repo) && ['repo', 'role'].includes(item.kind)
  && STOP_REASONS.includes(item.reason) && Array.isArray(item.roles) && item.roles.length > 0
  && item.roles.every(isText) && (item.resetsAt === null || isTime(item.resetsAt))
  && isMoment(item.startedMs) && Number.isFinite(item.stoppedMs) && Number.isFinite(item.sinceAlertMs)
  && isCount(item.seq) && isCount(item.alertSeq) && isTime(item.alertedAt);
const stateRepo = row => isObject(row) && isText(row.sign) && isMoment(row.since) && Number.isFinite(row.idleMs);
const stateRole = row => isObject(row) && isText(row.digest) && Number.isFinite(row.idleMs) && isBlock(row.block)
  && Number.isFinite(row.recordAt) && Array.isArray(row.inbox) && row.inbox.every(isText);
const every = (part, valid) => isObject(part) && Object.values(part).every(valid);

// 저장된 상태가 온전하면 그대로, 한 칸이라도 깨졌으면 null이다(부르는 쪽이 처음 켠 것으로 다시 시작한다).
// 깨진 칸을 안고 돌면 순회마다 같은 자리에서 던져 멈춤을 영영 알리지 못한다.
export function usableState(value) {
  return isObject(value) && value.version === STOPPED_VERSION && isMoment(value.lastAt) && isCount(value.seq)
    && isCount(value.misses) && typeof value.seeded === 'boolean' && every(value.repos, stateRepo)
    && every(value.roles, stateRole) && every(value.letters, Number.isFinite)
    && Array.isArray(value.items) && value.items.every(stateItem) ? value : null;
}
