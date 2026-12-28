// 살아 있는 역할에 `kadan start <역할>`을 한 번 더 쳤을 때 원장에 붙는 start 기록(commands/start.mjs의 reusing 길)과 같은 모양을 만든다.
// 명령·대화·검수 대상 칸이 없고, 작업 폴더와 시각은 다시 친 쪽의 것이며, pane PID와 프로필만 그 세대의 것이다.
// 실제 CLI가 남기는 모양과 같은지는 tests/relaunch-records-tmux.test.mjs가 확인한다.
import {buildStartLedgerEntry} from '../../src/cli-start-support.mjs';
import {reuseOfFor} from '../../src/role-conversation.mjs';

export function relaunchRecord(entries, session, {cwd = '/tmp', t = '2026-12-01T00:00:00.000Z', window = 'hidden', rottieTerminalId} = {}) {
  const last = entries.findLast(e => e.kind === 'start' && e.session === session);
  const panePid = last.panePid;
  const reuseOf = reuseOfFor(entries, session, panePid);
  return {t, ...buildStartLedgerEntry({floorName: 'tmux', role: last.role, session, evidence: {panePid}, window, rottieTerminalId, cwd}),
    ...(reuseOf ? {reuseOf} : {}), ...(last.roleProfile ? {roleProfile: last.roleProfile} : {})};
}
