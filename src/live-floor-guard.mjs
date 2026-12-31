// 운영 바닥(기본 tmux 구획·로티 창)에 기본 홈이 아닌 KADAN_HOME으로 닿는 것을 막는다.
// 이유: 시험이 만든 자식 프로세스가 KADAN_HOME만 시험 폴더로 바꾸고 KADAN_SOCKET·창 설정은 운영 값을 물려받아,
// 2026-10-16 운영 슈퍼감독 창에 가짜 결정 답변 2통이 들어갔다. 운영 원장에는 흔적이 없어 사전 차단만이 방어다.
// 기본 홈은 watchProcessName과 같은 기준(~/.kadan, 링크면 실제 경로)으로 본다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {watchProcessName} from './watch-title.mjs';

export const ALLOW_LIVE_FLOOR_ENV = 'KADAN_ALLOW_LIVE_FLOOR';
export const ALLOW_FAKE_ROTTIE_ENV = 'KADAN_ALLOW_FAKE_ROTTIE';
const DEFAULT_SOCKET = 'kadan';
const LIVE_WINDOWS = new Set(['rottie', 'orca']);

// 같은 폴더인지는 파일 신원(dev+ino)으로 본다: 링크·상대경로·끝 '/'·대소문자 비구분 파일시스템이 모두 맞는다.
// 어느 한쪽이 없어 stat이 실패하면 실제 경로 비교(watchProcessName)로 돌아간다.
export function isDefaultHome(home, defaultHome = path.join(os.homedir(), '.kadan')) {
  if (!home) return true;
  try {
    const a = fs.statSync(home), b = fs.statSync(defaultHome);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return watchProcessName(home, defaultHome) === 'kadan-watch';
  }
}

// 시험 실행기(tests/run.mjs)가 물려받은 홈을 임시 홈으로 바꿀지 정할 때만 쓴다. HOME만 가짜인 셸이 운영 KADAN_HOME을 물려줘도
// 알아보도록 계정 정보의 ~/.kadan도 기본 홈으로 본다. 바닥 거절에는 쓰지 않는다: 기본 홈이면 허용이라, 넓히면 거절이 풀린다.
export function isDefaultOrAccountHome(home) {
  if (isDefaultHome(home)) return true;
  let account;
  try { account = os.userInfo().homedir; } catch { return false; }
  return isDefaultHome(home, path.join(account, '.kadan'));
}

// 기본 홈이 아닌데 바닥의 대상이 기본값이면 이유 문장을, 아니면 null을 돌려준다.
export function liveFloorReason(env = process.env, defaultHome) {
  if (env[ALLOW_LIVE_FLOOR_ENV] === '1') return null;
  const home = env.KADAN_HOME || env.KADAN_LITE_HOME;
  if (isDefaultHome(home, defaultHome)) return null;
  const socket = env.KADAN_SOCKET || env.KADAN_LITE_SOCKET || DEFAULT_SOCKET;
  if (socket === DEFAULT_SOCKET) return `KADAN_SOCKET=${env.KADAN_SOCKET || env.KADAN_LITE_SOCKET || '(없음, 기본 kadan)'}`;
  // 가짜 로티 시험은 rottie 창 검사만 푼다. 기본 소켓(위)과 orca 창은 계속 거절한다.
  if (env.KADAN_WINDOW === 'rottie' && env[ALLOW_FAKE_ROTTIE_ENV] === '1') return null;
  if (LIVE_WINDOWS.has(env.KADAN_WINDOW)) return `KADAN_WINDOW=${env.KADAN_WINDOW}`;
  return null;
}

export function assertNotLiveFloor(env = process.env, defaultHome) {
  const reason = liveFloorReason(env, defaultHome);
  if (!reason) return;
  const home = env.KADAN_HOME || env.KADAN_LITE_HOME;
  const error = new Error(
    `KADAN_LIVE_FLOOR_DENIED: 기본이 아닌 KADAN_HOME=${home}으로 운영 바닥에 닿는 것을 거절한다(${reason}). ` +
    `KADAN_SOCKET을 격리 이름으로, KADAN_WINDOW=none으로 바꾸거나, 정말 필요하면 ${ALLOW_LIVE_FLOOR_ENV}=1을 준다`);
  error.code = 'KADAN_LIVE_FLOOR_DENIED';
  throw error;
}

// 로티 실행(runRottie)의 길목. 기본 아닌 홈이 실제 로티 앱(운영)에 닿는 것을 거절한다.
// 가짜 로티 실행 파일을 쓰는 시험은 KADAN_ALLOW_FAKE_ROTTIE=1로 이 검사와 rottie 창 검사만 푼다(기본 소켓·orca 창 검사는 그대로).
export function assertNotLiveRottie(env = process.env, defaultHome) {
  if (env[ALLOW_LIVE_FLOOR_ENV] === '1' || env[ALLOW_FAKE_ROTTIE_ENV] === '1') return;
  const home = env.KADAN_HOME || env.KADAN_LITE_HOME;
  if (isDefaultHome(home, defaultHome)) return;
  const error = new Error(
    `KADAN_LIVE_FLOOR_DENIED: 기본이 아닌 KADAN_HOME=${home}으로 로티 앱(KADAN_ROTTIE_BIN)에 닿는 것을 거절한다. ` +
    `가짜 로티를 쓰는 시험이면 ${ALLOW_FAKE_ROTTIE_ENV}=1을, 정말 필요하면 ${ALLOW_LIVE_FLOOR_ENV}=1을 준다`);
  error.code = 'KADAN_LIVE_FLOOR_DENIED';
  throw error;
}
