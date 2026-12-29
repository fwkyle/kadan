import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import { loadGui } from "./helpers/fake-react.ts";

// 대시보드를 열면 마지막으로 받은 현황을 먼저 보인다(KDN-TODO-1126). 보관·버리기는 진짜 코드로, 화면은 react-dom으로 그려 본다.
type State = { data?: object; stored?: boolean };
let state: State = {};
const gui = loadGui({
  resource: {
    useResource: (path: string) => ({ error: null, refreshing: false, refresh: () => {},
      ...(path === "status" ? state : { data: undefined }) }),
    save: () => { throw new Error("writes disabled"); },
  },
  navigation: new Proxy({}, { get: (_, key) => (key === "__esModule" ? false : () => "/") }),
});
(Module as unknown as { _extensions: Record<string, () => void> })._extensions[".css"] = () => {};
const g = globalThis as Record<string, any>;
const define = (name: string, value: unknown) => Object.defineProperty(g, name, { value, configurable: true, writable: true });
g.matchMedia = () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} });
g.ResizeObserver = g.MutationObserver = class { observe() {} disconnect() {} };
g.document.createElementNS = (_: string, tag: string) => g.document.createElement(tag);
g.document.documentElement = { dataset: {} };
let script = "", writes = 0, blocked = false;
const kept = new Map<string, string>();
g.document.querySelector = () => ({ src: script });
define("localStorage", {
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => { if (blocked) throw new Error("QuotaExceededError"); writes++; kept.set(key, value); },
  removeItem: (key: string) => { kept.delete(key); },
});
beforeEach(() => {
  kept.clear();
  script = "http://127.0.0.1:8790/dashboard-assets/assets/index-A.js"; writes = 0; blocked = false;
  define("location", { hostname: "127.0.0.1" });
});

const { React } = gui;
const { statusOptions, dropLastStatus } = gui.source("status-resource.tsx");
const { AppContext } = gui.source("ui.tsx");
const NOTICE = "마지막으로 받은 현황을 먼저 보입니다. 최신 값을 읽으면 바뀝니다.";

test("이 컴퓨터에서 연 화면은 마지막 현황을 두었다가 다음에 열 때 먼저 보인다", () => {
  for (const hostname of ["127.0.0.1", "localhost", "[::1]"]) {
    kept.clear();
    define("location", { hostname });
    const first = statusOptions();
    assert.equal(first.initial, undefined, "처음에는 둔 값이 없다");
    first.onData({ rows: [1] });
    assert.deepEqual(statusOptions().initial, { rows: [1] }, hostname);
  }
});

test("원격 보기에는 현황을 두지도 꺼내지도 않는다", () => {
  statusOptions().onData({ rows: [1] });
  for (const hostname of ["kadan.example.com", "192.168.0.10", "127.0.0.1.example.com"]) {
    define("location", { hostname });
    assert.deepEqual(statusOptions(), {}, hostname);
  }
});

test("응답이 자주 와도 1분에 한 번만 쓰고, 그사이 값은 화면이 닫히기 전까지 기억한다", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const options = statusOptions();
  options.onData({ n: 1 });
  for (let n = 2; n <= 4; n++) { t.mock.timers.tick(15_000); options.onData({ n }); }
  assert.equal(writes, 1);
  assert.deepEqual(options.initial, { n: 4 });
  t.mock.timers.tick(15_000);
  options.onData({ n: 5 });
  assert.equal(writes, 2);
  assert.deepEqual(statusOptions().initial, { n: 5 });
});

test("화면 빌드가 바뀌었거나 둔 값이 깨졌으면 버리고, 화면 오류 뒤에는 지운다", () => {
  statusOptions().onData({ n: 1 });
  script = script.replace("index-A", "index-B");
  assert.equal(statusOptions().initial, undefined, "다른 빌드의 값");
  script = script.replace("index-B", "index-A");
  assert.deepEqual(statusOptions().initial, { n: 1 });
  dropLastStatus();
  assert.equal(statusOptions().initial, undefined, "지운 값");
  kept.set("kadan:last-status:v1", "{");
  assert.equal(statusOptions().initial, undefined, "깨진 값");
  blocked = true;
  statusOptions().onData({ n: 2 }); // 쓰지 못해도 던지지 않는다.
});

