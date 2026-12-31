import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";
import { loadGui } from "./helpers/fake-react.ts";

// 사용자가 적은 제목·목표·진척·이유는 원문 그대로, 서버가 만든 상태 문구만 워크·카드로 보이는지 실제 화면 소스로 본다(KDN-TODO-214 검수).
let data: unknown;
const gui = loadGui({
  resource: { useResource: () => ({ data, error: null, refreshing: false, refresh: () => {} }), save: () => { throw new Error("writes disabled"); } },
  navigation: new Proxy({}, { get: (_, key) => (key === "__esModule" ? false : () => "/") }),
});
const { React } = gui;
const { renderToStaticMarkup } = createRequire(path.resolve(import.meta.dirname, "../package.json"))("react-dom/server");
const { AppContext } = gui.source("ui.tsx");
const html = (view: unknown, props: object) => renderToStaticMarkup(React.createElement(AppContext.Provider,
  { value: { token: "t", readOnly: true, draft: () => {}, notice: () => {} } }, React.createElement(view, props)));
// 이름표가 label인 칸의 값들
const values = (text: string, label: string) =>
  [...text.matchAll(/<dt>(.*?)<\/dt><dd>(.*?)<\/dd>/g)].filter((m) => m[1] === label).map((m) => m[2]);
const same = (list: string[], value: string) => { assert.ok(list.length > 0); for (const v of list) assert.equal(v, value); };

const row = { key: "work:shop/a", kind: "work", title: "실행 준비", repo: "shop", healthKind: "hold", healthLabel: "업무 일시정지" };
const detail = (over: object, facts: unknown[]) => ({ key: "work:shop/a", kind: "work", revision: 1, title: "실행 준비",
  row: { ...row, ...over }, facts, forms: [], executions: [], reviewFlows: [], history: [], mail: [], mailTotal: 0 });
const Detail = gui.source("pages/Detail.tsx").default;
const drawDetail = (value: unknown) => { data = value; return html(Detail, { card: "work:shop/a", url: new URL("https://kadan.example.com/"), onDraft: () => {} }); };

test("워크 상세: 사용자가 적은 칸과 보류 이유는 원문 그대로, 상태와 진행 줄만 바뀐다", () => {
  const out = drawDetail(detail({ healthReason: "병렬 실행 2건 · 속도 비교", next: "실행 준비: docs/a.md", flowLabel: "1라운드 · 업무 보류" }, [
    ["약속한 결과", "병렬 실행 2건 · 속도 비교"], ["전체 대상", "실행 준비"], ["완료 조건", "실행 종료"], ["진척", "업무 완료"],
    ["다음 행동", "실행 준비: docs/a.md"], ["실행 종료", "실행 1/2건 종료 · 남은 실행 1건 · 업무는 미완료"], ["최종 결과", "업무 완료"],
  ]));
  assert.match(out, /<h2>실행 준비<\/h2>/);
  assert.match(out, /<p>병렬 실행 2건 · 속도 비교<\/p>/, "보류 이유");
  assert.match(out, /워크 일시정지/);
  same(values(out, "약속한 결과"), "병렬 실행 2건 · 속도 비교");
  same(values(out, "전체 대상"), "실행 준비");
  same(values(out, "완료 조건"), "실행 종료");
  same(values(out, "진척"), "업무 완료");
  same(values(out, "최종 결과"), "업무 완료");
  same(values(out, "다음 행동"), "실행 준비: docs/a.md");
  same(values(out, "카드 종료"), "카드 1/2건 종료 · 남은 카드 1건 · 워크는 미완료");
});

test("카드 상세: 원본 제목은 그대로, 실행 상태만 바뀐다", () => {
  const out = drawDetail(detail({}, [["실행 상태", "실행 확인 필요"], ["원본 제목", "실행 준비"]]));
  same(values(out, "원본 제목"), "실행 준비");
  same(values(out, "실행 상태"), "카드 확인 필요");
});

test("여러 카드의 다음 행동: 서버가 220자에서 자른 문구도 온전한 항목은 바뀌고 잘린 끝은 그대로다", () => {
  const step = (label: string, n: number) => `${label}: shop/exec-${n}${"0".repeat(48)}`;
  const next = [step("실행 준비", 1), step("실행 보류", 2), step("실행 근거 확인 필요", 3), step("실행 보류", 4)].join(" / ");
  const cut = next.slice(0, next.lastIndexOf("실행 보류") + 4);
  const out = drawDetail(detail({ next: cut, flowLabel: "1라운드 · 여러 실행의 후속 처리" }, [["다음 행동", next]]));
  const [short, full] = values(out, "다음 행동");
  assert.equal(short, [step("카드 준비", 1), step("카드 보류", 2), step("카드 근거 확인 필요", 3), "실행 보"].join(" / "));
  assert.equal(full, [step("카드 준비", 1), step("카드 보류", 2), step("카드 근거 확인 필요", 3), step("카드 보류", 4)].join(" / "));
});

test("워크 진행 이력: 목표·진척·적어 둔 다음 행동은 원문 그대로, 상태만 바뀐다", () => {
  const work = { key: "shop/a", title: "실행 준비", owner: "시험-감독", status: "hold", goal: "실행 준비", scope: "업무 보류",
    acceptance: "실행 종료", progress: "업무 완료", nextAction: "실행 준비: docs/a.md" };
  const followup = { state: "hold", label: "업무 보류", owner: "시험-감독", next: work.nextAction, at: "" };
  data = { works: [{ ...work, followup }], work, followup, executions: [], automatic: null, handovers: [], errors: [], history: [],
    mail: { total: 0, pages: 1, page: 1, items: [] } };
  const out = html(gui.source("pages/Operations.tsx").default, { url: new URL("https://kadan.example.com/#operations-flow") });
  same(values(out, "목표"), "실행 준비");
  same(values(out, "범위"), "업무 보류");
  same(values(out, "완료 조건"), "실행 종료");
  same(values(out, "진척"), "업무 완료");
  same(values(out, "다음 행동"), "실행 준비: docs/a.md");
  same(values(out, "상태"), "워크 보류");
});

test("칸반: 워크 자체를 대신 보이는 카드의 상태와 결정 표시가 워크로 보인다", () => {
  const card = { key: "work:shop/a", title: "업무", role: "시험-감독", stateLabel: "업무", healthLabel: "", workTitle: null,
    marks: [{ kind: "decision", label: "결정 대기(업무)" }], since: null, supervisor: "시험-감독" };
  data = { boards: [{ owner: null, label: "shop", super: null, isSuper: false, lines: [{ key: "decision", label: "kyle 확인 필요", count: 1, hidden: 0, cards: [card] }] }],
    owners: [], owner: null, doneLimit: 20, group: "project", decisionError: null, workError: null };
  const out = html(gui.source("pages/Kanban.tsx").default, { url: new URL("https://kadan.example.com/#kanban") });
  assert.match(out, /담당 시험-감독 · 워크 · /);
  assert.match(out, /<span class="kb-mark kb-mark-state">워크<\/span>/);
  assert.match(out, /<span class="kb-mark kb-mark-decision">결정 대기\(워크\)<\/span>/);
  assert.match(out, /<strong class="kb-title"><a[^>]*>업무<\/a>/, "사용자가 적은 제목은 그대로");
});
