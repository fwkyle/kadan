// agy 로그인 상태를 로그 파일만으로 읽는 판정. 계정은 가짜 주소(example.invalid)이고 줄 모양만 실제 로그(Antigravity CLI 1.5.20)를 따른다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {agyLoginState, secretaryAutoRestoreGuard, LOGIN_MAX_AGE_MS} from '../src/agy-login.mjs';

const local = (...parts) => new Date(...parts).getTime();
const NOW = local(2030, 2, 5, 18, 0, 0);
const stamp = hms => `I0305 ${hms}.123456    1001 `;
const notLoggedIn = hms => `${stamp(hms)}errorreport.go:57] error getting token source: You are not logged into Antigravity.`;
const loaded = hms => `${stamp(hms)}keyring.go:64] keyringAuth: loaded token, expiry=2030-03-05 19:00:00.804105 +0900 KST expired=false`;
const viaKeyring = hms => `${stamp(hms)}auth.go:120] ChainedAuth: authenticated via keyring (effective: keyring)`;
const auth = hms => `${stamp(hms)}server_oauth.go:226] OAuth: authenticated successfully as a@example.invalid`;
const refreshed = hms => `${stamp(hms)}browser.go:265] token refreshed, new expiry=2030-03-05 19:00:00.30001 +0900 KST m=+1.0`;
const loggingOut = hms => `${stamp(hms)}auth_manager.go:88] Logging out current user`;
const flowStart = hms => `${stamp(hms)}auth_manager.go:40] Starting OAuth authentication flow`;
const acquired = hms => `${stamp(hms)}browser.go:145] consumerOAuth: token acquired, expiry=2030-03-05 19:00:00.17001 +0900 KST m=+1.0`;
const noise = n => Array.from({length: n}, (_, i) => `${stamp('17:59:00')}http_helpers.go:748] URL: https://example.invalid/v1 Trace: 0x${i}`);
const startup = hms => [notLoggedIn(hms), loaded(hms), viaKeyring(hms), auth(hms)];

// files: {이름: {lines, mtime(ms)}}. 고친 시각은 시험이 정한다(판정은 고친 시각이 늦은 파일부터 읽는다).
function logDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-login-'));
  for (const [name, {lines, mtime}] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, lines.join('\n') + '\n');
    fs.utimesSync(file, mtime / 1000, mtime / 1000);
  }
  return dir;
}
const state = (files, options = {}) => agyLoginState({logDir: logDir(files), now: NOW, ...options});

test('로그인됨: 시작 때의 "로그인돼 있지 않다" 한 줄 뒤에 저장소 인증이 있으면 마지막 줄이 근거다', () => {
  const result = state({'cli-20300305_170000.log': {lines: [...startup('17:00:00'), ...noise(50)], mtime: local(2030, 2, 5, 17, 59, 0)}});
  assert.deepEqual(result, {state: 'logged-in', atMs: local(2030, 2, 5, 17, 0, 0) + 123.456});
  const later = state({'cli-20300305_120000.log': {lines: [...startup('12:00:00'), ...noise(5), refreshed('17:30:00'), ...noise(5)],
    mtime: local(2030, 2, 5, 17, 59, 0)}});
  assert.equal(later.state, 'logged-in');
  assert.equal(Math.floor(later.atMs), local(2030, 2, 5, 17, 30, 0) + 123);
});

test('로그아웃: 가장 늦은 인증 줄이 로그아웃·미로그인·브라우저 흐름 시작이면 닫는다', () => {
  for (const tail of [[loggingOut('17:10:00'), notLoggedIn('17:10:01')], [loggingOut('17:10:00')], [loggingOut('17:10:00'), flowStart('17:10:05')]]) {
    const result = state({'cli-20300305_170000.log': {lines: [...startup('17:00:00'), ...tail, ...noise(3)], mtime: local(2030, 2, 5, 17, 20, 0)}});
    assert.equal(result.state, 'logged-out');
  }
  // 다시 브라우저 로그인을 마쳤으면 로그인됨이다.
  const back = state({'cli-20300305_170000.log': {lines: [...startup('17:00:00'), loggingOut('17:10:00'), flowStart('17:10:05'),
    acquired('17:11:00'), auth('17:11:00')], mtime: local(2030, 2, 5, 17, 20, 0)}});
  assert.equal(back.state, 'logged-in');
});

test('여러 로그: 줄의 시각이 가장 늦은 것이 이긴다(다른 프로세스가 나중에 로그아웃했으면 닫는다)', () => {
  const result = state({
    'cli-20300305_100000.log': {lines: [...startup('10:00:00'), refreshed('17:40:00')], mtime: local(2030, 2, 5, 17, 55, 0)},
    'cli-20300305_174500.log': {lines: [...startup('17:45:00'), loggingOut('17:50:00')], mtime: local(2030, 2, 5, 17, 50, 0)},
  });
  assert.equal(result.state, 'logged-out');
  const reverse = state({
    'cli-20300305_100000.log': {lines: [...startup('10:00:00'), loggingOut('16:00:00')], mtime: local(2030, 2, 5, 16, 0, 0)},
    'cli-20300305_170000.log': {lines: startup('17:00:00'), mtime: local(2030, 2, 5, 17, 30, 0)},
  });
  assert.equal(reverse.state, 'logged-in');
});

