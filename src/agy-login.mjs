// Why: agy(Antigravity CLI)는 로그아웃 상태에서 뜨면 브라우저 로그인 창을 연다. 사람이 없는 자동 되살리기(`kadan up --auto`)가
// agy 비서를 다시 띄우기 전에, 지금 로그인돼 있다는 근거가 로그 파일에 있는지 본다(2026-12-01 [kyle] "로그인 확인 넣어서").
// 읽기만 한다: agy를 띄우지 않고(화면 없는 호출 포함), 키체인·자격 파일을 열지 않고, 브라우저를 건드리지 않는다.
//
// 신호: 로그 파일(`cli-YYYYMMDD_HHMMSS.log`, agy 프로세스 하나가 하나씩 쓴다)마다 **마지막 인증 줄**을 읽고, 그 가운데 가장 늦은 것을 본다.
//   로그인 근거 — 저장소에서 토큰을 읽어 인증됨 · 토큰 갱신 · 브라우저 로그인 완료
//   로그아웃 근거 — 로그아웃 실행 · "로그인돼 있지 않다" · 브라우저 로그인 흐름 시작(아직 끝나지 않음)
// 가장 늦은 줄이 로그인 근거이고 최근(LOGIN_MAX_AGE_MS 안)일 때만 '로그인됨'이다. 그 밖은 모두 닫는 쪽이다(로그아웃 또는 모름).
// 가장 늦은 줄이 여러 파일에 같은 시각으로 있고 로그인·로그아웃이 엇갈려도 모름이다.
// 틀릴 수 있는 곳: 로그에 남지 않는 로그아웃(서버 쪽 토큰 폐기, 키체인 직접 삭제)은 로그인으로 읽힌다(오탐).
//   막 뜨는 agy가 저장소를 읽기 전에 찍는 "로그인돼 있지 않다" 한 줄, 로그인 화면에 머문 다른 agy, 하루 넘게 agy를 안 쓴 경우는 모름·로그아웃으로 읽힌다(미탐).
// 어느 계정으로 로그인돼 있는지는 보지 않는다(계정 확인은 `kadan agy accounts`).
//
// 비용(10배면): 폴더 목록 1번 + 파일마다 stat 1번(agy가 옛 로그를 스스로 지워 수십 개, 10배여도 수백 개).
// 내용은 고친 시각이 최근인 파일부터 끝에서 거꾸로 읽고, 이미 찾은 줄보다 고친 시각이 앞선 파일에서 멈춘다 — 살아 있는 agy 수만큼의 파일에서 끝 수십~수백 KB씩이다.
// 파일당 FILE_BUDGET, 파일 수 MAX_FILES가 상한이라 최악에도 32MB를 넘지 않고, 상한 안에서 못 정하면 모름이다. 메모리는 덩어리 하나(64KB)와 한 줄이다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {LOG_NAME, logStartMs, lineMicros, scanBackward} from './agy-log.mjs';

export const LOGIN_MAX_AGE_MS = 24 * 3600_000;
// 살아 있는 agy는 로그를 계속 쓰므로 프로세스마다 파일 하나씩이 '최근에 고쳐진 파일'이다.
// 2026-12-01 운영 폴더 실측: 파일 수 상한 8에서는 늘 '판단 불가'였고, 같은 날 `kadan agy accounts`로 센 떠 있는 agy는 11개였다.
// 그 파일들은 모두 열어야 가장 늦은 줄을 정할 수 있어 파일 수 상한을 넉넉히 두고, 대신 파일당 읽는 양을 줄였다.
// 살아 있는 agy는 약 한 시간마다 토큰을 갱신해 마지막 인증 줄이 끝에서 가깝다(실측 최대 124KB).
export const FILE_BUDGET = 1024 * 1024;
export const MAX_FILES = 32;
// 파일을 고친 시각과 마지막 줄의 시각 사이에 둘 수 있는 틈, 그리고 지금보다 뒤로 찍힌 줄을 받아 주는 한도.
const CLOCK_SLACK_MS = 5000;
const FUTURE_SLACK_MS = 5 * 60_000;

const LOGGED_IN = [/ChainedAuth: authenticated via keyring/u, /OAuth: authenticated successfully as /u,
  /token refreshed, new expiry=/u, /consumerOAuth: token acquired/u];
const LOGGED_OUT = [/Logging out current user/u, /You are not logged into Antigravity/u, /Starting OAuth authentication flow/u];

export const agyLogDir = (userHome = os.homedir()) => path.join(userHome, '.gemini', 'antigravity-cli', 'log');

