import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module, { createRequire } from "node:module";

// 프리셋 분리 PR 3b(기대값 표 S1·S3·S5·S7~S14·S16): 실행 모델 화면의 배치(기계 공통 요약 줄 + 업무 프리셋 표, 표마다 저장 줄)를
// 실제 React 소스로 서버 렌더해 본다(machine-screen-render와 같은 방식). 저장 요청 본문과 실제 저장 주소 대조는
// tests/runner-screen-tables.test.mjs가 본다.
const root = path.resolve(import.meta.dirname, "..");
const req = createRequire(path.join(root, "package.json"));
const ts = req("typescript"), React = req("react"), { renderToStaticMarkup } = req("react-dom/server");

const g = globalThis as Record<string, unknown>;
g.window ??= { localStorage: { getItem: () => null, setItem: () => {} } };
const M = Module as unknown as { _load: (...a: unknown[]) => unknown; _extensions: Record<string, (m: { _compile: (c: string, f: string) => void }, f: string) => void> };
const original = M._load;
M._load = function (request: string, parent: { filename?: string } | null, isMain: boolean) {
  if (parent?.filename?.startsWith(path.join(root, "src") + path.sep) && /^\.\.?\/resource$/.test(request))
    return { useResource: () => ({ data: null, error: null, refresh: () => {} }), save: () => { throw new Error("writes disabled"); }, invalidateResources: () => {} };
  if (parent?.filename?.startsWith(path.join(root, "src") + path.sep) && /^\.\.?\/navigation$/.test(request))
    return new Proxy({}, { get: (_, key) => (key === "__esModule" ? false : () => "/") });
  return original.call(this, request, parent, isMain);
};
for (const ext of [".ts", ".tsx"]) M._extensions[ext] = (module, filename) => {
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText;
  module._compile(code, filename);
};
const { RunnerSummary } = req("./src/pages/RunnerSummary.tsx");
const { PresetEditor } = req("./src/pages/PresetEditor.tsx");
const { RecentChanges } = req("./src/pages/RecentChanges.tsx");
const { AppContext } = req("./src/ui.tsx");
const T = req("./src/machine-draft.ts");
const { stagePreset } = req("./src/preset-draft.ts");
const { describeEvent, planRevert, revertReason, revertSaveBlock, NO_MACHINE_NOTE, COMPARE_LOCK_NOTE, REVERT_COMPARE_NOTE } = req("./src/revert.ts");
const { originLine } = req("./src/launch-origin.ts");

const c = (runner: string, model: string, effort?: string) => ({ runner, model, ...(effort ? { effort } : {}) });
const roles = { worker: "작업자", "worker-hard": "어려운 일 작업자", reviewer: "검수자", conductor: "일반감독", super: "슈퍼감독", watch: "감시 AI",
  senior: "시니어", explain: "설명 AI", secretary: "비서" };
const FIVE = ["슈퍼감독", "감시 AI", "시니어", "설명 AI", "비서"], FOUR = ["작업자", "어려운 일 작업자", "검수자", "일반감독"];
const catalog = {
  codex: { spawn: "codex -m {model} -c effort={effort}", needsEffort: true, models: ["sol", "astra", "terra", "luna", "m1", "m2"].map(model => ({ model, efforts: ["low", "medium", "high"] })) },
  claude: { spawn: "claude --model {model} --effort {effort}", needsEffort: true, models: ["opus", "sonnet", "fable"].map(model => ({ model, efforts: ["low", "medium", "high"] })) },
  agy: { spawn: "agy --model {model}", needsEffort: false, models: [{ model: "gem", efforts: [] }] },
};
// 활성 프리셋 B와 활성이 아닌 프리셋 X. 네 자리도 다섯 자리도 서로 다르다.
const presetB = () => ({ label: "값싼 병렬판", roles: {
  conductor: c("claude", "opus", "high"), worker: c("claude", "sonnet", "high"), "worker-hard": c("claude", "fable", "high"), reviewer: c("codex", "sol", "high"),
  super: c("claude", "opus", "medium"), watch: c("codex", "terra", "medium"), senior: [c("codex", "luna", "high")], explain: c("agy", "gem"),
  secretary: c("codex", "luna", "medium"),
}, fallback: { reviewer: [c("codex", "astra", "high")], watch: [c("codex", "m1", "high")] } });
const presetX = () => ({ label: "다른 판", roles: {
  conductor: c("codex", "m1", "low"), worker: c("codex", "m2", "low"), reviewer: c("claude", "fable", "low"),
  super: c("codex", "sol", "low"), watch: c("codex", "luna", "low"), senior: [c("agy", "gem")], explain: c("claude", "opus", "low"),
}, fallback: { worker: [c("agy", "gem")] } });
const MACHINE = {
  roles: { super: c("claude", "fable", "low"), watch: c("codex", "astra", "high"), senior: [c("codex", "terra", "medium"), c("agy", "gem")],
    explain: c("claude", "sonnet", "low"), secretary: c("codex", "m2", "low") },
  fallback: { watch: [c("codex", "m2", "low"), c("codex", "sol", "low")] },
};
type Opt = { machine?: boolean; compare?: string[] | null; active?: string };
const settingsOf = ({ machine = false, compare = null, active = "B" }: Opt = {}) => ({ revision: 9, activePreset: active, blocked: [], favorites: [],
  presets: { B: presetB(), X: presetX() }, ...(machine ? { machine: structuredClone(MACHINE) } : {}),
  ...(compare ? { compare: { enabled: true, presets: compare, enabledAt: "2026-01-01T00:00:00.000Z" } } : {}) });
type S = ReturnType<typeof settingsOf>;
const dataOf = (settings: S, history: unknown[] = []) =>
  ({ settings, catalog, roles, commands: Object.fromEntries(Object.keys(roles).map(role => [role, `cmd-${role}`])), history, window: undefined,
    secretary: { runner: "codex", runners: ["codex"] } });
const render = (child: unknown) => renderToStaticMarkup(React.createElement(AppContext.Provider,
  { value: { token: "fake-token", readOnly: false, draft: () => {}, notice: () => {} } }, child));
const editorOf = (settings: S, props: Record<string, unknown> = {}, history: unknown[] = []) =>
  render(React.createElement(PresetEditor, { data: dataOf(settings, history), settings, runnerSlots: 3, ...props }));
// 변경안 만들기: 화면과 같은 순수 함수로 줄을 고친다.
const edited = (settings: S, view: string, steps: [string, ReturnType<typeof c>][]) => {
  let edit = T.NO_EDIT;
  for (const [role, value] of steps)
    edit = T.takeScreen(settings, view, edit, stagePreset(T.screenSettings(settings, view, edit), role, false, value, "add")).edit;
  return edit;
};
const rowsOf = (html: string) => Object.fromEntries([...html.matchAll(/<tr[^>]*><th>([^<]+)<\/th>([\s\S]*?)<\/tr>/g)].map(m => [m[1], m[2]]));
const editDisabled = (row: string) => /<button[^>]*class="row-edit"[^>]*disabled|<button[^>]*disabled[^>]*class="row-edit"/.test(row);
// 위 구역(기계 공통 접힘)과 아래 구역(업무 프리셋)의 글.
const upperOf = (html: string) => /<details class="machine-fold"[^>]*>[\s\S]*?<\/details>/.exec(html.replace(/<dialog[\s\S]*?<\/dialog>/g, "").replace(/<details class="raw">[\s\S]*?<\/details>/g, ""))?.[0] ?? "";
const lowerOf = (html: string) => /<section class="preset-section"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
// 표의 역할 줄 이름(머리 줄의 '역할' 칸은 뺀다).
const labelsIn = (part: string) => [...part.matchAll(/<tr[^>]*><th>([^<]+)<\/th>/g)].map(m => m[1]).filter(label => label !== "역할");
const changes = (html: string) => [...html.matchAll(/<tr><td data-label="시각">[\s\S]*?<\/tr>/g)].map(m => ({
  disabled: /<button[^>]*class="row-revert"[^>]*disabled/.test(m[0]) || /disabled=""[^>]*class="row-revert"/.test(m[0]),
  what: /<td data-label="무엇을">([^<]*)</.exec(m[0])?.[1], why: /class="why muted">([^<]+)</.exec(m[0])?.[1] ?? null,
}));
const HEAD = "역할 줄의 <strong>바꾸기</strong>로 값을 고른 뒤 고친 표 아래 <strong>저장</strong>을 누르세요. 저장 전에는 실행 모델 설정이 바뀌지 않습니다. "
  + "설정을 바꾸지 않고 한 번만 다른 모델로 띄우려면 띄울 때 <code>--as 실행기:모델[:강도]</code>를 붙입니다(슈퍼감독은 <code>kadan super --as …</code>).";
