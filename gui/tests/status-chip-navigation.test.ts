import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module, { createRequire } from "node:module";

// 현황 위쪽 칩을 다시 눌렀을 때의 이동 기록·접힘 열기·스크롤을 실제 Status.tsx와 navigation.ts로 확인한다.
// DOM이 없어 React 훅 셋만 가짜다: 구독(useSyncExternalStore)은 값이 바뀌었는지, 효과(useEffect)는 의존값이 바뀌었는지를
// React와 같은 규칙으로 보고 다시 그린다. 실제 브라우저의 스크롤 위치는 이 시험의 대상이 아니다.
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
let seen: [() => unknown, unknown][] = [], refAt = 0, pending: typeof effects = [];
const hooks = {
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => { const value = get(); seen.push([get, value]); return value; },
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
function render() {
  seen = []; refAt = 0; pending = [];
  renderToStaticMarkup(React.createElement(App));
  pending.forEach((effect, i) => {
    const before = effects[i];
    effects[i] = effect;
    if (!before || effect.deps.some((value, n) => !Object.is(value, before.deps[n]))) effect.run();
  });
}
// 구독한 값이 하나라도 바뀌었을 때만 다시 그린다(React가 하는 일).
const settle = () => { if (seen.some(([get, value]) => !Object.is(get(), value))) render(); };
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

test("칩: 자료가 온 뒤 한 번 열고 스크롤하고, 자동 갱신에는 다시 하지 않으며, 같은 칩을 다시 누르면 다시 한다", () => {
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
});
