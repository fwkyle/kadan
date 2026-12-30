// 발령됐거나 결과가 있는 검수 카드의 담당을 저장소가 막기 전(KDN-TODO-1145)에 담당만 바꾼 옛 카드의 이력을 심는다.
// 담당 말고 단계·범위·상태를 바꾼 옛 카드(KDN-TODO-1147)도 같은 방법으로 심는다.
// 그런 카드는 원장에 남아 있어 읽는 쪽(머지 판정·화면·감시)은 계속 같은 값을 내야 한다. 지금은 CardStore.update가 거절하므로
// 그때 update가 적던 줄과 같은 모양으로 이력에 직접 적는다. 새 카드에서 막히는지는
// tests/review-role-lock.test.mjs와 tests/review-side-paths.test.mjs가 본다.
import {CardStore} from '../../src/card-store.mjs';
import {appendStream} from '../../src/storage.mjs';

export function plantReassign(home, key, patch, {by, note = '시험'}) {
  const {history, body, path, resultPath, evidenceDir, ...last} = new CardStore(home).get(key);
  const row = {...last, ...patch, revision: last.revision + 1, by, at: new Date().toISOString(), noteKind: 'decision',
    note, turnOwner: null, turnAt: null, turnBy: null, turnRevision: null};
  if (row.status !== last.status) Object.assign(row, {statusReason: note, resolutionOwner: null, nextAction: null});
  return appendStream(home, `cards/${key}/events.jsonl`, row);
}
