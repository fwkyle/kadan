// 업무 저장소 여러 곳의 git origin을 읽는다. 기다리는 동안 프로세스를 세우지 않는다(대시보드의 `/api/autopilot/repos`).
// Why: 저장소 경로 130곳을 하나씩 기다리면(gitOriginGithub) 화면을 열 때마다 서버가 1.8초 멈추고, 그 뒤에 선 현황도
// 그만큼 늦었다(2026-12-31 운영 실측). 값은 gitOriginGithub와 같다: GitHub 소유자/이름, 읽지 못하면 null.
import {execFile} from 'node:child_process';
import path from 'node:path';
import {parseRemote} from './autopilot-repo-policy.mjs';

// 제한 시간이 지나면 신호만 보낸다. execFile의 timeout 옵션은 쓰지 않는다: 현황 계산이 서버를 제한보다 오래 붙잡으면, 풀리자마자
// 제한이 먼저 울려 이미 끝난 git의 출력을 버리고 "성공, 빈 글"을 준다. 그러면 저장소가 오류 없이 목록에서 빠진다.
const readUrl = (repoPath, timeoutMs) => new Promise((resolve, reject) => {
  const child = execFile('git', ['-C', repoPath, 'config', '--get', 'remote.origin.url'], (error, stdout) => {
    clearTimeout(timer);
    if (error) reject(error); else resolve(stdout);
  });
  const timer = setTimeout(() => child.kill(), timeoutMs);
  // 신호로 끝났는데 git이 띄운 자식이 출력을 쥐고 있으면, 그 자식까지 기다리지 않는다.
  child.on('exit', (code, signal) => { if (signal) { child.stdout.destroy(); child.stderr.destroy(); } });
});
// 주소 다듬기는 gitOriginGithub와 같다. 머지 관문이 쓰는 그 파일은 건드리지 않고, 둘이 같은지는 시험이 본다.
const toGithub = url =>
  parseRemote(url.trim().replace(/^(?:https?|ssh):\/\/(?:[^@/]+@)?/i, '').replace(/^git@([^:/]+)\//, 'git@$1:'));

// 절대 경로만 읽는다(listRepos도 절대 경로만 묻는다). 저장소가 10배면 git을 부르는 수도 10배지만 한 번에 limit개까지만 띄운다.
export async function readGitOrigins(repoPaths, {limit = 8, timeoutMs = 3000, read = p => readUrl(p, timeoutMs)} = {}) {
  const found = new Map();
  const left = [...new Set(repoPaths)].filter(p => typeof p === 'string' && path.isAbsolute(p));
  const next = async () => {
    while (left.length) {
      const repoPath = left.pop();
      try { found.set(repoPath, toGithub(await read(repoPath))); }
      catch { found.set(repoPath, null); }
    }
  };
  await Promise.all(Array.from({length: limit}, next));
  return found;
}

// 경로가 같은 조회가 겹치면 지금 도는 읽기를 나눠 써 같은 git을 또 띄우지 않는다. 끝난 값은 기억하지 않는다(다음 조회는 새로 읽는다).
export function createOriginReader(read = readGitOrigins) {
  let running = null;
  return repoPaths => {
    const key = [...new Set(repoPaths)].join('\n');
    if (running?.key !== key) {
      const mine = running = {key, origins: read(repoPaths)};
      const done = () => { if (running === mine) running = null; };
      mine.origins.then(done, done);
    }
    return running.origins;
  };
}
