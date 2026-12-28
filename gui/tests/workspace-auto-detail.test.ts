import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import "../../tests/helpers/isolated-home.mjs";
import { loadGui, type FakeNode } from "./helpers/fake-react.ts";

// 목록·상세 보기에서 저절로 열린 첫 줄 상세가 15초 갱신으로 바뀌어 쓰던 글이 사라지지 않는지 본다(발견 F09).
// 실제 Workspace·Detail·ActionForm을 그리고, 자료(useResource)만 시험이 바꾼다.
let keys: string[] = [];
const row = (key: string) => ({ key, title: "제목 " + key, id: key });
const forms = ["/cards/note", "/cards/update"].map((action) => ({
  action, title: action, fields: [{ name: "note", label: "메모", type: "textarea" }],
}));
const now = new Date().toISOString();
const data = (path: string) => {
  if (path.startsWith("workspace?")) return {
    rows: keys.map(row), facets: {}, presets: {}, hierarchy: null, doneButOpen: [],
    page: 1, pages: 1, total: keys.length, collectedAt: now,
  };
  if (path.startsWith("detail?")) {
    const key = decodeURIComponent(path.split("card=")[1]);
    return {
      key, title: "상세 " + key, kind: "execution", revision: 1, row: row(key), forms,
      facts: [], mail: [], history: [], collectedAt: now,
    };
  }
  return null;
};
const gui = loadGui({
  resource: {
    useResource: (path: string) => ({ data: data(path), error: null, refresh: () => {} }),
    save: async () => ({ location: "", result: {} }),
  },
  navigation: {
    cardUrl: (key: string) => "/?card=" + key, workFlowUrl: () => "/", navigate: () => true, patchLocation: () => true,
  },
});
const Workspace = gui.source("pages/Workspace.tsx").default, { AppContext } = gui.source("ui.tsx");
gui.source("pages/Detail.tsx");

async function open(t: TestContext, first: string[]) {
  const screen = gui.mount();
  t.after(screen.close); // 자료 시각 표시의 15초 타이머를 남기지 않는다
  const context = { token: "fake", readOnly: false, draft: () => {}, notice: () => {} };
  const show = async (next: string[], search = "layout=split") => {
    keys = next;
    await screen.draw(gui.React.createElement(AppContext.Provider, { value: context },
      gui.React.createElement(Workspace, { url: new URL("http://local/?" + search + "#dashboard") })));
  };
  await show(first);
  const areas = () => screen.container.all("textarea");
  return {
    show,
    detail: () => screen.container.all("aside")[0]?.all("h2")[0]?.textContent ?? null,
    write: (at: number, text: string) => gui.change(areas()[at], text),
    written: () => areas().map((node: FakeNode) => node.value),
    cancel: () => gui.click(screen.container.all("button").find((b) => b.textContent.startsWith("작성 취소"))!),
  };
}

test("저절로 열린 카드는 첫 줄이 바뀌어도 목록에 있는 동안 그대로이고 쓰던 글이 남는다", async (t) => {
  const f = await open(t, ["A", "B"]);
  assert.equal(f.detail(), "상세 A");
  await f.write(0, "쓰던 글");
  await f.show(["C", "A", "B"]);
  assert.equal(f.detail(), "상세 A");
  assert.deepEqual(f.written(), ["쓰던 글", ""]);
});

test("쓰던 글이 없어도 목록에 있는 동안은 그대로이고, 목록에서 사라지면 첫 줄로 간다", async (t) => {
  const f = await open(t, ["A", "B"]);
  await f.show(["C", "A"]);
  assert.equal(f.detail(), "상세 A");
  await f.show(["C", "B"]);
  assert.equal(f.detail(), "상세 C");
  await f.show(["B", "C"]);
  assert.equal(f.detail(), "상세 C", "새로 저절로 열린 카드를 다시 기억한다");
});

test("목록에서 사라져도 쓰던 글이 있는 동안은 그대로이고, 글을 버리면 다음 갱신에서 첫 줄로 간다", async (t) => {
  const f = await open(t, ["A", "B"]);
  await f.write(0, "쓰던 글");
  for (const next of [["C", "B"], ["D"], []]) {
    await f.show(next);
    assert.equal(f.detail(), "상세 A");
    assert.deepEqual(f.written(), ["쓰던 글", ""]);
  }
  await f.cancel();
  await f.show(["C", "B"]);
  assert.equal(f.detail(), "상세 C");
});

test("양식 두 개에 쓰다가 하나만 비워도 남은 글을 지킨다", async (t) => {
  const f = await open(t, ["A", "B"]);
  await f.write(0, "첫 글");
  await f.write(1, "둘째 글");
  await f.cancel();
  await f.show(["C"]);
  assert.equal(f.detail(), "상세 A");
  assert.equal(f.written()[1], "둘째 글");
});

test("버리기를 확인하고 조건을 바꾼 새 목록에 그 카드가 없으면 첫 줄로 간다", async (t) => {
  const f = await open(t, ["A", "B"]);
  await f.write(0, "버릴 글");
  await f.show(["W"], "layout=split&collection=work");
  assert.equal(f.detail(), "상세 W");
});

test("사람이 직접 고른 카드는 목록과 상관없이 그대로이고, 고르지 않은 상태로 돌아오면 첫 줄부터 다시 고른다", async (t) => {
  const f = await open(t, ["A", "B"]);
  await f.show(["A", "B"], "layout=split&card=B&detail=1");
  assert.equal(f.detail(), "상세 B");
  await f.show(["C", "A"], "layout=split&card=B&detail=1");
  assert.equal(f.detail(), "상세 B");
  await f.show(["C", "A"], "layout=table");
  assert.equal(f.detail(), null);
  await f.show(["C", "A"]);
  assert.equal(f.detail(), "상세 C");
});
