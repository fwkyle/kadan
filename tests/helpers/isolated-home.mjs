// 시험이 진짜 원장(~/.kadan)을 건드리지 않게 한다. guardedSend 등은 KADAN_HOME이 없으면 기본 폴더의 원장을
// 쓰기 잠금으로 연다 — 기록 함수를 가짜로 넣어도 잠금은 진짜였다(2026-09-24: 진짜 원장이 바쁠 때 시험이 대기 한도
// 15초를 기다리다 실패했고, 시험 실행이 운영 중인 원장의 잠금 경쟁에도 끼어들었다). 파일의 첫 import로 둔다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-test-home-'));
process.env.KADAN_HOME = home;
// 자기가 만든 홈만 시험 프로세스가 끝날 때 지운다(다시 만들 수 있는 임시 폴더, 2026-10-16 누수).
// tmux kill-server는 화면 기록 자식(split)이 마지막 조각을 쓰기 전에 돌아온다. 그 사이에 지우면 ENOTEMPTY라 다시 지운다.
// retryDelay는 1000 이상이어야 한다: Node 24는 sleep(회차 * retryDelay / 1000)을 정수로 계산해, 그보다 작으면
// 앞쪽 재시도가 0초로 버려진다(20회×10ms·10회×50ms는 약 5ms 만에 실패, 2026-12-24 실측).
process.once('exit', () => fs.rmSync(home, {recursive: true, force: true, maxRetries: 3, retryDelay: 1000}));
delete process.env.KADAN_LITE_HOME;
// 사용자 우편함 편지의 OS 알림을 시험 중에는 끈다(2026-10-07).
process.env.KADAN_NOTIFY = 'off';
