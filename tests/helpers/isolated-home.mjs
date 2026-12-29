// 시험이 진짜 원장(~/.kadan)을 건드리지 않게 한다. guardedSend 등은 KADAN_HOME이 없으면 기본 폴더의 원장을
// 쓰기 잠금으로 연다 — 기록 함수를 가짜로 넣어도 잠금은 진짜였다(2026-09-24: 진짜 원장이 바쁠 때 시험이 대기 한도
// 15초를 기다리다 실패했고, 시험 실행이 운영 중인 원장의 잠금 경쟁에도 끼어들었다). 파일의 첫 import로 둔다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-test-home-'));
process.env.KADAN_HOME = home;
// 자기가 만든 홈만 시험 프로세스가 끝날 때 지운다(다시 만들 수 있는 임시 폴더, 2026-10-16 누수).
// tmux kill-server가 돌아온 뒤에도 화면 기록 자식(split)이 홈에 쓰고 있을 수 있다. 그때 지우다 ENOTEMPTY로 실패한 적이
// 한 번 있어(2026-12-24 solo-profile-cli) 다시 지운다. 늘 겹친다는 뜻은 아니다.
// Node 24는 회차 * retryDelay를 초 단위로 내려 기다린다. 1000보다 작으면 앞쪽 회차가 0초가 된다.
// 끝까지 못 지울 때 실측(v24.20.0): 20회×10ms·10회×50ms는 1ms 안팎, 3회×500ms는 4초, 3회×1000ms는 10초(1+2+3+4).
process.once('exit', () => fs.rmSync(home, {recursive: true, force: true, maxRetries: 3, retryDelay: 1000}));
delete process.env.KADAN_LITE_HOME;
// `node tests/x.test.mjs`로 직접 돌려도 시험이 띄운 자식(src/cli.mjs 등)이 저장 관문(src/test-home-guard.mjs)에 걸리게 표시를 물려준다.
// 자식은 주 스크립트가 시험 파일이 아니어서 이 표시로만 알 수 있다. npm test에서는 tests/run.mjs가 이미 같은 값을 넣는다.
process.env.KADAN_TEST_RUN = '1';
// 사용자 우편함 편지의 OS 알림을 시험 중에는 끈다(2026-10-07).
process.env.KADAN_NOTIFY = 'off';
