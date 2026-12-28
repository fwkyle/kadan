import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { loadGui, type FakeNode } from "./helpers/fake-react.ts";

// 12-25 F06: 전략 맵에서 고른 역할이 자동 갱신 때 지도에서 빠져도 옆 칸·쓰던 질문·다시 띄우기 실패 이유가 남는지 본다.
// 자료(resource)만 가짜로 바꾸고 StrategyMap·StrategyTree·AskSuper·RestartRole은 실제 소스를 react-dom으로 그린다.
type Data = Record<string, unknown>;
let current: Data = {};
let saving: (path: string, fields: Record<string, string>) => Promise<unknown> = async () => ({ result: {} });
const gui = loadGui({
  resource: {
    useResource: (path: string) => ({ data: path === "status" ? current : { items: [] }, error: null, refreshing: false, refresh: () => {} }),
    save: (path: string, fields: Record<string, string>) => saving(path, fields),
  },
  navigation: new Proxy({}, { get: (_, key) => (key === "__esModule" ? false : () => "/") }),
});
// 접는 목록(좁은 화면)으로 그린다. 역할마다 단추 하나라 누르기 쉽다. 옆 칸은 넓은 화면과 같은 부품이다.
const g = globalThis as Record<string, any>;
g.matchMedia = () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} });
g.ResizeObserver = class { observe() {} disconnect() {} };
g.document.createElementNS = (_: string, tag: string) => g.document.createElement(tag);

const { React } = gui;
const StrategyMap = gui.source("pages/StrategyMap.tsx").default;
const { AppContext } = gui.source("ui.tsx");
const GONE = "지도에서 빠짐", ROLE = "a-작업1", OTHER = "a-작업2";
const session = (role: string, recordedPid = "101") => ({ role, harness: "codex", model: "m", effort: null, pidState: "match", recordedPid });
const status = (live: object[], rows: object[] = []): Data => ({
  collectedAt: new Date().toISOString(), alerts: null, hierarchy: { "a-슈퍼": "@user" }, rows, live,
  askTo: { "a-슈퍼": "a-슈퍼", [ROLE]: "a-슈퍼", [OTHER]: "a-슈퍼" },
});
const ALL = [session("a-슈퍼"), session(ROLE), session(OTHER)], WITHOUT = [session("a-슈퍼"), session(OTHER)];

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });
async function open(live: object[] = ALL) {
  const drafts = new Set<string>(), screen = gui.mount();
  const context = { token: "t", readOnly: false, notice: () => {},
    draft: (key: string, dirty: boolean) => { if (dirty) drafts.add(key); else drafts.delete(key); } };
  const draw = (data: Data) => {
    current = data;
    return screen.draw(React.createElement(AppContext.Provider, { value: context },
      React.createElement(StrategyMap, { url: new URL("https://kadan.example.com/#strategy-map") })));
  };
  await draw(status(live));
  closers.push(screen.close);
  const all = (tag: string) => screen.container.all(tag);
  const side = () => all("aside")[0].textContent;
  const button = (text: string, within: FakeNode = screen.container) => within.all("button").find((b) => b.textContent.includes(text))!;
  const fire = (node: FakeNode, name: string, event: object = {}) => {
    const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"))!;
    return React.act(async () => { (node as any)[key][name]({ preventDefault: () => {}, target: node, currentTarget: node, ...event }); });
  };
  const type = (node: FakeNode, value: string) => { node.value = value; return fire(node, "onChange"); };
  return { screen, drafts, draw, all, side, button, fire, type, question: () => all("textarea")[0] };
}

test("F06 고른 역할이 지도에서 빠져도 옆 칸과 쓰던 질문이 남고, 돌아오면 최신 상태로 이어진다", async () => {
  const s = await open();
  await gui.click(s.button(ROLE));
  await s.type(s.question(), "왜 멈췄어?");
  assert.doesNotMatch(s.side(), new RegExp(GONE));
  await s.draw(status(WITHOUT));
  assert.equal(s.question()?.value, "왜 멈췄어?", "쓰던 질문이 남는다");
  assert.match(s.side(), new RegExp(`^${ROLE}`), "옆 칸이 남는다");
  assert.equal(s.side().split(GONE).length, 2, "표시는 한 줄");
  await s.draw(status(ALL, [{ key: "r/1", owner: ROLE, bucket: "running", title: "새 카드", healthLabel: "작업중" }]));
  assert.doesNotMatch(s.side(), new RegExp(GONE), "돌아오면 표시가 사라진다");
  assert.match(s.side(), /상태작업중/);
  assert.match(s.side(), /진행 카드 1장/);
  assert.equal(s.question().value, "왜 멈췄어?");
});

test("F06 다시 띄우기 응답 전에 역할이 지도에서 빠져도 실패 이유가 보인다", async () => {
  const s = await open();
  let fail!: (error: Error) => void;
  saving = () => new Promise((_, reject) => { fail = reject; });
  await gui.click(s.button(ROLE));
  const side = s.all("aside")[0];
  await gui.click(s.button("다시 띄우기", side));
  await s.type(side.all("input").find((n) => n.nodeName === "INPUT")!, "응답 없음");
  await s.fire(side.all("form")[0], "onSubmit");
  await s.draw(status(WITHOUT));
  await React.act(async () => fail(new Error("새 창을 띄우지 못했다")));
  assert.match(s.side(), /새 창을 띄우지 못했다/);
  await s.draw(status(WITHOUT));
  assert.match(s.side(), /새 창을 띄우지 못했다/, "다음 갱신에도 남는다");
});

