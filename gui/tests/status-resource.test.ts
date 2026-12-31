import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Module, { createRequire } from "node:module";
import { loadGui } from "./helpers/fake-react.ts";

// 대시보드를 열면 마지막으로 받은 현황을 먼저 보인다(KDN-TODO-1126). 보관·버리기는 진짜 코드로, 화면은 react-dom으로 그려 본다.
type State = { data?: object; stored?: boolean };
const ROLES_AT = 1, STATUS_AT = 2; // 받은 시각. 현황이 역할 목록보다 새것이다.
let state: State = {};
const session: { data?: object } = { data: { token: "t" } }, asked = new Map<string, unknown>(); // 주소마다 마지막으로 받은 조회 설정
let roles: { data?: object; error?: string | null } = {}; // 역할 창구가 돌려줄 결과
const answers = new Map<string, object>(); // 현황·session 밖의 주소가 돌려줄 자료
let saved: object | null = null; // 저장이 돌려줄 결과. 없으면 저장을 막는다.
let onTheWay = () => {}; // 답을 보낸 뒤 결과가 오기 전에 부른다.
const dropped: string[] = []; // 받아 둔 값을 비우라고 부른 주소
const gui = loadGui({
  resource: {
    useResource: (path: string, options: unknown) => {
      asked.set(path, options);
      return { error: null, refreshing: false, timedOut: false, refresh: async () => {},
        updatedAt: path === "roles" ? ROLES_AT : STATUS_AT,
        ...(path === "status" ? state : path === "session" ? session : path === "roles" ? roles : { data: answers.get(path) }) };
    },
    prime: () => {},
    setReadOnly: () => {},
    dropStored: (path: string) => { dropped.push(path); },
    save: async () => { await null; onTheWay(); if (!saved) throw new Error("writes disabled"); return saved; },
  },
  navigation: new Proxy({ useLocation: () => "http://127.0.0.1/#status", viewOf: () => "status" } as object, {
    get: (own, key) => (key === "__esModule" ? false : Reflect.get(own, key) ?? (() => "/")),
  }),
});
(Module as unknown as { _extensions: Record<string, () => void> })._extensions[".css"] = () => {};
const req = createRequire(import.meta.filename);
const g = globalThis as Record<string, any>;
const define = (name: string, value: unknown) => Object.defineProperty(g, name, { value, configurable: true, writable: true });
const openAt = (hostname: string) => define("location", new URL("http://" + hostname + ":8790/#status"));
g.matchMedia = () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} });
g.ResizeObserver = g.MutationObserver = class { observe() {} disconnect() {} };
g.document.createElementNS = (_: string, tag: string) => g.document.createElement(tag);
g.document.documentElement = { dataset: {} };
const onVisibility: (() => void)[] = [];
g.document.addEventListener = (name: string, run: () => void) => { if (name === "visibilitychange") onVisibility.push(run); };
const show = (visible: boolean) => { g.document.hidden = !visible; for (const run of onVisibility) run(); };
let script = "", writes = 0, blocked = false;
const kept = new Map<string, string>();
g.document.querySelector = () => ({ src: script });
const usable = () => { if (blocked) throw new Error("저장소를 쓸 수 없다"); };
define("localStorage", {
  getItem: (key: string) => { usable(); return kept.get(key) ?? null; },
  setItem: (key: string, value: string) => { usable(); writes++; kept.set(key, value); },
});
beforeEach(() => {
  kept.clear();
  onVisibility.length = 0;
  roles = {};
  script = "http://127.0.0.1:8790/dashboard-assets/assets/index-A.js"; writes = 0; blocked = false;
  openAt("127.0.0.1");
});

const { React } = gui;
const { statusOptions, dropLastStatus, forgetLastStatus } = gui.source("status-resource.tsx");
const at = (hour: number) => ({ collectedAt: `2026-12-29T0${hour}:00:00.000Z` });
// 새로 연 페이지처럼 그 파일들만 처음부터 다시 읽는다. 다른 시험이 쓰던 것은 제자리에 돌려놓는다.
const reopened = (...files: string[]) => {
  const paths = files.map((file) => path.join(import.meta.dirname, "../src", file));
  const used = paths.map((file) => req.cache[file]);
  for (const file of paths) delete req.cache[file];
  const pages = files.map((file) => gui.source(file));
  paths.forEach((file, i) => { req.cache[file] = used[i]; if (!used[i]) delete req.cache[file]; });
  return pages;
};
const { AppContext } = gui.source("ui.tsx");
const NOTICE = "마지막으로 받은 현황을 먼저 보입니다. 최신 값을 읽으면 바뀝니다.";

