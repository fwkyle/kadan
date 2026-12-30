// Why: 지금 멈춰서 사람이 볼 것이 있는지를 한 줄로 본다. 감시기가 써 둔 파일 하나만 읽는다.
// 원장(SQLite)·대시보드·tmux·창 설정은 열지 않는다. 파일이 없거나 깨져도 끝값은 0이고 problem 칸에 이유를 적는다.
// 비용: 파일 1개(수 KB) 읽기. 원장이 10배여도 그대로다.
import {readStoppedStatus} from '../watch-stopped-store.mjs';
import {durationText} from '../watch-stopped-text.mjs';

export const STOPPED_USAGE = '사용법: kadan stopped [--json] — 30분 넘게 멈춘 레포·역할을 보여 준다. '
  + '감시기가 남긴 기록 파일만 읽는다. --json은 한 줄 JSON이고, 기록을 못 읽으면 problem 칸에 이유를 적는다';
const KNOWN_FLAGS = new Set(['json', 'help']);

function lines(status, now) {
  const rows = [];
  const age = status.checkedAt === null ? null : now - Date.parse(status.checkedAt);
  if (status.problem) rows.push(`확인 못 함: ${status.problem}`);
  if (age !== null && age > status.staleAfterSec * 1000) {
    rows.push(`기록이 ${durationText(age)} 전 것입니다. 감시기가 켜져 있는지 확인하세요`);
  }
  for (const item of status.items) {
    rows.push(`${item.text} — ${durationText(now - Date.parse(item.since))} 전부터, 알림 ${item.alertSeq}번`);
  }
  for (const {repo, reason} of status.unreadable) rows.push(`읽지 못함: ${repo === '*' ? '전체' : repo} (${reason})`);
  return rows.length ? rows.join('\n') : '멈춘 곳이 없습니다';
}

// 반환: 출력할 글. 모르는 옵션(--jsno 같은 오타)과 인자는 사용법 오류(종료 2)로 던진다.
export function cmdStopped(argv, flags, {home, env = process.env, now = Date.now()} = {}) {
  const unknown = Object.keys(flags).find(name => !KNOWN_FLAGS.has(name));
  if (unknown || argv.length) {
    const error = new Error(unknown ? `알 수 없는 옵션: --${unknown}. ${STOPPED_USAGE}` : STOPPED_USAGE);
    error.exitCode = 2;
    throw error;
  }
  if (flags.help) return STOPPED_USAGE;
  const status = readStoppedStatus(home ?? env.KADAN_HOME);
  return flags.json ? JSON.stringify(status) : lines(status, now);
}
