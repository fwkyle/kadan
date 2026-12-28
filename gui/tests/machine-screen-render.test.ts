import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module, { createRequire } from "node:module";

// 프리셋 분리 PR 3a: 설정에 machine 칸(기계 공통 자리)이 있을 때 실행 모델 화면을 실제 React 소스로 서버 렌더한다
// (hard-slot-render·recent-changes-render와 같은 방식). 보이는 배치·문구는 그대로이고 값이 어디서 오는지와 잠금 판단만 본다.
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

const c = (runner: string, model: string, effort?: string) => ({ runner, model, ...(effort ? { effort } : {}) });
const roles = { conductor: "일반감독", worker: "작업자", "worker-hard": "어려운 일 작업자", reviewer: "검수자", super: "슈퍼감독", watch: "감시 AI",
  senior: "시니어", explain: "설명 AI", secretary: "비서" };
const FIVE_KEYS = ["super", "watch", "senior", "explain", "secretary"];
const FIVE = ["슈퍼감독", "감시 AI", "시니어", "설명 AI", "비서"], FOUR = ["일반감독", "작업자", "어려운 일 작업자", "검수자"];
const catalog = {
  codex: { spawn: "codex -m {model} -c effort={effort}", needsEffort: true, models: ["sol", "astra", "terra", "luna", "m1", "m2"].map(model => ({ model, efforts: ["low", "medium", "high"] })) },
  claude: { spawn: "claude --model {model} --effort {effort}", needsEffort: true, models: ["opus", "sonnet", "fable"].map(model => ({ model, efforts: ["low", "medium", "high"] })) },
  agy: { spawn: "agy --model {model}", needsEffort: false, models: [{ model: "gem", efforts: [] }] },
};
// 활성 프리셋 B에는 옛 다섯 자리 값·대체 후보가 남아 있고(쓰이지 않는 값), machine의 값은 그것과 다르다.
const preset = () => ({ label: "시험", roles: {
  conductor: c("claude", "opus", "high"), worker: c("claude", "sonnet", "high"), "worker-hard": c("claude", "fable", "high"), reviewer: c("codex", "sol", "high"),
  super: c("claude", "opus", "medium"), watch: c("codex", "terra", "medium"), senior: [c("codex", "luna", "high")], explain: c("agy", "gem"),
  secretary: c("codex", "luna", "medium"),
}, fallback: { reviewer: [c("codex", "astra", "high")], watch: [c("codex", "m1", "high")] } });
const MACHINE = {
  roles: { super: c("claude", "fable", "low"), watch: c("codex", "astra", "high"), senior: [c("codex", "terra", "medium"), c("agy", "gem")],
    explain: c("claude", "sonnet", "low"), secretary: c("codex", "m2", "low") },
  fallback: { watch: [c("codex", "m2", "low"), c("codex", "sol", "low")] },
};
const settingsOf = ({ machine = true, compare = false } = {}) => ({ revision: 9, activePreset: "B", blocked: [], favorites: [],
  presets: { B: preset() }, ...(machine ? { machine: structuredClone(MACHINE) } : {}),
  ...(compare ? { compare: { enabled: true, presets: ["B"], enabledAt: "2026-01-01T00:00:00.000Z" } } : {}) });
const dataOf = (settings: ReturnType<typeof settingsOf>, history: unknown[] = []) =>
  ({ settings, catalog, roles, commands: {}, history, window: undefined, secretary: { runner: "codex", runners: ["codex"] } });
const render = (child: unknown) => renderToStaticMarkup(React.createElement(AppContext.Provider,
  { value: { token: "fake-token", readOnly: false, draft: () => {}, notice: () => {} } }, child));
// 표의 역할 줄: 이름 → 그 줄(tr)의 글.
const rowsOf = (html: string) => Object.fromEntries([...html.matchAll(/<tr[^>]*><th>([^<]+)<\/th>([\s\S]*?)<\/tr>/g)].map(m => [m[1], m[2]]));
const editDisabled = (row: string) => /<button[^>]*class="row-edit"[^>]*disabled|<button[^>]*disabled[^>]*class="row-edit"/.test(row);
// '최근 변경' 표 줄마다 되돌리기 단추가 켜져 있는지와 이유 글.
const changes = (html: string) => [...html.matchAll(/<tr><td data-label="시각">[\s\S]*?<\/tr>/g)].map(m => ({
  disabled: /<button[^>]*class="row-revert"[^>]*disabled/.test(m[0]) || /disabled=""[^>]*class="row-revert"/.test(m[0]),
  why: /class="why muted">([^<]+)</.exec(m[0])?.[1] ?? null,
}));