// 로그 하나의 마지막 인증 줄. 반환: {loggedIn, micros, atMs} | {none: true}(인증 줄 없음, 처음까지 다 봄) | {unknown: 이유}
function lastAuthLine(item, budget) {
  let found = null;
  let scan;
  try {
    scan = scanBackward(item.file, line => {
      const loggedIn = LOGGED_IN.some(re => re.test(line));
      if (!loggedIn && !LOGGED_OUT.some(re => re.test(line))) return false;
      found = {loggedIn, micros: lineMicros(line, item.startMs)};
      return true;
    }, {budget});
  } catch { return {unknown: 'log-unreadable'}; }
  if (found) {
    return found.micros == null ? {unknown: 'line-time-unreadable'}
      : {loggedIn: found.loggedIn, micros: found.micros, atMs: found.micros / 1000};
  }
  return scan.complete ? {none: true} : {unknown: 'read-budget'};
}

// 반환: {state: 'logged-in', atMs} | {state: 'logged-out', atMs} | {state: 'unknown', why}
export function agyLoginState({logDir = agyLogDir(), now = Date.now(), maxAgeMs = LOGIN_MAX_AGE_MS,
  fileBudget = FILE_BUDGET, maxFiles = MAX_FILES} = {}) {
  const unknown = why => ({state: 'unknown', why});
  let files;
  try {
    files = fs.readdirSync(logDir).filter(name => LOG_NAME.test(name)).map(name => {
      const file = path.join(logDir, name);
      return {file, startMs: logStartMs(name), mtimeMs: fs.statSync(file).mtimeMs};
    });
  } catch { return unknown('log-dir-unreadable'); }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let best = null;
  // 서로 다른 파일의 마지막 인증 줄이 같은 시각(로그가 적는 단위까지)인데 로그인·로그아웃이 엇갈리면 어느 쪽이 나중인지 알 수 없다.
  // 파일을 읽는 순서(고친 시각)로 정하지 않고 판단 불가로 닫는다. 더 늦은 줄이 나오면 그 줄이 답이라 엇갈림은 풀린다.
  let conflict = false;
  let read = 0;
  for (const item of files) {
    // 이 파일(과 그 뒤 파일)의 줄은 모두 이미 찾은 줄보다 앞이거나, 너무 오래돼 근거가 되지 못한다.
    if (best && item.mtimeMs + CLOCK_SLACK_MS < best.atMs) break;
    if (now - item.mtimeMs > maxAgeMs) break;
    if (read >= maxFiles) return unknown('too-many-recent-logs');
    read += 1;
    const last = lastAuthLine(item, fileBudget);
    if (last.unknown) return unknown(last.unknown);
    if (last.none) continue;
    if (!best || last.micros > best.micros) { best = last; conflict = false; }
    else if (last.micros === best.micros && last.loggedIn !== best.loggedIn) conflict = true;
  }
  if (!best) return unknown('no-recent-evidence');
  if (conflict) return unknown('conflicting-evidence');
  if (best.atMs > now + FUTURE_SLACK_MS) return unknown('line-time-in-future');
  if (!best.loggedIn) return {state: 'logged-out', atMs: best.atMs};
  if (now - best.atMs > maxAgeMs) return unknown('evidence-too-old');
  return {state: 'logged-in', atMs: best.atMs};
}

const WHY = {
  'logged-out': '마지막 인증 기록이 로그아웃 상태',
  'log-dir-unreadable': 'agy 로그 폴더를 읽지 못함',
  'log-unreadable': 'agy 로그 파일을 읽지 못함',
  'line-time-unreadable': '인증 기록의 시각을 읽지 못함',
  'read-budget': '읽기 상한 안에서 인증 기록을 찾지 못함',
  'too-many-recent-logs': '최근 로그가 많아 상한 안에서 정하지 못함',
  'no-recent-evidence': '최근 하루 안의 인증 기록이 없음',
  'line-time-in-future': '인증 기록의 시각이 지금보다 뒤',
  'evidence-too-old': '마지막 로그인 기록이 하루보다 오래됨',
  'conflicting-evidence': '같은 시각의 로그인·로그아웃 기록이 엇갈림',
};

// `kadan up --auto`의 비서 복원 가드(secretary-resume.mjs resumeSecretary의 beforeLaunch). agy 비서만 본다.
// 로그인됨이 아니면 띄우지 않게 하고, kyle에게 보낼 한 줄을 돌려준다. 다른 실행기는 그대로 통과한다.
// 로티 탭 복원(recovery.mjs)과 AI 역할이 친 restart 비서(restart.mjs)도 같은 판정을 쓴다. why는 자기 문장을 만드는 쪽이 쓰는 이유 글이다.
export function secretaryAutoRestoreGuard({harness}, {loginState = agyLoginState} = {}) {
  if (harness !== 'agy') return {ok: true};
  let login;
  try { login = loginState(); } catch { login = {state: 'unknown', why: 'log-unreadable'}; }
  if (login.state === 'logged-in') return {ok: true};
  const why = login.state === 'logged-out' ? 'logged-out' : login.why;
  return {ok: false, reason: `agy-login-${why}`, why: WHY[why] ?? why,
    message: `agy 비서를 자동으로 다시 띄우지 않았습니다: agy 로그인 상태를 확인하지 못했습니다(${WHY[why] ?? why}). `
      + 'agy 로그인을 확인한 뒤 kadan up.'};
}
