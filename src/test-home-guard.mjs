// 시험이 실사용 원장(~/.kadan)을 쓰지 못하게 막는 공통 가드.
// node --test는 시험 파일마다 따로 프로세스를 띄워 공통 준비 파일을 강제할 수 없으므로, 원장 위치를 정하는 곳과
// 쓰기 관문에서 직접 검사한다(2026-09-27: 새 시험 첫 실행이 실사용 원장에 시험 편지 5건을 남긴 사고).
// 시험 밖에서는 아무것도 하지 않는다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// KADAN_TEST_RUN=1은 tests/run.mjs가 넣어 시험이 띄운 자식까지 물려받는다(NODE_TEST_CONTEXT가 지워진 자식도 막는다).
// 주 스크립트가 tests/*.test.mjs이면 `node tests/x.test.mjs`로 직접 돌린 시험이다(웹훅 관문 user-notify.mjs와 같은 기준).
// 운영을 시험으로 보면 원장 쓰기가 거절돼 모든 역할이 멈춘다. 조건을 넓히면 tests/test-home-guard.test.mjs의 운영 거짓 표도 함께 고친다.
const TEST_MAIN = /[\\/]tests[\\/][^\\/]+\.test\.mjs$/;
export const isTestMain = main => typeof main === 'string' && TEST_MAIN.test(main);

export function underTest({env=process.env,execArgv=process.execArgv,main=process.argv[1]}={}) {
  return env.KADAN_TEST_RUN === '1' || Boolean(env.NODE_TEST_CONTEXT) || execArgv.includes('--test') || isTestMain(main);
}

const folderId = p => { const {dev, ino} = fs.statSync(p, {bigint: true}); return `${dev}:${ino}`; };

// 있는 가장 깊은 상위 폴더의 신원(dev+ino)과 아직 없는 나머지 이름. 홈은 만들기 전일 수 있어 자기 신원만으로는 견줄 수 없다.
function locate(p) {
  let dir = path.resolve(p), rest = '';
  for (;;) {
    try { return {dir, id: folderId(dir), rest}; } catch { /* 없으면 한 칸 위를 본다 */ }
    const up = path.dirname(dir);
    if (up === dir) return {dir, id: null, rest};
    rest = path.join(path.basename(dir), rest);
    dir = up;
  }
}

// 그 폴더의 볼륨이 대소문자를 구분하지 않는가: 폴더 이름의 철자를 바꿔도 같은 폴더가 나오는지 본다(아무것도 만들지 않는다).
function foldsCase(dir) {
  for (let at = dir; at !== path.dirname(at); at = path.dirname(at)) {
    const name = path.basename(at), other = name === name.toUpperCase() ? name.toLowerCase() : name.toUpperCase();
    if (other === name) continue; // 글자가 없는 이름(숫자 등)으로는 알 수 없다
    try { return folderId(path.join(path.dirname(at), other)) === folderId(at); } catch { return false; }
  }
  return false;
}

// 맥 기본 볼륨에서는 ~/.KADAN도 ~/.kadan이다. 한쪽만 있으면 다른 폴더다(같은 폴더면 둘 다 있다).
function sameFolder(a, b) {
  const x = locate(a), y = locate(b);
  if (x.id !== y.id) return false;
  return x.rest === y.rest || (x.rest.toLowerCase() === y.rest.toLowerCase() && foldsCase(x.dir));
}

function liveHomes(userHome) {
  const homes = [userHome ?? os.homedir()];
  // HOME을 바꾼 시험도 진짜 사용자 폴더를 피해 가지 못하게 계정 정보의 홈도 함께 본다.
  if (userHome === undefined) try { homes.push(os.userInfo().homedir); } catch {}
  return homes.map(home => path.join(home, '.kadan'));
}

export function assertTestHome(home, {env=process.env,execArgv=process.execArgv,main=process.argv[1],userHome}={}) {
  if (!underTest({env,execArgv,main})) return;
  const hint = 'KADAN_HOME을 임시 폴더로 지정하세요(시험 파일 첫 import로 tests/helpers/isolated-home.mjs)';
  if (!home) throw new Error(`시험 중 원장 위치 없음: ${hint}`);
  if (liveHomes(userHome).some(live => sameFolder(live, home))) throw new Error(`시험 중 실사용 원장 사용 금지(${home}): ${hint}`);
}
