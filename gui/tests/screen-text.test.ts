import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { isParallel, screenReason, screenText } from "../src/screen-text.ts";
import { groupStopped } from "../src/stopped.ts";
import type { Row } from "../src/types.ts";

// KDN-TODO-214: 서버 문구(업무·실행)를 화면 이름(워크·카드)으로 바꿔 보인다. 서버 값은 CLI·우편·거르기가 함께 읽어 그대로 둔다.
const ts = createRequire(path.resolve(import.meta.dirname, "../package.json"))("typescript");
const source = (name: string) => fs.readFileSync(new URL("../../src/" + name, import.meta.url), "utf8");

test("서버가 계산한 상태 이름을 워크·카드로 보인다", () => {
  for (const [from, to] of [
    ["업무 완료", "워크 완료"],
    ["업무 보류", "워크 보류"],
    ["실행 보류", "카드 보류"],
    ["실행 준비", "카드 준비"],
    ["종료 후 실행 확인", "종료 후 카드 확인"],
    ["여러 실행의 후속 처리", "여러 카드의 후속 처리"],
    ["결정 대기(업무)", "결정 대기(워크)"],
    ["2라운드 · 실행 준비", "2라운드 · 카드 준비"],
    ["병렬 실행 117건 · 여러 실행의 후속 처리", "병렬 카드 117건 · 여러 카드의 후속 처리"],
    ["실행 1/2건 종료 · 남은 실행 1건 · 업무는 미완료", "카드 1/2건 종료 · 남은 카드 1건 · 워크는 미완료"],
    ["실행 3/3건 종료", "카드 3/3건 종료"],
  ]) assert.equal(screenText(from), to);
});

test("다음 행동·이유 칸은 서버 문장만 바꾸고 사람이 적은 글은 그대로 둔다", () => {
  for (const [from, to] of [
    ["열린 업무지만 아직 연결된 실행이 없습니다.", "열린 워크지만 아직 연결된 카드가 없습니다."],
    ["합칠까요? · 해당 실행의 보류·대기 연결 확인 필요", "합칠까요? · 해당 카드의 보류·대기 연결 확인 필요"],
    ["업무에 명시한 현재 차례 · 18:30까지 대기(그때까지 놀고 있음 알림 없음)", "워크에 명시한 현재 차례 · 18:30까지 대기(그때까지 놀고 있음 알림 없음)"],
  ]) assert.equal(screenReason(from), to);
  for (const text of ["실행 준비", "업무 완료", "병렬 실행 2건 · 속도 비교", "실행 준비: docs/how-to.md", "실행 1/2건 종료", "2라운드 · 실행 준비", ""])
    assert.equal(screenReason(text), text);
  assert.equal(screenReason(undefined), undefined);
});

test("여러 카드의 다음 행동은 서버가 병렬이라고 적은 워크에서만 항목마다 바꾼다", () => {
  assert.equal(screenReason("실행 준비: shop/card-a / 검수 중: shop/card-b", true), "카드 준비: shop/card-a / 검수 중: shop/card-b");
  assert.equal(screenReason("실행 준비: shop/card-a / 실행 보류: sh", true), "카드 준비: shop/card-a / 카드 보류: sh");
  assert.equal(screenReason("실행 준비: shop/card-a / 실행 보", true), "카드 준비: shop/card-a / 실행 보");
  assert.equal(isParallel({ kind: "work", flowLabel: "1라운드 · 여러 실행의 후속 처리" }), true);
  assert.equal(isParallel({ kind: "work", flowLabel: "1라운드 · 기록된 다음 행동" }), false);
  assert.equal(isParallel({ kind: "execution", flowLabel: "여러 실행의 후속 처리" }), false);
});

test("'돌린다'는 뜻의 실행과 표에 없는 글은 바꾸지 않는다", () => {
  for (const text of [
    "실행 준비가 끝나면 업무 완료로 닫는다", "실행 준비 · 담당 배정", "업무 완료 / 실행 준비", "1라운드 · 업무 목록 고치기",
    "실행 완료", "실행 실패", "실행 신호 없음", "실행 중", "작업중", "constructor", "",
  ]) assert.equal(screenText(text), text);
  assert.equal(screenText(undefined), undefined);
});

