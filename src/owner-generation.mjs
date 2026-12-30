// Why: 같은 역할 이름을 새 대화가 다시 쓰면, 이름으로만 이어진 옛 세대의 열린 업무·카드가 새 세션의 "놀고 있음" 할 일로 잡혔다.
// 우편(mail-generation.mjs)과 같은 세대 경계를 쓴다 — 판정을 새로 만들지 않는다. 기준은 업무·카드의 생성 시각이 아니라
// "그 이름에 책임이 마지막으로 붙은 시각"(생성·재배정·확정 인계)이다. 숨기되 잃지 않는다: 계산에서만 거르고 대시보드에 건수로 보인다.
import {createMailGenerations} from './mail-generation.mjs';

// 원장 배열마다 한 번만 계산해 둔다. 대시보드는 새로 읽을 때마다 배열 둘로 다섯 번까지 물었고(감시·감독 범위가 세 번, 이전 세대 목록이
// 두 번), 그때마다 모든 시작 명령을 낱말로 다시 쪼갰다. 원장 읽기는 사건을 고치지 않고 새 사건이 오면 새 배열을 준다.
// 제자리에서 덧붙인 배열은 길이로 가린다. 배열이 사라지면 기억도 사라진다.
// 이 데이터가 10배면? 새 배열을 한 번 훑는 시간이 10배다.
const remembered = new WeakMap(); // 원장 배열 → {length, answers}
export function ownerGenerations(entries) {
  const hit = entries && remembered.get(entries);
  if (hit && hit.length === entries.length) return hit.answers;
  // 여럿이 같은 답을 나눠 쓰므로 사건을 얹는 apply는 내주지 않는다.
  const {apply, ...answers} = createMailGenerations();
  (entries ?? []).forEach(apply);
  if (entries) remembered.set(entries, {length: entries.length, answers});
  return answers;
}

// role의 현재 세대가 at(ISO 시각) 이후에 시작됐으면 그 책임은 이전 세대 소속이다. 시각을 모르면 이전 세대로 보지 않는다.
export const isPreviousOwner = (generations, role, at) => Boolean(role) && generations.isPreviousAt(role, at);