const count = (html: string, text: string) => html.split(text).length - 1;

test("S1 machine 없는 설정: 요약 줄에 '아직 나누지 않음'·'활성 프리셋 B 값' 배지가 붙고, 접힌 채로 다섯 자리 값을 한 줄로 보이며, 펼친 안에 이주 전 안내와 다섯 자리 표가 있다", () => {
  const html = editorOf(settingsOf());
  assert.doesNotMatch(html, /undefined|NaN/);
  // 머리 안내는 두 표 위 한 곳에만 있다.
  assert.equal(count(html, HEAD), 1);
  assert.ok(html.indexOf(HEAD) < html.indexOf('class="machine-fold"'));
  const upper = upperOf(html), lower = lowerOf(html);
  assert.ok(upper && lower && html.indexOf('class="machine-fold"') < html.indexOf('class="preset-section"'), "기계 공통이 위, 업무 프리셋이 아래");
  assert.doesNotMatch(upper.slice(0, upper.indexOf(">") + 1), /open/, "접힘이 기본이다");
  const summary = /<summary>[\s\S]*?<\/summary>/.exec(upper)?.[0] ?? "";
  assert.match(summary, /기계 공통/);
  assert.match(summary, /아직 나누지 않음/);
  assert.match(summary, /활성 프리셋 B 값/);
  // 요약 한 줄: 다섯 자리 이름과 값(활성 프리셋에서 읽는다).
  for (const text of ["슈퍼감독 claude / opus / medium", "감시 AI codex / terra / medium", "시니어 codex / luna / high", "설명 AI agy / gem", "비서 codex / luna / medium"])
    assert.ok(summary.includes(text), text);
  assert.ok(upper.includes("<strong>기계 공통으로 아직 나누지 않았습니다.</strong> 슈퍼감독·감시 AI·시니어·설명 AI·비서는 활성 프리셋 B의 값을 씁니다. "
    + "프리셋을 전환하면 이 다섯 자리도 함께 바뀝니다. 나누기는 <code>kadan runners migrate</code>로 합니다."));
  assert.deepEqual(labelsIn(upper), FIVE);
  assert.deepEqual(labelsIn(lower), FOUR);
  for (const name of FIVE) assert.equal(editDisabled(rowsOf(upper)[name]), false, name);
  assert.match(lower, /업무 프리셋/);
  assert.ok(lower.includes("업무마다 고르는 값입니다. 감독·작업자·검수자."));
  assert.doesNotMatch(html, /<summary>프리셋 전환<\/summary>/, "접힌 프리셋 전환 양식은 없다");
});

test("S1 machine 없는 설정의 위 표 저장 줄: 지금 문구('프리셋 B에 저장됩니다')이고, 저장 전 변경이 있으면 요약 줄이 펼쳐진 채다", () => {
  const settings = settingsOf();
  const html = editorOf(settings, { initialEdit: edited(settings, "B", [["watch", c("codex", "luna", "low")]]) });
  const upper = upperOf(html);
  assert.match(upper.slice(0, upper.indexOf(">") + 1), /open/);
  assert.ok(upper.includes("프리셋 <strong>B</strong>에 저장됩니다. 다음 발령부터 적용되고 열린 창은 그대로입니다."));
  assert.match(upper, /바꾼 것 1줄 — 아직 저장 전/);
  assert.match(rowsOf(upper)["감시 AI"], /codex \/ terra \/ medium → <strong>codex \/ luna \/ low<\/strong> <span class="pending-mark">\(저장 전\)<\/span>/);
  assert.doesNotMatch(lowerOf(html), /runner-save-bar|저장 전/);
});

test("S1 machine 있는 설정: 배지는 '이 맥 전체 한 벌'이고 값은 machine에서 읽으며, 위 표 저장 줄은 '기계 공통에 저장됩니다'다", () => {
  const settings = settingsOf({ machine: true });
  const plain = upperOf(editorOf(settings));
  const summary = /<summary>[\s\S]*?<\/summary>/.exec(plain)?.[0] ?? "";
  assert.match(summary, /이 맥 전체 한 벌/);
  assert.doesNotMatch(plain, /아직 나누지 않음|활성 프리셋 B 값|아직 나누지 않았습니다/);
  assert.ok(summary.includes("감시 AI codex / astra / high") && summary.includes("비서 codex / m2 / low"));
  assert.ok(plain.includes("프리셋을 바꿔도 그대로입니다. 슈퍼감독·감시 AI·시니어·설명 AI·비서."));
  const dirty = upperOf(editorOf(settings, { initialEdit: edited(settings, "B", [["watch", c("codex", "luna", "low")]]) }));
  assert.ok(dirty.includes("기계 공통에 저장됩니다. 다음 발령부터 적용되고 열린 창은 그대로입니다."));
  assert.doesNotMatch(dirty, /프리셋 <strong>B<\/strong>에 저장됩니다/);
});

test("S3 위아래를 함께 고치면 표마다 저장 줄이 따로 뜨고 각각 자기 줄 수만 센다", () => {
  for (const machine of [true, false]) {
    const settings = settingsOf({ machine });
    const html = editorOf(settings, { initialEdit: edited(settings, "B", [["watch", c("codex", "luna", "low")], ["worker", c("claude", "opus", "low")], ["reviewer", c("codex", "m1", "low")]]) });
    const upper = upperOf(html), lower = lowerOf(html);
    assert.equal(count(html, 'class="runner-save-bar"'), 2, String(machine));
    assert.match(upper, /바꾼 것 1줄 — 아직 저장 전/);
    assert.match(lower, /바꾼 것 2줄 — 아직 저장 전/);
    assert.ok(lower.includes("프리셋 <strong>B</strong>에 저장됩니다. 다음 발령부터 적용되고 열린 창은 그대로입니다."));
    assert.equal(count(upper, "(저장 전)"), 1);
    assert.equal(count(lower, "(저장 전)"), 2);
    assert.doesNotMatch(html, /한쪽|남은 \d줄 저장/, "한쪽만 성공 화면은 만들지 않는다");
  }
});

test("S5 고치던 표 쪽이 서버에서 바뀌면 그 표의 저장 줄만 충돌 안내를 보이고, 다른 표의 저장 단추는 켜져 있다", () => {
  for (const machine of [true, false]) {
    const before = settingsOf({ machine });
    const edit = edited(before, "B", [["watch", c("codex", "luna", "low")], ["worker", c("claude", "opus", "low")]]);
    // 남이 검수자(아래 표의 자리)를 바꿨다.
    const server = settingsOf({ machine });
    server.presets.B.roles.reviewer = c("codex", "m2", "low");
    server.revision = 10;
    const html = editorOf(server, { initialEdit: edit });
    const upper = upperOf(html), lower = lowerOf(html);
    assert.ok(lower.includes("다른 곳에서 이 프리셋이 바뀌어 저장되지 않습니다. 최신 값을 불러온 뒤 다시 고르세요."), String(machine));
    assert.doesNotMatch(upper, /다른 곳에서/);
    assert.match(lower, /<button class="primary" disabled="">저장<\/button>/);
    assert.match(upper, /<button class="primary">저장<\/button>/);
    assert.match(lower, /claude \/ opus \/ low/, "변경안을 지우지 않는다");
    // 위 표가 충돌일 때의 안내(machine이 있으면 기계 공통을, 없으면 지금 문구를 쓴다).
    const other = settingsOf({ machine });
    if (machine) other.machine!.roles.explain = c("agy", "gem"); else other.presets.B.roles.explain = c("claude", "opus", "low");
    other.revision = 10;
    const top = upperOf(editorOf(other, { initialEdit: edit }));
    assert.ok(top.includes(machine ? "다른 곳에서 기계 공통이 바뀌어 저장되지 않습니다. 최신 값을 불러온 뒤 다시 고르세요."
      : "다른 곳에서 이 프리셋이 바뀌어 저장되지 않습니다. 최신 값을 불러온 뒤 다시 고르세요."));
    assert.match(top, /codex \/ luna \/ low/);
  }
});

