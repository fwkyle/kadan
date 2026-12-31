import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module, { createRequire } from "node:module";
import { carryRepo } from "../src/repo-nav.ts";

// 읽지 못해 건너뛴 결정 알림(KDN-TODO-725)과 저장소를 알 수 없는 결정 링크(KDN-TODO-125)를 실제 React 소스로 그린다.
// 자료(resource)만 가짜로 바꾼다(status-front-render와 같은 방식).
const root = path.resolve(import.meta.dirname, "..");
const req = createRequire(path.join(root, "package.json"));
const ts = req("typescript"), React = req("react"), { renderToStaticMarkup } = req("react-dom/server");
const g = globalThis as Record<string, unknown>;
g.window ??= { localStorage: { getItem: () => null, setItem: () => {} } };
g.document ??= { documentElement: { dataset: {} } };
let data: Record<string, unknown> = {};
const M = Module as unknown as { _load: (...a: unknown[]) => unknown; _extensions: Record<string, (m: { _compile: (c: string, f: string) => void }, f: string) => void> };
const original = M._load;
M._load = function (request: string, parent: { filename?: string } | null, isMain: boolean) {
  if (parent?.filename?.startsWith(path.join(root, "src") + path.sep)) {
    if (/^\.\.?\/resource$/.test(request))
      return { useResource: (route: string) => ({ data: /^(status|kanban|detail|decisions)\b/.test(route) ? data : null, error: null, refreshing: false, refresh: async () => {} }),
        dropStored: () => {}, save: () => { throw new Error("writes disabled"); } };
    if (/^\.\.?\/navigation$/.test(request))
      return new Proxy({}, { get: (_, key) => (key === "__esModule" ? false : key === "useMoves" ? () => 0 : () => "/") });
  }
  return original.call(this, request, parent, isMain);
};
for (const ext of [".ts", ".tsx"]) M._extensions[ext] = (module, filename) => {
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText;
  module._compile(code, filename);
};
const page = (name: string) => req(`./src/pages/${name}.tsx`).default;
const { AppContext } = req("./src/ui.tsx");
const draw = (name: string, address: string, body: Record<string, unknown>, props: Record<string, unknown> = {}) => {
  data = { collectedAt: "2026-12-31T00:00:00Z", ...body };
  return renderToStaticMarkup(React.createElement(AppContext.Provider, { value: { token: "t", readOnly: true, draft: () => {}, notice: () => {} } },
    React.createElement(page(name), { url: new URL("http://127.0.0.1" + address), ...props }))) as string;
};
const WARNING = "결정 기록 1줄을 읽지 못해 건너뜀(모르는 칸 꼴) — 나머지 결정만 보입니다";
const LINE = `<p class="decision-skip" role="status">${WARNING}</p>`;
const LINK = '<a href="/#decisions" data-repo-clear="true">저장소를 알 수 없는 결정 2건</a>';
const count = (html: string, part: string) => html.split(part).length - 1;

const status = { rows: [], works: [], decisions: [], live: [], alerts: { count: 0, items: [] }, supervisors: null, hierarchy: null,
  flow: { total: 0, unconfirmedCount: 0, unconfirmed: [] }, boards: [], watchHtml: "", resources: null, recent: [], recentCounts: {},
  cleanupRequest: "", executionCount: 0, waitingQuestions: 0, workError: null, resourceError: null, sidebar: [],
  front: { repos: [], decisions: [] }, repoView: { mergedToday: [] } };
const kanban = { boards: [], owners: [], owner: null, doneLimit: 10, group: "project", decisionError: null, workError: null };
const detail = { key: "demo/c", kind: "execution", revision: 1, title: "카드", facts: [], history: [], mail: [], mailTotal: 0, forms: [],
  row: { key: "demo/c", kind: "execution", title: "카드", repo: "demo", healthKind: "ended", healthLabel: "초안", healthReason: "" } };
const screens: [string, string, Record<string, unknown>, Record<string, unknown>?][] = [
  ["Status", "/#status", status], ["Status", "/?repo=demo#status", status],
  ["Kanban", "/#kanban", kanban], ["Kanban", "/?repo=demo#kanban", kanban],
  ["Detail", "/?card=demo%2Fc#detail", detail, { card: "demo/c", onDraft: () => {} }],
];

test("건너뛴 결정이 있으면 현황·칸반·상세·내 결정에 한 줄 보이고, 없으면 아무것도 없다", () => {
  for (const [name, address, body, props] of screens) {
    assert.equal(count(draw(name, address, { ...body, decisionWarning: WARNING }, props), LINE), 1, address);
    assert.doesNotMatch(draw(name, address, body, props), /decision-skip|unknown-repo-decisions/, address);
  }
  const list = { items: [], answered: 0, past: 0 };
  assert.equal(count(draw("Decisions", "/#decisions", { ...list, warning: WARNING }), LINE), 1);
  assert.doesNotMatch(draw("Decisions", "/#decisions", list), /decision-skip/);
});

test("저장소를 고른 현황·칸반의 링크는 저장소 선택을 푼 내 결정으로 간다", () => {
  for (const [name, body] of [["Status", status], ["Kanban", kanban]] as const) {
    const address = `/?repo=demo#${name.toLowerCase()}`;
    assert.equal(count(draw(name, address, { ...body, unknownRepoDecisions: 2 }), LINK), 1, name);
    // App.tsx가 링크를 누를 때 하는 계산: 브라우저가 푼 주소에 data-repo-clear를 준다.
    const target = carryRepo(new URL("/#decisions", "http://127.0.0.1" + address), "demo", true);
    assert.equal(target.pathname + target.search + target.hash, "/#decisions");
  }
});
