import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture, card, capture, stable} from './helpers/watch-address-add.mjs';
import {withMailboxView} from '../src/mail-view.mjs';
import {mailScopeOf} from '../src/mail-view-store.mjs';
import {applyWatchRoleState} from '../src/watch-role-state.mjs';
import {applyWatchWorkState} from '../src/watch-work-state.mjs';
import {createWatchLedgerView} from '../src/watch-ledger-view.mjs';

// 감시 상태표 세 곳은 우편 조회(store)를 그대로 받아 영역 이름(viewDomain)으로 확인한다(KDN-TODO-1064).
// 우편 상태의 구획(scope)은 KADAN_USER_NAMES에 따라 영역 이름과 달라지므로, 영역 확인에 쓰면 안 된다.
const NAMES = [undefined, 'fixture-reviewer'];
function withNames(names, run) {
  const saved = process.env.KADAN_USER_NAMES;
  const set = value => {
    if (value === undefined) delete process.env.KADAN_USER_NAMES;
    else process.env.KADAN_USER_NAMES = value;
  };
  set(names);
  try { return run(); } finally { set(saved); }
}
const cards = [card()];
const watch = (f, read) => withMailboxView(f.home, read, {domain: 'watch', cards});

for (const names of NAMES) {
  test(`우편 조회 하나를 세 곳이 그대로 받는다(KADAN_USER_NAMES=${names ?? '없음'})`, () => withNames(names, () => {
    const f = fixture();
    watch(f, (store, info) => {
      const views = Object.keys(store).filter(key => key.startsWith('view'));
      assert.deepEqual(views, ['viewDomain'], '영역만 덮어쓴 복사본이 없다');
      assert.equal(store.viewDomain, 'watch');
      assert.equal(store.scope, mailScopeOf('watch'));
      assert.equal(store.scope === 'watch', names === undefined, '이름을 정하면 구획은 영역 이름과 다르다');
      const role = applyWatchRoleState(f.home, store, info, cards);
      const work = applyWatchWorkState(f.home, store, info, cards);
      // 판독기가 이미 만든 상태를 그대로 이어 쓴다: 다시 만들지도, 새 사건을 읽지도 않는다.
      for (const {rebuilt, applied, position} of [role, work]) {
        assert.deepEqual([rebuilt, applied, position], [false, 0, info.position]);
      }
      assert.deepEqual([role.sessionCount, role.dispatchCount, work.sentCount], [1, 1, 1]);
    });
    withMailboxView(f.home, (store, info) => {
      assert.equal(store.viewDomain, '');
      assert.equal(createWatchLedgerView()(store, info).count, 2);
    });
  }));

  test(`다른 영역의 조회는 거절한다(KADAN_USER_NAMES=${names ?? '없음'})`, () => withNames(names, () => {
    const f = fixture();
    const role = /감시 역할 상태는 주소 해석 후 조회가 필요합니다/, work = /감시 책임은 주소 해석 후 조회가 필요합니다/;
    const raw = /감시 사건은 원문 조회 영역이 필요합니다/;
    const refused = (store, info) => {
      assert.throws(() => applyWatchRoleState(f.home, store, info, cards), role);
      assert.throws(() => applyWatchWorkState(f.home, store, info, cards), work);
    };
    withMailboxView(f.home, (store, info) => {
      refused(store, info);
      // 구획 이름이 우연히 영역 이름과 같아도 영역으로 받지 않는다.
      refused({...store, scope: 'watch'}, info);
    });
    withMailboxView(f.home, refused, {domain: 'mailbox'});
    watch(f, (store, info) => {
      const {viewDomain, ...unnamed} = store;
      assert.equal(viewDomain, 'watch');
      refused({...unnamed, scope: 'watch'}, info);
      for (const wrong of [store, {...store, scope: ''}, {...unnamed, scope: ''}]) {
        assert.throws(() => createWatchLedgerView()(wrong, info), raw);
      }
    });
  }));
}

test('사용자 이름 묶음이 달라도 감시 상태표가 읽는 행은 같고 우편 상태의 구획만 다르다', () => {
  const [plain, named] = NAMES.map(names => withNames(names, () => {
    const f = fixture(), saved = stable(capture(f.home));
    const domains = f.edit(db => Object.fromEntries(['views', 'mail_current', 'mail_view_meta'].map(table =>
      [table, db.prepare(`SELECT DISTINCT domain FROM ${table} ORDER BY domain`).all().map(row => row.domain)])));
    return {saved, domains, scopes: ['', 'watch'].map(domain => mailScopeOf(domain)).sort()};
  }));
  for (const table of ['views', 'watch_mail_completions', 'watch_role_sessions', 'watch_role_dispatches',
    'watch_work_last', 'watch_work_sent', 'watch_work_transfers']) {
    assert.deepEqual(named.saved.rows[table], plain.saved.rows[table], table);
  }
  for (const table of ['watch_role_meta', 'watch_work_meta']) {
    assert.deepEqual(named.saved.meta[table], plain.saved.meta[table], table);
  }
  assert.deepEqual(named.domains.views, plain.domains.views);
  assert.ok(plain.domains.views.includes('watch') && plain.domains.views.includes(''));
  for (const {domains, scopes} of [plain, named]) {
    assert.deepEqual(domains.mail_current, scopes);
    assert.deepEqual(domains.mail_view_meta, scopes);
  }
  assert.deepEqual(plain.scopes, ['', 'watch']);
  assert.notDeepEqual(named.scopes, plain.scopes);
});