test("S7 보기 전환: 활성이 아닌 프리셋 X를 고르면 아래 표는 X의 네 자리를, 요약 줄은 계속 활성 프리셋(또는 machine) 값을 보인다", () => {
  for (const machine of [true, false]) {
    const settings = settingsOf({ machine });
    const html = editorOf(settings, { view: { name: "X" } });
    const lower = lowerOf(html), rows = rowsOf(lower);
    assert.match(lower, /<option value="B">B — 값싼 병렬판 \(활성\)<\/option>/);
    assert.match(lower, /<option value="X" selected="">X — 다른 판<\/option>/);
    assert.match(rows["작업자"], /codex \/ m2 \/ low/);
    assert.match(rows["어려운 일 작업자"], /비어 있음 — 작업자와 같음/);
    assert.match(rows["검수자"], /claude \/ fable \/ low/);
    assert.doesNotMatch(lower, /claude \/ sonnet \/ high/, "활성 프리셋의 값이 아니다");
    // 발령 명령 글은 서버가 활성 프리셋으로 만든 것이라, 활성이 아닌 프리셋을 볼 때는 단추를 두지 않는다.
    assert.doesNotMatch(lower, /발령 명령 보기/);
    assert.match(lowerOf(editorOf(settings)), /발령 명령 보기/);
    // 떠 있는 세션 줄도 같다: 그 세션들은 지금 쓰는 설정(활성 프리셋)으로 뜬 것이라 다른 프리셋의 값 아래에 두지 않는다. 위 표에는 남는다.
    const live = [{ role: "w", profile: "worker", pidState: "match", launch: { source: "settings" } },
      { role: "s", profile: "super", pidState: "match", launch: { source: "settings" } }];
    const origins = (part: string) => [...part.matchAll(/class="origin"[^>]*>([^<]+)</g)].map(m => m[1]);
    for (const shown of [editorOf(settings, { view: { name: "X" }, live }), render(React.createElement(RunnerSummary, { data: dataOf(settings), view: { name: "X" }, live }))]) {
      assert.deepEqual(origins(lowerOf(shown)), [], String(machine));
      assert.deepEqual(origins(upperOf(shown)), ["떠 있는 1개 · 설정 1"], String(machine));
    }
    assert.deepEqual(origins(lowerOf(editorOf(settings, { live }))), ["떠 있는 1개 · 설정 1"]);
    const summary = /<summary>[\s\S]*?<\/summary>/.exec(upperOf(html))?.[0] ?? "";
    assert.ok(summary.includes(machine ? "감시 AI codex / astra / high" : "감시 AI codex / terra / medium"), String(machine));
    // 연 편집 칸의 처음 값도 X의 값이다.
    const open = editorOf(settings, { view: { name: "X" }, initialOpen: ["worker"] });
    assert.match(new RegExp("<legend>작업자 바꾸기</legend>[\\s\\S]*?</tr>").exec(open)?.[0] ?? "", /<option value="m2" selected="">/);
  }
});

test("S7 아래 표에 저장 전 변경이 있으면 보기 전환 칸이 잠기고 이유 한 줄을 보인다. 저장 줄은 보고 있는 프리셋 이름이다", () => {
  const settings = settingsOf();
  const clean = lowerOf(editorOf(settings, { view: { name: "X" } }));
  assert.doesNotMatch(/<select[^>]*class="preset-view"[^>]*>/.exec(clean)?.[0] ?? "x disabled", /disabled/);
  const dirty = lowerOf(editorOf(settings, { view: { name: "X" }, initialEdit: edited(settings, "X", [["worker", c("claude", "opus", "low")]]) }));
  assert.match(/<select[^>]*class="preset-view"[^>]*>/.exec(dirty)?.[0] ?? "", /disabled/);
  assert.ok(dirty.includes("저장 전 변경이 있어 다른 프리셋을 볼 수 없습니다 — 먼저 저장하거나 되돌리세요"));
  assert.ok(dirty.includes("프리셋 <strong>X</strong>에 저장됩니다. 다음 발령부터 적용되고 열린 창은 그대로입니다."));
  // 위 표에만 변경이 있으면 보기 전환은 열려 있다.
  const upperOnly = lowerOf(editorOf(settings, { initialEdit: edited(settings, "B", [["watch", c("codex", "luna", "low")]]) }));
  assert.doesNotMatch(/<select[^>]*class="preset-view"[^>]*>/.exec(upperOnly)?.[0] ?? "x disabled", /disabled/);
});

