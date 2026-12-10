import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {createDatabase} from '../src/storage.mjs';
import {appendLedger, readLedger} from '../src/ledger.mjs';

// 2026-12-10 실측: 감독 관찰AI의 보고가 6시간 동안 매번 responsibility-changed로 버려졌다. 책임 지문의 업무 정렬이 실행 환경의
// 기본 언어(LANG/LC_ALL)를 따라서, 요청을 만든 감시기(en-US)와 보고를 받는 `kadan watch-report`(감시AI의 로그인 셸, ko-KR)가
// 같은 원장에서 다른 지문을 냈다. 여기서는 같은 원장을 두 언어의 별도 프로세스가 읽어 지문이 같은지 본다.
const parents = new Map([['w-감독', '@user'], ['a-작업자', 'w-감독'], ['가-작업자', 'w-감독']]);
const cards = [
  {id: 'a', key: 'w/a', role: 'a-작업자', board: 'w', status: 'assigned', workType: 'execution'},
  {id: '가', key: 'w/가', role: '가-작업자', board: 'w', status: 'assigned', workType: 'execution'},
];

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-resp-locale-'));
  createDatabase(home);
  fs.writeFileSync(path.join(home, 'storage.json'), JSON.stringify({version: 1, backend: 'sqlite'}));
  for (const [i, role] of ['w-감독', 'a-작업자', '가-작업자'].entries()) {
    appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: i + 1}, home);
  }
  appendLedger({kind: 'send', role: 'a-작업자', taskId: 'a'}, home);
  appendLedger({kind: 'send', role: '가-작업자', taskId: '가'}, home);
  return home;
}

const WATCH_REPORT = pathToFileURL(path.resolve('src/watch-report.mjs')).href;
const childScript = body => `
  import {WatchReports} from ${JSON.stringify(WATCH_REPORT)};
  const cards = ${JSON.stringify(cards)}, parents = new Map(${JSON.stringify([...parents])});
  const reports = new WatchReports({home: process.env.KADAN_HOME, floor: {list: () => []}, send: () => {},
    readCards: () => cards, readWorks: () => []});
  ${body}`;
// 부모 시험 프로세스의 언어(LANG/LC_ALL)를 물려받지 않도록 요청·제출 모두 지정한 언어의 별도 프로세스로 돌린다
// (한국어 셸에서 돌려도 요청과 제출이 같은 언어가 되어 수정 전 코드가 통과하는 거짓 초록을 막는다).
function runIn(locale, home, body) {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', childScript(body)], {
    encoding: 'utf8', env: {...process.env, KADAN_HOME: home, LC_ALL: locale, LANG: locale},
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim().split('\n').at(-1));
}
const requestIn = (locale, home) => runIn(locale, home, `
  const request = reports.request({source: 'supervisor-health', role: 'w-감독', parents});
  console.log(JSON.stringify({requestId: request?.requestId ?? null, responsibility: request?.responsibility ?? null}));`);

function submitIn(locale, home, requestId) {
  return runIn(locale, home, `
    const {accepted, staleReason, notify} = reports.submit(${JSON.stringify(requestId)}, '정체', '언어 시험');
    console.log(JSON.stringify({accepted, staleReason: staleReason ?? null, notify}));`);
}

test('책임 지문은 실행 환경의 언어와 상관없다: 어느 언어가 만든 요청이든 다른 언어 프로세스가 정상 접수한다', () => {
  for (const [requestLocale, submitLocale] of [['en_US.UTF-8', 'ko_KR.UTF-8'], ['C', 'ko_KR.UTF-8'], ['ko_KR.UTF-8', 'en_US.UTF-8']]) {
    const home = fixture();
    const request = requestIn(requestLocale, home);
    assert.ok(request.requestId, '감독 관찰 요청이 만들어져야 한다');
    assert.deepEqual(submitIn(submitLocale, home, request.requestId), {accepted: true, staleReason: null, notify: true},
      `${requestLocale} 요청 → ${submitLocale} 제출`);
  }
});

test('같은 원장의 책임 지문은 언어마다 같다', () => {
  const home = fixture();
  const fingerprints = ['en_US.UTF-8', 'C', 'ko_KR.UTF-8'].map(locale => requestIn(locale, home).responsibility);
  assert.ok(fingerprints[0]);
  assert.deepEqual(new Set(fingerprints).size, 1, fingerprints.join(' / '));
});

test('책임이 실제로 바뀌었으면 어느 언어에서든 오래된 보고로 거절한다', () => {
  for (const [requestLocale, submitLocale] of [['en_US.UTF-8', 'ko_KR.UTF-8'], ['ko_KR.UTF-8', 'en_US.UTF-8']]) {
    const home = fixture();
    const request = requestIn(requestLocale, home);
    // 요청 뒤에 감독 세션이 새로 시작되면 세대가 바뀐 것이다.
    appendLedger({kind: 'start', role: 'w-감독', session: 'kadan-w-감독', panePid: 99}, home);
    assert.equal(readLedger(home).filter(e => e.kind === 'start' && e.session === 'kadan-w-감독').length, 2);
    assert.deepEqual(submitIn(submitLocale, home, request.requestId),
      {accepted: false, staleReason: 'responsibility-changed', notify: false}, `${requestLocale} → ${submitLocale}`);
  }
});
