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

let mailData: object | null = null; // 화면이 읽는 자료. 시험마다 바꿔 끼운다
const g = globalThis as Record<string, unknown>;
g.window ??= { localStorage: { getItem: () => null, setItem: () => {} } };
const M = Module as unknown as { _load: (...a: unknown[]) => unknown; _extensions: Record<string, (m: { _compile: (c: string, f: string) => void }, f: string) => void> };
const original = M._load;
M._load = function (request: string, parent: { filename?: string } | null, isMain: boolean) {
  if (parent?.filename?.startsWith(path.join(root, "src") + path.sep) && /^\.\.?\/resource$/.test(request))
    return { useResource: () => ({ data: mailData, error: null, refresh: () => {} }), save: () => { throw new Error("writes disabled"); } };
  if (parent?.filename?.startsWith(path.join(root, "src") + path.sep) && /^\.\.?\/navigation$/.test(request))
    return new Proxy({}, { get: (_, key) => (key === "__esModule" ? false : () => "/") });
  return original.call(this, request, parent, isMain);
};
for (const ext of [".ts", ".tsx"]) M._extensions[ext] = (module, filename) => {
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText;
  module._compile(code, filename);
};
const { MailItem, Mailbox } = req("./src/pages/Records.tsx");
const render = (mail: object) => renderToStaticMarkup(React.createElement(MailItem, { mail: {
  mailId: "m-1", t: "2026-12-18T00:00:00Z", by: "작업자", role: "감독", status: "답 없이 닫힘", ...mail } }));

test("답 없이 닫힌 질문은 닫힌 이유를 보이고, 이유가 없으면 그 칸을 그리지 않는다", () => {
  assert.match(render({ replyStatus: "resolved", resolvedReason: "업무 완료로 자동 닫힘" }), /닫힌 이유: 업무 완료로 자동 닫힘/);
  assert.doesNotMatch(render({ replyStatus: "waiting" }), /닫힌 이유/);
});

test("기준 역할: 주소의 역할이 목록에 아직 없어도 선택된 채로 있고, 목록에 있으면 한 번만 나온다", () => {
  const select = (role: string | null, roles: string[] | null) => {
    mailData = roles && { roles, items: [], total: 0, page: 1, pages: 1, waiting: 0, unread: 0, previousGenerationUnread: 0 };
    const url = new URL("http://local/" + (role === null ? "" : "?mailRole=" + encodeURIComponent(role)) + "#mailbox");
    const html = renderToStaticMarkup(React.createElement(Mailbox, { url }));
    const body = /<select name="mailRole">([\s\S]*?)<\/select>/.exec(html)![1];
    const options = [...body.matchAll(/<option value="([^"]*)"( selected="")?>/g)];
    return { values: options.map(o => o[1]), selected: options.filter(o => o[2]).map(o => o[1]) };
  };
  try {
    assert.deepEqual(select("작업자", null), { values: ["", "작업자"], selected: ["작업자"] }, "자료가 오기 전");
    assert.deepEqual(select("작업자", ["감독", "작업자"]), { values: ["", "감독", "작업자"], selected: ["작업자"] }, "목록에 있으면 겹치지 않는다");
    assert.deepEqual(select("옛역할", ["감독"]).selected, ["옛역할"], "목록에 없는 역할");
    assert.deepEqual(select(null, ["감독"]), { values: ["", "감독"], selected: [""] }, "역할 조건이 없으면 전체");
  } finally { mailData = null; }
});
