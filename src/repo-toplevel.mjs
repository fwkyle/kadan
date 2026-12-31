// '저장소 꼭대기 일치' 판정 하나: 그 폴더가 git 저장소(또는 worktree)의 꼭대기 자신인가(KDN-TODO-337).
// git은 상위 폴더의 .git까지 찾아 올라가므로, 하위 폴더를 받으면 엉뚱한 상위 저장소를 쓰게 된다.
// 홈·루트 제외나 bare 저장소 안내처럼 쓰는 쪽마다 다른 규칙은 넣지 않는다. 다른 src 모듈을 불러오지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

// 링크를 푼 실제 경로. 풀 수 없으면 절대경로로만 바꾼다.
const realOrResolved = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

// top: git이 답한 꼭대기의 실제 경로(저장소가 아니거나 작업 폴더가 없으면 null). isTop: dir이 바로 그 꼭대기인가.
export function repoToplevel(dir, {timeout} = {}) {
  const result = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {encoding: 'utf8', timeout});
  if (result.status !== 0) return {top: null, isTop: false};
  const top = realOrResolved(result.stdout.trim());
  return {top, isTop: top === realOrResolved(dir)};
}