test("S8 '활성으로 전환' 단추는 보고 있는 프리셋이 활성이 아닐 때만 보이고 이유 칸이 함께 있다", () => {
  const settings = settingsOf();
  assert.doesNotMatch(editorOf(settings), /활성으로 전환/);
  const lower = lowerOf(editorOf(settings, { view: { name: "X" } }));
  const form = /<form class="preset-activate"[\s\S]*?<\/form>/.exec(lower)?.[0] ?? "";
  assert.match(form, /<button[^>]*>활성으로 전환<\/button>/);
  assert.match(form, /바꾸는 이유/);
  assert.match(form, /<input[^>]*required=""/);
  // 전환 요청은 지금의 주소(/runners/preset)를 쓴다.
  assert.match(fs.readFileSync(path.join(root, "src/pages/PresetEditor.tsx"), "utf8"), /save\(['"]\/runners\/preset['"]/);
});

test("S9 비교 모드: 아래 표는 보고 있는 프리셋이 비교 목록에 있을 때만 잠기고 안내가 아래 표 위에 뜬다. machine이 있으면 위 표는 열려 있다", () => {
  const on = settingsOf({ machine: true, compare: ["B"] });
  const html = editorOf(on), upper = upperOf(html), lower = lowerOf(html);
  assert.match(lower, /class="warning">비교 모드 중 — 먼저 끄기/);
  assert.ok(lower.indexOf("비교 모드 중 — 먼저 끄기") < lower.indexOf("<table"), "안내는 아래 표 위에 있다");
  assert.doesNotMatch(upper, /비교 모드 중/);
  for (const name of FIVE) assert.equal(editDisabled(rowsOf(upper)[name]), false, name);
  for (const name of FOUR) assert.equal(editDisabled(rowsOf(lower)[name]), true, name);
  // 목록 밖 프리셋 X를 보면 아래 표도 열려 있다.
  const outside = lowerOf(editorOf(on, { view: { name: "X" } }));
  assert.doesNotMatch(outside, /비교 모드 중/);
  for (const name of ["작업자", "검수자", "일반감독"]) assert.equal(editDisabled(rowsOf(outside)[name]), false, name);
  // 활성은 목록 밖(B)이고 목록 안 프리셋 X를 보면 아래 표만 잠긴다. "활성으로 전환"은 막지 않는다.
  const viewLocked = editorOf(settingsOf({ machine: true, compare: ["X"] }), { view: { name: "X" } });
  assert.match(lowerOf(viewLocked), /class="warning">비교 모드 중 — 먼저 끄기/);
  assert.match(lowerOf(viewLocked), /<button[^>]*>활성으로 전환<\/button>/);
  assert.doesNotMatch(/<form class="preset-activate"[\s\S]*?<\/form>/.exec(lowerOf(viewLocked))?.[0] ?? "", /disabled/);
  // machine이 없으면 위 표는 활성 프리셋이 목록에 있을 때 지금처럼 잠긴다.
  const old = editorOf(settingsOf({ compare: ["B"] }), { view: { name: "X" } });
  for (const name of FIVE) assert.equal(editDisabled(rowsOf(upperOf(old))[name]), true, name);
  assert.match(upperOf(old), /비교 모드 중 — 먼저 끄기/);
  for (const name of ["작업자", "검수자", "일반감독"]) assert.equal(editDisabled(rowsOf(lowerOf(old))[name]), false, name);
  const oldOutside = editorOf(settingsOf({ compare: ["X"] }));
  for (const name of [...FIVE]) assert.equal(editDisabled(rowsOf(upperOf(oldOutside))[name]), false, name);
  assert.doesNotMatch(oldOutside, /class="warning">비교 모드 중/);
});

test("S10 떠 있는 세션 줄: --as로 뜬 세션은 '덮어쓰기'와 따로 '직접 지정 N'으로 센다", () => {
  const s = (launch: Record<string, unknown>, pidState = "match") => ({ role: `r${Math.random()}`, profile: "reviewer", launch, pidState });
  const live = [s({ source: "review-for" }), s({ source: "review-for" }), s({ source: "override", as: true }), s({ source: "override" }), s({ source: "settings" })];
  assert.equal(originLine(live, "reviewer"), "떠 있는 5개 · 설정 1 · 검수 지정 2 · 직접 지정 1 · 덮어쓰기 1");
  // 다른 출처를 세는 방식은 그대로다: as가 없는 덮어쓰기, as가 다른 출처에 붙은 값(서버는 덮어쓰기에만 붙인다), 기록을 믿지 못하는 세션.
  assert.equal(originLine([s({ source: "override" }), s({ source: "override" })], "reviewer"), "떠 있는 2개 · 덮어쓰기 2");
  assert.equal(originLine([s({ source: "settings", as: true })], "reviewer"), "떠 있는 1개 · 설정 1");
  assert.equal(originLine([s({ source: "override", as: true }, "changed")], "reviewer"), "떠 있는 1개 · 기록 없음 1");
  const html = render(React.createElement(RunnerSummary, { data: dataOf(settingsOf()), live }));
  assert.match(rowsOf(html)["검수자"], /직접 지정 1/);
});

const machineHistory = [
  { t: "2026-12-04T01:12:00Z", by: "사람", kind: "runner-settings", action: "set", scope: "machine", role: "watch", revision: 9, reason: "감시 강도 올림",
    before: c("codex", "luna", "low"), after: MACHINE.roles.watch },
  { t: "2026-12-04T01:05:00Z", by: "사람", kind: "runner-settings", action: "machine-save", scope: "machine", revision: 8, reason: "한 벌 저장",
    before: { roles: { ...MACHINE.roles, secretary: c("codex", "m1", "low") }, fallback: MACHINE.fallback }, after: { roles: MACHINE.roles, fallback: MACHINE.fallback } },
  { t: "2026-12-04T01:00:00Z", by: "사람", kind: "runner-settings", action: "migrate", scope: "machine", revision: 7, reason: "다섯 자리를 프리셋 밖으로" },
  { t: "2026-12-04T00:50:00Z", by: "사람", kind: "runner-settings", action: "migrate-undo", scope: "machine", revision: 6, reason: "되돌림" },
  { t: "2026-12-03T05:00:00Z", by: "사람", kind: "runner-settings", action: "set", preset: "B", role: "worker", revision: 5, reason: "시험",
    before: c("claude", "opus", "low"), after: presetB().roles.worker },
];

test("S11 최근 변경: 기계 공통 사건의 '무엇을' 앞머리는 '기계 공통 · (자리)'이고 동작 이름 3개가 보이며, 비교 중에도 기계 공통 되돌리기는 켜져 있다", () => {
  assert.equal(describeEvent(machineHistory[0], roles).what, "기계 공통 · 감시 AI");
  assert.equal(describeEvent(machineHistory[1], roles).what, "기계 공통 · 비서");
  assert.deepEqual(machineHistory.slice(2, 4).map(event => describeEvent(event, roles).what), ["기계 공통으로 나누기", "나누기 되돌리기"]);
  assert.equal(describeEvent({ action: "machine-save", scope: "machine", revision: 3 }, roles).what, "기계 공통 저장");
  assert.equal(describeEvent(machineHistory[4], roles).what, "프리셋 B · 작업자", "프리셋 사건은 지금과 같다");
  const on = settingsOf({ machine: true, compare: ["B"] });
  const rows = changes(editorOf(on, {}, machineHistory));
  assert.deepEqual(rows.map(row => row.what), ["기계 공통 · 감시 AI", "기계 공통 · 비서", "기계 공통으로 나누기", "나누기 되돌리기", "프리셋 B · 작업자"]);
  assert.deepEqual(rows.slice(0, 2), [{ disabled: false, what: "기계 공통 · 감시 AI", why: null }, { disabled: false, what: "기계 공통 · 비서", why: null }]);
  assert.deepEqual(rows[4], { disabled: true, what: "프리셋 B · 작업자", why: "비교 모드 중 — 먼저 끄기" });
  // 되돌리기로 채우면 변경안은 위 표에 들어간다.
  const screen = T.screenSettings(on, "B", T.NO_EDIT);
  const plan = planRevert(machineHistory[0], screen, screen, dataOf(on));
  assert.equal(plan.state, "ready", JSON.stringify(plan));
  const taken = T.takeScreen(on, "B", T.NO_EDIT, plan.apply(screen), machineHistory[0]);
  assert.deepEqual(taken.touched, ["machine"]);
  assert.deepEqual(T.tableStatus(on, "B", taken.edit, "machine").dirty, true);
  assert.deepEqual(T.tableStatus(on, "B", taken.edit, "preset").dirty, false);
  const filled = upperOf(editorOf(on, { initialEdit: taken.edit }, machineHistory));
  assert.match(rowsOf(filled)["감시 AI"], /codex \/ astra \/ high → <strong>codex \/ luna \/ low<\/strong>/);
  // 기계 공통 되돌리기의 저장은 비교 중에도 막히지 않는다(저장 단추가 켜져 있고 막는 글이 없다).
  assert.match(filled, /<button class="primary">저장<\/button>/);
  assert.doesNotMatch(filled, /비교 모드 중에는 되돌리기로 채운 변경을 저장할 수 없습니다/);
  assert.match(filled, /value="9번 변경 되돌리기"/);
});

test("S12 되돌리기 이력은 표마다 따로다: 아래 표의 저장 이유·초기화에 기계 공통 사건이 섞이지 않고, 위 표도 마찬가지다", () => {
  const settings = settingsOf({ machine: true });
  let edit = T.NO_EDIT;
  for (const event of [machineHistory[0], machineHistory[4]]) {
    const screen = T.screenSettings(settings, "B", edit), plan = planRevert(event, T.screenSettings(settings, "B", T.NO_EDIT), screen, dataOf(settings));
    assert.equal(plan.state, "ready", JSON.stringify(plan));
    edit = T.takeScreen(settings, "B", edit, plan.apply(screen), event).edit;
  }
  assert.deepEqual(edit.machine.reverts.map((event: { revision: number }) => event.revision), [9]);
  assert.deepEqual(edit.preset.reverts.map((event: { revision: number }) => event.revision), [5]);
  assert.equal(revertReason(edit.machine.reverts), "9번 변경 되돌리기");
  assert.equal(revertReason(edit.preset.reverts), "5번 변경 되돌리기");
  const html = editorOf(settings, { initialEdit: edit }, machineHistory);
  assert.match(upperOf(html), /value="9번 변경 되돌리기"/);
  assert.match(lowerOf(html), /value="5번 변경 되돌리기"/);
  // 아래 표를 저장해도 위 표의 되돌리기 이력은 남는다(반대도 같다).
  const lowerSaved = T.savedEdit(edit, "preset", 10);
  assert.deepEqual(lowerSaved.preset.reverts, []);
  assert.deepEqual(lowerSaved.machine.reverts.map((event: { revision: number }) => event.revision), [9]);
  const upperSaved = T.savedEdit(edit, "machine", 10);
  assert.deepEqual(upperSaved.machine.reverts, []);
  assert.deepEqual(upperSaved.preset.reverts.map((event: { revision: number }) => event.revision), [5]);
  // 한 표의 변경안을 버려도 다른 표의 이력은 남는다.
  assert.equal(T.dropDraft(edit, "machine").machine, null);
  assert.deepEqual(T.dropDraft(edit, "machine").preset.reverts.map((event: { revision: number }) => event.revision), [5]);
});

test("S13 최근 변경의 요약 함수는 지금 설정을 받는다: machine 없는 설정에서 요약 글과 되돌리기 판단이 같은 칸을 센다", () => {
  const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(root, "..", "tests", "fixtures", name), "utf8"));
  const { saved, event } = fixture("runner-screen-legacy-import-case.json");
  const labels = { ...roles, conductor: "감독" };
  const screen = T.screenSettings(saved, saved.activePreset, T.NO_EDIT);
  const text = describeEvent(event, labels, screen);
  const plan = planRevert(event, screen, screen, { catalog: saved.runners, roles: labels });
  assert.equal(plan.state, "ready", JSON.stringify(plan));
  // 요약에 적힌 자리 이름과 되돌리기가 고치는 자리가 같다(작업자 + 지운 다섯 자리).
  const named = text.what.replace(/^프리셋 B · /, "").split(", ").map((part: string) => part.replace(/ (대체 후보|목록)$/, ""));
  assert.deepEqual([...new Set(named)], plan.roles.map((role: string) => labels[role as keyof typeof labels]));
  assert.equal(plan.roles.length, 6);
  // 표는 요약 함수에 설정을 넘긴다.
  assert.match(fs.readFileSync(path.join(root, "src/pages/RecentChanges.tsx"), "utf8"), /describeEvent\(event, data\.roles, [a-zA-Z.]+\)/);
});

test("S14 machine 없는 설정에서 기계 공통 사건의 되돌리기는 거절하고 승인된 문구를 보인다", () => {
  const old = settingsOf();
  const rows = changes(editorOf(old, {}, machineHistory.slice(0, 2)));
  assert.equal(NO_MACHINE_NOTE, "기계 공통 자리의 변경입니다. 지금 설정에는 기계 공통 자리가 없습니다");
  assert.deepEqual(rows.map(row => [row.disabled, row.why]), [[true, NO_MACHINE_NOTE], [true, NO_MACHINE_NOTE]]);
});

test("S7·S11 프리셋 사건의 되돌리기는 보고 있는 프리셋 기준이다: 보는 프리셋의 사건은 아래 표에 채우고, 다른 프리셋의 사건은 이유와 함께 꺼진다", () => {
  const settings = settingsOf({ machine: true });
  const eventX = { kind: "runner-settings", action: "set", preset: "X", role: "worker", revision: 4, before: c("codex", "m1", "low"), after: presetX().roles.worker };
  const eventB = machineHistory[4];
  const viewX = T.screenSettings(settings, "X", T.NO_EDIT), viewB = T.screenSettings(settings, "B", T.NO_EDIT);
  const plan = planRevert(eventX, viewX, viewX, dataOf(settings));
  assert.equal(plan.state, "ready", JSON.stringify(plan));
  const taken = T.takeScreen(settings, "X", T.NO_EDIT, plan.apply(viewX), eventX);
  assert.deepEqual(taken.touched, ["preset"]);
  assert.deepEqual(T.tableSave(settings, "X", taken.edit, "preset", "이유", 3).fields.preset, "X");
  assert.deepEqual(JSON.parse(T.tableSave(settings, "X", taken.edit, "preset", "이유", 3).fields.value).roles.worker, c("codex", "m1", "low"));
  // 활성 프리셋을 보는 동안 다른 프리셋의 사건: 지금 문구 그대로.
  assert.deepEqual(planRevert(eventX, viewB, viewB, dataOf(settings)), { state: "blocked", reason: "다른 프리셋(X)의 변경입니다. 지금 쓰는 프리셋은 B입니다" });
  // 활성이 아닌 프리셋을 보는 동안 활성 프리셋의 사건.
  assert.deepEqual(planRevert(eventB, viewX, viewX, dataOf(settings)), { state: "blocked", reason: "다른 프리셋(B)의 변경입니다. 지금 보는 프리셋은 X입니다" });
  // machine 없는 설정에서 다섯 자리 사건은 활성 프리셋의 것만 되돌린다(위 표가 사는 곳).
  const old = settingsOf();
  const watchB = { kind: "runner-settings", action: "set", preset: "B", role: "watch", revision: 3, before: c("codex", "luna", "low"), after: presetB().roles.watch };
  const oldX = T.screenSettings(old, "X", T.NO_EDIT);
  const upperPlan = planRevert(watchB, oldX, oldX, dataOf(old));
  assert.equal(upperPlan.state, "ready", JSON.stringify(upperPlan));
  assert.deepEqual(T.takeScreen(old, "X", T.NO_EDIT, upperPlan.apply(oldX), watchB).touched, ["machine"]);
  const watchX = { ...watchB, preset: "X", after: presetX().roles.watch };
  assert.deepEqual(planRevert(watchX, oldX, oldX, dataOf(old)), { state: "blocked", reason: "다른 프리셋(X)의 변경입니다. 지금 쓰는 프리셋은 B입니다" });
});

test("S15(197fe363-5) 대시보드 단계가 2 미만이거나 단계를 못 읽었을 때·비울 수 없는 자리: 위 표의 저장 단추가 꺼지고 이유가 저장 줄에 보인다", () => {
  const settings = settingsOf({ machine: true });
  const edit = edited(settings, "B", [["watch", c("codex", "luna", "low")]]);
  for (const level of [undefined, 1]) {
    const upper = upperOf(editorOf(settings, { initialEdit: edit, runnerSlots: level }));
    assert.match(upper, /<button class="primary" disabled="">저장<\/button>/, String(level));
    assert.ok(upper.includes("떠 있는 대시보드에서 기계 공통 저장을 확인하지 못했습니다 — 대시보드를 다시 띄운 뒤 저장하세요"), String(level));
    assert.doesNotMatch(upper, /옛 코드/, String(level));
  }
  assert.match(upperOf(editorOf(settings, { initialEdit: edit, runnerSlots: 2 })), /<button class="primary">저장<\/button>/);
  // 시니어를 0명으로 지운 변경안.
  let cleared = T.NO_EDIT;
  for (const _ of MACHINE.roles.senior)
    cleared = T.takeScreen(settings, "B", cleared, stagePreset(T.screenSettings(settings, "B", cleared), "senior", true, c("agy", "gem"), "remove:1")).edit;
  const upper = upperOf(editorOf(settings, { initialEdit: cleared }));
  assert.match(upper, /<button class="primary" disabled="">저장<\/button>/);
  assert.ok(upper.includes("시니어 자리는 비울 수 없습니다"));
});

// ── 검수자 1(exec-197fe363) 지적 1~4의 시험.
test("197fe363-1 보던 프리셋이 목록에서 사라지면 그 그리기부터 활성 프리셋을 보고 아래 표에 변경안·저장 줄이 없다(옛 이름이 다른 프리셋으로 다시 생겨도 같다)", () => {
  const settings = settingsOf();
  const edit = edited(settings, "X", [["worker", c("codex", "astra", "medium")]]);
  // 같은 화면에서 X를 X2로 바꿨다(응답의 설정 버전 10).
  const moved = { name: "X2", was: "X", at: 10 };
  const select = (lower: string) => /<select[^>]*class="preset-view"[^>]*>/.exec(lower)?.[0] ?? "";
  // 이름 바꾸기 직후(아직 옛 설정, 버전 9): 옛 이름으로 계속 보고 변경안이 남는다.
  const before = lowerOf(editorOf(settings, { initialEdit: edit, view: moved }));
  assert.match(before, /<option value="X" selected="">/);
  assert.ok(before.includes("프리셋 <strong>X</strong>에 저장됩니다"));
  const cases: [string, unknown, unknown][] = [
    // X2가 지워지고 X가 다른 프리셋으로 다시 생겼다(버전 12, 네 자리 값은 같다 — 지문만으로는 충돌이 아니다).
    ["옛 이름이 다시 생김", { ...settings, revision: 12 }, moved],
    ["이름 바꾸기 없이 지워짐", { ...settings, revision: 12, presets: { B: presetB() } }, { name: "X" }],
  ];
  for (const [label, now, view] of cases) {
    const lower = lowerOf(editorOf(now as S, { initialEdit: edit, view }));
    assert.match(lower, /<option value="B" selected="">/, label);
    assert.doesNotMatch(lower, /<option value="X" selected="">/, label);
    assert.doesNotMatch(lower, /아직 저장 전|runner-save-bar|pending-mark|에 저장됩니다/, label);
    assert.doesNotMatch(lower, /<button class="primary"/, label);
    assert.doesNotMatch(select(lower), /disabled/, label);
    assert.match(rowsOf(lower)["작업자"], /claude \/ sonnet \/ high/, label);
    // 읽기 전용 화면도 같은 프리셋을 본다.
    const readOnly = lowerOf(render(React.createElement(RunnerSummary, { data: dataOf(now as S), view })));
    assert.match(readOnly, /<option value="B" selected="">/, label);
  }
});

test("197fe363-2 비교 모드 중에는 프리셋 사건의 되돌리기가 모두 잠긴다: 나누기 전의 프리셋 사건이 다섯 자리를 바꿨어도 기계 공통에 채우거나 저장하지 못한다", () => {
  // 나누기 전에 프리셋 B의 감시 AI를 바꾼 사건. 지금 기계 공통의 감시 AI 값이 그 사건의 뒤 값과 같다.
  const legacy = { t: "2026-12-02T05:00:00Z", by: "사람", kind: "runner-settings", action: "set", preset: "B", role: "watch", revision: 4,
    reason: "나누기 전 변경", before: c("codex", "luna", "low"), after: MACHINE.roles.watch };
  const on = settingsOf({ machine: true, compare: ["B"] }), off = settingsOf({ machine: true });
  const history = [machineHistory[0], legacy];
  // 기계 공통 사건의 되돌리기는 비교 중에도 켜져 있고, 프리셋 사건은 잠긴다.
  assert.deepEqual(changes(editorOf(on, {}, history)), [
    { disabled: false, what: "기계 공통 · 감시 AI", why: null },
    { disabled: true, what: "프리셋 B · 감시 AI", why: "비교 모드 중 — 먼저 끄기" },
  ]);
  const screenOn = T.screenSettings(on, "B", T.NO_EDIT);
  assert.deepEqual(planRevert(legacy, screenOn, screenOn, dataOf(on)), { state: "blocked", reason: COMPARE_LOCK_NOTE });
  assert.equal(planRevert(machineHistory[0], screenOn, screenOn, dataOf(on)).state, "ready");
  // 비교를 켜기 전에 채워 둔 변경안: 켠 뒤에는 위 표의 저장 단추가 꺼진다(/runners/machine-save 요청 0건).
  const screenOff = T.screenSettings(off, "B", T.NO_EDIT), plan = planRevert(legacy, screenOff, screenOff, dataOf(off));
  assert.equal(plan.state, "ready", JSON.stringify(plan));
  const taken = T.takeScreen(off, "B", T.NO_EDIT, plan.apply(screenOff), legacy);
  assert.deepEqual(taken.touched, ["machine"]);
  assert.equal(revertSaveBlock(taken.edit.machine.reverts, screenOn, T.screenSettings(on, "B", taken.edit), true), REVERT_COMPARE_NOTE);
  const filled = upperOf(editorOf(on, { initialEdit: taken.edit }, history));
  assert.match(filled, /<button class="primary" disabled="">저장<\/button>/);
  assert.ok(filled.includes(REVERT_COMPARE_NOTE));
  // 비교가 꺼져 있으면 지금처럼 저장할 수 있다.
  const free = upperOf(editorOf(off, { initialEdit: taken.edit }, history));
  assert.match(free, /<button class="primary">저장<\/button>/);
  assert.ok(!free.includes(REVERT_COMPARE_NOTE));
});

test("197fe363-3 machine 없는 설정: 앞뒤 다섯 자리가 같은 기계 공통 계열 사건도 칸으로 풀기 전에 승인된 문구로 거절한다", () => {
  const old = settingsOf(), screen = T.screenSettings(old, "B", T.NO_EDIT);
  const five = { roles: MACHINE.roles, fallback: MACHINE.fallback };
  // 나누기 되돌리기 사건의 모양(PR 4 063ac459 src/runner-migrate.mjs 354–370행): scope machine, 앞뒤가 같은 다섯 자리 한 벌, 프리셋 이름 목록.
  const same = ["migrate-undo", "migrate", "machine-save"].map((action, index) => ({ t: "2026-12-04T02:00:00Z", by: "사람",
    kind: "runner-settings", action, scope: "machine", revision: 8 - index, reason: "시험", before: five, after: five, presets: ["B", "X"] }));
  for (const event of same)
    assert.deepEqual(planRevert(event, screen, screen, dataOf(old)), { state: "blocked", reason: NO_MACHINE_NOTE }, event.action);
  // 앞뒤 한 벌이 실리지 않은 사건(machineHistory의 나누기·나누기 되돌리기)도 같은 문구다.
  const rows = changes(editorOf(old, {}, [...same, ...machineHistory.slice(2, 4)]));
  assert.deepEqual(rows.map(row => [row.disabled, row.why]), Array.from({ length: 5 }, () => [true, NO_MACHINE_NOTE]));
  // machine 있는 설정에서는 지금과 같다(되돌릴 칸이 없는 사건의 일반 문구).
  const split = settingsOf({ machine: true }), splitScreen = T.screenSettings(split, "B", T.NO_EDIT);
  assert.deepEqual(planRevert(same[0], splitScreen, splitScreen, dataOf(split)),
    { state: "blocked", reason: "역할 값·대체 후보가 아닌 변경은 되돌리지 않습니다" });
});

test("197fe363-4 접힌 요약은 한 줄이다: 요약 줄에 줄바꿈 없음·말줄임 규칙이 걸리고, 값은 제목·배지 뒤 맨 끝이라 넘치면 값부터 잘린다", () => {
  const css = fs.readFileSync(path.join(root, "src/style.css"), "utf8");
  const rule = (selector: string) => css.split("\n").find(line => line.startsWith(selector + " {")) ?? "";
  const line = rule(".machine-fold > summary");
  for (const part of ["white-space: nowrap", "overflow: hidden", "text-overflow: ellipsis"]) assert.ok(line.includes(part), part);
  assert.doesNotMatch(line, /text-wrap|display: *flex/, "기본 세모 표시가 사라지지 않게 줄 자체는 그대로 둔다");
  // 배지는 한 덩어리라 중간에서 잘리지 않고, 펼치면 값은 표에 있어 줄에서 숨긴다.
  assert.ok(rule(".slot-badge").includes("white-space: nowrap") && rule(".slot-badge").includes("display: inline-block"));
  assert.ok(rule(".machine-fold[open] > summary .fold-values").includes("display: none"));
  for (const machine of [true, false]) {
    const summary = /<summary>[\s\S]*?<\/summary>/.exec(upperOf(editorOf(settingsOf({ machine }))))?.[0] ?? "";
    assert.match(summary, /^<summary><strong class="fold-title">기계 공통<\/strong>(<span class="slot-badge">[^<]+<\/span>)+<span class="fold-values">[^<]+<\/span><\/summary>$/,
      String(machine));
  }
});

// ── 검수자 1 2라운드(exec-9d780578) 지적의 화면 시험. 편집기는 설정과 함께 받은 최근 변경(data.history)으로 보던 프리셋을 따라간다.
const CONFLICT_NOTE = "다른 곳에서 이 프리셋이 바뀌어 저장되지 않습니다. 최신 값을 불러온 뒤 다시 고르세요.";
const settingEvent = (revision: number, action: string, more: Record<string, unknown>) =>
  ({ t: "2026-12-08T01:00:00Z", by: "다른 탭", kind: "runner-settings", action, revision, reason: "시험", ...more });

// ── 4라운드(exec-dcb1d467) 기대값 표의 화면 시험.
const RENAME_DRAFT_NOTE = "저장 전 변경이 있어 이 프리셋의 이름을 바꿀 수 없습니다 — 먼저 저장하거나 되돌리세요";
const { PresetManager } = req("./src/pages/PresetManager.tsx");
// 프리셋 관리 목록의 줄: 이름 → 그 줄의 글.
const managerRows = (html: string) => Object.fromEntries([...html.matchAll(/<li><strong>([^<]+)<\/strong>([\s\S]*?)<\/li>/g)].map(m => [m[1], m[2]]));
const buttonOff = (row: string, text: string) => new RegExp(`<button type="button" disabled=""[^>]*>${text}</button>`).test(row);

test("R1 프리셋 관리: 아래 표에 저장 전 변경이 있는 프리셋은 이름 바꾸기 단추가 꺼지고 그 자리에 카드의 문구가 뜬다. 다른 프리셋과 지우기·내보내기는 그대로다", () => {
  const settings = settingsOf();
  const plain = managerRows(render(React.createElement(PresetManager, { settings })));
  assert.deepEqual(Object.keys(plain), ["B", "X"]);
  for (const name of ["B", "X"]) {
    assert.equal(buttonOff(plain[name], "이름 바꾸기"), false, name);
    assert.ok(!plain[name].includes(RENAME_DRAFT_NOTE), name);
  }
  const locked = managerRows(render(React.createElement(PresetManager, { settings, renameLock: "X" })));
  assert.equal(buttonOff(locked.X, "이름 바꾸기"), true);
  assert.equal(count(locked.X, RENAME_DRAFT_NOTE), 1);
  // 문구는 이름 바꾸기 단추 바로 앞(비교 모드 잠금 안내와 같은 자리)이다.
  assert.match(locked.X, new RegExp(`${RENAME_DRAFT_NOTE} ?</span><button type="button" disabled="">이름 바꾸기</button>`));
  assert.equal(buttonOff(locked.X, "삭제"), false, "지우기는 바꾸지 않는다");
  assert.equal(buttonOff(locked.X, "내보내기"), false);
  // 보지 않는 프리셋(B)은 그대로다: 이름 바꾸기가 켜져 있고(활성 프리셋이라 삭제만 지금처럼 꺼져 있다) 문구가 없다.
  assert.equal(buttonOff(locked.B, "이름 바꾸기"), false);
  assert.ok(!locked.B.includes(RENAME_DRAFT_NOTE));
  assert.equal(locked.B, plain.B);
  // 문구는 화면에 이 한 곳뿐이다.
  assert.equal(count(render(React.createElement(PresetManager, { settings, renameLock: "X" })), RENAME_DRAFT_NOTE), 1);
});

test("R4 변경안이 있는 동안 보던 이름이 이름 바꾸기로 떠나면 남의 것이다: 활성 프리셋을 보고 변경안·저장 줄이 없다(2xx 응답으로 확인된 내 이름 바꾸기만 따라간다)", () => {
  const before = settingsOf();
  const edit = edited(before, "X", [["worker", c("codex", "astra", "medium")]]);
  // 다른 화면이 X를 X2로 바꿨다(버전 10).
  const after = { ...before, revision: 10, presets: { B: presetB(), X2: presetX() } };
  const history = [settingEvent(10, "preset-rename", { before: "X", after: "X2", preset: "X2" })];
  // 3라운드의 "요청 전 기억" 표시(to)가 보기에 있어도 같다.
  for (const view of [{ name: "X" }, { name: "X", to: "X2" }]) {
    const lower = lowerOf(editorOf(after as unknown as S, { initialEdit: edit, view }, history));
    assert.match(lower, /<option value="B" selected="">/, JSON.stringify(view));
    assert.doesNotMatch(lower, /아직 저장 전|runner-save-bar|pending-mark|에 저장됩니다/, JSON.stringify(view));
    assert.doesNotMatch(lower, /<button class="primary"/, JSON.stringify(view));
  }
  // 이 화면의 이름 바꾸기가 2xx로 끝났고(응답의 버전 10) 옛 설정인 채로 고친 변경안은 새 이름을 따라간다.
  const mine = lowerOf(editorOf(after as unknown as S, { initialEdit: edit, view: { name: "X2", was: "X", at: 10 } }, history));
  assert.match(mine, /<option value="X2" selected="">/);
  assert.ok(mine.includes("프리셋 <strong>X2</strong>에 저장됩니다"));
  assert.match(mine, /<button class="primary">저장<\/button>/);
  // 응답의 버전이 사건의 버전과 다르면 내 것이 아니다.
  const other = lowerOf(editorOf(after as unknown as S, { initialEdit: edit, view: { name: "X2", was: "X", at: 11 } }, history));
  assert.match(other, /<option value="B" selected="">/);
  assert.doesNotMatch(other, /runner-save-bar/);
});

test("R7 프리셋 관리의 쓰기가 나가 있는 동안 두 표의 바꾸기와 저장이 꺼진다(최근 변경의 되돌리기도 기존 '저장 중입니다'로 꺼진다). 끝나면 다시 켜진다", () => {
  for (const machine of [true, false]) {
    const settings = settingsOf({ machine });
    const edits = (html: string) => [...html.matchAll(/<button type="button" class="row-edit"[^>]*>/g)].map(m => / disabled=""/.test(m[0]));
    const idle = editorOf(settings, {}, machineHistory);
    assert.deepEqual(edits(idle), Array.from({ length: 9 }, () => false), String(machine));
    const paused = editorOf(settings, { paused: true }, machineHistory);
    assert.deepEqual(edits(paused), Array.from({ length: 9 }, () => true), String(machine));
    assert.ok(changes(paused).every(row => row.disabled && row.why === "저장 중입니다"), String(machine));
    // 이미 있는 변경안의 저장도 꺼진다. 변경안은 그대로 보인다.
    let edit = edited(settings, "B", [["worker", c("claude", "opus", "low")]]);
    edit = T.takeScreen(settings, "B", edit, stagePreset(T.screenSettings(settings, "B", edit), "watch", false, c("codex", "luna", "low"), "add")).edit;
    for (const [props, off] of [[{ paused: true }, true], [{ paused: false }, false], [{}, false]] as [Record<string, unknown>, boolean][]) {
      const html = editorOf(settings, { initialEdit: edit, ...props });
      for (const part of [upperOf(html), lowerOf(html)]) {
        assert.equal(/<button class="primary" disabled="">저장<\/button>/.test(part), off, JSON.stringify([machine, props]));
        assert.equal(/<button class="primary">저장<\/button>/.test(part), !off, JSON.stringify([machine, props]));
        assert.match(part, /pending-mark/);
      }
    }
  }
});

test("9d780578-1 (마) 최근 변경에 보던 프리셋의 삭제가 있으면 같은 이름·같은 값으로 다시 생겼어도: 활성 프리셋을 보고 아래 표에 변경안·저장 줄이 없다", () => {
  const before = settingsOf();
  const edit = edited(before, "X", [["worker", c("codex", "astra", "medium")]]);
  // 한 조회 사이에: X를 복제(10) → X 삭제(11) → 복제본에서 X를 다시 만듦(12). 네 자리 값은 처음과 같다.
  const after = { ...before, revision: 12, presets: { B: presetB(), "X-copy": presetX(), X: presetX() } };
  const removed = [settingEvent(10, "preset-add", { preset: "X-copy", from: "X" }),
    settingEvent(11, "preset-remove", { preset: "X", after: null }), settingEvent(12, "preset-add", { preset: "X", from: "X-copy" })];
  const renamedAway = [settingEvent(10, "preset-rename", { before: "X", after: "X-copy", preset: "X-copy" }),
    settingEvent(11, "set", { preset: "B", role: "worker" }), settingEvent(12, "preset-add", { preset: "X", from: "X-copy" })];
  // 최근 변경은 화면 표에서 최신부터 올 수도 있다: 순서를 가정하지 않는다.
  for (const history of [removed, [...removed].reverse(), renamedAway]) {
    const lower = lowerOf(editorOf(after as unknown as S, { initialEdit: edit, view: { name: "X" } }, history));
    assert.match(lower, /<option value="B" selected="">/);
    assert.doesNotMatch(lower, /아직 저장 전|runner-save-bar|pending-mark|에 저장됩니다/);
    assert.doesNotMatch(lower, /<button class="primary"/);
    assert.match(rowsOf(lower)["작업자"], /claude \/ sonnet \/ high/);
  }
});

test("9d780578-1 (바)·(사) 그 사이의 사건이 다른 프리셋의 것뿐이면 저장 단추가 켜져 있고, 최근 변경이 구간을 덮지 못하면 기존 충돌 문구로 꺼지며 변경안은 남는다", () => {
  const before = settingsOf();
  const edit = edited(before, "X", [["worker", c("codex", "astra", "medium")]]);
  const after = { ...before, revision: 12 };
  const elsewhere = [settingEvent(10, "preset-add", { preset: "딴", from: "B" }), settingEvent(11, "preset-remove", { preset: "딴", after: null }),
    settingEvent(12, "favorite", {})];
  const kept = lowerOf(editorOf(after, { initialEdit: edit, view: { name: "X" } }, elsewhere));
  assert.match(kept, /<option value="X" selected="">/);
  assert.match(kept, /<button class="primary">저장<\/button>/);
  assert.ok(!kept.includes(CONFLICT_NOTE));
  // 버전 10·11의 사건이 보이지 않는다(최근 10건 밖이거나 아직 적히지 않음): 삭제 여부를 모른다.
  for (const history of [[elsewhere[2]], [], [settingEvent(10, "favorite", {}), settingEvent(12, "favorite", {})]]) {
    const html = editorOf(after, { initialEdit: edit, view: { name: "X" } }, history), lower = lowerOf(html);
    assert.match(lower, /<option value="X" selected="">/, "버리지 않는다");
    assert.match(lower, /<button class="primary" disabled="">저장<\/button>/);
    assert.ok(lower.includes(CONFLICT_NOTE));
    assert.match(lower, /<button type="button">다시 읽기<\/button>/);
    assert.match(rowsOf(lower)["작업자"], /codex \/ m2 \/ low → <strong>codex \/ astra \/ medium<\/strong>/, "변경안은 남는다");
    assert.ok(!upperOf(html).includes("다른 곳에서"), "위 표는 막히지 않는다");
  }
  // 설정이 그대로면(읽은 버전 = 변경안의 기준 버전) 최근 변경이 비어 있어도 막히지 않는다.
  assert.match(lowerOf(editorOf(before, { initialEdit: edit, view: { name: "X" } })), /<button class="primary">저장<\/button>/);
});

// R8(감독 답 942eb5b6): 프리셋 관리의 쓰기가 실패하거나 끊기면(어떤 실패든) 그 자리에서 다시 읽고, 그 다시 읽기가 끝날 때까지
// 두 표의 잠금을 유지한 뒤 반드시 푼다. 서버가 실제로는 처리했을 수 있어서다(응답만 끊김).
const { guardedWrite } = req("./src/preset-draft.ts");
const guardedRun = async (write: () => Promise<unknown>, reread: () => Promise<unknown>) => {
  const seen: string[] = [];
  let outcome = "ok";
  assert.equal(typeof guardedWrite, "function", "guardedWrite");
  await guardedWrite(async () => { seen.push("쓰기"); return write(); },
    async () => { seen.push("다시 읽기 시작"); try { return await reread(); } finally { seen.push("다시 읽기 끝"); } },
    (writing: boolean) => seen.push(writing ? "잠금" : "풀림")).catch((error: Error) => { outcome = error.message; });
  return { seen, outcome };
};

test("R8 프리셋 관리의 쓰기가 실패·끊기면 다시 읽기가 끝난 뒤에 잠금을 푼다. 다시 읽기도 실패하면 그래도 푼다. 성공하면 다시 읽기를 따로 걸지 않는다", async () => {
  const lost = () => Promise.reject(new Error("응답 끊김")), fine = () => Promise.resolve("읽음");
  // 실패(끊김·409 같은 길): 잠금 → 쓰기 → 다시 읽기 → 풀림. 오류는 그대로 부른 쪽에 간다.
  assert.deepEqual(await guardedRun(lost, fine),
    { seen: ["잠금", "쓰기", "다시 읽기 시작", "다시 읽기 끝", "풀림"], outcome: "응답 끊김" });
  // 다시 읽기도 실패: 잠금은 풀리고, 부른 쪽이 받는 오류는 쓰기의 오류다.
  assert.deepEqual(await guardedRun(lost, () => Promise.reject(new Error("조회 실패"))),
    { seen: ["잠금", "쓰기", "다시 읽기 시작", "다시 읽기 끝", "풀림"], outcome: "응답 끊김" });
  // 성공: 다시 읽기를 걸지 않는다(저장 성공은 이미 다시 읽는다).
  assert.deepEqual(await guardedRun(() => Promise.resolve("저장됨"), fine), { seen: ["잠금", "쓰기", "풀림"], outcome: "ok" });
  // 다시 읽기가 끝나기 전에는 풀리지 않는다.
  const order: string[] = [];
  let release = () => {};
  const waiting = guardedWrite(lost, () => new Promise<void>(resolve => { release = resolve; }),
    (writing: boolean) => order.push(writing ? "잠금" : "풀림")).catch(() => "실패");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(order, ["잠금"], "다시 읽는 동안은 잠긴 채다");
  release();
  assert.equal(await waiting, "실패");
  assert.deepEqual(order, ["잠금", "풀림"]);
});

test("R8 배선: 프리셋 관리의 쓰기는 guardedWrite 하나로 나가고, 화면은 기존 invalidateResources로 다시 읽은 뒤 그 조회가 끝나기를 기다린다", () => {
  const source = (name: string) => fs.readFileSync(path.join(root, "src/pages", name), "utf8");
  const manager = source("PresetManager.tsx"), runners = source("Runners.tsx");
  assert.match(manager, /guardedWrite\(\s*\(\) => save\(action,/);
  assert.equal(count(manager, "await save("), 1, "내보내기(쓰기가 아니다)만 직접 부른다");
  assert.match(manager, /await save\('\/runners\/preset-export'/);
  assert.match(runners, /invalidateResources\(\);\s*\n\s*(try \{ )?await resource\.refresh\(\)/);
  assert.match(runners, /<PresetManager[^>]*reread=\{reread\}/);
});

test("S16 읽기 전용: 같은 배치(요약 줄 + 업무 프리셋 표)이고 저장 줄·바꾸기·전환 단추가 없으며 보기 전환은 된다", () => {
  for (const machine of [true, false]) {
    const settings = settingsOf({ machine });
    const html = render(React.createElement(RunnerSummary, { data: dataOf(settings), view: { name: "X" } }));
    const upper = upperOf(html), lower = lowerOf(html);
    assert.deepEqual(labelsIn(upper), FIVE);
    assert.deepEqual(labelsIn(lower), FOUR);
    assert.match(/<summary>[\s\S]*?<\/summary>/.exec(upper)?.[0] ?? "", machine ? /이 맥 전체 한 벌/ : /아직 나누지 않음[\s\S]*활성 프리셋 B 값/);
    assert.doesNotMatch(html, /row-edit|runner-save-bar|활성으로 전환|바꾸기<\/button>/);
    assert.doesNotMatch(html, /고친 표 아래/);
    assert.match(lower, /<option value="X" selected="">X — 다른 판<\/option>/);
    assert.doesNotMatch(/<select[^>]*class="preset-view"[^>]*>/.exec(lower)?.[0] ?? "x disabled", /disabled/);
    assert.match(rowsOf(lower)["작업자"], /codex \/ m2 \/ low/);
    // 기본 보기는 활성 프리셋이다.
    assert.match(rowsOf(lowerOf(render(React.createElement(RunnerSummary, { data: dataOf(settings) }))))["작업자"], /claude \/ sonnet \/ high/);
  }
});
