import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import "../../tests/helpers/isolated-home.mjs";
import { dashboardFixture } from "../../tests/helpers/dashboard-fixture.mjs";
import { appendLedger } from "../../src/ledger.mjs";
import { dashboardData } from "../../src/dashboard-api.mjs";
import { createDashboardLedgerReader } from "../../src/dashboard-ledger-reader.mjs";
import { loadGui, type FakeNode } from "./helpers/fake-react.ts";

// 펼쳐 읽던 줄이 자동 갱신으로 닫히거나 다른 기록으로 바뀌지 않는지 본다(발견 2026-12-26 F01).
// 화면은 실제 Ledger·Workspace·Detail, 응답은 격리 홈의 실제 서버 판독기다. 갱신 시점(useResource)만 시험이 정한다.
// 브라우저에서 펼친 상태는 details 노드에 남으므로, 같은 노드가 같은 원문으로 화면에 남아 있으면 펼친 채다.
// 시험마다 만드는 홈(dashboardFixture)을 격리 홈 안에 두어, 시험이 끝날 때 격리 홈과 함께 정리되게 한다.
process.env.TMPDIR = process.env.KADAN_HOME;
let read: (path: string) => unknown = () => null;
const gui = loadGui({
  resource: {
    useResource: (path: string) => ({ data: read(path), error: null, refresh: () => {} }),
    save: async () => ({ location: "", result: {} }),
  },
  navigation: {
    cardUrl: (key: string) => "/?card=" + key, workFlowUrl: () => "/", navigate: () => true, patchLocation: () => true,
  },
});
const { Ledger } = gui.source("pages/Records.tsx"), { AppContext } = gui.source("ui.tsx");
const Workspace = gui.source("pages/Workspace.tsx").default;
gui.source("pages/Detail.tsx");

const context = { token: "fake", readOnly: false, draft: () => {}, notice: () => {} };
// 안에 다른 details가 없는 줄 가운데 글이 들어 있는 것.
const find = (container: FakeNode, text: string) => {
  const found = container.all("details").filter((n) => !n.all("details").length && n.textContent.includes(text));
  assert.equal(found.length, 1, `'${text}' 줄은 하나여야 한다`);
  return found[0];
};
const expand = (container: FakeNode, text: string) => {
  const node = Object.assign(find(container, text), { open: true }), shown = node.textContent;
  return (when: string) => {
    assert.ok(container.all("details").includes(node), when + ": 펼친 줄이 닫혔다");
    assert.equal(node.textContent, shown, when + ": 펼친 자리에 다른 기록이 나왔다");
    assert.equal(node.open, true, when);
    // key가 겹치면 옛 줄이 찌꺼기로 남아 유지된 것처럼 보인다. 그 글의 줄이 하나뿐이고 바로 이 줄인지까지 본다.
    assert.equal(find(container, text), node, when);
    const opened = container.all("details").filter((n) => "open" in n);
    assert.equal(opened.length, 1, when + ": 펼친 줄은 하나 그대로다");
  };
};

async function ledger(t: TestContext, options: { pageSize?: boolean } = {}) {
  const f = dashboardFixture({ count: 2 }), reader = createDashboardLedgerReader(f.home);
  let n = 0;
  // 네 건씩 같은 시각이라 시각·종류·역할이 모두 같은 기록이 두 건씩 있다. 순번까지 맞아야 줄을 가를 수 있다.
  const add = (role: string) => {
    const mark = `기록-${String(n).padStart(3, "0")}`;
    appendLedger({
      kind: "alert", by: "시험", role, reason: mark,
      t: new Date(Date.UTC(2026, 11, 26) + Math.floor(n++ / 4) * 1000).toISOString(),
    }, f.home);
  };
  for (let i = 0; i < 240; i++) add(i % 2 ? "역할-가" : "역할-나");
  const screen = gui.mount();
  t.after(screen.close);
  const api = (query: string) => reader(new URL("http://local/api/dashboard/ledger?" + query));
  return {
    add, api, container: screen.container,
    show: async (query: string) => {
      const { pageSize, ...rest } = api(query);
      read = () => (options.pageSize === false ? rest : { ...rest, pageSize });
      await screen.draw(gui.React.createElement(Ledger, { url: new URL("http://local/?" + query + "#ledger") }));
      return rest;
    },
  };
}

for (const [name, query, mark, options] of [
  ["1쪽", "", "기록-237", {}],
  ["커서 없는 숫자 2쪽", "logPage=2", "기록-170", {}],
  ["커서 없는 숫자 2쪽, 응답에 쪽 크기가 없을 때", "logPage=2", "기록-170", { pageSize: false }],
  ["거름 조건에 맞는 새 기록", "ledgerRole=역할-가", "기록-237", {}],
  ["거름 조건 숫자 2쪽", "ledgerRole=역할-가&logPage=2", "기록-111", {}],
] as [string, string, string, { pageSize?: boolean }][]) {
  test(`활동 기록 ${name}: 새 기록이 쌓여도 펼친 줄이 그대로다`, async (t) => {
    const f = await ledger(t, options);
    const before = await f.show(query);
    const kept = expand(f.container, mark);
    for (const round of [1, 2]) {
      f.add("역할-가");
      const after = await f.show(query);
      assert.equal(after.total, before.total + round, "새 기록이 이 조건의 건수에 들어온다");
      kept(`새 기록 ${round}건`);
    }
  });
}

