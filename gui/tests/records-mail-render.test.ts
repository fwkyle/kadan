import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module, { createRequire } from "node:module";

// 우편 한 줄(MailItem)이 답 없이 닫힌 질문의 닫힌 이유를 보이는지 실제 React 소스를 서버 렌더로 확인한다(검수 915a1ace-5).
// 화면 자료(useResource·save)와 이동(navigation)만 가짜로 바꾸고 Records·ui는 진짜 소스를 쓴다(restart-role-render와 같은 방식).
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
const { MailItem } = req("./src/pages/Records.tsx");
const render = (mail: object) => renderToStaticMarkup(React.createElement(MailItem, { mail: {
  mailId: "m-1", t: "2026-12-18T00:00:00Z", by: "작업자", role: "감독", status: "답 없이 닫힘", ...mail } }));

test("답 없이 닫힌 질문은 닫힌 이유를 보이고, 이유가 없으면 그 칸을 그리지 않는다", () => {
  assert.match(render({ replyStatus: "resolved", resolvedReason: "업무 완료로 자동 닫힘" }), /닫힌 이유: 업무 완료로 자동 닫힘/);
  assert.doesNotMatch(render({ replyStatus: "waiting" }), /닫힌 이유/);
});
