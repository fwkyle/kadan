import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Module, { createRequire } from "node:module";
import { loadGui } from "./helpers/fake-react.ts";

// 실행 모델 설정의 '떠 있는 N개' 줄이 읽는 세션 목록(KDN-TODO-143). 조회 상태가 바뀌는 순서가 문제였던 곳이라,
// 가짜 상태를 넣지 않고 진짜 조회 코드(resource.ts)와 화면을 함께 돌린다. 가짜는 서버 응답과 시계뿐이다.
const resource: Record<string, any> = {};
const gui = loadGui({ resource, navigation: {} });
(Module as unknown as { _extensions: Record<string, () => void> })._extensions[".css"] = () => {};
const { React } = gui, req = createRequire(import.meta.filename);
const src = path.join(import.meta.dirname, "../src") + path.sep;
const g = globalThis as Record<string, any>;
g.location = new URL("http://127.0.0.1/");
g.document.querySelector = () => null;

const session = (source: string) => ({ role: "demo", profile: "worker", pidState: "match", launch: { source } });
const list = (...sources: string[]) => ({ live: sources.map(session) });
const answer = (body: object) => () => Promise.resolve(Response.json(body));
const down = () => Promise.resolve(new Response("저장소 확인 불가", { status: 503 }));
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };

function open(t: TestContext, readOnly = false) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  // 받아 둔 자료는 파일 안에 남으므로 시험마다 새로 연 페이지처럼 다시 읽는다.
  for (const file of Object.keys(req.cache)) if (file.startsWith(src)) delete req.cache[file];
  Object.assign(resource, gui.source("resource.ts"));
  const { OriginFeed } = gui.source("pages/Runners.tsx"), { AppContext } = gui.source("ui.tsx");
  const { useStatus } = gui.source("status-resource.tsx");
  const StatusPage = () => { useStatus(); return null; };
  const server: Record<string, () => Promise<Response>> = { roles: down, status: down };
  const asked: string[] = [], fresh: string[] = [], seen: (string | null)[] = [];
  g.fetch = (url: string, { signal }: { signal: AbortSignal }) => {
    // 보내기 전에 취소한 요청은 브라우저처럼 서버로 가지 않는다.
    if (signal.aborted) return Promise.reject(signal.reason);
    const name = url.split("?")[0].split("/").at(-1)!;
    asked.push(name);
    if (new URL(url, g.location).searchParams.has("fresh")) fresh.push(name);
    return server[name]();
  };
  const onLive = (live: ReturnType<typeof list>["live"] | null) => {
    seen.push(live && live.map((one) => one.launch.source).join());
  };
  const screen = gui.mount();
  t.after(screen.close);
  const act = (run: () => unknown) => React.act(async () => { run(); await flush(); });
  // screen.draw가 이미 React.act로 감싼다. 겹쳐 감싸지 않고, 다 그린 뒤에 응답을 기다린다.
  const draw = async (page: unknown, props = {}) => {
    await screen.draw(React.createElement(AppContext.Provider,
      { value: { token: "", readOnly, notice: () => {}, draft: () => {} } }, React.createElement(page, props)));
    await act(() => {});
  };
  return {
    server, asked, fresh, seen, act,
    count: (name: string) => asked.filter((one) => one === name).length,
    statusPage: () => draw(StatusPage),
    settingsPage: () => draw(OriginFeed, { onLive }),
    pass: (ms: number) => act(() => t.mock.timers.tick(ms)),
    // 역할 창구만 다시 읽는다. 현황은 건드리지 않는다.
    rereadRoles: () => act(() => resource.prime("roles")),
    // 나중에 답하는 서버. 돌려준 함수를 부르면 답이 온다.
    hold: (name: string) => {
      let reply = (_: object) => {};
      server[name] = () => new Promise((resolve) => { reply = (body) => resolve(Response.json(body)); });
      return (body: object) => act(() => reply(body));
    },
  };
}

test("역할 창구가 503이면 새 현황이 올 때까지 앞 목록을 두고, 전에 본 옛 현황으로 덮지 않는다", async (t) => {
  const page = open(t);
  page.server.status = answer(list("override"));
  await page.statusPage();
  await page.pass(1000);
  page.server.roles = answer(list("settings"));
  await page.settingsPage();
  assert.equal(page.seen.at(-1), "settings");
  assert.equal(page.count("status"), 1, "역할 창구가 답하는데 현황을 불렀다");

  page.server.roles = down;
  const reply = page.hold("status");
  await page.pass(15_000);
  assert.equal(page.count("status"), 2);
  assert.equal(page.seen.at(-1), "settings");
  // 끊긴 채로 화면을 나갔다 와도 같다.
  await page.statusPage();
  await page.settingsPage();
  assert.equal(page.seen.at(-1), "settings");
  assert.ok(!page.seen.includes("override"), "더 오래된 현황이 새 목록을 덮었다");

  await reply(list("fallback"));
  assert.equal(page.seen.at(-1), "fallback");
  page.server.roles = answer(list("as"));
  await page.pass(15_000);
  assert.equal(page.seen.at(-1), "as", "역할 창구가 되살아나면 다시 그쪽을 쓴다");
});

