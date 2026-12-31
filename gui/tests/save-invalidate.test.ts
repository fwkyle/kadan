import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";
import { CENTER_POSTS } from "../../src/center-wall.mjs";
import { loadGui } from "./helpers/fake-react.ts";

// 저장 뒤 무엇을 다시 읽는가(KDN-TODO-141). 진짜 조회·저장 코드(resource.ts)를 돌리고 가짜는 서버 응답과 시계뿐이다.
const gui = loadGui({ resource: {}, navigation: {} });
const { React } = gui, req = createRequire(import.meta.filename);
const src = path.join(import.meta.dirname, "../src") + path.sep;
const g = globalThis as Record<string, unknown>;
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };

const RUNNERS = "/api/dashboard/runners", COMPARE = "/runners/compare", LEDGER = "/api/dashboard/ledger?logPage=1";
const STATUS = "/api/dashboard/status", REPO_STATUS = "/api/dashboard/status?repo=demo";
// 실행 모델 저장과 무관한 조회
const OTHERS = ["/api/dashboard/session", "/api/dashboard/summary", "/api/dashboard/roles", "/api/autopilot/repos",
  "/api/dashboard/workspace?collection=work", "/api/dashboard/mail?mailView=sent"];
const ALL = [RUNNERS, COMPARE, LEDGER, STATUS, REPO_STATUS, ...OTHERS];
const SETTINGS = [RUNNERS, COMPARE, LEDGER];
const READ_ONLY = ["/runners/models-list", "/runners/preset-export"];
const sorted = (list: string[]) => [...list].sort();

async function open(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  // 조회 목록은 파일 안에 남으므로 시험마다 새로 연 페이지처럼 다시 읽는다.
  for (const file of Object.keys(req.cache)) if (file.startsWith(src)) delete req.cache[file];
  const { useResource, save } = gui.source("resource.ts");
  let asked: string[] = [], reply = () => Response.json({ location: "", result: {} });
  g.fetch = async (url: string, init: RequestInit) => {
    if (init.method === "POST") return reply();
    asked.push(url);
    return Response.json({});
  };
  const One = ({ url }: { url: string }) => { useResource(url.replace("/api/dashboard/", "")); return null; };
  const screen = gui.mount();
  t.after(screen.close);
  const show = async (urls: string[]) => {
    await screen.draw(urls.map((url) => React.createElement(One, { url, key: url })));
    await React.act(flush);
  };
  return {
    show,
    server: (next: () => Response) => { reply = next; },
    // 하는 동안 나간 조회. `?fresh=1`이 붙은 것은 fresh에 그 꼬리를 떼고 담는다.
    during: async (run: () => unknown) => {
      asked = [];
      await React.act(async () => { await run(); await flush(); });
      const isFresh = (url: string) => /[?&]fresh=1$/.test(url);
      return { fresh: sorted(asked.filter(isFresh).map((url) => url.replace(/[?&]fresh=1$/, ""))),
        plain: sorted(asked.filter((url) => !isFresh(url))) };
    },
    save: (action: string) => save(action, {}, "t"),
  };
}

test("실행 모델 저장 뒤에는 그 저장이 바꾸는 조회만 새로 읽는다", async (t) => {
  const runnerPosts = [...CENTER_POSTS as Set<string>].filter((action) => action.startsWith("/runners/"));
  assert.ok(runnerPosts.length >= 16);
  const page = await open(t);
  await page.show(ALL);
  for (const action of runnerPosts) {
    const expected = READ_ONLY.includes(action) ? []
      : action === "/runners/idle-hours" ? [...SETTINGS, STATUS, REPO_STATUS] : SETTINGS;
    assert.deepEqual(await page.during(() => page.save(action)), { fresh: sorted(expected), plain: [] }, action);
  }
});

test("무엇이 바뀌는지 모르는 저장은 지금처럼 모두 새로 읽는다", async (t) => {
  const page = await open(t);
  await page.show(ALL);
  for (const action of ["/works/update", "/decisions/answer", "/api/autopilot/repos", "/roles/restart", "/runners/나중에-생긴-저장", "/runners/toString"])
    assert.deepEqual((await page.during(() => page.save(action))).fresh, sorted(ALL), action);
});

test("403이면 어느 저장이든 session까지 모두 새로 읽고, 다른 거절은 아무것도 다시 읽지 않는다", async (t) => {
  const page = await open(t);
  await page.show(ALL);
  for (const action of ["/runners/set", "/runners/idle-hours", ...READ_ONLY, "/works/update"]) {
    page.server(() => new Response("화면을 새로 읽은 뒤 저장하세요", { status: 403 }));
    const denied = await page.during(() => assert.rejects(page.save(action), /새로 읽은 뒤/));
    assert.deepEqual(denied.fresh, sorted(ALL), action);
    page.server(() => new Response("설정이 바뀌었다", { status: 409 }));
    const refused = await page.during(() => assert.rejects(page.save(action), /설정이 바뀌었다/));
    assert.deepEqual(refused, { fresh: [], plain: [] }, action);
  }
});

test("저장할 때 열려 있지 않던 화면도, 바뀐 자료면 방금 읽었어도 열자마자 다시 읽는다", async (t) => {
  const page = await open(t);
  await page.show(ALL);
  await page.show([]);
  assert.deepEqual(await page.during(() => page.save("/runners/set")), { fresh: [], plain: [] });
  // 읽은 지 5초가 안 지난 자료는 그대로 쓴다. 저장이 바꾼 것만 예외다.
  assert.deepEqual((await page.during(() => page.show(ALL))).plain, sorted(SETTINGS));
});