test("H2 요약표(machine 있는 설정): 다섯 자리 줄은 machine 값과 그 대체 후보를 보이고, 네 자리 줄은 프리셋 값을 보인다", () => {
  const rows = rowsOf(render(React.createElement(RunnerSummary, { data: dataOf(settingsOf()) })));
  assert.match(rows["감시 AI"], /codex \/ astra \/ high/);
  assert.doesNotMatch(rows["감시 AI"], /terra|m1/, "프리셋에 남은 옛 값·옛 목록은 보이지 않는다");
  assert.match(rows["감시 AI"], /codex \/ m2 \/ low[\s\S]*codex \/ sol \/ low/);
  assert.match(rows["슈퍼감독"], /claude \/ fable \/ low/);
  assert.match(rows["시니어"], /codex \/ terra \/ medium[\s\S]*agy \/ gem/);
  assert.doesNotMatch(rows["시니어"], /luna/);
  assert.match(rows["설명 AI"], /claude \/ sonnet \/ low/);
  assert.match(rows["비서"], /codex \/ m2 \/ low/);
  assert.match(rows["작업자"], /claude \/ sonnet \/ high/);
  assert.match(rows["검수자"], /codex \/ sol \/ high[\s\S]*codex \/ astra \/ high/);
  // machine 없는 설정은 지금처럼 다섯 자리도 프리셋 값이다.
  const old = rowsOf(render(React.createElement(RunnerSummary, { data: dataOf(settingsOf({ machine: false })) })));
  assert.match(old["감시 AI"], /codex \/ terra \/ medium[\s\S]*codex \/ m1 \/ high/);
  assert.match(old["비서"], /codex \/ luna \/ medium/);
});

test("H2 편집기(machine 있는 설정): 연 줄의 편집 칸과 비서 칸이 machine 값을 지금 값으로 보인다", () => {
  const settings = settingsOf();
  const html = render(React.createElement(PresetEditor, { data: dataOf(settings), settings, initialOpen: ["watch", "secretary", "worker"] }));
  assert.doesNotMatch(html, /undefined|NaN/);
  // 비서 칸의 "지금 값"은 machine 값이다(프리셋에 남은 luna / medium이 아니라).
  assert.match(html, /지금 값: codex \/ m2 \/ low/);
  assert.doesNotMatch(html, /지금 값: codex \/ luna \/ medium/);
  // 감시 AI 편집 칸: 고르는 칸의 처음 값이 machine 값(astra)이고 옛 프리셋 값(terra)이 아니다.
  // (편집 줄 하나 = <tr class="runner-edit-row"> 한 줄. 모델 고르는 칸의 고른 값은 <option value="값" selected="">으로 그려진다.)
  const editRow = (label: string) => new RegExp(`<legend>${label} 바꾸기</legend>[\\s\\S]*?</tr>`).exec(html)?.[0] ?? "";
  const watch = editRow("감시 AI");
  assert.match(watch, /<option value="astra" selected="">/);
  assert.doesNotMatch(watch, /<option value="terra" selected="">/);
  // 대체 후보 편집 칸의 목록도 machine 목록이다.
  assert.match(watch, /codex \/ m2 \/ low/);
  assert.doesNotMatch(watch, /codex \/ m1 \/ high/);
  // 작업자 편집 칸은 프리셋 값 그대로다.
  assert.match(editRow("작업자"), /<option value="sonnet" selected="">/);
});

test("H5 비교 모드 중 줄 잠금: machine이 있으면 다섯 자리 줄의 바꾸기는 켜져 있고 네 자리 줄은 꺼져 있다. 없으면 지금처럼 모두 꺼져 있다", () => {
  const withMachine = settingsOf({ compare: true });
  const html = render(React.createElement(PresetEditor, { data: dataOf(withMachine), settings: withMachine }));
  assert.match(html, /비교 모드 중 — 먼저 끄기/);
  const rows = rowsOf(html);
  for (const name of FIVE) assert.equal(editDisabled(rows[name]), false, name);
  for (const name of FOUR) assert.equal(editDisabled(rows[name]), true, name);
  const old = settingsOf({ machine: false, compare: true });
  const oldRows = rowsOf(render(React.createElement(PresetEditor, { data: dataOf(old), settings: old })));
  for (const name of [...FIVE, ...FOUR]) assert.equal(editDisabled(oldRows[name]), true, name);
  // 비교가 꺼져 있으면 어느 쪽도 잠기지 않는다.
  const free = settingsOf();
  const freeRows = rowsOf(render(React.createElement(PresetEditor, { data: dataOf(free), settings: free })));
  for (const name of [...FIVE, ...FOUR]) assert.equal(editDisabled(freeRows[name]), false, name);
});

