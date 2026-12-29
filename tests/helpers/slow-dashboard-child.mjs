// 예열·수집이 오래 걸리는 대시보드를 시험과 다른 프로세스로 띄운다(tests/infra-restart-dashboard.test.mjs).
// 사용: node slow-dashboard-child.mjs <홈> <포트> <화면 폴더> <예열 ms> <수집 ms>
// 실제 서버(createWallServer)를 127.0.0.1에 먼저 열고, 그 뒤 예열 시간 동안 0.3초씩 막았다 양보하기를 되풀이한다.
// 화면 수집(현황 등) 한 번은 <수집 ms> 동안 이벤트 루프를 막는다. 큰 원장의 첫 수집을 흉내 낸 것이다.
import {createWallSnapshotLoader} from '../../src/commands/tree-wall.mjs';
import {createWallServer} from '../../src/wall.mjs';

const [home, port, guiRoot, warmMs, collectMs] = process.argv.slice(2);
if (Number(port) === 8790) throw new Error('운영 대시보드 포트는 쓰지 않는다');
const block = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const real = createWallSnapshotLoader(null, {summaryBodies: true});
const collect = {...real, build: (...given) => { block(Number(collectMs));return real.build(...given); }};
const server = createWallServer(collect, {home, gui: true, guiRoot, cacheSec: 0, warmAfterMs: 3_600_000});
server.on('error', error => { console.error(error.code);process.exit(1); });
server.listen(Number(port), '127.0.0.1', () => {
  console.log('열림');
  const until = Date.now() + Number(warmMs);
  const warm = () => { if (Date.now() < until) { block(300);setTimeout(warm, 5); } };
  setTimeout(warm, 0);
});