const ROLE = "a-작업1";
const status = () => ({
  collectedAt: "2026-12-29T05:10:00.000Z", alerts: null, hierarchy: { "a-슈퍼": "@user" }, rows: [], works: [],
  live: ["a-슈퍼", ROLE, "대시보드"].map((role) => ({ role, harness: "codex", model: "m", effort: null, pidState: "match", recordedPid: "101" })),
  askTo: { "a-슈퍼": "a-슈퍼", [ROLE]: "a-슈퍼" },
});
const draw = async (screen: ReturnType<typeof gui.mount>, page: unknown, hash: string) => screen.draw(
  React.createElement(AppContext.Provider, { value: { token: "t", readOnly: false, notice: () => {}, draft: () => {} } },
    React.createElement(page, { url: new URL("http://127.0.0.1/#" + hash) })));

test("전체 현황: 둔 현황을 받은 시각과 함께 먼저 보이고, 새 응답이 오면 안내가 사라진다", async (t) => {
  const Status = gui.source("pages/Status.tsx").default, screen = gui.mount();
  t.after(screen.close);
  const decision = { id: "d1", question: "머지할까요", requestedBy: "a-슈퍼", recommendation: "네" };
  const data = { ...status(), boards: [], decisions: [decision], alerts: { count: 0, items: [] }, supervisors: null,
    flow: { total: 0, unconfirmedCount: 0, unconfirmed: [] }, recent: [], recentCounts: {}, watchHtml: "", waitingQuestions: 0 };
  state = { data, stored: true };
  await draw(screen, Status, "status");
  const { time } = gui.source("ui.tsx"), text = () => screen.container.textContent;
  assert.ok(text().includes(NOTICE));
  assert.ok(text().includes("수집 " + time(data.collectedAt)), "언제 받은 값인지 보인다");
  assert.ok(text().includes("머지할까요"), "빈 화면이 아니라 둔 내용이 보인다");
  state = { data, stored: false };
  await draw(screen, Status, "status");
  assert.ok(!text().includes(NOTICE));
});

test("전략 맵: 둔 현황을 보이는 동안은 안내가 있고 보기만 한다. 새 응답이 오면 안내가 사라지고 조작이 열린다", async (t) => {
  const StrategyMap = gui.source("pages/StrategyMap.tsx").default, screen = gui.mount();
  t.after(screen.close);
  const buttons = () => screen.container.all("button").map((b) => b.textContent);
  state = { data: status(), stored: true };
  await draw(screen, StrategyMap, "strategy-map");
  await gui.click(screen.container.all("button").find((b) => b.textContent.includes(ROLE))!);
  assert.ok(screen.container.textContent.includes(NOTICE));
  assert.deepEqual(buttons().filter((text) => text.includes("다시 띄우기")), [], "둔 값으로 역할을 다시 띄울 수 있다");
  assert.equal(screen.container.all("textarea").length, 0, "둔 값으로 질문을 보낼 수 있다");
  state = { data: status(), stored: false };
  await draw(screen, StrategyMap, "strategy-map");
  assert.ok(!screen.container.textContent.includes(NOTICE));
  assert.ok(buttons().filter((text) => text.includes("다시 띄우기")).length >= 2, "역할과 기반 세션의 단추");
  assert.equal(screen.container.all("textarea").length, 1);
});

test("실행 모델 설정의 떠 있는 세션 줄은 둔 현황을 쓰지 않고 새 응답을 기다린다", async (t) => {
  const { OriginFeed } = gui.source("pages/Runners.tsx"), screen = gui.mount(), seen: unknown[] = [];
  t.after(screen.close);
  const feed = () => screen.draw(React.createElement(OriginFeed, { onLive: (live: unknown) => { seen.push(live); } }));
  state = { data: { live: [{ role: ROLE }] }, stored: true };
  await feed();
  assert.equal(seen.at(-1), null);
  state = { ...state, stored: false };
  await feed();
  assert.deepEqual(seen.at(-1), [{ role: ROLE }]);
});