test('이미 찾은 줄보다 고친 시각이 앞선 파일과 하루 넘게 묵은 파일은 열지 않는다', () => {
  const dir = logDir({'cli-20300305_170000.log': {lines: startup('17:00:00'), mtime: local(2030, 2, 5, 17, 30, 0)}});
  // 열면 읽기 오류가 나는 것(폴더)을 앞선 시각의 로그 자리에 둔다. 열지 않으면 판정에 끼지 않는다.
  for (const [name, mtime] of [['cli-20300305_090000.log', local(2030, 2, 5, 9, 0, 0)], ['cli-20300301_090000.log', local(2030, 2, 1, 9, 0, 0)]]) {
    fs.mkdirSync(path.join(dir, name));
    fs.utimesSync(path.join(dir, name), mtime / 1000, mtime / 1000);
  }
  assert.equal(agyLoginState({logDir: dir, now: NOW}).state, 'logged-in');
  // 같은 폴더라도 최근 것이면 열고, 읽지 못하면 모름이다(닫는 쪽).
  fs.utimesSync(path.join(dir, 'cli-20300305_090000.log'), local(2030, 2, 5, 17, 45, 0) / 1000, local(2030, 2, 5, 17, 45, 0) / 1000);
  assert.deepEqual(agyLoginState({logDir: dir, now: NOW}), {state: 'unknown', why: 'log-unreadable'});
});

test('살아 있는 agy가 여럿이면 최근에 고쳐진 로그가 그만큼 많다: 기본 상한 안에서 모두 읽고 판정한다(2026-12-01 운영에서 떠 있는 agy 11개, 옛 상한 8에서는 판단 불가였다)', () => {
  // 프로세스마다 로그 하나, 모두 방금까지 쓰였고 마지막 인증 줄(시간마다 갱신)은 각자 다른 시각이다.
  const live = Object.fromEntries(Array.from({length: 12}, (_, i) => [`cli-20300305_09${String(i).padStart(2, '0')}00.log`,
    {lines: [...startup(`09:${String(i).padStart(2, '0')}:00`), refreshed(`17:${String(10 + i).padStart(2, '0')}:00`), ...noise(20)],
      mtime: NOW - 1000 * i}]));
  const result = state(live);
  assert.equal(result.state, 'logged-in');
  assert.equal(Math.floor(result.atMs), local(2030, 2, 5, 17, 21, 0) + 123, '가장 늦은 갱신 줄');
  // 그 가운데 하나가 방금 로그아웃했으면 닫는다.
  live['cli-20300305_090500.log'].lines.push(loggingOut('17:40:00'));
  assert.equal(state(live).state, 'logged-out');
});

test('동률: 서로 다른 로그의 마지막 인증 줄이 같은 시각이고 로그인·로그아웃이 엇갈리면 파일을 고친 순서와 무관하게 판단 불가다', () => {
  // 두 파일의 내용은 그대로 두고 고친 시각(읽는 순서)만 바꾼다. 어느 순서로도 로그인됨이 나오면 안 된다.
  const login = {lines: startup('17:00:00')}, logout = {lines: [...startup('16:00:00'), loggingOut('17:00:00')]};
  const older = local(2030, 2, 5, 17, 10, 0), newer = local(2030, 2, 5, 17, 20, 0);
  for (const [loginMtime, logoutMtime] of [[newer, older], [older, newer], [newer, newer]]) {
    const dir = logDir({'cli-20300305_170000.log': {...login, mtime: loginMtime}, 'cli-20300305_160000.log': {...logout, mtime: logoutMtime}});
    assert.deepEqual(agyLoginState({logDir: dir, now: NOW}), {state: 'unknown', why: 'conflicting-evidence'});
    const verdict = secretaryAutoRestoreGuard({harness: 'agy'}, {loginState: () => agyLoginState({logDir: dir, now: NOW})});
    assert.deepEqual([verdict.ok, verdict.reason], [false, 'agy-login-conflicting-evidence']);
    assert.match(verdict.message, /같은 시각의 로그인·로그아웃 기록이 엇갈림/);
  }
  // 파일 셋: 엇갈린 둘 사이에 같은 시각의 로그인이 하나 더 있어도 닫는다.
  const three = {'cli-20300305_170000.log': {...login, mtime: newer}, 'cli-20300305_160000.log': {...logout, mtime: newer - 1000},
    'cli-20300305_165900.log': {lines: [...startup('16:59:00'), refreshed('17:00:00')], mtime: older}};
  assert.equal(state(three).why, 'conflicting-evidence');
});

