// Why: '오늘' 패널은 "열어 둔 프로젝트 폴더"로 업무를 거른다. 보낸 경로와 기록에 적힌 저장소 경로를 같은 함수로
// 본 저장소 뿌리에 맞춰야, 본 저장소·그 worktree·하위 폴더 어느 것을 열어도 같은 업무가 잡힌다.
// 60초마다 오는 요청이라 git 하위 프로세스를 띄우지 않는다: `.git`(폴더 또는 파일)과 worktree의 `commondir` 파일만 읽는다.
// 경로 글자 → 뿌리를 프로세스 안에 기억하고 maxAgeMs마다만 파일 시스템을 다시 확인한다.
// 경로 수가 10배여도 변경 없는 요청은 기억만 읽는다. 다시 확인하는 비용은 기억한 경로 수에 비례한다(maxAgeMs에 한 번).
import fs from 'node:fs';
import path from 'node:path';
import {DERIVED_MAX_AGE_MS} from './wall-snapshot-cache.mjs';

// 폴더에서 위로 올라가며 `.git`을 찾아 본 저장소 뿌리를 돌려준다. git 저장소 밖이면 그 폴더의 실제 경로 그대로다.
// 폴더가 없거나 읽을 수 없으면 던진다.
export function repoRootOf(folder, io = fs) {
  let real = io.realpathSync.native(folder);
  if (!io.statSync(real).isDirectory()) real = path.dirname(real);
  for (let dir = real; ; dir = path.dirname(dir)) {
    const marker = path.join(dir, '.git');
    const stat = io.statSync(marker, {throwIfNoEntry: false});
    if (stat?.isDirectory()) return dir;
    if (stat?.isFile()) {
      // worktree·서브모듈의 `.git`은 "gitdir: <경로>" 한 줄짜리 파일이다.
      const gitDir = path.resolve(dir, io.readFileSync(marker, 'utf8').replace(/^gitdir:\s*/, '').trim());
      let common = null;
      try {
        common = path.resolve(gitDir, io.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
      } catch { /* commondir가 없으면 worktree가 아니다(서브모듈 등). 이 폴더가 뿌리다 */ }
      if (!common) return dir;
      // 공통 git 폴더가 `<본 저장소>/.git`이면 그 부모가 본 저장소 뿌리다. 그 밖(작업 폴더 없는 저장소)은 git 폴더 자체를 기준으로 삼는다.
      const root = path.basename(common) === '.git' ? path.dirname(common) : common;
      try { return io.realpathSync.native(root); } catch { return root; }
    }
    if (path.dirname(dir) === dir) return real;
  }
}

export function createProjectScope({now = Date.now, maxAgeMs = DERIVED_MAX_AGE_MS, maxEntries = 4096, io = fs} = {}) {
  // 경로 글자 → {root(풀지 못했으면 null), at(확인한 시각)}. epoch는 기억한 값이 달라질 때마다 오른다(범위 집계의 재사용 키).
  const known = new Map();
  let epoch = 0, oldest = Infinity;
  const stats = {checks: 0};
  const check = text => {
    stats.checks++;
    try { return repoRootOf(text, io); } catch { return null; }
  };
  function lookup(text) {
    const hit = known.get(text);
    if (hit) return hit.root;
    const entry = {root: check(text), at: now()};
    // 요청이 보낸 경로는 임의 글자라 기억에 상한을 둔다. 넘치면 가장 먼저 넣은 것부터 버린다.
    if (known.size >= maxEntries) known.delete(known.keys().next().value);
    known.set(text, entry);
    oldest = Math.min(oldest, entry.at);
    return entry.root;
  }
  return {
    // 보낸 경로: 풀지 못하면 null(아무것도 맞추지 않는다).
    request: text => lookup(text),
    // 기록에 적힌 경로: 풀지 못하면(폴더가 사라짐) 적힌 글자 그대로를 기준으로 삼는다.
    record: text => lookup(text) ?? text,
    // 기억한 지 maxAgeMs가 지난 경로만 다시 확인한다. 값이 달라졌으면 epoch가 오른다.
    refresh() {
      const time = now();
      if (time - oldest < maxAgeMs) return epoch;
      oldest = Infinity;
      for (const [text, entry] of known) {
        if (time - entry.at >= maxAgeMs) {
          const root = check(text);
          if (root !== entry.root) epoch++;
          entry.root = root;entry.at = time;
        }
        oldest = Math.min(oldest, entry.at);
      }
      return epoch;
    },
    epoch: () => epoch,
    info: () => ({...stats, known: known.size}),
  };
}
