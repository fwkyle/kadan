// 실제 대시보드 서버를 시험과 다른 프로세스로 띄운다. 같은 프로세스에 두면 서버가 막히는 동안 시험의 시계·요청도 같이 멈춰
// 막힘을 잴 수 없다. 사용: node wall-server-child.mjs <홈>. 127.0.0.1 임의 포트에 열고 첫 줄에 "PORT <번호>"를 출력한다.
import {createDashboardMailReader} from '../../src/dashboard-mail-reader.mjs';
import {createWallServer} from '../../src/wall.mjs';

const home = process.argv[2];
// 요청자 우편은 실제로 보내지 않는다.
const server = createWallServer(() => { throw new Error('화면 수집 없음'); },
  {home, warmAfterMs: 0, notify: () => ({delivered: true}), loadMail: createDashboardMailReader(home)});
server.listen(0, '127.0.0.1', () => console.log(`PORT ${server.address().port}`));
process.on('SIGTERM', () => { server.closeAllConnections();server.close(() => process.exit(0)); });
