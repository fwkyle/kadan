import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module, { createRequire } from "node:module";

// PR3b Autopilot 정책 양식을 실제 React 소스 서버 렌더로 확인한다(숨김·잠금·처음 상태).
// 화면 자료(useResource·save)와 이동(navigation)만 가짜로 바꾸고 RestartRole·StrategyMap·ui는 진짜 소스를 쓴다(decision-link-render와 같은 방식).
const root = path.resolve(import.meta.dirname, "..");
const req = createRequire(path.join(root, "package.json"));
const ts = req("typescript"), React = req("react"), { renderToStaticMarkup } = req("react-dom/server");

const g = globalThis as Record<string, unknown>;
g.window ??= { localStorage: { getItem: () => null, setItem: () => {} } };
const status = { rows: [], live: [], alerts: null, hierarchy: null, collectedAt: new Date().toISOString() };
const M = Module as unknown as { _load: (...a: unknown[]) => unknown; _extensions: Record<string, (m: { _compile: (c: string, f: string) => void }, f: string) => void> };
const original = M._load;
const asked: { url: string; options: unknown }[] = [];
const reread: { url: string; force?: boolean }[] = [];
// 전체 현황의 '새로 읽기' 단추가 부르는 함수(서버 렌더로는 누를 수 없어 받은 값을 붙잡아 직접 부른다).
let pressRefresh: ((force?: boolean) => void) | null = null;
let finish = () => {}; // 마지막에 부른 다시 읽기를 끝낸다.
let empty = false; // 아직 아무 자료도 받지 못한 화면
M._load = function (request: string, parent: { filename?: string } | null, isMain: boolean) {
  if (parent?.filename?.startsWith(path.join(root, "src") + path.sep) && /^\.\.?\/resource$/.test(request))
    return {
      useResource: (url: string, options: unknown) => {
        asked.push({ url, options });
        return { data: empty ? undefined : status, error: null, refresh: (force?: boolean) => {
          reread.push({ url, force });
          return new Promise<void>((done) => { finish = done; });
        } };
      },
      save: () => { throw new Error("writes disabled"); },
    };
  if (parent?.filename?.startsWith(path.join(root, "src") + path.sep) && /^\.\.?\/navigation$/.test(request))
    return new Proxy({}, { get: (_, key) => (key === "__esModule" ? false : () => "/") });
  if (parent?.filename === path.join(root, "src/pages/Status.tsx") && request === "../ui") {
    const ui = original.call(this, request, parent, isMain) as object;
    const Freshness = (props: { refresh: (force?: boolean) => void }) => {
      pressRefresh = props.refresh;
      return null;
    };
    return { ...ui, Freshness };
  }
  return original.call(this, request, parent, isMain);
};
for (const ext of [".ts", ".tsx"]) M._extensions[ext] = (module, filename) => {
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText;
  module._compile(code, filename);
};
const AutopilotPolicyForm = req("./src/AutopilotPolicyForm.tsx").default;
const { AppContext } = req("./src/ui.tsx");
const line = { github: "o/a", repo: "a", settings: { deployBranch: null, nightMerge: null }, verdict: { action: "merge", reason: "allowed" },
  effective: { deployBranch: { value: "main", from: "ontology" }, nightMerge: { value: null, from: null } } };
const render = (context: object, autopilotOn: boolean | null) => renderToStaticMarkup(React.createElement(AppContext.Provider,
  { value: { token: "fake-token", readOnly: false, draft: () => {}, notice: () => {}, ...context } },
  React.createElement(AutopilotPolicyForm, { line, autopilotOn })));

test("양식: 원격 읽기 전용이면 아무것도 그리지 않는다", () => assert.equal(render({ readOnly: true }, false), ""));
test("양식: 처음엔 저장이 꺼져 있고 연결 문서 값 안내·지우기 안내가 보인다. 칸은 비어 있다(연결 문서 값으로 채우지 않음)", () => {
  const html = render({}, false);
  assert.match(html, /<button type="submit" disabled="">저장<\/button>/);
  assert.match(html, /연결 문서 값: main/);
  assert.match(html, /<option value="" selected="">\(그대로\)<\/option>|<option value="">\(그대로\)<\/option>/);
  assert.doesNotMatch(html, /value="main"/);
  assert.match(html, /kadan autopilot repo o\/a --clear deployBranch\|nightMerge/);
  assert.doesNotMatch(html, /밤 머지/);
});
test("양식: Autopilot 켜짐이면 지우지 않고 막아 둔 채 이유를 보인다", () => {
  const html = render({}, true);
  assert.match(html, /Autopilot 켜짐 동안 바꿀 수 없음/);
  assert.match(html, /disabled=""/);
});

test("양식: 저장 성공 기록이 있으면 다시 그려도 '저장했습니다 · HH:MM'이 보인다", () => {
  const { rememberSaved, forgetSaved } = req("./src/autopilot-form.ts");
  rememberSaved("o/a", new Date(2026, 10, 4, 14, 7));
  assert.match(render({}, false), /저장했습니다 · 14:07/);
  forgetSaved("o/a");
  assert.doesNotMatch(render({}, false), /저장했습니다/);
});

// 이 조회는 서버가 저장소마다 git을 부른다. 정책은 드물게 바뀌므로 탭을 다시 볼 때마다 부르지 않는다(KDN-TODO-140).
test("저장소별 정책: 타이머로 부르지 않고, 다른 탭에 갔다 오면 10분이 지났을 때만 다시 읽게 연다", () => {
  asked.length = 0;
  req("./src/AutopilotParts.tsx").useAutopilotRepos();
  const options = { pollMs: 0, staleMs: 30_000, resumeStaleMs: 600_000 };
  assert.deepEqual(asked, [{ url: "/api/autopilot/repos", options }]);
});
test("전체 현황의 '새로 읽기'는 현황을 다 읽은 뒤 저장소별 정책을 다시 읽는다", async () => {
  const Status = req("./src/pages/Status.tsx").default;
  empty = true;
  renderToStaticMarkup(React.createElement(Status, { url: new URL("http://127.0.0.1/#status") }));
  empty = false;
  assert.ok(pressRefresh, "새로 읽기 단추가 없다");
  reread.length = 0;
  pressRefresh(true);
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(reread, [{ url: "status", force: true }], "정책은 현황의 다시 읽기가 서버에 남은 응답을 비운 뒤에 읽는다");
  finish();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(reread, [{ url: "status", force: true }, { url: "/api/autopilot/repos", force: undefined }]);
});
