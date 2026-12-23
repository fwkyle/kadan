import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module, { createRequire } from "node:module";

// 현황 위쪽 칩을 다시 눌렀을 때의 이동 기록·접힘 열기·스크롤을 실제 Status.tsx와 navigation.ts로 확인한다.
// DOM이 없어 React 훅 셋만 가짜다: 구독(useSyncExternalStore)은 진짜 구독 함수에 등록해 알림을 받고 값이 바뀐 때만 다시 그리고,
// 효과(useEffect)는 의존값이 바뀐 때만 돌린다(React와 같은 규칙). 실제 브라우저의 스크롤 위치는 이 시험의 대상이 아니다.
const root = path.resolve(import.meta.dirname, "..");
const req = createRequire(path.join(root, "package.json"));
const ts = req("typescript"), React = req("react"), { renderToStaticMarkup } = req("react-dom/server");

let current = new URL("http://local/#status");
const calls: string[] = [];
const history = {
  state: {} as { kadanIndex?: number },
  replaceState(state: object, _title: string, url: string | URL) { calls.push("replace"); this.state = state; current = new URL(url, current); },
  pushState(state: object, _title: string, url: string | URL) { calls.push("push"); this.state = state; current = new URL(url, current); },
};
class Details { open = false; closest() { return more; } scrollIntoView() { scrolls.push("details"); } }
const scrolls: string[] = [], more = new Details();
const section = (id: string) => ({ closest: () => more, scrollIntoView: () => { scrolls.push(id); } });
Object.defineProperties(globalThis, {
  location: { configurable: true, get: () => current },
  history: { configurable: true, value: history },
  window: { configurable: true, value: Object.assign(new EventTarget(), { localStorage: { getItem: () => null, setItem: () => {} } }) },
  document: { configurable: true, value: { getElementById: section, documentElement: { dataset: {} }, addEventListener() {} } },
  HTMLDetailsElement: { configurable: true, value: Details },
});

let data: object | null = null;
const refs: { current: unknown }[] = [], effects: { run: () => void; deps: unknown[] }[] = [];
let subscriptions: (() => void)[] = [], notified = 0, stale = false, refAt = 0, pending: typeof effects = [];
const hooks = {
  useSyncExternalStore: (subscribe: (listener: () => void) => () => void, get: () => unknown) => {
    const value = get();
    subscriptions.push(subscribe(() => { notified++; if (!Object.is(get(), value)) stale = true; }));
    return value;
  },
};
const statusHooks = {
  useRef: (initial: unknown) => (refs[refAt++] ??= { current: initial }),
  useEffect: (run: () => void, deps: unknown[]) => { pending.push({ run, deps }); },
};
const M = Module as unknown as { _load: (...a: unknown[]) => unknown; _extensions: Record<string, (m: { _compile: (c: string, f: string) => void }, f: string) => void> };
const original = M._load;
M._load = function (request: string, parent: { filename?: string } | null, isMain: boolean) {
  const from = parent?.filename ?? "";
  if (from.startsWith(path.join(root, "src") + path.sep)) {
    if (request === "react") return { ...React, ...hooks, ...(from.endsWith("Status.tsx") ? statusHooks : {}) };
    if (/^\.\.?\/resource$/.test(request))
      return { useResource: (name: string) => ({ data: name.startsWith("status") ? data : null, error: null, refresh: () => {} }) };
  }
  return original.call(this, request, parent, isMain);
};
for (const ext of [".ts", ".tsx"]) M._extensions[ext] = (module, filename) => {
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText;
  module._compile(code, filename);
};
const nav = req("./src/navigation.ts");
const Status = req("./src/pages/Status.tsx").default;
const App = () => React.createElement(Status, { url: new URL(nav.useLocation()) });
const unmount = () => { for (const off of subscriptions.splice(0)) off(); stale = false; };
function render() {
  unmount(); refAt = 0; pending = [];
  renderToStaticMarkup(React.createElement(App));
  pending.forEach((effect, i) => {
    const before = effects[i];
    effects[i] = effect;
    if (!before || effect.deps.some((value, n) => !Object.is(value, before.deps[n]))) effect.run();
  });
}
// 바뀌었다는 알림을 받은 때만 다시 그린다. 알림 없이 값만 바뀌면 React도 다시 그리지 않는다.
const settle = () => { if (stale) render(); };
const sample = () => ({
  collectedAt: new Date().toISOString(), rows: [], works: [], boards: [], decisions: [], live: [], alerts: { count: 0, items: [] },
  supervisors: null, flow: { unconfirmedCount: 0, unconfirmed: [] }, recent: [], recentCounts: {}, watchHtml: "", cleanupRequest: "",
  executionCount: 0, waitingQuestions: 0, resources: null, resourceError: null, workError: null,
});

