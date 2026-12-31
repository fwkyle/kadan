// KDN-TODO-537: 선임이 올린 열린 결정은 확정 인계로 책임을 넘겨받은 지금 후임 슈퍼감독도 닫을 수 있다.
// 잠금 직전에 인계·답이 끼어드는 경우는 cli-lock-narrow-recheck.test.mjs의 표가 본다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {appendStream, createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {CardStore} from '../src/card-store.mjs';
import {DecisionStore} from '../src/decisions.mjs';

const S1 = 'p-슈퍼감독', S2 = 'p-슈퍼감독-2', S3 = 'p-슈퍼감독-3', CHIEF = 'p-총괄', PLAIN = 'p-감독';
const REFUSED = /요청자 또는 사용자만 취소/;

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-successor-cancel-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  for (const [role, roleProfile] of [[S1, 'super'], [S2, 'super'], [S3, 'super'], [CHIEF, 'super'], [PLAIN, 'conductor']])
    appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: '4242', roleProfile}, home);
  new CardStore(home).create({repo: 'repo', id: 'a', repoPath: home, body: '# a'});
  const store = new DecisionStore(home, {notify: () => {}, userNotify: () => null, threadNote: () => null});
  const chat = () => store.request(null, {question: '채팅으로 물음', chat: true}, S1);
  const card = () => store.request('repo/a', {question: '카드로 물음', options: ['예', '아니오'], recommendation: '예',
    reason: '이유\n- 확인 경로 없음: 시험', work: '없음'}, S1);
  const hand = (from, to, seconds = 60, more = {}) => appendLedger({kind: 'handover', phase: 'transferred', from, to, taskIds: [],
    handoverId: `${from}-${to}-${seconds}`, t: new Date(Date.now() + seconds * 1000).toISOString(), ...more}, home);
  const cancel = (d, by) => store.cancel(d.id, {revision: d.revision, reason: '정리'}, by);
  const refused = (d, by, label) => {
    assert.throws(() => cancel(d, by), REFUSED, label);
    assert.equal(store.get(d.id).status, 'open', label);
  };
  return {home, store, chat, card, hand, cancel, refused};
}

test('537: 넘겨받은 지금 후임 슈퍼감독이 선임의 채팅·카드 결정을 닫고 이름이 남는다', () => {
  for (const [moves, by, stamp] of [[[[S1, S2]], S2], [[[S1, S2], [S2, S3]], S3], [[[S1, CHIEF]], CHIEF, 'super']]) {
    const f = fixture(), asked = [f.chat(), f.card()];
    moves.forEach(([from, to], i) => f.hand(from, to, 60 + i));
    for (const d of asked) {
      const done = f.cancel(d, by);
      assert.deepEqual([done.status, done.cancelledBy, done.cancelledProfile, done.requestedBy], ['cancelled', by, stamp, S1]);
      assert.equal(f.store.get(d.id).status, 'cancelled');
    }
  }
});

test('537: 넘겨받지 않았거나 이미 넘긴 역할, 슈퍼감독이 아닌 역할은 닫지 못한다', () => {
  const none = fixture(), d = none.chat();
  for (const by of [S2, `${S1}2`, CHIEF, PLAIN, '자동이']) none.refused(d, by, `인계 없음 ${by}`);
  for (const phase of ['prepared', 'accepted', 'aborted']) none.hand(S1, S2, 60, {phase, handoverId: 'h'});
  none.refused(d, S2, '확정 전 인계');
  const chain = fixture(), moved = chain.chat();
  chain.hand(S1, S2, 60); chain.hand(S2, S3, 120);
  chain.refused(moved, S2, '다시 넘긴 중간 선임'); chain.refused(moved, CHIEF, '남');
  const plain = fixture(), toPlain = plain.chat();
  plain.hand(S1, PLAIN, 60);
  plain.refused(toPlain, PLAIN, '슈퍼감독이 아닌 후임');
  const back = fixture(), returned = back.chat();
  back.hand(S1, S2, 60); back.hand(S2, S1, 120);
  back.refused(returned, S2, '되돌려준 후임');
  const past = fixture(); past.hand(S1, S2, -3600);
  past.refused(past.chat(), S2, '묻기 전 인계는 이 결정을 넘긴 것이 아니다');
});