test("H6 최근 변경(비교 모드 중): machine이 있으면 기계 공통 사건 줄의 되돌리기는 켜져 있고 프리셋 사건 줄은 지금 글로 꺼져 있다. 없으면 모두 꺼져 있다", () => {
  const history = [
    { t: "2026-12-03T06:00:00Z", by: "사람", kind: "runner-settings", action: "set", scope: "machine", role: "watch", revision: 9, reason: "시험",
      before: c("codex", "luna", "low"), after: MACHINE.roles.watch },
    { t: "2026-12-03T05:00:00Z", by: "사람", kind: "runner-settings", action: "set", preset: "B", role: "worker", revision: 8, reason: "시험",
      before: c("claude", "opus", "low"), after: preset().roles.worker },
    { t: "2026-12-03T04:00:00Z", by: "사람", kind: "runner-settings", action: "favorite", revision: 7, reason: "시험", before: [], after: [c("codex", "sol", "low")] },
  ];
  const withMachine = settingsOf({ compare: true });
  const [machineRow, presetRow, otherRow] = changes(render(React.createElement(PresetEditor, { data: dataOf(withMachine, history), settings: withMachine })));
  assert.deepEqual(machineRow, { disabled: false, why: null });
  assert.deepEqual(presetRow, { disabled: true, why: "비교 모드 중 — 먼저 끄기" });
  assert.deepEqual(otherRow, { disabled: true, why: "비교 모드 중 — 먼저 끄기" });
  // machine 없는 설정: 비교 중에는 지금처럼 모든 줄이 같은 글로 꺼진다.
  const old = settingsOf({ machine: false, compare: true });
  const oldHistory = [{ ...history[0], scope: undefined, preset: "B", after: preset().roles.watch }, ...history.slice(1)];
  const oldRows = changes(render(React.createElement(PresetEditor, { data: dataOf(old, oldHistory), settings: old })));
  assert.equal(oldRows.length, 3);
  assert.ok(oldRows.every(row => row.disabled && row.why === "비교 모드 중 — 먼저 끄기"), JSON.stringify(oldRows));
  // 비교가 꺼져 있으면 machine 있는 설정에서 두 사건 모두 되돌릴 수 있다.
  const free = settingsOf();
  const freeRows = changes(render(React.createElement(PresetEditor, { data: dataOf(free, history), settings: free })));
  assert.deepEqual(freeRows.map(row => row.disabled), [false, false, true]);
});

// PR 3a 2라운드 수정(K1): 최근 변경 표가 요약 함수에 지금 설정을 넘긴다. 검수자의 재현 자료(machine 없는 홈의 실제 프리셋 가져오기)로
// 표를 그리면 "무엇을"·"전 → 후" 칸이 기준 커밋 fbb105fd의 요약과 같고, 같은 사건을 machine 있는 설정으로 그리면 네 자리 차이만 보인다.
test("K1 최근 변경 표: 프리셋 가져오기 사건의 요약은 지금 설정의 machine 유무로 정해진다(없으면 기준 커밋과 같은 글, 있으면 네 자리만)", () => {
  const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(root, "..", "tests", "fixtures", name), "utf8"));
  const { saved, event } = fixture("runner-screen-legacy-import-case.json");
  const base = fixture("runner-screen-legacy-import-baseline.json");
  const labels = { ...roles, conductor: "감독" };
  const cells = (settings: unknown, editing: boolean) => {
    const html = render(React.createElement(RecentChanges, { data: { settings, catalog: saved.runners, roles: labels, history: [event] },
      saved: editing ? settings : null, draft: editing ? settings : null, locked: editing ? null : "보기 전용" }));
    return { what: html.match(/<td data-label="무엇을">([^<]*)<small/)?.[1], change: html.match(/<td data-label="전 → 후">([^<]*)</)?.[1],
      disabled: /<button[^>]*class="row-revert"[^>]*disabled=""/.test(html) };
  };
  // machine 없는 설정(지금 운영 꼴): 편집기 안의 표와 보기 전용 표(저장된 설정을 넘기지 않는 쪽) 모두 기준 커밋과 같은 글.
  for (const editing of [true, false]) {
    const shown = cells(saved, editing);
    assert.equal(shown.what, base.describe.what, `편집 ${editing}`);
    assert.equal(shown.change, base.describe.change, `편집 ${editing}`);
    assert.equal(shown.disabled, !editing);
  }
  // machine 있는 설정: 같은 사건의 요약은 작업자만.
  const withMachine = { ...saved, machine: { roles: Object.fromEntries(FIVE_KEYS.map(role => [role, event.before.roles[role]])),
    fallback: { watch: event.before.fallback.watch } } };
  for (const editing of [true, false]) {
    const shown = cells(withMachine, editing);
    assert.equal(shown.what, "프리셋 B · 작업자", `편집 ${editing}`);
    assert.equal(shown.change, "claude / claude-t-sonnet / high → claude / claude-t-opus / medium", `편집 ${editing}`);
  }
});
