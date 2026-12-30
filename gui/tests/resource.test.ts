import test from "node:test";
import assert from "node:assert/strict";
import { Resource } from "../src/resource-core.ts";
// 구독·미완료 요청의 해제는 t.after에 둔다. 시험 끝에만 두면 단언이 실패했을 때 폴링·제한 시간 타이머가 남아 프로세스가 끝나지 않는다.
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { resolve, promise };
}
test("같은 요청은 공유하고 늦은 옛 응답은 새 상태를 덮지 않는다", async (t) => {
  const first = deferred<number>(),
    second = deferred<number>();
  let count = 0;
  const resource = new Resource(() =>
    ++count === 1 ? first.promise : second.promise,
  );
  t.after(() => resource.cancel());
  const a = resource.refresh(),
    b = resource.refresh();
  assert.equal(a, b);
  await wait();
  assert.equal(count, 1);
  const fresh = resource.refresh(true);
  await wait();
  second.resolve(2);
  await fresh;
  first.resolve(1);
  await a;
  assert.equal(resource.getSnapshot().data, 2);
  assert.equal(resource.getSnapshot().refreshing, false);
});
test("제한 시간이 지나도 이전 자료가 있으면 화면을 유지하고 큰 오류 없이 작은 표시만 켠다", async () => {
  let count = 0;
  const resource = new Resource(
    () =>
      ++count === 2 ? new Promise<number>(() => {}) : Promise.resolve(count),
    { deadlineMs: 15 },
  );
  await resource.refresh();
  assert.equal(resource.getSnapshot().data, 1);
  const readAt = resource.getSnapshot().updatedAt;
  await resource.refresh();
  const timedOut = resource.getSnapshot();
  assert.equal(timedOut.error, null);
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.data, 1);
  assert.equal(timedOut.updatedAt, readAt, "마지막 성공 시각은 그대로");
  assert.equal(timedOut.refreshing, false);
  await resource.refresh();
  assert.equal(resource.getSnapshot().data, 3);
  assert.equal(resource.getSnapshot().error, null);
  assert.equal(resource.getSnapshot().timedOut, false, "성공하면 표시를 끈다");
});
test("첫 조회가 시간 초과면 보여 줄 자료가 없으니 오류 띠를 쓴다", async () => {
  const resource = new Resource(() => new Promise<number>(() => {}), {
    deadlineMs: 15,
  });
  await resource.refresh();
  const state = resource.getSnapshot();
  assert.match(state.error!, /초과/);
  assert.equal(state.timedOut, false);
  assert.equal(state.data, undefined);
});
test("서버 오류·연결 실패는 이전 자료가 있어도 오류 띠를 쓰고 자료는 유지한다", async () => {
  for (const failure of [
    new Error("조회 실패 (503)"),
    new TypeError("Failed to fetch"),
    new SyntaxError("Unexpected token < in JSON"),
  ]) {
    let count = 0;
    const resource = new Resource(() =>
      ++count === 1 ? Promise.resolve(7) : Promise.reject(failure),
    );
    await resource.refresh();
    await resource.refresh();
    const state = resource.getSnapshot();
    assert.equal(state.error, failure.message);
    assert.equal(state.timedOut, false);
    assert.equal(state.data, 7);
  }
});
test("앞 조회가 끝나기 전에는 자동 조회를 다시 보내지 않는다", async (t) => {
  const slow = deferred<number>();
  let count = 0;
  const resource = new Resource(
    () => (++count === 1 ? slow.promise : Promise.resolve(count)),
    { pollMs: 5, deadlineMs: 1000 },
  );
  t.after(resource.subscribe(() => {}));
  await wait(60);
  assert.equal(count, 1, "느린 조회가 진행 중이면 폴링 시간이 지나도 새 조회 없음");
  slow.resolve(1);
  await wait(30);
  assert.ok(count >= 2, "끝나면 다음 자동 조회가 이어진다");
});
test("시간 초과 뒤에도 다음 자동 조회는 앞 조회가 끝난 다음에만 간다", async (t) => {
  let count = 0;
  const resource = new Resource(
    () =>
      ++count === 2 ? new Promise<number>(() => {}) : Promise.resolve(count),
    { pollMs: 20, deadlineMs: 30, staleMs: 0 },
  );
  t.after(resource.subscribe(() => {}));
  await wait(10);
  assert.equal(resource.getSnapshot().data, 1);
  await wait(30);
  assert.equal(count, 2, "두 번째 조회가 도는 동안 세 번째는 없음");
  await wait(60);
  assert.equal(resource.getSnapshot().timedOut || count >= 3, true);
  assert.ok(count >= 3);
  assert.equal(resource.getSnapshot().data !== undefined, true);
});
test("숨긴 화면·구독 종료는 취소하고 다시 열면 갱신한다", async (t) => {
  let count = 0;
  const signals: AbortSignal[] = [];
  const resource = new Resource(
    (signal) => {
      signals.push(signal);
      return Promise.resolve(++count);
    },
    { pollMs: 10, staleMs: 1000 },
  );
  const a = resource.subscribe(() => {}),
    b = resource.subscribe(() => {});
  t.after(a);
  t.after(b);
  await wait();
  assert.equal(count, 1);
  resource.setVisible(false);
  const hidden = count;
  await wait(35);
  assert.equal(count, hidden);
  resource.setVisible(true);
  await wait();
  assert.equal(count, hidden + 1);
  a();
  assert.equal(resource.subscribed, true);
  b();
  await wait(35);
  assert.equal(resource.subscribed, false);
  assert.equal(count, hidden + 1);
});
test("재표시 갱신을 끈 자료는 탭을 다시 봐도 읽지 않고, 수동 읽기와 첫 조회 복구는 한다", async (t) => {
  let count = 0;
  const options = { pollMs: 0, staleMs: 300_000, refreshOnResume: false };
  const resource = new Resource(() => Promise.resolve(++count), options);
  t.after(resource.subscribe(() => {}));
  await wait();
  assert.equal(count, 1);
  resource.setVisible(false);
  resource.setVisible(true);
  await wait(20);
  assert.equal(count, 1, "탭 재표시로 다시 읽었다");
  await resource.refresh(true);
  assert.equal(count, 2, "수동 다시 읽기는 된다");
  // 첫 조회가 끝나기 전에 숨겨 취소됐으면, 다시 볼 때 한 번 읽어 빈 화면으로 남지 않는다.
  let late = 0;
  const pending = deferred<number>();
  const cancelled = new Resource(
    () => (++late === 1 ? pending.promise : Promise.resolve(late)),
    options,
  );
  t.after(cancelled.subscribe(() => {}));
  await wait();
  cancelled.setVisible(false);
  cancelled.setVisible(true);
  await wait();
  assert.equal(late, 2);
  assert.equal(cancelled.getSnapshot().data, 2);
});
test("재표시 간격을 둔 자료는 그 안에 제대로 받았으면 탭을 다시 봐도 읽지 않고, 지났으면 읽는다", async (t) => {
  let count = 0;
  const resource = new Resource(() => Promise.resolve(++count), {
    pollMs: 0, staleMs: 0, resumeStaleMs: 60,
  });
  const back = async () => {
    resource.setVisible(false);
    resource.setVisible(true);
    await wait();
  };
  t.after(resource.subscribe(() => {}));
  await wait();
  await back();
  assert.equal(count, 1, "받은 지 얼마 안 됐는데 다시 읽었다");
  await wait(80);
  await back();
  assert.equal(count, 2, "오래된 자료를 다시 읽지 않았다");
  await back();
  assert.equal(count, 2, "다시 받은 뒤에는 그때부터 센다");
  // 숨긴 동안 저장해 자료가 무효가 되면 간격과 상관없이 읽는다.
  resource.setVisible(false);
  resource.invalidate();
  resource.setVisible(true);
  await wait();
  assert.equal(count, 3);
});
test("재표시 간격 안이라도 끊기거나 실패한 조회는 탭을 다시 볼 때 이어서 읽는다", async (t) => {
  let count = 0;
  const resource = new Resource(
    () => {
      count++;
      if (count === 2) return new Promise<number>(() => {});
      return count === 4 ? Promise.reject(new Error("503")) : Promise.resolve(count);
    },
    { pollMs: 0, staleMs: 0, resumeStaleMs: 600_000 },
  );
  t.after(resource.subscribe(() => {}));
  await wait();
  void resource.refresh(true);
  await wait();
  assert.equal(count, 2);
  resource.setVisible(false); // 두 번째 조회를 끊는다.
  assert.equal(resource.getSnapshot().data, 1);
  resource.setVisible(true);
  await wait();
  assert.equal(resource.getSnapshot().data, 3, "끊긴 조회를 다시 읽지 않았다");
  await resource.refresh(true);
  assert.equal(resource.getSnapshot().error, "503");
  resource.setVisible(false);
  resource.setVisible(true);
  await wait();
  assert.equal(resource.getSnapshot().data, 5, "실패한 조회를 다시 읽지 않았다");
  assert.equal(resource.getSnapshot().error, null);
  resource.setVisible(false);
  resource.setVisible(true);
  await wait();
  assert.equal(count, 5, "제대로 받은 뒤에도 다시 읽었다");
});
test("재표시 간격 안이라도 시간 초과로 끝난 조회는 탭을 다시 볼 때 이어서 읽는다", async (t) => {
  let count = 0;
  const resource = new Resource(
    () => (++count === 2 ? new Promise<number>(() => {}) : Promise.resolve(count)),
    { pollMs: 0, staleMs: 0, deadlineMs: 15, resumeStaleMs: 600_000 },
  );
  t.after(resource.subscribe(() => {}));
  await wait();
  await resource.refresh(true); // 두 번째 조회는 답이 오지 않아 시간 초과로 끝난다.
  assert.equal(resource.getSnapshot().timedOut, true);
  assert.equal(resource.getSnapshot().data, 1);
  resource.setVisible(false);
  resource.setVisible(true);
  await wait();
  assert.equal(resource.getSnapshot().data, 3, "시간 초과로 끝난 조회를 다시 읽지 않았다");
});
test("구독 취소 후 살아난 요청도 새 요청과 섞이지 않는다", async (t) => {
  const old = deferred<number>();
  let count = 0;
  const resource = new Resource(() =>
    ++count === 1 ? old.promise : Promise.resolve(9),
  );
  const unsubscribe = resource.subscribe(() => {});
  t.after(unsubscribe);
  await wait();
  unsubscribe();
  t.after(resource.subscribe(() => {}));
  await wait();
  old.resolve(1);
  await wait();
  assert.equal(resource.getSnapshot().data, 9);
});