test('537: 지금 담당을 하나로 정할 수 없거나 원장이 손상되면 닫지 못한다', () => {
  const cases = {
    '두 갈래': f => { f.hand(S1, S2, 60); f.hand(S1, S3, 120); },
    '같은 인계 ID, 다른 대상': f => { f.hand(S1, S2, 60, {handoverId: 'h'}); f.hand(S1, S3, 120, {handoverId: 'h'}); },
    '인계 시각 없음': f => f.hand(S1, S2, 60, {t: '모름'}),
    '과거 원문의 깨진 줄': f => { f.hand(S1, S2, 60); appendStream(f.home, 'ledger.jsonl', {broken: true, raw: '{'}); },
    '저장 순번이 건너뛴 줄': f => { f.hand(S1, S2, 60); appendStream(f.home, 'system/events.jsonl', {kind: 'alert', _ledgerOrder: 9999}); },
  };
  for (const [name, build] of Object.entries(cases)) {
    const f = fixture(), d = f.chat(); build(f);
    for (const by of [S2, S3]) f.refused(d, by, `${name} ${by}`);
    assert.equal(f.cancel(d, S1).status, 'cancelled', `${name}: 요청자 본인은 지금처럼 닫는다`);
  }
});

test('537: kyle이 답한 결정은 후임이 닫지 못한다(디코 자유 답 포함)', () => {
  for (const extra of [{}, {source: 'discord', messageId: 'm1'}]) {
    const f = fixture(), d = f.chat();
    f.hand(S1, S2, 60);
    const answered = f.store.answer(d.id, {revision: 1, text: '자유 답', ...extra}, '사람');
    assert.throws(() => f.cancel(answered, S2), /요청 상태\/버전 변경|요청자 또는/);
    assert.equal(f.store.get(d.id).status, 'answered');
  }
});

test('537: 넘긴 이름이 새 대화로 따로 넘긴 인계는 두 갈래가 아니고, 새 대화 없는 분기는 거절한다', () => {
  const reborn = (f, role) => appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: '5000', cmd: 'claude', roleProfile: 'super'}, f.home);
  for (const [again, label] of [[S2, '중간 선임'], [S1, '요청자']]) {
    const f = fixture(), d = f.chat();
    f.hand(S1, S2, 60); f.hand(S2, S3, 61); reborn(f, again); f.hand(again, CHIEF, 120);
    f.refused(d, CHIEF, `${label}의 새 대화가 넘긴 일은 이 결정이 아니다`);
    f.refused(d, S2, `${label}: 다시 넘긴 중간 선임`);
    assert.equal(f.cancel(d, S3).cancelledBy, S3, label);
    const g = fixture(), split = g.chat();
    g.hand(S1, S2, 60); g.hand(S2, S3, 61); g.hand(again, CHIEF, 120);
    for (const by of [S3, CHIEF]) g.refused(split, by, `${label}: 새 대화 없는 분기`);
  }
  // 묻기 전에 넘긴 인계는 새 대화가 있든 없든 따르지 않는다.
  const past = fixture(); past.hand(S1, S2, -60);
  past.refused(past.chat(), S2, '묻기 전 인계');
  reborn(past, S1);
  past.refused(past.store.request(null, {question: '새 대화가 물음', chat: true}, S1), S2, '묻기 전 인계, 새 대화');
});

test('537: 점이 든 옛 슈퍼감독 이름의 결정도 넘겨받은 후임이 닫는다', () => {
  const OLD = 'qa.app-슈퍼감독', f = fixture();
  const d = f.store.request(null, {question: '옛 이름', chat: true}, OLD);
  f.hand('qa-app-슈퍼감독', S2, 60);
  f.refused(d, S3, '남');
  assert.equal(f.cancel(d, S2).cancelledBy, S2);
});
