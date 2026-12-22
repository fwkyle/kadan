// 격리 포트의 관제 서버를 별도 프로세스로 띄운다. 미처리 거절이면 이 프로세스가 죽으므로 부모가 종료 코드로 확인한다.
// 부모가 {fault}를 보내면 다음 요청 한 번만 고장 낸다: 'now' = try 밖의 시계 조회 실패, 'end' = 헤더를 보낸 뒤 본문 쓰기 실패.
import http from 'node:http';
import {createWallServer} from '../../src/wall.mjs';

let fault = null;
const fail = kind => {
  if (fault !== kind) return;
  fault = null;
  throw new Error('내부 비밀 /private/fixture/secret-path');
};
const end = http.ServerResponse.prototype.end;
http.ServerResponse.prototype.end = function (...args) { fail('end'); return end.apply(this, args); };

const snapshot = () => ({center: null, centerError: null, collectedAt: new Date().toISOString(), entries: [],
  ledgerLines: 0, error: null, resources: null, tree: []});
const server = createWallServer(snapshot, {home: process.env.KADAN_HOME, cacheSec: 60,
  now: () => { fail('now'); return Date.now(); }});
process.on('message', message => { fault = message.fault; process.send({armed: fault}); });
process.on('disconnect', () => process.exit(0));
server.listen(0, '127.0.0.1', () => process.send({port: server.address().port}));