// 2026-11-20 실행 모델 설정 화면: 마지막으로 받은 값을 먼저 보이고 뒤에서 새로 읽는다.
test("받아 둔 값(initial)은 첫 응답 전에 먼저 보이고(stored), 구독하면 바로 다시 읽어 새 값으로 바뀌며 onData로 보관한다", async (t) => {
  const next = deferred<string>();
  const kept: string[] = [];
  let count = 0;
  const resource = new Resource<string>(() => { count++; return next.promise; },
    { initial: "지난 값", onData: (data) => kept.push(data), staleMs: 5000 });
  assert.equal(resource.getSnapshot().data, "지난 값");
  assert.equal(resource.getSnapshot().stored, true);
  assert.equal(resource.getSnapshot().updatedAt, 0, "낡은 값으로 친다");
  t.after(resource.subscribe(() => {}));
  await wait();
  assert.equal(count, 1, "보관 값이 있어도 구독하면 바로 읽는다");
  assert.equal(resource.getSnapshot().data, "지난 값", "읽는 동안에도 보관 값이 보인다");
  next.resolve("새 값");
  await wait();
  assert.deepEqual([resource.getSnapshot().data, resource.getSnapshot().stored], ["새 값", false]);
  assert.deepEqual(kept, ["새 값"]);
});

