import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { screenText } from "../src/screen-text.ts";
import { groupStopped } from "../src/stopped.ts";
import type { Row } from "../src/types.ts";

// KDN-TODO-214: 서버 문구(업무·실행)를 화면 이름(워크·카드)으로 바꿔 보인다. 서버 값은 CLI·우편·거르기가 함께 읽어 그대로 둔다.
const source = (name: string) => fs.readFileSync(new URL("../../src/" + name, import.meta.url), "utf8");

test("서버가 계산한 상태 문구를 워크·카드로 보인다", () => {
  for (const [from, to] of [
    ["업무 완료", "워크 완료"],
    ["업무 보류", "워크 보류"],
    ["실행 보류", "카드 보류"],
    ["실행 준비", "카드 준비"],
    ["종료 후 실행 확인", "종료 후 카드 확인"],
    ["여러 실행의 후속 처리", "여러 카드의 후속 처리"],
    ["열린 업무지만 아직 연결된 실행이 없습니다.", "열린 워크지만 아직 연결된 카드가 없습니다."],
    ["2라운드 · 실행 준비", "2라운드 · 카드 준비"],
    ["병렬 실행 117건 · 여러 실행의 후속 처리", "병렬 카드 117건 · 여러 카드의 후속 처리"],
    ["실행 1/2건 종료 · 남은 실행 1건 · 업무는 미완료", "카드 1/2건 종료 · 남은 카드 1건 · 워크는 미완료"],
    ["실행 3/3건 종료", "카드 3/3건 종료"],
    ["실행 준비: shop/card-a / 검수 중: shop/card-b", "카드 준비: shop/card-a / 검수 중: shop/card-b"],
    ["합칠까요? · 해당 실행의 보류·대기 연결 확인 필요", "합칠까요? · 해당 카드의 보류·대기 연결 확인 필요"],
    ["업무에 명시한 현재 차례 · 18:30까지 대기(그때까지 놀고 있음 알림 없음)", "워크에 명시한 현재 차례 · 18:30까지 대기(그때까지 놀고 있음 알림 없음)"],
  ]) assert.equal(screenText(from), to);
});

test("사람이 적은 글과 '돌린다'는 뜻의 실행은 바꾸지 않는다", () => {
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

test("서버에 업무·실행이 든 새 문구가 생기면 여기서 드러난다", () => {
  // '돌린다'는 뜻이라 그대로 두는 문구, 다른 문구의 조각이라 위 시험이 이어 붙인 꼴로 보는 문구, 화면에 나가지 않는 문구.
  const keep = new Set([
    "실행 완료", "실행 실패", "실행 신호 없음", "실행 신호 모름", "실행을 마친 카드입니다.", "아직 실행 전입니다.", "실행 중",
    "같은 카드 ID가 겹쳐 실행을 구분할 수 없습니다.", "담당 세션의 PID가 달라 현재 실행을 확인해야 합니다.",
    " · 해당 실행의 보류·대기 연결 확인 필요",
    "실행 기록 모름", "연결된 실행 카드를 읽을 수 없습니다.", // 건수로만 세고 이름표로 내보내지 않는다
  ]);
  for (const name of ["dashboard-execution.mjs", "work-followup.mjs"]) {
    const code = source(name).split("\n").filter((line) => !line.trim().startsWith("//")).join("\n")
      .replace(/export function renderExecutionHealth[\s\S]*$/, ""); // 옛 서버 방식 화면의 그리기
    const texts = [...code.matchAll(/'([^'\n]*(?:업무|실행)[^'\n]*)'/g)].map((m) => m[1]);
    assert.ok(texts.length > 8, name + ": 문구를 찾지 못했다");
    assert.deepEqual(texts.filter((text) => !keep.has(text) && screenText(text) === text), [], name);
  }
});
