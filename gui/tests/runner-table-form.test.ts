import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module, { createRequire } from "node:module";

// 실행기 명령 표 양식: 화면을 열어 둔 사이 밖에서 바뀐 칸을 옛 값으로 되돌려 저장하지 않는지 본다.
// 새 의존성(jsdom) 없이, React가 쓰는 만큼만 흉내 낸 작은 DOM에 실제 react-dom으로 그리고 고치고 저장한다.
const root = path.resolve(import.meta.dirname, "..");
const req = createRequire(path.join(root, "package.json"));

class FakeNode {
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  value = "";
  defaultValue = "";
  nodeValue = "";
  nodeType: number;
  nodeName: string;
  constructor(nodeType: number, nodeName: string) {
    this.nodeType = nodeType;
    this.nodeName = nodeName.toUpperCase();
  }
  get tagName() { return this.nodeName; }
  get ownerDocument() { return fakeDocument; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get nextSibling() {
    const all = this.parentNode?.childNodes ?? [];
    return all[all.indexOf(this) + 1] ?? null;
  }
  get textContent(): string {
    return this.nodeType === 3 ? this.nodeValue : this.childNodes.map((n) => n.textContent).join("");
  }
  set textContent(text: string) {
    this.childNodes = [];
    if (text) this.appendChild(textNode(text));
  }
  insertBefore(node: FakeNode, before: FakeNode | null) {
    node.parentNode?.removeChild(node);
    const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node: FakeNode) { return this.insertBefore(node, null); }
  removeChild(node: FakeNode) {
    this.childNodes = this.childNodes.filter((n) => n !== node);
    node.parentNode = null;
    return node;
  }
  setAttribute() {}
  removeAttribute() {}
  addEventListener() {}
  removeEventListener() {}
  all(tag: string): FakeNode[] {
    return this.childNodes.flatMap((n) => [...(n.nodeName === tag.toUpperCase() ? [n] : []), ...n.all(tag)]);
  }
}
const textNode = (text: string) => Object.assign(new FakeNode(3, "#text"), { nodeValue: text });
const fakeDocument = Object.assign(new FakeNode(9, "#document"), {
  activeElement: null,
  createElement: (tag: string) => new FakeNode(1, tag),
  createTextNode: textNode,
});
const g = globalThis as Record<string, unknown>;
g.document = fakeDocument;
g.window = {
  document: fakeDocument,
  localStorage: { getItem: () => null, setItem: () => {} },
  HTMLIFrameElement: class {},
  addEventListener: () => {},
  removeEventListener: () => {},
};
g.IS_REACT_ACT_ENVIRONMENT = true;

type Fields = Record<string, string>;
let sent: { action: string; fields: Fields }[] = [];
let failWith: string | null = null;
let warnWith: string[] | undefined;
const M = Module as unknown as {
  _load: (...args: unknown[]) => unknown;
  _extensions: Record<string, (m: { _compile: (code: string, file: string) => void }, file: string) => void>;
};
const original = M._load;
M._load = function (name: string, parent: { filename?: string } | null, isMain: boolean) {
  if (parent?.filename?.startsWith(path.join(root, "src") + path.sep)) {
    if (/^\.\.?\/resource$/.test(name))
      return {
        useResource: () => ({ data: null, error: null, refresh: () => {} }),
        invalidateResources: () => {},
        save: async (action: string, fields: Fields) => {
          sent.push({ action, fields });
          if (failWith) throw new Error(failWith);
          return { location: "", result: warnWith ? { warnings: warnWith } : {} };
        },
      };
    if (/^\.\.?\/navigation$/.test(name))
      return new Proxy({}, { get: (_, key) => (key === "__esModule" ? false : () => "/") });
  }
  return original.call(this, name, parent, isMain);
};
const ts = req("typescript");
for (const ext of [".ts", ".tsx"]) M._extensions[ext] = (module, filename) => {
  const compilerOptions = {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022,
  };
  module._compile(ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions }).outputText, filename);
};
const React = req("react"), { createRoot } = req("react-dom/client");
const { RunnerTables } = req("./src/pages/RunnerTables.tsx");
const { AppContext } = req("./src/ui.tsx");

