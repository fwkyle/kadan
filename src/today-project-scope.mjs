// Why: '오늘' 패널은 "열어 둔 프로젝트 폴더"로 업무를 거른다. 보낸 경로와 기록에 적힌 저장소 경로를 같은 함수로
// 본 저장소 뿌리에 맞춰야, 본 저장소·그 worktree·하위 폴더 어느 것을 열어도 같은 업무가 잡힌다.
// 60초마다 오는 요청이라 git 하위 프로세스를 띄우지 않는다: `.git`(폴더 또는 파일)과 worktree의 `commondir` 파일만 읽는다.
// 경로 글자 → 뿌리를 프로세스 안에 기억하고 maxAgeMs마다만 파일 시스템을 다시 확인한다.
// 경로 수가 10배여도 변경 없는 요청은 기억만 읽는다. 다시 확인하는 비용은 기억한 경로 수에 비례한다(maxAgeMs에 한 번).
import fs from 'node:fs';
import path from 'node:path';
import {DERIVED_MAX_AGE_MS} from './wall-snapshot-cache.mjs';

// 폴더에서 위로 올라가며 `.git`을 찾아 저장소의 기준 경로를 돌려준다. git 저장소 밖이면 그 폴더의 실제 경로 그대로다.
// 기준은 공통 git 폴더다: 공통 폴더가 `<본 저장소>/.git`이면 그 부모(본 저장소 뿌리)이고, 그 밖
// (메타데이터를 작업 폴더 밖에 둔 저장소·작업 폴더 없는 저장소·서브모듈)이면 공통 폴더 자체다.
// 그래서 본 작업 폴더와 그 worktree가 늘 같은 값으로 모인다. 돌려준 값은 맞대는 데만 쓰고 응답에 싣지 않는다.
// 폴더가 없거나 읽을 수 없으면 던진다.
export function repoRootOf(folder, io = fs) {
  let real = io.realpathSync.native(folder);
  if (!io.statSync(real).isDirectory()) real = path.dirname(real);
  for (let dir = real; ; dir = path.dirname(dir)) {
    const marker = path.join(dir, '.git');
    const stat = io.statSync(marker, {throwIfNoEntry: false});
    if (stat?.isDirectory()) return dir;
    if (stat?.isFile()) {
      // `.git`이 파일이면 "gitdir: <경로>" 한 줄이다(worktree, 메타데이터를 밖에 둔 본 작업 폴더, 서브모듈).
      const gitDir = path.resolve(dir, io.readFileSync(marker, 'utf8').replace(/^gitdir:\s*/, '').trim());
      // worktree의 git 폴더에는 공통 폴더를 가리키는 commondir가 있다. 없으면 그 git 폴더가 곧 공통 폴더다.
      let common = gitDir;
      try {
        common = path.resolve(gitDir, io.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
      } catch { /* commondir 없음 */ }
      const root = path.basename(common) === '.git' ? path.dirname(common) : common;
      try { return io.realpathSync.native(root); } catch { return root; }
    }
    if (path.dirname(dir) === dir) return real;
  }
}

export function createProjectScope({now = Date.now, maxAgeMs = DERIVED_MAX_AGE_MS, maxEntries = 4096, io = fs} = {}) {
  // 경로 글자 → {root(풀지 못했으면 null), at(확인한 시각)}. 보낸 경로와 기록 경로를 따로 기억한다:
  // 보낸 경로는 임의 글자라 밀려나도 되지만(다시 풀면 그 요청의 범위가 정해질 뿐이다), 기록 경로의 풀이는
  // 기억해 둔 범위 집계에 들어 있어서 달라지면 집계를 다시 해야 한다.
  // epoch는 그 "달라졌을 수 있음"을 알리는 세대다(범위 집계의 재사용 키). 다시 확인한 값이 달라졌을 때,
  // 그리고 기록 경로가 상한에 밀려 기억에서 빠질 때 오른다(빠진 경로는 다시 풀 때 앞 값과 견줄 수 없다).
  const requests = new Map(), records = new Map();
  let epoch = 0, oldest = Infinity, newest = -Infinity;
  const stats = {checks: 0};
  const check = text => {
    stats.checks++;
    try { return repoRootOf(text, io); } catch { return null; }
  };
  function lookup(known, text, onEvict) {
    const hit = known.get(text);
    if (hit) return hit.root;
    // 같은 글자를 다른 쪽이 이미 기억하고 있으면 그 풀이를 같이 쓴다(보낸 경로와 기록 경로가 같은 글자면 늘 같은 값).
    const entry = (known === requests ? records : requests).get(text) ?? {root: check(text), at: now()};
    // 상한을 넘으면 가장 먼저 넣은 것부터 버린다.
    if (known.size >= maxEntries) { known.delete(known.keys().next().value);onEvict?.(); }
    known.set(text, entry);
    oldest = Math.min(oldest, entry.at);newest = Math.max(newest, entry.at);
    return entry.root;
  }
  return {
    // 보낸 경로: 풀지 못하면 null(아무것도 맞추지 않는다).
    request: text => lookup(requests, text),
    // 기록에 적힌 경로: 풀지 못하면(폴더가 사라짐) 적힌 글자 그대로를 기준으로 삼는다.
    record: text => lookup(records, text, () => { epoch++; }) ?? text,
    // 기억한 지 maxAgeMs가 지난 경로만 다시 확인한다. 값이 달라졌으면 epoch가 오른다.
    refresh() {
      const time = now();
      // 시계가 뒤로 갔으면 기억한 시각을 믿을 수 없다. 모두 다시 확인한다.
      const backward = newest > time;
      if (!backward && time - oldest < maxAgeMs) return epoch;
      oldest = Infinity;newest = -Infinity;
      for (const known of [requests, records]) {
        for (const [text, entry] of known) {
          if (backward || time - entry.at >= maxAgeMs) {
            const root = check(text);
            if (root !== entry.root) epoch++;
            entry.root = root;entry.at = time;
          }
          oldest = Math.min(oldest, entry.at);newest = Math.max(newest, entry.at);
        }
      }
      return epoch;
    },
    epoch: () => epoch,
    info: () => ({...stats, known: requests.size + records.size}),
  };
}
