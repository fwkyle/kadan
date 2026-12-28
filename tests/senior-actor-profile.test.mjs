import "./helpers/isolated-home.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {appendLedger} from '../src/ledger.mjs';
import {isConductorActor} from '../src/actors.mjs';
import {superProfiles} from '../src/super-role.mjs';
import {seniorCommand, seniorCleanupCommand} from '../src/senior.mjs';

// senior(자문·세션 정리) 허용 행위자 = 이름 규칙(…감독·…슈퍼감독·-N) 또는 최신 start 프로필 super·conductor 또는 사용자.
// 이름 꼴: A x-슈퍼감독 / A' x-감독·x-감독-2 / B x-슈퍼 / C x-지휘·총괄. 시험용 이름만 쓴다(운영 역할명 금지).
const NAMED = ['x-슈퍼감독', 'x-감독', 'x-감독-2'], OTHER = ['x-슈퍼', 'x-지휘', '총괄'];
const GATE = /명의로만 부른다/;
const newHome = profile => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-senior-actor-'));
  for (const role of [...NAMED, ...OTHER]) appendLedger({kind: 'start', role, session: `kadan-${role}`, ...(profile ? {roleProfile: profile} : {})}, home);
  return home;
};
// 문 앞(허용 검사)에서 막혔는지. 허용된 이름은 뒤에서 다른 이유(카드 없음 등)로 던지거나 그냥 돌려준다.
const blocked = async fn => { try { await fn(); return false; } catch (error) { return GATE.test(error.message); } };
const advise = (home, by) => () => seniorCommand(['kadan/none'], {question: '질문'}, {home, by, env: {PATH: process.env.PATH}, readSettings: () => ({}), spawn: () => { throw new Error('호출하면 안 된다'); }});
const cleanup = (home, by) => () => seniorCleanupCommand(['cleanup'], {'dry-run': true}, {home, by, env: {PATH: process.env.PATH}});

const table = {
  'S1 super': ['super', true, true],
  'S2 conductor': ['conductor', true, true],
  'S3 worker': ['worker', true, false],
  'S3 reviewer': ['reviewer', true, false],
  'S3 secretary': ['secretary', true, false],
  'S4 프로필 기록 없음': [undefined, true, false],
};
for (const [label, [profile, namedOk, otherOk]] of Object.entries(table)) {
  test(`${label}: 정리·자문 두 곳 모두 — 이름 꼴 A·A'는 ${namedOk ? '허용' : '거절'}, B·C는 ${otherOk ? '허용' : '거절'}`, async () => {
    const home = newHome(profile);
    for (const [names, ok] of [[NAMED, namedOk], [OTHER, otherOk]]) {
      for (const by of names) {
        assert.equal(await blocked(advise(home, by)), !ok, `자문 ${by}`);
        assert.equal(await blocked(cleanup(home, by)), !ok, `정리 ${by}`);
      }
    }
  });
}

test('S4 원장을 못 읽음·원장 없는 홈: 이름 규칙만(A·A\' 허용, B·C 거절)', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-senior-actor-empty-'));
  for (const by of NAMED) assert.equal(await blocked(advise(home, by)), false, by);
  for (const by of OTHER) assert.equal(await blocked(advise(home, by)), true, by);
  for (const profiles of [null, () => null]) {
    assert.equal(isConductorActor('x-감독', profiles), true);
    assert.equal(isConductorActor('x-슈퍼', profiles), false);
  }
});

test('S5 사용자 행위자는 허용(불변), 프로필 기록이 있어도 감독 행위자로는 세지 않는다', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-senior-actor-user-'));
  for (const by of ['사람', '사용자', '@user']) {
    assert.equal(await blocked(advise(home, by)), false, by);
    assert.equal(await blocked(cleanup(home, by)), false, by);
  }
  const profiles = superProfiles(['사람', '사용자', '@user'].map(role => ({kind: 'start', role, roleProfile: 'super'})));
  for (const by of ['사람', '사용자', '@user']) assert.equal(isConductorActor(by, profiles), false, by);
});

test('프로필 super·conductor만 새 길이다: 마지막 프로필이 worker로 바뀌면 B·C는 다시 거절, 작업자 이름은 끝까지 거절', async () => {
  const home = newHome('conductor');
  assert.equal(await blocked(advise(home, 'x-슈퍼')), false);
  for (const role of [...NAMED, ...OTHER]) appendLedger({kind: 'start', role, session: `kadan-${role}`, roleProfile: 'worker'}, home);
  assert.equal(await blocked(advise(home, 'x-슈퍼')), true);
  assert.equal(await blocked(advise(home, 'x-감독')), false, '이름 규칙은 불변');
  for (const by of ['작업자', 'x-작업자', 'x-검수자']) assert.equal(await blocked(advise(home, by)), true, by);
});
