import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module, { createRequire } from "node:module";

// 머지 요청 줄의 커밋 칸을 실제 React 소스로 서버 렌더한다(recent-changes-render와 같은 방식).
// Why: SHA 없는 changes가 막는 경우가 'PR head 모름'·'통과 검수의 커밋 누락'과 헷갈리지 않게 보인다(TODO:KDN-TODO-1026).
const root = path.resolve(import.meta.dirname, "..");
const req = createRequire(path.join(root, "package.json"));
const ts = req("typescript"), React = req("react"), { renderToStaticMarkup } = req("react-dom/server");

const g = globalThis as Record<string, unknown>;
g.window ??= { localStorage: { getItem: () => null, setItem: () => {} } };
const M = Module as unknown as { _load: (...a: unknown[]) => unknown; _extensions: Record<string, (m: { _compile: (c: string, f: string) => void }, f: string) => void> };
const original = M._load;
M._load = function (request: string, parent: { filename?: string } | null, isMain: boolean) {
  if (parent?.filename?.startsWith(path.join(root, "src") + path.sep) && /^\.\.?\/resource$/.test(request))
    return { useResource: () => ({ data: null, error: null, refresh: () => {} }), save: () => { throw new Error("writes disabled"); } };
  if (parent?.filename?.startsWith(path.join(root, "src") + path.sep) && /^\.\.?\/navigation$/.test(request))
    return new Proxy({}, { get: (_, key) => (key === "__esModule" ? false : () => "/") });
  return original.call(this, request, parent, isMain);
};
for (const ext of [".ts", ".tsx"]) M._extensions[ext] = (module, filename) => {
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText;
  module._compile(code, filename);
};
const { FrontLists } = req("./src/pages/StatusFront.tsx");

const SHA = "a".repeat(40), LABEL = "SHA 없는 changes가 막는 중";
const HEAD_UNKNOWN = "PR head 모름 — `kadan merge-check &lt;업무&gt; --head &lt;SHA&gt;`로 확인";
// 머지 요청 줄 하나를 그려 ' · '로 나눈 칸을 돌려준다. 앞은 PR 번호, 뒤는 CI다.
const cells = (info: Record<string, unknown>) => {
  const mergeInfo = { prs: ["7"], work: "repo/w", head: SHA, ci: null, ciAt: null, reviewSha: null, review: "pass", match: null, ...info };
  const html = renderToStaticMarkup(React.createElement(FrontLists, { showRepo: false,
    decisions: [{ id: "d", repo: "repo", merge: true, requestedBy: "감독", title: "머지할까요", at: null, mergeInfo }] }));
  return /<small class="st-merge-detail">([^<]*)<\/small>/.exec(html)?.[1].split(" · ");
};

test("SHA 없는 changes가 막으면 '커밋' 없이 전용 문구만 보인다", () => {
  assert.deepEqual(cells({ reviewSha: SHA, match: LABEL }), ["PR #7", "검수 통과 SHA aaaaaaa", LABEL, "CI 기록 없음"]);
  assert.deepEqual(cells({ review: "검수 SHA 없음", match: LABEL }), ["PR #7", "검수 SHA 없음", LABEL, "CI 기록 없음"]);
});

test("화면만 먼저 새로 빌드돼 옛 서버 값이 와도, 통과 SHA가 있으면 전용 문구로 보인다", () => {
  assert.deepEqual(cells({ reviewSha: SHA, match: "검수 SHA 없음" }), ["PR #7", "검수 통과 SHA aaaaaaa", LABEL, "CI 기록 없음"]);
});

test("PR head 모름·통과 검수의 커밋 누락·나머지 판정은 지금 문구 그대로다", () => {
  assert.equal(cells({ reviewSha: SHA, match: null })?.[2], HEAD_UNKNOWN);
  assert.equal(cells({ review: "검수 SHA 없음", match: "검수 SHA 없음" })?.[2], "커밋 검수 SHA 없음");
  for (const match of ["같음", "다름", "모호", "같은 커밋 검수 changes", "검수 pass 없음"])
    assert.equal(cells({ reviewSha: SHA, match })?.[2], `커밋 ${match}`);
});