test("활동 기록 커서로 고정된 2쪽: 새 기록이 쌓여도 펼친 줄이 그대로다", async (t) => {
  const f = await ledger(t);
  const query = "logPage=2&logCursor=" + f.api("").nextCursor;
  const before = await f.show(query);
  const kept = expand(f.container, "기록-170");
  f.add("역할-가");
  assert.equal((await f.show(query)).total, before.total);
  kept("새 기록 1건");
});

test("활동 기록 거름 조건에 맞지 않는 새 기록: 펼친 줄이 그대로다", async (t) => {
  const f = await ledger(t);
  const before = await f.show("ledgerRole=역할-가");
  const kept = expand(f.container, "기록-237");
  f.add("역할-나");
  assert.equal((await f.show("ledgerRole=역할-가")).total, before.total);
  kept("새 기록 1건");
});

test("활동 기록 조건을 바꾸면 펼친 자리에 다른 기록이 나오지 않는다", async (t) => {
  const f = await ledger(t);
  await f.show("ledgerRole=역할-가");
  const node = find(f.container, "기록-237");
  await f.show("ledgerRole=역할-나");
  assert.ok(!f.container.all("details").includes(node), "다른 조건의 줄은 새로 그린다");
});

async function detail(t: TestContext) {
  const f = dashboardFixture({ count: 2 });
  const screen = gui.mount();
  t.after(screen.close);
  const note = (key: string, text: string) => {
    const { revision } = f.cards.get(key);
    f.cards.update(key, {}, { revision, by: "감독", note: text });
  };
  return {
    f, note, container: screen.container,
    show: async (card: string) => {
      const snapshot = f.snapshot();
      read = (path) => (/^(workspace|detail)\?/.test(path)
        ? dashboardData(snapshot, new URL("http://local/api/dashboard/" + path)) : null);
      const url = new URL("http://local/?layout=split&detail=1&card=" + encodeURIComponent(card) + "#dashboard");
      await screen.draw(gui.React.createElement(AppContext.Provider, { value: context },
        gui.React.createElement(Workspace, { url })));
    },
  };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 5)); // 기록 시각(ms)이 겹치지 않게 한다

test("카드 상세 변경 이력: 새 기록이 위에 쌓여도 펼친 줄이 그대로다", async (t) => {
  const d = await detail(t);
  for (const text of ["첫번째 메모", "두번째 메모", "세번째 메모"]) { await tick(); d.note("demo/card-1", text); }
  await d.show("demo/card-1");
  const kept = expand(d.container, "두번째 메모");
  for (const text of ["네번째 메모", "다섯번째 메모"]) {
    await tick();
    d.note("demo/card-1", text);
    await d.show("demo/card-1");
    find(d.container, text);
    kept(text);
  }
});

test("카드 상세 변경 이력: 다시 발령해 예전 지시 전달 줄이 빠져도 펼친 줄이 그대로다", async (t) => {
  const d = await detail(t);
  // 같은 역할에 다시 발령하면 서버는 마지막 지시 전달 한 줄만 준다. 줄 수는 같고 가운데 줄들의 순번만 밀린다.
  const send = (preview: string) => appendLedger({
    kind: "send", by: "감독", role: "작업자", taskId: "card-1", executionKey: "demo/card-1", preview,
    t: new Date().toISOString(),
  }, d.f.home);
  await tick();
  send("첫 발령");
  await tick();
  d.note("demo/card-1", "발령 뒤 메모");
  await d.show("demo/card-1");
  find(d.container, "담당: 작업자");
  const kept = expand(d.container, "발령 뒤 메모");
  await tick();
  send("다시 발령");
  await d.show("demo/card-1");
  find(d.container, "담당: 작업자");
  kept("다시 발령");
});

test("워크 상세 변경 이력: 새 기록이 위에 쌓여도 펼친 줄이 그대로다", async (t) => {
  const d = await detail(t);
  const update = (progress: string) => {
    const { revision } = d.f.works.get("demo/dashboard");
    d.f.works.change("demo/dashboard", "update", { progress }, { revision, by: "감독", note: progress + " 이유" });
  };
  for (const text of ["첫 진척", "둘째 진척"]) { await tick(); update(text); }
  await d.show("work:demo/dashboard");
  const kept = expand(d.container, "첫 진척 이유");
  for (const text of ["셋째 진척", "넷째 진척"]) {
    await tick();
    update(text);
    await d.show("work:demo/dashboard");
    find(d.container, text + " 이유");
    kept(text);
  }
});

test("상세 변경 이력: 다른 카드로 바꾸면 펼친 줄이 이어지지 않는다", async (t) => {
  const d = await detail(t);
  d.note("demo/card-1", "앞 카드 메모");
  d.note("demo/card-2", "뒤 카드 메모");
  await d.show("demo/card-1");
  const node = find(d.container, "앞 카드 메모");
  await d.show("demo/card-2");
  find(d.container, "뒤 카드 메모");
  assert.ok(!d.container.all("details").includes(node), "다른 카드의 줄은 새로 그린다");
});