test("이 컴퓨터에서 연 화면은 마지막 현황을 두었다가 다음에 열 때 먼저 보인다", () => {
  for (const hostname of ["127.0.0.1", "localhost", "[::1]"]) {
    kept.clear();
    openAt(hostname);
    const first = statusOptions();
    assert.equal(first.initial, undefined, "처음에는 둔 값이 없다");
    first.onData({ rows: [1] });
    assert.deepEqual(statusOptions().initial, { rows: [1] }, hostname);
  }
});

test("원격 보기에는 현황을 두지도 꺼내지도 않는다", () => {
  statusOptions().onData({ rows: [1] });
  for (const hostname of ["kadan.example.com", "192.168.0.10", "127.0.0.1.example.com"]) {
    openAt(hostname);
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

test("탭을 숨기거나 닫으면 아직 쓰지 않은 마지막 값을 써서, 방금 본 현황이 남는다", () => {
  const options = statusOptions();
  options.onData({ waiting: 1 });
  options.onData({ waiting: 0 }); // 1분이 안 지나 쓰지 않았다.
  assert.deepEqual(statusOptions().initial, { waiting: 1 });
  show(false);
  assert.deepEqual(statusOptions().initial, { waiting: 0 });
  assert.equal(writes, 2);
  show(true);
  show(false);
  assert.equal(writes, 2, "새로 받은 것이 없으면 다시 쓰지 않는다");
});

test("오래된 탭을 나중에 닫아도 다른 탭이 둔 더 새 현황을 덮지 않는다", () => {
  const old = statusOptions(), recent = statusOptions();
  old.onData(at(1));
  old.onData(at(2)); // 1분이 안 지나 쓰지 않았다.
  recent.onData(at(5));
  show(false);
  assert.deepEqual(statusOptions().initial, at(5));
  // 화면 빌드가 다른 탭의 값이라도 더 새것이면 둔다.
  script = script.replace("index-A", "index-B");
  old.onData(at(3));
  show(false);
  script = script.replace("index-B", "index-A");
  assert.deepEqual(statusOptions().initial, at(5));
});

test("컴퓨터 시계가 앞서 있을 때 둔 현황은 더 새것으로 치지 않는다", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at(5).collectedAt) });
  statusOptions().onData(at(9)); // 지금은 5시인데 9시에 받았다고 적혀 있다.
  statusOptions().onData(at(4));
  assert.deepEqual(statusOptions().initial, at(4));
});

test("화면 빌드가 바뀌었거나 둔 값이 깨졌으면 버리고, 화면 오류 뒤에도 버린다", () => {
  statusOptions().onData({ n: 1 });
  script = script.replace("index-A", "index-B");
  assert.equal(statusOptions().initial, undefined, "다른 빌드의 값");
  script = script.replace("index-B", "index-A");
  assert.deepEqual(statusOptions().initial, { n: 1 });
  dropLastStatus();
  assert.equal(statusOptions().initial, undefined, "버린 값");
  kept.set("kadan:last-status:v1", "{");
  assert.equal(statusOptions().initial, undefined, "깨진 값");
  // 저장소를 쓰지도 읽지도 못해도 던지지 않는다.
  blocked = true;
  statusOptions().onData({ n: 2 });
  forgetLastStatus();
  dropLastStatus();
});

test("화면 오류가 난 뒤에는 그 페이지에서 다시 쓰지 않는다(왼쪽 목록이 같은 값을 계속 받는다)", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at(1).collectedAt) });
  const options = statusOptions();
  options.onData(at(1));
  dropLastStatus();
  t.mock.timers.tick(61_000);
  options.onData(at(2));
  show(false);
  assert.equal(statusOptions().initial, undefined);
  statusOptions().onData(at(2)); // 페이지를 다시 열면 다시 둔다.
  assert.deepEqual(statusOptions().initial, at(2));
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
  assert.ok(text().includes("수집 " + time(data.collectedAt) + " · " + NOTICE), "언제 받은 값인지 안내 바로 앞에 보인다");
  assert.ok(text().includes("머지할까요"), "빈 화면이 아니라 둔 내용이 보인다");
  state = { data, stored: false };
  await draw(screen, Status, "status");
  assert.ok(!text().includes(NOTICE));
});