test("멈춘 이유 묶기는 서버 값으로 한다: 화면 이름을 바꿔도 묶음과 복사할 문장이 그대로다", () => {
  const [group] = groupStopped([{ key: "r/1", bucket: "stuck", healthLabel: "실행 확인 필요" } as Row]);
  assert.equal(group.key, "other:실행 확인 필요");
  assert.equal(group.label, "실행 확인 필요");
  assert.equal(screenText(group.label), "카드 확인 필요");
});

// 코드에 적힌 글자 조각을 따옴표 모양(작은·큰따옴표, 백틱)에 상관없이 모은다. 주석은 들어오지 않는다.
// only: 이 이름의 최상위 선언만 / skip: 이 이름은 뺀다(옛 서버 방식 화면의 그리기).
function wordsIn(code: string, { only, skip = [] }: { only?: string[]; skip?: string[] } = {}) {
  const found: string[] = [];
  const visit = (node: any) => {
    if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) && /업무|실행/.test(node.text))
      found.push(node.text);
    ts.forEachChild(node, visit);
  };
  for (const statement of ts.createSourceFile("a.mjs", code, ts.ScriptTarget.Latest, true).statements) {
    const names: string[] = statement.declarationList?.declarations.map((d: any) => d.name.getText()) ?? [statement.name?.text];
    if (only ? names.some((name) => only.includes(name)) : !names.some((name) => skip.includes(name))) visit(statement);
  }
  return found;
}

test("글자 조각 모으기는 세 가지 따옴표를 모두 보고 주석은 뺀다", () => {
  const code = "// '업무 주석'\nconst a = '업무 하나', b = \"업무 둘\";\nfunction f(n) { return `실행 ${n}건 · 업무 ${n}장` + `업무 셋`; }\nconst old = '업무 옛것';";
  assert.deepEqual(wordsIn(code, { skip: ["old"] }), ["업무 하나", "업무 둘", "실행 ", "건 · 업무 ", "업무 셋"]);
  assert.deepEqual(wordsIn(code, { only: ["old"] }), ["업무 옛것"]);
});

test("서버에 업무·실행이 든 새 문구가 생기면 여기서 드러난다", () => {
  const keep = new Set([
    // '돌린다'는 뜻이라 그대로 두는 문구
    "실행 완료", "실행 실패", "실행 신호 없음", "실행 신호 모름", "실행을 마친 카드입니다.", "아직 실행 전입니다.", "실행 중",
    "같은 카드 ID가 겹쳐 실행을 구분할 수 없습니다.", "담당 세션의 PID가 달라 현재 실행을 확인해야 합니다.",
    // 이어 붙이는 조각(붙인 꼴은 위 시험이 본다)
    " · 해당 실행의 보류·대기 연결 확인 필요", "병렬 실행 ", "실행 ", " · 남은 실행 ", " · 업무는 미완료",
    // 화면에 나가지 않는 문구: 건수로만 세는 이름표, turnSource
    "실행 기록 모름", "연결된 실행 카드를 읽을 수 없습니다.", "실행·후속 근거", "업무 종료", "실행별 근거",
  ]);
  const seen = new Set<string>();
  for (const [name, options, atLeast] of [
    ["dashboard-execution.mjs", { skip: ["renderExecutionHealth"] }, 8],
    ["work-followup.mjs", {}, 8],
    ["work-dashboard.mjs", { only: ["workState", "workDashboardModel"] }, 8],
    ["dashboard-kanban.mjs", {}, 3],
  ] as const) {
    const texts = wordsIn(source(name), options as { only?: string[]; skip?: string[] });
    assert.ok(texts.length >= atLeast, `${name}: 문구를 찾지 못했다(${texts.length})`);
    for (const text of texts) seen.add(text);
    assert.deepEqual(texts.filter((text) => !keep.has(text) && screenText(text) === text && screenReason(text) === text), [], name);
  }
  assert.deepEqual([...keep].filter((text) => !seen.has(text)), [], "서버에서 사라진 문구는 목록에서도 뺀다");
});