test("방금 본 현황이라 다시 읽지 않을 때도, 역할 목록보다 오래됐으면 바로 새로 읽는다", async (t) => {
  // 같은 시각에 받은 현황도 더 새것이라는 근거가 없다.
  for (const gap of [1000, 0]) {
    await t.test(`${gap}ms 차이`, async (t) => {
      const page = open(t);
      page.server.status = answer(list("override"));
      await page.statusPage();
      await page.pass(gap);
      page.server.roles = answer(list("settings"));
      await page.settingsPage();
      page.server.roles = down;
      const reply = page.hold("status");
      await page.rereadRoles();
      assert.equal(page.count("status"), 2, "옛 현황을 그대로 두고 기다린다");
      // 서버도 10초 동안 같은 수집을 다시 준다. 그 값을 새 응답으로 받지 않게 새로 수집시킨다.
      assert.deepEqual(page.fresh, ["status"]);
      assert.ok(!page.seen.includes("override"));
      assert.equal(page.seen.at(-1), "settings");
      await page.pass(100); // 답이 오는 데 걸린 시간
      await reply(list("fallback"));
      assert.equal(page.seen.at(-1), "fallback");
      assert.equal(page.count("status"), 2, "한 번만 새로 읽는다");
      await page.pass(15_000);
      assert.equal(page.count("status"), 3);
      assert.deepEqual(page.fresh, ["status"], "주기 조회까지 새로 수집시킨다");
    });
  }
});

test("늦게 온 현황이라도 서버가 역할 목록보다 먼저 수집한 것이면 덮지 않는다", async (t) => {
  const page = open(t), collected = (second: number) => ({ collectedAt: `2026-12-31T12:00:0${second}.000Z` });
  page.server.roles = answer({ ...list("settings"), ...collected(2) });
  await page.settingsPage();
  page.server.roles = down;
  page.server.status = answer({ ...list("override"), ...collected(1) });
  await page.pass(15_000);
  assert.equal(page.count("status"), 1);
  assert.deepEqual([...new Set(page.seen.slice(1))], ["settings"]);
  page.server.status = answer({ ...list("fallback"), ...collected(3) });
  await page.pass(15_000);
  assert.equal(page.seen.at(-1), "fallback");
});

test("지킬 앞 목록이 없으면 서버에 새 수집을 시키지 않는다", async (t) => {
  const page = open(t);
  page.server.status = answer(list("fallback"));
  await page.settingsPage();
  assert.equal(page.seen.at(-1), "fallback");
  assert.deepEqual(page.asked, ["roles", "status"]);
  assert.deepEqual(page.fresh, []);
});

test("역할 창구가 세션을 모르거나 옛 서버로 바뀌어도 줄이 사라졌다 돌아오지 않는다", async (t) => {
  const { launch: _, ...bare } = session("settings");
  for (const [name, body] of [["live가 null", { live: null }], ["launch 칸이 없음", { live: [bare] }]] as const) {
    for (const [known, shown] of [[list("settings"), "settings"], [list(), ""]] as const) {
      await t.test(`${name}, 앞 목록 ${known.live.length}개`, async (t) => {
        const page = open(t);
        page.server.status = answer(list("override"));
        await page.statusPage();
        await page.pass(1000);
        page.server.roles = answer(known);
        await page.settingsPage();
        const before = page.seen.length;
        page.server.roles = answer(body);
        const reply = page.hold("status");
        await page.pass(15_000);
        assert.deepEqual([...new Set(page.seen.slice(before - 1))], [shown]);
        await reply(list("fallback"));
        assert.equal(page.seen.at(-1), "fallback");
      });
    }
  }
});

test("한 번 받은 뒤 역할 창구가 시간 초과되면 현황으로 읽는다", async (t) => {
  const page = open(t);
  page.server.roles = answer(list("settings"));
  await page.settingsPage();
  page.hold("roles");
  const reply = page.hold("status");
  await page.pass(15_000);
  assert.equal(page.count("status"), 0);
  await page.pass(60_000);
  assert.equal(page.count("status"), 1);
  assert.equal(page.seen.at(-1), "settings");
  await reply(list("fallback"));
  assert.equal(page.seen.at(-1), "fallback");
});

test("현황으로 읽는 동안 저장해 모두 다시 읽어도, 새 응답이 올 때까지 보던 목록을 둔다", async (t) => {
  const page = open(t);
  page.server.roles = answer(list("settings"));
  await page.settingsPage();
  page.server.roles = down;
  page.server.status = answer(list("fallback"));
  await page.pass(15_000);
  assert.equal(page.seen.at(-1), "fallback");
  const before = page.seen.length;
  page.hold("status");
  await page.act(() => resource.invalidateResources());
  assert.deepEqual([...new Set(page.seen.slice(before - 1))], ["fallback"]);
});

test("원격 보기는 역할 창구를 한 번도 부르지 않고 현황으로 읽는다", async (t) => {
  const page = open(t, true);
  page.server.status = answer(list("settings"));
  await page.settingsPage();
  assert.equal(page.seen.at(-1), "settings");
  for (let i = 0; i < 3; i++) await page.pass(15_000);
  assert.deepEqual(page.asked, ["status", "status", "status", "status"]);
  assert.deepEqual(page.fresh, []);
});