// 진행 카드가 있는 역할은 창이 죽어도 지도에 남아 세대(generation)만 사라진다. 위 시험은 지도에서 빠져 옛 세대가 남는 경우다.
test("TODO-992 카드가 있는 역할이 지도에 남은 채 죽어도 다시 띄우기 실패 이유가 보이고 버튼·폼은 숨는다", async () => {
  const s = await open();
  const card = [{ key: "r/1", owner: ROLE, bucket: "running", title: "카드", healthLabel: "작업중" }];
  let fail!: (error: Error) => void;
  saving = () => new Promise((_, reject) => { fail = reject; });
  await s.draw(status(ALL, card));
  await gui.click(s.button(ROLE));
  const side = s.all("aside")[0];
  await gui.click(s.button("다시 띄우기", side));
  await s.type(side.all("input").find((n) => n.nodeName === "INPUT")!, "응답 없음");
  await s.fire(side.all("form")[0], "onSubmit");
  await s.draw(status(WITHOUT, card));
  assert.doesNotMatch(s.side(), new RegExp(GONE), "지도에는 남아 있다");
  const restartForms = () => side.all("form").filter((f) => !f.all("textarea").length);
  await React.act(async () => fail(new Error("새 창을 띄우지 못했다")));
  for (const when of ["응답 직후", "다음 갱신"]) {
    assert.match(s.side(), /새 창을 띄우지 못했다/, when);
    assert.equal(s.button("다시 띄우기", side), undefined, when + ": 버튼은 숨는다");
    assert.equal(restartForms().length, 0, when + ": 폼은 숨는다");
    await s.draw(status(WITHOUT, card));
  }
  await s.draw(status(ALL, card));
  assert.equal(restartForms().length, 1, "세대가 돌아오면 쓰던 폼이 다시 나온다");
});

test("F06 지도에서 빠진 역할의 옆 칸은 닫기나 다른 유닛 선택으로 닫힌다", async () => {
  for (const [label, act] of [["닫기", "닫기"], ["다른 유닛", OTHER]]) {
    const s = await open();
    await gui.click(s.button(ROLE));
    await s.type(s.question(), "쓰던 글");
    await s.draw(status(WITHOUT));
    assert.match(s.side(), new RegExp(GONE), label);
    await gui.click(s.button(act));
    assert.doesNotMatch(s.side(), new RegExp(`${GONE}|${ROLE}`), label);
    if (act === OTHER) assert.equal(s.question().value, "", "다른 유닛의 질문 칸은 비어 있다");
    else assert.match(s.side(), /유닛이나 발령 전 창고를 누르면/);
    // 닫은 뒤에는 역할이 돌아와도 저절로 열리지 않는다.
    await s.draw(status(ALL));
    assert.doesNotMatch(s.side(), new RegExp(ROLE), label);
  }
});

test("F06 쓰던 질문은 이탈 확인에 걸리고, 비우거나 보내거나 화면을 떠나면 풀린다", async () => {
  const s = await open();
  await gui.click(s.button(ROLE));
  assert.equal(s.drafts.size, 0);
  await s.type(s.question(), "질문");
  assert.equal(s.drafts.size, 1, "쓰는 동안 걸린다");
  await s.type(s.question(), "  ");
  assert.equal(s.drafts.size, 0, "비우면 풀린다");
  await s.type(s.question(), "질문");
  const form = () => s.all("form").find((f) => f.all("textarea").length)!;
  saving = async () => { throw new Error("보내지 못했다"); };
  await s.fire(form(), "onSubmit");
  assert.equal(s.drafts.size, 1, "보내기가 실패하면 글이 남으므로 계속 걸린다");
  saving = async () => ({ result: { to: "a-슈퍼" } });
  await s.fire(form(), "onSubmit");
  assert.equal(s.question().value, "");
  assert.equal(s.drafts.size, 0, "보내면 풀린다");
  await s.type(s.question(), "또 질문");
  assert.equal(s.drafts.size, 1);
  await s.screen.close();
  assert.equal(s.drafts.size, 0, "화면을 떠나면 풀린다");
});

test("F06 지도에서 빠진 역할에 대한 질문은 옛 상태를 지금 상태처럼 보내지 않는다", async () => {
  const s = await open();
  let sent: Record<string, string> = {};
  saving = async (_, fields) => { sent = fields; return { result: { to: "a-슈퍼" } }; };
  await gui.click(s.button(ROLE));
  await s.draw(status(WITHOUT));
  await s.type(s.question(), "어디 갔어?");
  await s.fire(s.all("form").find((f) => f.all("textarea").length)!, "onSubmit");
  assert.equal(sent.unit, ROLE);
  assert.match(sent.context, new RegExp(`^유닛: ${ROLE} · 작업자·검수자 · ${GONE} · `));
});