const CONVERSATION = '{"kind":"open-file","pattern":"(a)"}';
const CONVERSATION_2 = '{"kind":"open-file","pattern":"(b)"}';
const KEYS = ["spawn", "resume", "fork", "exec", "execField", "version", "update", "listModels", "conversation"];
type Spec = { spawn: string; table?: Fields; conversation?: string };
const BEFORE: Spec = {
  spawn: "cli {model}",
  table: { exec: "cli -p {prompt}", version: "cli --version" },
  conversation: CONVERSATION,
};

// 화면을 열고, 밖에서 바뀐 값을 받고(outside), 칸을 고치고(type), 저장을 누르는(submit) 것까지 한 양식으로 다룬다.
async function open(spec: Spec = BEFORE) {
  sent = [];
  failWith = null;
  warnWith = undefined;
  const container = new FakeNode(1, "div"), app = createRoot(container);
  let revision = 1;
  const draw = (next: Spec) => React.act(async () => app.render(
    React.createElement(AppContext.Provider, { value: { token: "fake", readOnly: false, notice: () => {} } },
      React.createElement(RunnerTables, { catalog: { cli: { models: [], ...next } }, revision })),
  ));
  await draw(spec);
  const form = () => container.all("form").find((f) => /명령 표 \(빈 칸/.test(f.textContent))!;
  const props = (node: FakeNode) => {
    const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"))!;
    return (node as unknown as Record<string, Record<string, (event: unknown) => unknown>>)[key];
  };
  const cell = (key: string) => {
    const label = form().all("label").find((l) =>
      key === "reason" ? l.textContent.startsWith("바꾸는 이유") : new RegExp(`\\(${key}[,)]`).test(l.textContent))!;
    return [...label.all("input"), ...label.all("textarea")][0];
  };
  const type = (key: string, value: string) => React.act(async () => {
    const node = cell(key);
    node.value = value;
    props(node).onChange({ target: node });
  });
  // 새 실행기 추가 양식: 이름·spawn·이유 세 칸.
  const addForm = () => container.all("form").find((f) => f.textContent.startsWith("실행기 이름"))!;
  const addCells = () => addForm().all("input");
  const adder = {
    fill: async (...values: string[]) => {
      for (const [i, value] of values.entries()) await React.act(async () => {
        const node = addCells()[i];
        node.value = value;
        props(node).onChange({ target: node });
      });
    },
    // 그려진 값(React가 준 value)을 읽는다. 시험이 넣은 node.value가 아니라 화면 상태를 본다.
    values: () => addCells().map((node) => (props(node) as unknown as { value: string }).value),
    text: () => addForm().textContent,
    submit: async () => {
      await React.act(async () => { await props(addForm()).onSubmit({ preventDefault: () => {} }); });
      return sent.at(-1)!;
    },
  };
  return {
    adder,
    type,
    value: (key: string) => cell(key).value,
    text: () => form().textContent,
    outside: (next: Spec) => { revision += 1; return draw(next); },
    poll: (next: Spec) => draw(next),
    submit: async () => {
      if (!cell("reason").value) await type("reason", "시험");
      const count = sent.length;
      await React.act(async () => { await props(form()).onSubmit({ preventDefault: () => {} }); });
      if (sent.length === count) return null;
      const { action, fields } = sent.at(-1)!;
      assert.equal(action, "/runners/runner");
      assert.equal("newOnly" in fields, false, "명령 표 편집은 새 이름 표시를 보내지 않는다");
      return { spawn: fields.spawn, table: JSON.parse(fields.table), revision: fields.revision };
    },
  };
}

test("밖에서 바뀐 칸은 새 값으로 보이고, 건드린 칸만 저장 요청에 실린다", async () => {
  const f = await open();
  await f.type("version", "cli -V");
  await f.outside({
    spawn: "new {model}",
    table: { exec: "new -p {prompt}", version: "cli --version", update: "new up" },
    conversation: CONVERSATION_2,
  });
  assert.deepEqual(await f.submit(), { spawn: undefined, table: { version: "cli -V" }, revision: "2" });
});

test("spawn·표 칸 전부·conversation: 안 건드린 칸은 밖에서 생기고 바뀌고 지워진 대로 따라간다", async () => {
  const f = await open();
  const table = Object.fromEntries(KEYS.slice(1, -1).map((k) => [k, `new ${k}`]));
  await f.outside({ spawn: "new {model}", table, conversation: CONVERSATION_2 });
  const shown = Object.fromEntries(KEYS.map((k) => [k, f.value(k)]));
  assert.deepEqual(shown, { spawn: "new {model}", ...table, conversation: CONVERSATION_2 });
  await f.outside({ spawn: "new {model}" });
  assert.deepEqual(KEYS.map((k) => f.value(k)), ["new {model}", "", "", "", "", "", "", "", ""]);
  assert.deepEqual(await f.submit(), { spawn: undefined, table: {}, revision: "3" });
});

for (const [key, mine, theirs] of [
  ["spawn", "mine {model}", { ...BEFORE, spawn: "theirs {model}" }],
  ["exec", "mine {prompt}", { ...BEFORE, table: { ...BEFORE.table, exec: "theirs {prompt}" } }],
  ["conversation", CONVERSATION_2, { ...BEFORE, conversation: '{"kind":"theirs"}' }],
] as [string, string, Spec][])
  test(`건드린 ${key} 칸은 밖에서도 바뀌면 입력을 지키고 그 값으로 저장한다`, async () => {
    const f = await open();
    await f.type(key, mine);
    await f.outside(theirs);
    assert.equal(f.value(key), mine);
    const { spawn, table } = (await f.submit())!;
    if (key === "spawn") assert.deepEqual([spawn, table], [mine, {}]);
    else assert.deepEqual([spawn, table], [undefined, { [key]: key === "conversation" ? JSON.parse(mine) : mine }]);
  });

test("빈 칸 저장은 그 칸 지움(null), 빈 spawn은 그대로 보내 서버가 거절하게 한다", async () => {
  const f = await open();
  await f.type("exec", " ");
  await f.type("conversation", "");
  await f.type("spawn", "");
  assert.deepEqual(await f.submit(), { spawn: "", table: { exec: null, conversation: null }, revision: "1" });
});

test("conversation JSON 오류: 보내지 않고 입력을 지키며, 고치면 저장되고 오류가 사라진다", async () => {
  const f = await open();
  await f.type("exec", "mine {prompt}");
  await f.type("conversation", "{bad");
  assert.equal(await f.submit(), null);
  assert.match(f.text(), /conversation은 JSON이어야 합니다/);
  await f.outside({ ...BEFORE, spawn: "new {model}" });
  assert.deepEqual(["exec", "conversation", "spawn"].map(f.value), ["mine {prompt}", "{bad", "new {model}"]);
  await f.type("conversation", CONVERSATION_2);
  const saved = await f.submit();
  assert.deepEqual(saved, {
    spawn: undefined, table: { exec: "mine {prompt}", conversation: JSON.parse(CONVERSATION_2) }, revision: "2",
  });
  assert.doesNotMatch(f.text(), /conversation은 JSON이어야 합니다/);
});

test("저장 실패: 입력·건드림을 지켜, 새 값을 받은 뒤 다시 저장하면 건드린 칸만 간다", async () => {
  const f = await open();
  await f.type("exec", "mine {prompt}");
  failWith = "다른 곳에서 먼저 바뀜";
  await f.submit();
  assert.match(f.text(), /다른 곳에서 먼저 바뀜/);
  await f.outside({ ...BEFORE, spawn: "new {model}", table: { exec: "theirs {prompt}" } });
  assert.deepEqual(["exec", "spawn", "version"].map(f.value), ["mine {prompt}", "new {model}", ""]);
  failWith = null;
  assert.deepEqual(await f.submit(), { spawn: undefined, table: { exec: "mine {prompt}" }, revision: "2" });
});

test("서버 거절 뒤 conversation JSON 오류: 이전 서버 오류에 가려지지 않고 JSON 오류만 보이며, 다시 서버가 거절하면 그 오류가 보인다", async () => {
  const f = await open();
  const refusal = "spawn에 {model}이 필요합니다";
  await f.type("spawn", "");
  failWith = refusal;
  await f.submit();
  assert.ok(f.text().includes(refusal));
  await f.type("spawn", "mine {model}");
  await f.type("conversation", "{bad");
  assert.equal(await f.submit(), null);
  assert.match(f.text(), /conversation은 JSON이어야 합니다/);
  assert.ok(!f.text().includes(refusal), "이전 서버 오류는 보이지 않는다");
  await f.type("conversation", CONVERSATION_2);
  await f.submit();
  assert.ok(f.text().includes(refusal));
  assert.doesNotMatch(f.text(), /conversation은 JSON이어야 합니다/);
});

test("저장 성공 뒤: 새 값이 올 때까지 저장한 값을 보이고, 그다음 밖의 변경은 다시 따라간다", async () => {
  const f = await open();
  await f.type("exec", "mine {prompt}");
  await f.submit();
  await f.poll({ ...BEFORE, table: { ...BEFORE.table } });
  assert.equal(f.value("exec"), "mine {prompt}");
  await f.outside({ ...BEFORE, table: { ...BEFORE.table, exec: "mine {prompt}" } });
  assert.equal(f.value("exec"), "mine {prompt}");
  await f.outside({ ...BEFORE, table: { ...BEFORE.table, exec: "theirs {prompt}" } });
  assert.equal(f.value("exec"), "theirs {prompt}");
  await f.type("version", "cli -V");
  assert.deepEqual(await f.submit(), { spawn: undefined, table: { version: "cli -V" }, revision: "3" });
});

test("건드렸다가 지금 값으로 되돌린 칸은 안 건드린 칸: 보내지 않고 밖의 변경을 따라간다", async () => {
  const f = await open();
  for (const [key, back] of [["spawn", BEFORE.spawn], ["exec", BEFORE.table!.exec], ["conversation", CONVERSATION]]) {
    await f.type(key, "잠깐");
    await f.type(key, back);
  }
  await f.outside({ spawn: "new {model}", table: { exec: "new {prompt}" }, conversation: CONVERSATION_2 });
  assert.deepEqual(["spawn", "exec", "conversation"].map(f.value), ["new {model}", "new {prompt}", CONVERSATION_2]);
  assert.deepEqual(await f.submit(), { spawn: undefined, table: {}, revision: "2" });
});

test("새 실행기 추가: 새 이름 표시(newOnly=1)를 보내고, 거절되면 입력과 오류가 남고, 성공하면 비운다", async () => {
  const { adder } = await open();
  const typed = ["cli", "other {model}", "추가"];
  const refusal = "이미 등록된 실행기 — 위 실행기 표에서 고치세요 (cli)";
  await adder.fill(...typed);
  failWith = refusal;
  assert.deepEqual(await adder.submit(), { action: "/runners/runner", fields: {
    runner: "cli", spawn: "other {model}", reason: "추가", revision: "1", table: "{}", newOnly: "1",
  } });
  assert.deepEqual(adder.values(), typed);
  assert.ok(adder.text().includes(refusal));
  failWith = null;
  await adder.submit();
  assert.deepEqual(adder.values(), ["", "", ""]);
  assert.ok(!adder.text().includes(refusal));
});

test("저장 응답의 경고: 저장한 실행기 표 아래에 그대로 보이고, 저장이 거절되면 남고, 경고 없는 저장이면 사라진다", async () => {
  const f = await open();
  const warning = "cli 틀에 {effort} 자리가 있는데 강도가 비어 있는 자리 1곳: 프리셋 A worker 값";
  warnWith = [warning];
  await f.type("spawn", "cli {model} --effort {effort}");
  await f.submit();
  assert.ok(f.text().includes(warning), f.text());
  await f.outside({ ...BEFORE, spawn: "cli {model} --effort {effort}" });
  assert.ok(f.text().includes(warning), "새 설정을 받은 뒤에도 보인다");
  await f.type("version", "cli -V");
  failWith = "다른 곳에서 먼저 바뀜";
  await f.submit();
  assert.ok(f.text().includes(warning), "저장되지 않았으면 앞 경고는 아직 맞다");
  failWith = null;
  warnWith = undefined;
  await f.submit();
  assert.ok(!f.text().includes(warning));
});
