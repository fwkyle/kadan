import fs from "node:fs";
import path from "node:path";
import Module, { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

// 새 의존성(jsdom) 없이 실제 화면 소스를 실제 react-dom으로 그리고 조작하는 시험용 작은 DOM.
// 자료(resource)와 이동(navigation)만 시험이 준 가짜로 바꾼다. runner-table-form.test.ts와 같은 방식이다.
const root = path.resolve(import.meta.dirname, "../..");
const req = createRequire(path.join(root, "package.json"));

export class FakeNode {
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
  get options() { return this.all("option"); }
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
  setAttribute(name: string, value: string) { if (name === "value") this.value = value; }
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
  getElementById: () => null,
});

type Loader = (...args: unknown[]) => unknown;
type Extension = (m: { _compile: (code: string, file: string) => void }, file: string) => void;
export function loadGui(fakes: { resource: object; navigation: object }) {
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
  const M = Module as unknown as { _load: Loader; _extensions: Record<string, Extension> };
  const original = M._load;
  M._load = function (name: string, parent: { filename?: string } | null, isMain: boolean) {
    const fake = parent?.filename?.startsWith(path.join(root, "src") + path.sep)
      && name.match(/^\.\.?\/(resource|navigation)$/)?.[1];
    return fake ? fakes[fake as keyof typeof fakes] : original.call(this, name, parent, isMain);
  } as Loader;
  const ts = req("typescript");
  const compilerOptions = {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022,
  };
  // import.meta.url은 이렇게 바꾼 코드에서 쓸 수 없어 파일 주소로 채운다(chunk-reload.ts).
  for (const ext of [".ts", ".tsx"]) M._extensions[ext] = (module, filename) =>
    module._compile(ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions }).outputText
      .replaceAll("import.meta.url", JSON.stringify(pathToFileURL(filename).href)), filename);
  const React = req("react"), { createRoot } = req("react-dom/client");
  const props = (node: FakeNode) => {
    const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"))!;
    return (node as unknown as Record<string, Record<string, (event: unknown) => unknown>>)[key];
  };
  return {
    React,
    source: (file: string) => req("./src/" + file),
    // 칸의 값을 바꾼다(글 쓰기·선택칸 고르기).
    change: (node: FakeNode, value: string) => React.act(async () => {
      node.value = value;
      props(node).onChange({ target: node });
    }),
    click: (node: FakeNode) => React.act(async () => { props(node).onClick({}); }),
    // 브라우저처럼 양식에서 시작해 바깥 요소의 onSubmit까지 차례로 부른다.
    submit: (form: FakeNode) => React.act(async () => {
      const running: unknown[] = [];
      for (let node: FakeNode | null = form; node; node = node.parentNode)
        running.push(props(node)?.onSubmit?.({ preventDefault: () => {} }));
      await Promise.all(running);
    }),
    // 그려 둔 화면을 돌려준다. draw를 다시 부르면 같은 화면에 새 자료로 다시 그린다.
    mount: () => {
      const container = new FakeNode(1, "div"), app = createRoot(container);
      return {
        container,
        draw: (element: unknown) => React.act(async () => app.render(element)),
        close: () => React.act(async () => app.unmount()),
      };
    },
  };
}