test('동률이어도 엇갈리지 않으면 그대로 판정하고, 더 늦은 줄이 있으면 그 줄이 답이다', () => {
  const both = (a, b) => ({'cli-20300305_170000.log': {lines: a, mtime: local(2030, 2, 5, 17, 20, 0)},
    'cli-20300305_160000.log': {lines: b, mtime: local(2030, 2, 5, 17, 10, 0)}});
  assert.equal(state(both(startup('17:00:00'), [...startup('16:00:00'), refreshed('17:00:00')])).state, 'logged-in');
  assert.equal(state(both([...startup('16:30:00'), loggingOut('17:00:00')], [...startup('16:00:00'), loggingOut('17:00:00')])).state, 'logged-out');
  // 17:00에 엇갈린 두 줄보다 늦은 줄(17:05 갱신 / 17:05 로그아웃)이 세 번째 파일에 있으면 엇갈림은 풀린다.
  const tied = both(startup('17:00:00'), [...startup('16:00:00'), loggingOut('17:00:00')]);
  for (const [tail, want] of [[refreshed('17:05:00'), 'logged-in'], [loggingOut('17:05:00'), 'logged-out']]) {
    for (const mtime of [local(2030, 2, 5, 17, 30, 0), local(2030, 2, 5, 17, 6, 0)]) {
      assert.equal(state({...tied, 'cli-20300305_150000.log': {lines: [...startup('15:00:00'), tail], mtime}}).state, want);
    }
  }
});

test('모름: 로그 폴더 없음·최근 근거 없음·오래된 근거·읽기 상한·최근 로그가 너무 많음', () => {
  assert.deepEqual(agyLoginState({logDir: path.join(os.tmpdir(), 'agy-login-none', 'x'), now: NOW}), {state: 'unknown', why: 'log-dir-unreadable'});
  assert.deepEqual(state({}), {state: 'unknown', why: 'no-recent-evidence'});
  // 하루 넘게 agy를 쓰지 않았다: 파일이 묵었으면 열지 않고, 파일은 최근에 고쳐졌어도 마지막 로그인 줄이 묵었으면 근거가 아니다.
  assert.deepEqual(state({'cli-20300303_170000.log': {lines: ['I0303 17:00:00.000000 1 auth.go:1] ChainedAuth: authenticated via keyring'],
    mtime: NOW - LOGIN_MAX_AGE_MS - 60_000}}), {state: 'unknown', why: 'no-recent-evidence'});
  assert.deepEqual(state({'cli-20300303_170000.log': {lines: ['I0303 17:00:00.000000 1 auth.go:1] ChainedAuth: authenticated via keyring', ...noise(3)],
    mtime: NOW - 60_000}}), {state: 'unknown', why: 'evidence-too-old'});
  // 인증 줄이 읽기 상한 밖(파일 앞쪽)에 있으면 추측하지 않는다.
  assert.deepEqual(state({'cli-20300305_170000.log': {lines: [...startup('17:00:00'), ...noise(4000)], mtime: NOW - 60_000}},
    {fileBudget: 64 * 1024}), {state: 'unknown', why: 'read-budget'});
  // 인증 줄이 하나도 없는 최근 로그가 상한보다 많으면 모름이다.
  const many = Object.fromEntries(Array.from({length: 3}, (_, i) => [`cli-20300305_17000${i}.log`, {lines: noise(2), mtime: NOW - 60_000 - i}]));
  assert.deepEqual(state(many, {maxFiles: 2}), {state: 'unknown', why: 'too-many-recent-logs'});
  assert.deepEqual(state(many), {state: 'unknown', why: 'no-recent-evidence'});
});

test('비서 자동 복원 가드: agy만 로그를 보고, 로그인됨이 아니면 띄우지 않게 한다', () => {
  let asked = 0;
  const loginState = value => () => { asked += 1; return value; };
  for (const harness of ['codex', 'claude', 'devin', null]) {
    assert.deepEqual(secretaryAutoRestoreGuard({harness}, {loginState: loginState({state: 'logged-out'})}), {ok: true});
  }
  assert.equal(asked, 0, '다른 실행기는 로그를 읽지 않는다');
  assert.deepEqual(secretaryAutoRestoreGuard({harness: 'agy'}, {loginState: loginState({state: 'logged-in', atMs: 1})}), {ok: true});
  const out = secretaryAutoRestoreGuard({harness: 'agy'}, {loginState: loginState({state: 'logged-out', atMs: 1})});
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'agy-login-logged-out');
  assert.match(out.message, /agy 비서를 자동으로 다시 띄우지 않았습니다.*로그아웃 상태.*kadan up/);
  const unknown = secretaryAutoRestoreGuard({harness: 'agy'}, {loginState: loginState({state: 'unknown', why: 'evidence-too-old'})});
  assert.deepEqual([unknown.ok, unknown.reason], [false, 'agy-login-evidence-too-old']);
  const thrown = secretaryAutoRestoreGuard({harness: 'agy'}, {loginState: () => { throw new Error('x'); }});
  assert.deepEqual([thrown.ok, thrown.reason], [false, 'agy-login-log-unreadable']);
  assert.equal(asked, 3);
});
