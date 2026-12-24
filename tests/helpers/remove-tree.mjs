// 시험이 만든 임시 폴더를 지운다. 아직 끝나는 중인 자식이 파일을 쓰면 잠깐 기다렸다 다시 지운다.
// 이유: tmux kill-server는 화면 기록 자식(gzip | split)이 마지막 조각을 쓰기 전에 돌아온다. 그 사이에 지우면
// ENOTEMPTY로 실패했다(2026-12-24 solo-profile-cli). rmSync의 maxRetries는 이 오류에서 기다리지 않는다(Node 24.20 실측 1ms).
import fs from 'node:fs';

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// limitMs를 넘겨도 누가 계속 쓰면 그 오류를 그대로 던진다. ENOTEMPTY가 아닌 오류는 기다리지 않는다.
export function removeTree(dir, {limitMs = 5000, stepMs = 20} = {}) {
  const end = Date.now() + limitMs;
  for (;;) {
    try { fs.rmSync(dir, {recursive: true, force: true}); return; } catch (error) {
      if (error.code !== 'ENOTEMPTY' || Date.now() >= end) throw error;
      pause(stepMs);
    }
  }
}