test("'내 결정'에서 답하면 둔 현황을 버려, 다음에 열 때 답한 결정이 대기로 보이지 않는다", async (t) => {
  const item = { id: "d1", question: "머지할까요", requestedBy: "a-슈퍼", recommendation: "네", reason: "이유",
    options: ["네"], status: "open", revision: 1, at: "2026-12-29T01:00:00.000Z" };
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at(2).collectedAt) });
  t.after(() => { answers.clear(); saved = null; onTheWay = () => {}; });
  answers.set("decisions", { items: [item], answered: 0, past: 0 });
  // 현황을 보다가 넘어온 탭과 처음부터 '내 결정'으로 연 탭. 저장된 답과, 저장됐는지 모른 채 끝난 답(제한 시간 초과).
  for (const viaStatus of [true, false]) for (const stored of [true, false]) {
    const [, status, decisions] = reopened("status-resource.tsx", "pages/Status.tsx", "pages/Decisions.tsx");
    const screen = gui.mount(), waiting = () => ({ collectedAt: new Date().toISOString(), decisions: [item] });
    t.after(screen.close);
    const other = statusOptions(); // 현황을 보고 있는 다른 창
    other.onData(waiting());
    other.onData(waiting()); // 1분이 안 지나 아직 쓰지 않았다.
    let options = other;
    if (viaStatus) {
      state = { data: undefined };
      await draw(screen, status.default, "status");
      options = asked.get("status");
      options.onData(waiting());
      options.onData(waiting());
    }
    assert.ok(statusOptions().initial, "시험이 되려면 둔 현황이 있어야 한다");
    await draw(screen, decisions.default, "decisions");
    t.mock.timers.tick(1000);
    saved = stored ? { location: "", result: { revision: 2, delivery: { status: "sent" } } } : null;
    // 답을 보낸 뒤 저장되기 전에 다른 창이 받은 현황에는 그 결정이 아직 대기로 들어 있다.
    // 저장됐는지 모른 채 끝난 답은 다시 버릴 때가 없어, 그 틈에 받은 현황은 새 응답이 올 때까지 남는다(알고 둔 한계).
    onTheWay = () => { if (stored) { t.mock.timers.tick(1000); other.onData(waiting()); t.mock.timers.tick(1000); } };
    dropped.length = 0;
    await gui.submit(screen.container.all("form")[0]);
    assert.ok(dropped.includes("status"), "이 창이 둔 값을 보이던 중이면 비운다");
    if (viaStatus) assert.equal(options.initial, undefined, "이 창에서 자료가 치워졌다 다시 만들어질 때 쓸 값도 버린다");
    show(false);
    assert.equal(statusOptions().initial, undefined);
    show(true);
    t.mock.timers.tick(1000);
    const after = { collectedAt: new Date().toISOString(), decisions: [] };
    options.onData(after);
    show(false);
    assert.deepEqual(statusOptions().initial, after, "새 응답이 오면 다시 둔다");
    show(true);
    kept.clear();
    onVisibility.length = 0;
  }
});

// 이 파일의 다른 시험은 자료 읽기(resource)를 가짜로 바꿔 쓴다. 비우는 주소가 화면이 읽는 주소와 같은지는 진짜 코드로 본다.
test("답할 때 비우는 값은 현황 화면이 읽고 있는 바로 그 값이다", async (t) => {
  t.mock.method(globalThis, "fetch", () => new Promise(() => {}));
  const { useResource, dropStored } = gui.source("resource.ts"), screen = gui.mount();
  t.after(screen.close);
  const View = () => React.createElement("p", null, useResource("status", { initial: "둔 현황" }).data ?? "비었음");
  await screen.draw(React.createElement(View));
  assert.equal(screen.container.textContent, "둔 현황");
  await React.act(async () => dropStored("status"));
  assert.equal(screen.container.textContent, "비었음");
});

test("원격 보기의 '내 결정'에서 답해도 그 기기에 아무것도 적지 않는다", () => {
  openAt("kadan.example.com");
  forgetLastStatus();
  dropLastStatus();
  assert.equal(kept.size, 0);
});

test("현황을 읽는 화면과 왼쪽 목록은 같은 보관 설정을 쓰고, 저장소를 고른 현황은 두지 않는다", async (t) => {
  const screen = gui.mount(), none = () => {};
  t.after(screen.close);
  const Status = gui.source("pages/Status.tsx").default, Sidebar = gui.source("RepoSidebar.tsx").default;
  const StrategyMap = gui.source("pages/StrategyMap.tsx").default, { OriginFeed } = gui.source("pages/Runners.tsx");
  state = { data: undefined };
  const optionsOf = async (page: unknown, props: object, path = "status") => {
    asked.clear();
    await screen.draw(React.createElement(page, { url: new URL("http://127.0.0.1/#status"), ...props }));
    return asked.get(path) as { onData?: unknown };
  };
  const first = await optionsOf(Status, {});
  assert.equal(typeof first.onData, "function", "전체 현황이 응답을 두지 않는다");
  assert.equal(await optionsOf(Sidebar, { repo: null, view: "status" }), first);
  assert.equal(await optionsOf(StrategyMap, {}), first);
  roles = { error: "이 창구는 이 기계에서만 조회할 수 있습니다" };
  assert.equal(await optionsOf(OriginFeed, { onLive: none }), first);
  const shop = { url: new URL("http://127.0.0.1/?repo=shop#status") };
  assert.deepEqual(await optionsOf(Status, shop, "status?repo=shop"), {});
  assert.deepEqual(await optionsOf(Sidebar, { repo: "shop", view: "status" }, "status?repo=shop"), {});
});