test("같은 주소로 다시 이동하면 방문 기록을 쌓지 않고, 다른 주소로는 그대로 쌓는다", () => {
  calls.length = 0;
  const index = () => history.state.kadanIndex;
  const start = index()!;
  assert.equal(nav.navigate("#status-flow"), true);
  assert.deepEqual([calls.splice(0), index()], [["push"], start + 1]);
  assert.equal(nav.navigate("#status-flow"), true);
  assert.deepEqual([calls.splice(0), index()], [["replace"], start + 1], "같은 주소");
  nav.setNavigationGuard(() => false);
  assert.equal(nav.navigate("#status-flow"), false, "작성 중 이동 확인은 같은 주소에도 그대로 묻는다");
  nav.setNavigationGuard(() => true);
  assert.deepEqual(calls.splice(0), []);
  nav.navigate("#status");
  assert.deepEqual([calls.splice(0), index()], [["push"], start + 2]);
});

test("칩: 자료가 온 뒤 한 번 열고 스크롤하고, 자동 갱신에는 다시 하지 않으며, 같은 칩을 다시 누르면 다시 한다", (t) => {
  t.after(unmount);
  nav.navigate("#status-executing");
  render();
  assert.deepEqual(scrolls, [], "자료가 오기 전");
  data = sample(); render();
  assert.deepEqual([scrolls.splice(0), more.open], [["status-executing"], true], "첫 진입");
  more.open = false; // 사용자가 접었다
  data = sample(); render();
  assert.deepEqual([scrolls.splice(0), more.open], [[], false], "15초 자동 갱신");
  nav.navigate("#status-executing"); settle();
  assert.deepEqual([scrolls.splice(0), more.open], [["status-executing"], true], "같은 칩 다시 누름");
  data = sample(); render();
  assert.deepEqual(scrolls.splice(0), [], "다시 누른 뒤의 자동 갱신");
  nav.navigate("#status-flow"); settle();
  assert.deepEqual(scrolls.splice(0), ["status-flow"], "다른 칩");
  // 여러 번 다시 그린 뒤에도 지금 구독만 한 번씩 알림을 받고, 화면을 닫으면 아무도 받지 않는다.
  const active = subscriptions.length;
  assert.ok(active >= 2, "주소와 이동 순번을 구독한다");
  notified = 0; nav.navigate("#status-flow");
  assert.equal(notified, active, "앞 그리기의 구독은 해제됐다");
  unmount(); notified = 0; nav.navigate("#status-flow");
  assert.equal(notified, 0, "닫은 뒤에는 알림을 받지 않는다");
});

test("살아 있는 담당 목록: 자유 세션 줄에만 '자유 세션'이 보이고 줄 순서·모양은 그대로다", (t) => {
  t.after(unmount);
  const live = (profile: string | null) => ["가", "메모", "하"].map((role) => ({
    role, harness: "claude", model: "opus", effort: null, pidState: "match", profile: role === "메모" ? profile : null }));
  const list = (profile: string | null) => {
    data = { ...sample(), live: live(profile) };
    const html = renderToStaticMarkup(React.createElement(App)) as string;
    return html.match(/<ul id="status-live-list".*?<\/ul>/s)![0];
  };
  const solo = list("solo");
  assert.match(solo, /<strong>메모<\/strong><small>자유 세션 · claude · opus<\/small>/);
  assert.match(solo, /<strong>가<\/strong><small>claude · opus<\/small>/);
  assert.equal(solo.replace("자유 세션 · ", ""), list(null));
});