test("받아 둔 값만 보이는 동안 시간이 넘으면 첫 조회처럼 오류로 알리고, 받아 둔 값은 계속 보인다", async () => {
  let count = 0;
  const resource = new Resource<string>(
    () => (++count === 2 ? Promise.resolve("새 값") : new Promise(() => {})),
    { initial: "지난 값", deadlineMs: 15 },
  );
  await resource.refresh();
  let state = resource.getSnapshot();
  assert.match(state.error!, /초과/);
  assert.deepEqual([state.data, state.stored, state.timedOut], ["지난 값", true, false]);
  await resource.refresh();
  await resource.refresh();
  state = resource.getSnapshot();
  assert.deepEqual([state.data, state.error, state.timedOut], ["새 값", null, true], "새 값을 받은 뒤에는 작은 표시만 켠다");
});

test("dropStored는 받아 둔 값만 비우고 보고 있는 화면에 알린다. 이번에 읽은 값은 그대로 둔다", async (t) => {
  const next = deferred<string>();
  let told = 0;
  const resource = new Resource<string>(() => next.promise, { initial: "지난 값" });
  t.after(resource.subscribe(() => { told++; }));
  await wait();
  const before = told;
  resource.dropStored();
  assert.deepEqual([resource.getSnapshot().data, resource.getSnapshot().stored, told], [undefined, false, before + 1]);
  next.resolve("새 값");
  await wait();
  resource.dropStored();
  assert.equal(resource.getSnapshot().data, "새 값");
});

test("받아 둔 값이 없으면 지금처럼 자료 없이 시작하고 stored는 false다", () => {
  const resource = new Resource<string>(() => new Promise(() => {}), { initial: undefined });
  assert.equal(resource.getSnapshot().data, undefined);
  assert.equal(resource.getSnapshot().stored, false);
});

test("먼저 보낸 조회(구독 전 refresh)는 나중 구독이 그대로 이어 쓴다 — 같은 주소를 두 번 부르지 않는다", async (t) => {
  const first = deferred<string>();
  let count = 0;
  const resource = new Resource<string>(() => { count++; return first.promise; }, { staleMs: 5000 });
  t.after(() => resource.cancel());
  void resource.refresh(); // 화면을 그리기 전에 먼저 보낸 조회
  await wait();
  t.after(resource.subscribe(() => {}));
  await wait();
  assert.equal(count, 1);
  first.resolve("값");
  await wait();
  assert.equal(resource.getSnapshot().data, "값");
  // 방금 받은 값은 낡지 않았으므로 또 구독해도 다시 읽지 않는다.
  t.after(resource.subscribe(() => {}));
  await wait();
  assert.equal(count, 1);
});