test("왼쪽 목록: 둔 현황에서 본 슈퍼감독 이름은 현황 화면을 떠나면 지운다", async (t) => {
  const Sidebar = gui.source("RepoSidebar.tsx").default, screen = gui.mount();
  t.after(screen.close);
  const row = { repo: "shop", decisions: 0, merges: 0 }, url = new URL("http://127.0.0.1/#status");
  const at = (view: string) =>
    screen.draw(React.createElement(Sidebar, { url, repo: null, view, repos: [{ ...row, super: null }] }));
  const named = () => screen.container.textContent.includes("shop-슈퍼");
  for (const stored of [true, false]) {
    state = { data: { sidebar: [{ ...row, super: "shop-슈퍼" }] }, stored };
    await at("status");
    assert.ok(named(), "현황 화면에서는 보인다");
    await at("kanban");
    assert.equal(named(), !stored, stored ? "옛 이름이 안내 없이 남았다" : "새 응답에서 본 이름은 남긴다");
    await at("status");
  }
});

test("전략 맵: 둔 현황에서만 본 역할은 새 응답에 없으면 옆 칸에서도 사라진다", async (t) => {
  const StrategyMap = gui.source("pages/StrategyMap.tsx").default, screen = gui.mount();
  t.after(screen.close);
  const without = { ...status(), live: status().live.filter((s) => s.role !== ROLE), askTo: { "a-슈퍼": "a-슈퍼" } };
  const heads = () => screen.container.all("h2").map((h) => h.textContent);
  state = { data: status(), stored: true };
  await draw(screen, StrategyMap, "strategy-map");
  await gui.click(screen.container.all("button").find((b) => b.textContent.includes(ROLE))!);
  assert.ok(heads().includes(ROLE), "둔 현황의 역할도 눌러 볼 수 있다");
  state = { data: without, stored: false };
  await draw(screen, StrategyMap, "strategy-map");
  assert.ok(!heads().includes(ROLE), "며칠 전 값을 지금 값처럼 옆 칸에 남겼다");
  // 새 응답에서 본 역할이 그 뒤에 빠지면, 쓰던 질문이 사라지지 않게 지금까지처럼 마지막 모습을 둔다.
  state = { data: status(), stored: false };
  await draw(screen, StrategyMap, "strategy-map");
  assert.ok(heads().includes(ROLE));
  state = { data: without, stored: false };
  await draw(screen, StrategyMap, "strategy-map");
  assert.ok(heads().includes(ROLE));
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
  assert.equal(buttons().filter((text) => text.includes("다시 띄우기")).length, 1, "고른 역할의 단추 하나");
  assert.equal(screen.container.all("textarea").length, 1);
});

// 실행 모델 설정의 '값의 출처'가 읽는 세션 목록. 현황은 전체 수집이라 느려, 역할 창구를 먼저 읽는다(KDN-TODO-143).
const originFeed = (t: { after: (run: () => unknown) => void }) => {
  const { OriginFeed } = gui.source("pages/Runners.tsx"), screen = gui.mount(), seen: unknown[] = [];
  const onLive = (live: unknown) => { seen.push(live); };
  t.after(screen.close);
  asked.clear();
  return { seen, feed: () => screen.draw(React.createElement(OriginFeed, { onLive })) };
};
const launched = [{ role: ROLE, profile: "worker", pidState: "match", launch: { source: "settings" } }];

test("떠 있는 세션 줄: 역할 창구가 답하면 현황을 부르지 않는다", async (t) => {
  const { seen, feed } = originFeed(t);
  state = { data: { live: [{ role: "현황의 역할" }] }, stored: false };
  await feed();
  assert.equal(seen.at(-1), null, "답이 오기 전에는 모름이다");
  // 시작 기록이 없는 세션은 launch가 null이다. 칸이 있으므로 새 서버의 답이다. 빈 목록은 확인된 0개다.
  for (const live of [launched, [...launched, { role: "b", launch: null }], []]) {
    roles = { data: { live }, error: null };
    await feed();
    assert.deepEqual(seen.at(-1), live);
  }
  assert.ok(asked.has("roles"));
  assert.ok(!asked.has("status"), "무거운 현황을 불렀다");
});

