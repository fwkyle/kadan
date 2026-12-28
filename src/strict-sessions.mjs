// 세션 목록의 엄격 조회: 못 읽으면 던진다(실패를 "모두 죽음"으로 읽지 않는다).
// tmux 서버가 아예 없으면 세션이 없다고 확인된 것이라 빈 목록이다(commands/tree-wall.mjs buildWallData와 같은 규칙).
// 주기 창구(오늘 패널 60초·잠재움 목록 5초)가 쓰므로 하위 프로세스는 요청당 1회다: 실패했을 때 tmux를 다시 부르지 않고,
// 그 한 번의 실패 결과를 같은 함수(serverState)로 판정한다. 5초 안에 답이 없으면 모름이다.
import {floor} from './floor.mjs';
import {tmux} from './floor-tmux.mjs';
import {serverState} from './server-restore.mjs';

export function strictSessions() {
  if (floor.name !== 'tmux') return floor.list({strict: true});
  let last = null;
  const run = args => (last = tmux(args, undefined, {timeout: 5000}));
  try { return floor.list({strict: true, run}); }
  catch (error) { if (last && serverState(last) === 'missing') return []; throw error; }
}
