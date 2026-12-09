import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {appendLedger} from '../src/ledger.mjs';
import {createDashboardRolesReader} from '../src/dashboard-roles.mjs';
import {createWallServer} from '../src/wall.mjs';

function makeHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-roles-api-'));
}

function get(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: reqPath, headers}, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body}));
    });
    req.on('error', reject);
    req.end();
  });
}

test('roles 판독기: 살아 있는 역할·계층·메모리·잠든 역할을 조립하고 증분 스캔을 유지한다', () => {
  const home = makeHome();
  try {
    const hierPath = path.join(home, 'hierarchy.json');
    fs.writeFileSync(hierPath, JSON.stringify({
      'app-슈퍼감독': '@user',
      'app-감독': 'app-슈퍼감독',
      'app-작업자': 'app-감독',
    }));
    appendLedger({t: '2026-12-09T01:00:00.000Z', kind: 'hierarchy', path: hierPath}, home);
    appendLedger({
      t: '2026-12-09T01:01:00.000Z', kind: 'start', role: 'app-슈퍼감독', session: 'kadan-app-슈퍼감독',
      panePid: 1001, roleProfile: 'super', harness: 'claude', model: 'claude-opus-5-5', effort: 'medium', cwd: '/repo/app',
    }, home);
    appendLedger({
      t: '2026-12-09T01:02:00.000Z', kind: 'start', role: 'app-작업자', session: 'kadan-app-작업자',
      panePid: 1002, roleProfile: 'worker', harness: 'claude', model: 'claude-sonnet-5-5', effort: 'high', cwd: '/repo/app',
    }, home);

    let clock = Date.parse('2026-12-09T02:00:00.000Z');
    const reader = createDashboardRolesReader(home, {
      now: () => clock,
      listSessions: () => [
        {session: 'kadan-app-슈퍼감독', alive: true, pid: 1001},
        {session: 'kadan-app-작업자', alive: true, pid: 1002},
      ],
      readProcesses: () => ({
        ok: true, count: 5, rssMb: 410,
        sessions: [
          {session: 'kadan-app-슈퍼감독', count: 2, rssMb: 190},
          {session: 'kadan-app-작업자', count: 3, rssMb: 220},
        ],
      }),
      loadSleeping: () => ({
        sleeping: [{
          role: 'app-잠든감독', session: 'kadan-app-잠든감독', profile: 'conductor',
          parent: 'app-슈퍼감독', sleptAt: '2026-12-09T00:30:00.000Z', runner: 'claude',
          model: 'claude-opus-5-5', wakeable: true, wakeBlock: null, waitingQuestions: 1,
        }],
      }),
    });

    const first = reader();
    assert.equal(first.sessionsOk, true);
    assert.equal(first.processesOk, true);
    assert.deepEqual(first.totals, {live: 2, sleeping: 1, rssMb: 410, processCount: 5});
    assert.equal(first.live.length, 2);
    const worker = first.live.find(r => r.role === 'app-작업자');
    assert.equal(worker.parent, 'app-감독');
    assert.equal(worker.pidState, 'match');
    assert.equal(worker.rssMb, 220);
    assert.equal(first.sleeping.length, 1);
    assert.equal(first.sleeping[0].role, 'app-잠든감독');
    assert.equal(first.sleeping[0].waitingQuestions, 1);

    const scannedBefore = reader.stats.scanned;
    // 변경 없는 재조회 → 0줄 추가 스캔
    clock += 1000;
    reader();
    assert.equal(reader.stats.scanned, scannedBefore);

    // 감시 주기 1줄 추가 → 정확히 1줄만 증분 스캔
    appendLedger({t: '2026-12-09T02:01:00.000Z', kind: 'watch-cycle', by: 'watch'}, home);
    clock += 1000;
    reader();
    assert.equal(reader.stats.scanned, scannedBefore + 1);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('roles 판독기: 세션 조회 실패는 0명으로 위장하지 않고 live=null을 낸다', () => {
  const home = makeHome();
  try {
    const reader = createDashboardRolesReader(home, {
      listSessions: () => { throw new Error('tmux down'); },
    });
    const out = reader();
    assert.equal(out.sessionsOk, false);
    assert.equal(out.live, null);
    assert.equal(out.totals.live, null);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('wall /api/dashboard/roles: loadSnapshot 미호출, ETag 304, cross-site 403', async () => {
  const home = makeHome();
  let snapshotCalls = 0;
  const loadRoles = createDashboardRolesReader(home, {
    listSessions: () => [{session: 'kadan-비서', alive: true, pid: 555}],
    readProcesses: () => ({ok: true, count: 1, rssMb: 120, sessions: [{session: 'kadan-비서', count: 1, rssMb: 120}]}),
    loadSleeping: () => ({sleeping: []}),
  });
  const server = createWallServer(() => { snapshotCalls++; return {}; }, {home, loadRoles});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  try {
    const r1 = await get(port, '/api/dashboard/roles');
    assert.equal(r1.status, 200);
    assert.equal(snapshotCalls, 0);
    const body = JSON.parse(r1.body);
    assert.equal(body.totals.live, 1);
    assert.ok(r1.headers.etag);

    const r2 = await get(port, '/api/dashboard/roles', {'if-none-match': r1.headers.etag});
    assert.equal(r2.status, 304);
    assert.equal(snapshotCalls, 0);

    const r3 = await get(port, '/api/dashboard/roles', {'sec-fetch-site': 'cross-site'});
    assert.equal(r3.status, 403);
  } finally {
    server.close();
    fs.rmSync(home, {recursive: true, force: true});
  }
});