test("떠 있는 세션 줄: 역할 창구가 실패하거나 모르거나 옛 서버면 현황으로 읽는다", async (t) => {
  const fromStatus = [{ role: "현황의 역할" }];
  const failures: [string, typeof roles][] = [
    ["원격 보기·오류", { error: "이 창구는 이 기계에서만 조회할 수 있습니다" }],
    ["받은 뒤의 오류", { data: { live: launched }, error: "저장소 확인 불가" }],
    ["세션 목록을 모름", { data: { live: null }, error: null }],
    ["live 칸이 없음", { data: {}, error: null }],
    ["launch 칸이 없는 옛 서버", { data: { live: [{ role: ROLE, profile: "worker", pidState: "match" }] }, error: null }],
  ];
  for (const [name, answer] of failures) {
    const { seen, feed } = originFeed(t);
    roles = answer;
    state = { data: { live: fromStatus }, stored: false };
    await feed();
    assert.ok(asked.has("status"), name);
    assert.deepEqual(seen.at(-1), fromStatus, name);
    // 역할 창구가 되살아나면 다시 그쪽을 쓴다.
    roles = { data: { live: launched }, error: null };
    asked.clear();
    await feed();
    assert.deepEqual(seen.at(-1), launched, name);
    assert.ok(!asked.has("status"), name);
  }
});

test("떠 있는 세션 줄: 역할 창구가 받은 뒤에 끊겨도 현황이 올 때까지 앞 목록을 둔다", async (t) => {
  const { seen, feed } = originFeed(t);
  roles = { data: { live: launched }, error: null };
  await feed();
  roles = { ...roles, error: "저장소 확인 불가" };
  state = { data: undefined };
  await feed();
  assert.deepEqual(seen.at(-1), launched, "줄이 사라졌다 다시 나타난다");
});

test("떠 있는 세션 줄: 현황으로 읽을 때는 둔 현황을 쓰지 않고 새 응답을 기다린다", async (t) => {
  const { seen, feed } = originFeed(t);
  roles = { error: "저장소 확인 불가" };
  state = { data: { live: [{ role: ROLE }] }, stored: true };
  await feed();
  assert.equal(seen.at(-1), null);
  state = { ...state, stored: false };
  await feed();
  assert.deepEqual(seen.at(-1), [{ role: ROLE }]);
});

// 진짜 main.tsx와 App.tsx를 띄운다. 둔 현황 때문에 화면이 깨졌으면 버려야 다음에 열 때 되풀이되지 않는다.
test("둔 현황 때문에 본문이나 왼쪽 목록에서 오류가 나면 버린다", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  g.IS_REACT_ACT_ENVIRONMENT = false; // act 안에서는 React가 화면 전체를 내린 오류를 알려 주지 않는다.
  t.after(() => { g.IS_REACT_ACT_ENVIRONMENT = true; session.data = { token: "t" }; });
  const main = path.join(import.meta.dirname, "../src/main.tsx");
  // 왼쪽 목록은 session 응답이 오기 전, 본문이 아직 없을 때 깨뜨린다. 본문도 같은 값을 읽어 먼저 깨지면 본문 쪽이 대신 지운다.
  const broken: [string, object, object?][] = [["본문", { rows: "목록이 아님" }, { token: "t" }], ["왼쪽 목록", { sidebar: "목록이 아님" }]];
  for (const [where, part, data] of broken) {
    session.data = data;
    const container = g.document.createElement("div");
    g.document.getElementById = (id: string) => (id === "root" ? container : null);
    kept.clear();
    statusOptions().onData(at(1));
    const remains = () => [...kept.values()].some((value) => value.includes(at(1).collectedAt));
    assert.ok(remains());
    state = { data: { ...status(), ...part }, stored: true };
    delete req.cache[main];
    gui.source("main.tsx");
    for (let i = 0; i < 300 && remains(); i++) await new Promise((done) => setTimeout(done, 10));
    const thrown = errors.mock.calls.filter((call) => call.arguments[0] instanceof TypeError);
    assert.ok(thrown.length > 0, where + ": 오류가 나지 않아 시험이 되지 않는다");
    assert.ok(!remains(), where + ": 둔 값이 남아 다시 열어도 또 깨진다");
    errors.mock.resetCalls();
  }
});
