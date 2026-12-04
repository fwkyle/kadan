import test from "node:test";
import assert from "node:assert/strict";
import { buildMap, LEGEND_STATES, runLabel, STATE_LABEL, visibleUnits, type MapInput } from "../src/strategy-map.ts";
import {
  buildForest, clip, clipUnits, harnessName, isRunning, isSleeping, layoutTree, shapeOf, stateCounts,
} from "../src/strategy-tree.ts";
import { shownSupervisors, supervisorLife, supervisorRowClass } from "../src/status-band.ts";
import type { Row } from "../src/types.ts";

// 잠든 역할 보이기(2026-12-04 [kyle] 확정: 남보라 채움 · "<실행 도구> · 잠재움" · 형제 맨 끝 · 요약·범례는 늘).
// 기대값 표 S1~S12 가운데 계산으로 정해지는 줄을 여기서 고정한다. 그린 글자(S1·S6·S7)는 strategy-tree-render,
// 색 변환(S11)은 tests/theme.test.mjs가 본다.
const row = (key: string, owner: string, bucket: string) => ({ key, owner, bucket, title: key }) as unknown as Row;
const on = (role: string, harness = "claude") => ({ role, harness, model: "m", effort: null, pidState: "match" });
const unitsOf = (input: MapInput) => new Map(buildMap(input).bases.flatMap((b) => b.units).map((u) => [u.role, u]));
const shown = (input: MapInput, role: string) => {
  const u = unitsOf(input).get(role);
  return u ? [u.state, STATE_LABEL[u.state]] : null;
};
const hierarchy = { "판": "@user", "감독": "판", "잠든-작업자": "감독", "산-작업자": "감독" };
// 서버는 잠든 역할을 stopped에도 그대로 싣는다(관계표에 있는 역할). held에는 든 일이 있는 역할만 있다.
const base: MapInput = {
  hierarchy, rows: [], alerts: null, live: [on("판"), on("감독"), on("산-작업자", "codex")],
  stopped: ["잠든-작업자"], sleeping: ["잠든-작업자"], held: {},
  lastRuns: { "잠든-작업자": { harness: "claude", model: "opus" } },
};

test("S1 잠든 역할은 세션·카드·경보가 없어도 지도에 오른다: 남보라 '잠재움', 실행 도구는 마지막 실행 기록", () => {
  const unit = unitsOf(base).get("잠든-작업자")!;
  assert.deepEqual([unit.state, STATE_LABEL[unit.state], unit.kind, unit.parent], ["sleeping", "잠재움", "worker", "감독"]);
  assert.equal(harnessName(unit), "claude", "칸 둘째 줄 'claude · 잠재움'의 앞부분");
  assert.equal(unit.alive, false);
  assert.equal(buildMap(base).totals.sleeping, 1);
  assert.ok(visibleUnits(buildMap(base).bases[0].units, false).some((u) => u.role === unit.role), "쉬는 역할로 숨기지 않는다");
  assert.equal(buildMap(base).totals.units, 4, "잠든 역할도 유닛 수에 센다");
});

test("S2 잠든 역할에 진행 카드가 있어도 '잠재움'이다 — 회색 '꺼짐 · 인계 필요'도 빨강 '세션 사라짐'도 아니다", () => {
  for (const bucket of ["running", "stuck", "stale"]) {
    const input = { ...base, rows: [row("r/1", "잠든-작업자", bucket)], held: { "잠든-작업자": "미완료 카드" } };
    assert.deepEqual(shown(input, "잠든-작업자"), ["sleeping", "잠재움"], bucket);
    assert.equal(buildMap(input).totals.dead, 0);
    // 서버 stopped에 실리지 않은 잠든 역할도(잠재움은 stopped와 따로 본다) 빨강으로 새지 않는다.
    assert.deepEqual(shown({ ...input, stopped: [] }, "잠든-작업자"), ["sleeping", "잠재움"], bucket + " · stopped 없음");
  }
  const stale = buildMap({ ...base, rows: [row("r/1", "잠든-작업자", "stale")] });
  assert.deepEqual(stateCounts(stale.bases[0].units).find((c) => c.state === "sleeping"), { state: "sleeping", n: 1 },
    "오래된 미확정만 든 잠든 역할도 '오래된 미확정' 묶음이 아니라 잠재움으로 센다");
  // 옆 칸의 실행 도구 줄: 실행 기록이 없으면 세션이 왜 없는지를 지도와 같은 말로 적는다.
  const noRun = unitsOf({ ...base, lastRuns: {} }).get("잠든-작업자")!;
  assert.equal(runLabel(noRun), "잠재움");
  assert.equal(runLabel(unitsOf(base).get("잠든-작업자")!), "마지막 실행: claude · opus");
});

test("S3 잠든 역할을 kadan stop으로 끄면(sleeping에서 빠짐) 지금 규칙대로: 빈손이면 지도에서 빠지고 든 일이 있으면 회색", () => {
  const stopped = { ...base, sleeping: [] };
  assert.equal(shown(stopped, "잠든-작업자"), null, "세션·카드·경보가 없는 꺼진 하위 역할은 오르지 않는다");
  assert.equal(buildMap(stopped).totals.sleeping, 0);
  const withCard = { ...stopped, rows: [row("r/1", "잠든-작업자", "running")], held: { "잠든-작업자": "미완료 카드" } };
  assert.deepEqual(shown(withCard, "잠든-작업자"), ["stopped", "꺼짐 · 인계 필요"]);
  // 최상위(슈퍼감독)도 같다: 잠든 동안은 빈손이어도 오르고, 끄면 빈손은 빠지고 든 일이 있으면 회색.
  const top: MapInput = { hierarchy: { "혼자-슈퍼": "@user" }, rows: [], alerts: null, live: [], held: {},
    stopped: ["혼자-슈퍼"], sleeping: ["혼자-슈퍼"] };
  assert.deepEqual(shown(top, "혼자-슈퍼"), ["sleeping", "잠재움"]);
  assert.equal(shown({ ...top, sleeping: [] }, "혼자-슈퍼"), null);
  assert.deepEqual(shown({ ...top, sleeping: [], held: { "혼자-슈퍼": "미완료 업무" } }, "혼자-슈퍼"), ["stopped", "꺼짐 · 인계 필요"]);
});

test("S4 형제 6개 중 이름순 앞쪽 2개가 잠들면: 깨어 있는 4개가 이름순으로 먼저, 잠든 2개가 맨 끝 — 넘침에서도 깨어 있는 칸이 먼저", () => {
  const names = ["가-작업", "나-작업", "다-작업", "라-작업", "마-작업", "바-작업"];
  const input: MapInput = {
    hierarchy: { "판": "@user", "감독": "판", ...Object.fromEntries(names.map((n) => [n, "감독"])) },
    rows: [], alerts: null, held: {}, live: [on("판"), on("감독"), ...names.slice(2).map((n) => on(n))],
    stopped: ["가-작업", "나-작업"], sleeping: ["가-작업", "나-작업"],
  };
  const map = buildMap(input);
  assert.deepEqual(map.bases[0].units.filter((u) => u.kind === "worker").map((u) => u.role),
    ["다-작업", "라-작업", "마-작업", "바-작업", "가-작업", "나-작업"]);
  const layout = layoutTree(buildForest(map.bases, false),
    { width: 1280, fold: {}, expanded: new Set(), depot: 0, system: 0 });
  const line = layout.groups[0].rows.find((r) => r.key === "감독")!;
  assert.deepEqual(line.workers.map((c) => c.unit.role), ["다-작업", "라-작업", "마-작업", "바-작업"], "보이는 4칸은 깨어 있는 역할");
  assert.deepEqual(line.more?.units.map((u) => u.role), ["가-작업", "나-작업"], "'+2 더 보기' 뒤에 잠든 역할");
  // 잠든 역할이 없으면 순서는 지금 그대로 이름순이다.
  const awake = buildMap({ ...input, live: [on("판"), on("감독"), ...names.map((n) => on(n))] });
  assert.deepEqual(awake.bases[0].units.filter((u) => u.kind === "worker").map((u) => u.role), names);
  // 하위 역할 없는 슈퍼감독 줄도 같은 규칙: 잠든 슈퍼감독이 맨 끝.
  const lone = buildForest(buildMap({
    hierarchy: { "ㄱ-슈퍼": "@user", "ㄴ-슈퍼": "@user", "ㄷ-슈퍼": "@user" }, rows: [], alerts: null, held: {},
    live: [on("ㄴ-슈퍼"), on("ㄷ-슈퍼")], stopped: ["ㄱ-슈퍼"], sleeping: ["ㄱ-슈퍼"],
  }).bases, false).lone;
  assert.deepEqual(lone.map((u) => u.role), ["ㄴ-슈퍼", "ㄷ-슈퍼", "ㄱ-슈퍼"]);
});

test("S5 슈퍼감독이 잠들고 아래 감독은 살아 있음: 지도 칸은 잠재움, 현황 줄은 생존 칸 '잠재움' + 남보라, 줄 순서·흐림은 그대로", () => {
  const input: MapInput = {
    hierarchy: { "가-슈퍼": "@user", "잠든-슈퍼": "@user", "산-감독": "잠든-슈퍼", "하-슈퍼": "@user" },
    rows: [], alerts: null, held: {}, live: [on("가-슈퍼"), on("산-감독"), on("하-슈퍼")],
    stopped: ["잠든-슈퍼"], sleeping: ["잠든-슈퍼"],
  };
  assert.deepEqual(shown(input, "잠든-슈퍼"), ["sleeping", "잠재움"]);
  assert.deepEqual(shown(input, "산-감독"), ["idle", "대기"]);
  const line = { super: "잠든-슈퍼", repos: ["repoA"], running: 0, stuck: 0, openWorks: 1, decisions: 0, alerts: 0,
    lastSignal: null, alive: false, model: null, stopped: true, sleeping: true };
  assert.equal(supervisorLife(line), "잠재움");
  assert.equal(supervisorRowClass(line), "st-sup-row st-sup-sleeping", "남보라만 더한다 — 흐리게 하는 class는 없다");
  assert.equal(supervisorRowClass({ ...line, stuck: 1 }), "st-sup-row st-sup-attn st-sup-sleeping");
  // 기존 색은 그대로다.
  assert.equal(supervisorRowClass({ ...line, sleeping: false }), "st-sup-row st-sup-stopped");
  assert.equal(supervisorRowClass({ ...line, sleeping: false, stopped: false }), "st-sup-row st-sup-dead");
  assert.equal(supervisorRowClass({ ...line, alive: true }), "st-sup-row");
  assert.equal(supervisorRowClass({ ...line, alive: null }), "st-sup-row");
  // 줄 순서는 서버가 준 순서 그대로이고, 숫자가 전부 0인 잠든 슈퍼감독도 지도에 있으므로 줄에서 빠지지 않는다.
  const idle = { ...line, repos: [], openWorks: 0 };
  const items = [{ ...idle, super: "가-슈퍼", alive: true, stopped: false, sleeping: false }, idle,
    { ...idle, super: "하-슈퍼", alive: true, stopped: false, sleeping: false }];
  const onMap = new Set(unitsOf(input).keys());
  assert.deepEqual(shownSupervisors(items, onMap).map((s) => s.super), ["가-슈퍼", "잠든-슈퍼", "하-슈퍼"]);
  const lonely = { ...input, hierarchy: { "가-슈퍼": "@user", "잠든-슈퍼": "@user", "하-슈퍼": "@user" } };
  assert.ok(shownSupervisors(items, new Set(unitsOf(lonely).keys())).some((s) => s.super === "잠든-슈퍼"),
    "하위도 든 일도 없는 잠든 슈퍼감독의 줄도 남는다");
  const afterStop = new Set(unitsOf({ ...lonely, sleeping: [] }).keys());
  assert.ok(!shownSupervisors(items, afterStop).some((s) => s.super === "잠든-슈퍼"),
    "끄면(sleeping에서 빠지면) 지금 규칙대로 줄에서 빠진다");
});

test("S6 요약의 잠재움 수: 0개 / 3개, 범례에는 잠재움이 늘 있다(꺼짐 바로 뒤)", () => {
  assert.equal(buildMap({ ...base, stopped: [], sleeping: [] }).totals.sleeping, 0);
  const three: MapInput = {
    hierarchy: { "잠든-슈퍼": "@user", "잠든-감독": "잠든-슈퍼", "잠든-작업자": "잠든-감독" }, rows: [], alerts: null, held: {},
    live: [], stopped: ["잠든-슈퍼", "잠든-감독", "잠든-작업자"], sleeping: ["잠든-슈퍼", "잠든-감독", "잠든-작업자"],
  };
  assert.equal(buildMap(three).totals.sleeping, 3);
  assert.deepEqual([...unitsOf(three).values()].map((u) => [u.kind, u.state]),
    [["super", "sleeping"], ["director", "sleeping"], ["worker", "sleeping"]]);
  assert.deepEqual([...LEGEND_STATES], ["running", "stuck", "stale", "dead", "stopped", "sleeping", "idle", "off"]);
});

test("S7 응답에 sleeping이 없거나 null(옛 서버)이면 잠재움 표시 없이 지금 화면과 같다", () => {
  const { sleeping: _drop, ...old } = base;
  for (const input of [old, { ...base, sleeping: null }, { ...base, sleeping: undefined }]) {
    const map = buildMap(input);
    assert.equal(map.totals.sleeping, 0);
    assert.ok(map.bases.flatMap((b) => b.units).every((u) => u.state !== "sleeping"));
    assert.deepEqual(map, buildMap({ ...base, sleeping: [] }), "잠든 역할이 없는 응답과 같은 지도");
  }
  const card = { rows: [row("r/1", "잠든-작업자", "running")], held: { "잠든-작업자": "미완료 카드" } };
  assert.deepEqual(shown({ ...old, ...card }, "잠든-작업자"), ["stopped", "꺼짐 · 인계 필요"], "옛 서버에서는 지금처럼 꺼진 역할");
  // 세션 상태를 모르면(live null) sleeping이 실려 와도 누구도 잠들었다고 꾸미지 않는다.
  const unknown = buildMap({ ...base, live: null });
  assert.ok(unknown.bases.flatMap((b) => b.units).every((u) => u.state === "unknown"));
  assert.equal(unknown.totals.sleeping, 0);
  const noFlag = { super: "옛-슈퍼", repos: [], running: 0, stuck: 0, openWorks: 0, decisions: 0, alerts: 0,
    lastSignal: null, alive: false, model: null, stopped: true };
  assert.equal(supervisorLife(noFlag), "꺼짐 · 인계 필요");
  assert.equal(supervisorRowClass(noFlag), "st-sup-row st-sup-stopped");
});

test("S8 같은 이름이 sleeping과 살아 있는 세션에 둘 다 있으면(깨우는 중) 살아 있는 쪽을 따른다", () => {
  const racing = { ...base, live: [...base.live!, on("잠든-작업자")] };
  assert.deepEqual(shown(racing, "잠든-작업자"), ["idle", "대기"]);
  assert.equal(buildMap(racing).totals.sleeping, 0);
  assert.deepEqual(shown({ ...racing, rows: [row("r/1", "잠든-작업자", "running")] }, "잠든-작업자"), ["running", "작업중"]);
  const line = { super: "깨는-슈퍼", repos: [], running: 0, stuck: 0, openWorks: 0, decisions: 0, alerts: 0,
    lastSignal: null, alive: true, model: "opus", stopped: false, sleeping: true };
  assert.equal(supervisorLife(line), "살아 있음 · opus");
  assert.equal(supervisorRowClass(line), "st-sup-row");
});

test("S9 관계표에 줄이 없는 잠든 역할은 관계표에 없는 다른 역할처럼 '관계표 밖' 판에 오른다(점선 표시 + 잠재움)", () => {
  // 서버 stopped는 관계표 키·열린 실행 담당·경보 대상으로 좁혀져 있어 이 역할은 stopped에 없다.
  const input: MapInput = {
    ...base, stopped: ["잠든-작업자"], sleeping: ["잠든-작업자", "떠돌이-잠든"], live: [...base.live!, on("떠돌이")],
  };
  const map = buildMap(input);
  const outside = map.bases.find((b) => b.id === "관계표 밖")!;
  assert.deepEqual(outside.units.map((u) => [u.role, u.kind, u.parent, u.state]),
    [["떠돌이", "worker", null, "idle"], ["떠돌이-잠든", "worker", null, "sleeping"]], "살아 있는 떠돌이와 같은 판, 잠든 쪽이 끝");
  assert.equal(map.bases.at(-1)!.id, "관계표 밖", "'관계표 밖'은 지금처럼 맨 끝 판");
  const unit = outside.units[1];
  assert.equal(shapeOf(harnessName(unit)), "none", "실행 기록(lastRuns)이 없는 역할이라 점선 동그라미");
  assert.equal(runLabel(unit), "잠재움");
  assert.equal(map.totals.sleeping, 2);
  // 끊긴 사슬: 관계표에 자기 줄은 있는데 상위 줄이 없는 잠든 역할도 '관계표 밖'이고, 줄이 없는 상위는 유닛으로 만들지 않는다.
  const broken = buildMap({ ...base, hierarchy: { ...hierarchy, "고아-잠든": "없는-감독" }, sleeping: ["고아-잠든"] });
  assert.deepEqual(broken.bases.find((b) => b.id === "관계표 밖")!.units.map((u) => [u.role, u.state]),
    [["고아-잠든", "sleeping"]]);
  // 관계표를 모르면(hierarchy null) 다른 역할처럼 한 기지에 모인다.
  const none = buildMap({ ...base, hierarchy: null });
  assert.deepEqual(none.bases.map((b) => b.id), ["관계표 밖"]);
  assert.equal(none.bases[0].units.find((u) => u.role === "잠든-작업자")!.state, "sleeping");
});

test("S10 맡은 일 없는 잠든 작업자의 상위 감독이 꺼져 있으면: 상위는 회색 '꺼짐 · 인계 필요'로 함께 오르고 작업자만 남보라", () => {
  const input: MapInput = {
    hierarchy: { "판": "@user", "꺼진-감독": "판", "잠든-작업자": "꺼진-감독", "꺼진-옆감독": "판" }, rows: [], alerts: null,
    held: {}, live: [on("판")], stopped: ["꺼진-감독", "잠든-작업자", "꺼진-옆감독"], sleeping: ["잠든-작업자"],
  };
  assert.deepEqual(shown(input, "잠든-작업자"), ["sleeping", "잠재움"]);
  assert.deepEqual(shown(input, "꺼진-감독"), ["stopped", "꺼짐 · 인계 필요"]);
  assert.equal(shown(input, "꺼진-옆감독"), null, "잠든 하위가 없는 꺼진 감독은 지금처럼 오르지 않는다");
  assert.deepEqual(shown(input, "판"), ["idle", "대기"]);
  assert.equal(buildMap(input).totals.sleeping, 1);
});

test("S12 기존 상태 여덟 가지의 글자·순서는 그대로이고, 잠재움만 꺼짐 뒤에 하나 더해졌다", () => {
  const { sleeping, ...rest } = STATE_LABEL;
  assert.equal(sleeping, "잠재움");
  assert.deepEqual(rest, {
    dead: "세션 사라짐", stopped: "꺼짐 · 인계 필요", stuck: "막힘", running: "작업중", stale: "오래된 미확정",
    idle: "대기", unknown: "세션 모름", off: "쉬는 중",
  });
  assert.deepEqual(LEGEND_STATES.filter((s) => s !== "sleeping"),
    ["running", "stuck", "stale", "dead", "stopped", "idle", "off"],
    "범례의 기존 일곱 항목과 순서");
  // 접은 줄의 상태 개수 순서: 기존 순서 사이(꺼짐 뒤·대기 앞)에 잠재움.
  const input: MapInput = {
    hierarchy: { "판": "@user", "감독": "판", "ㄱ": "감독", "ㄴ": "감독", "ㄷ": "감독", "ㄹ": "감독", "ㅁ": "감독", "ㅂ": "감독" },
    alerts: null, held: { "ㄹ": "미완료 카드" }, live: [on("판"), on("감독"), on("ㄱ"), on("ㄴ")],
    stopped: ["ㄹ", "ㅁ"], sleeping: ["ㅁ"],
    rows: [row("r/1", "ㄱ", "running"), row("r/2", "ㄴ", "stuck"), row("r/3", "ㄷ", "running"), row("r/4", "ㄹ", "running"),
      row("r/5", "ㅂ", "stale")],
  };
  const units = buildMap(input).bases[0].units;
  assert.deepEqual(stateCounts(units).map((c) => c.state),
    ["running", "stuck", "stale", "dead", "stopped", "sleeping", "idle"]);
  assert.deepEqual(units.filter((u) => u.kind === "worker").map((u) => [u.role, u.state]),
    [["ㄱ", "running"], ["ㄴ", "stuck"], ["ㄷ", "dead"], ["ㄹ", "stopped"], ["ㅂ", "stale"], ["ㅁ", "sleeping"]]);
});

// ── PR-4 1라운드 수정(검수 9cb8d7f6-1) 기대값 표 F1~F7 ──
// 원칙: (1) 잠든 역할을 뺀 입력의 결과(깨어 있는 역할의 순서·보임·묶음)는 잠든 역할이 없을 때의 clip 결과와 같다.
// (2) 잠든 역할은 늘 깨어 있는 역할 뒤, 잠든 역할끼리는 이름순. (3) "더 보기"로 먼저 가는 것은 잠든 역할.
// (4) 펼친 줄은 깨어 있는 역할 → 잠든 역할 순으로 전부. clip 자체는 고치지 않았다(기준값으로 쓴다).
// 감독 한 명 아래의 작업자 줄. awake는 깨어 있는 이름, asleep은 잠든 이름, busy는 진행 카드를 든 이름.
const lineInput = (awake: string[], asleep: string[], busy: string[]): MapInput => ({
  hierarchy: { "판": "@user", "감독": "판", ...Object.fromEntries([...awake, ...asleep].map((n) => [n, "감독"])) },
  alerts: null, held: {}, live: [on("판"), on("감독"), ...awake.map((n) => on(n))],
  rows: busy.map((n, i) => row(`f/${i}`, n, "running")), stopped: asleep, sleeping: asleep,
});
const workersOf = (input: MapInput) => buildMap(input).bases[0].units.filter((u) => u.parent === "감독");
const names = (result: { shown: { role: string }[]; more: { role: string }[] }) =>
  ({ shown: result.shown.map((u) => u.role), more: result.more.map((u) => u.role) });
// 실제 줄(잠든 역할 포함)과 기준(잠든 역할을 뺀 입력을 main의 clip에 넣은 값)을 같이 낸다.
const OPEN = { fold: {}, expanded: new Set<string>(), depot: 0, system: 0 };
const lineCase = (awake: string[], asleep: string[], busy: string[], limit = 5, keep = 4, all = false) => {
  const awakeOnly = workersOf(lineInput(awake, [], busy));
  assert.deepEqual(awakeOnly.map((u) => u.role).sort(), [...awake].sort(), "잠든 역할을 뺀 입력에는 그 역할이 지도에 없다");
  return {
    got: names(clipUnits(workersOf(lineInput(awake, asleep, busy)), limit, keep, all)),
    ref: names(clip(awakeOnly, limit, keep, all, isRunning)),
  };
};

test("F1 잠 가·나 + 깨 다·라·마·바*: 깨어 있는 4칸은 이름순 그대로 보이고 잠든 2명이 더 보기로 간다", () => {
  const { got, ref } = lineCase(["다", "라", "마", "바"], ["가", "나"], ["바"]);
  assert.deepEqual(got, { shown: ["다", "라", "마", "바"], more: ["가", "나"] });
  assert.deepEqual(ref, { shown: ["다", "라", "마", "바"], more: [] }, "잠든 역할을 뺀 입력: 넘치지 않아 순서를 바꾸지 않는다");
  // 실제 배치(buildMap → buildForest → layoutTree)에서도 같다.
  const map = buildMap(lineInput(["다", "라", "마", "바"], ["가", "나"], ["바"]));
  const line = layoutTree(buildForest(map.bases, false), { ...OPEN, width: 980 }).groups[0].rows
    .find((r) => r.key === "감독")!;
  assert.deepEqual(line.workers.map((c) => c.unit.role), ["다", "라", "마", "바"]);
  assert.deepEqual(line.more?.units.map((u) => u.role), ["가", "나"]);
});

test("F2·F3 깨어 있는 6(아만 작업중): 잠든 역할이 없으면 main과 같고, 잠든 가를 더해도 깨어 있는 쪽은 그대로 + 가는 더 보기 맨 끝", () => {
  const awake = ["다", "라", "마", "바", "사", "아"];
  const f2 = lineCase(awake, [], ["아"]);
  assert.deepEqual(f2.got, f2.ref, "잠든 역할이 0개인 줄은 clip 결과 그대로");
  assert.deepEqual(f2.got, { shown: ["아", "다", "라", "마"], more: ["바", "사"] }, "카드 표의 F2 값과 같다");
  const f3 = lineCase(awake, ["가"], ["아"]);
  assert.deepEqual(f3.got, { shown: f3.ref.shown, more: [...f3.ref.more, "가"] });
  assert.deepEqual(f3.ref, f2.got, "잠든 역할을 뺀 입력 = F2");
});

test("F4 깨어 있는 5(사만 작업중) + 잠 가: main의 5칸을 그대로 두고 '+1'만 붙는다", () => {
  const { got, ref } = lineCase(["다", "라", "마", "바", "사"], ["가"], ["사"]);
  assert.deepEqual(got, { shown: ["다", "라", "마", "바", "사"], more: ["가"] });
  assert.deepEqual(ref, { shown: ["다", "라", "마", "바", "사"], more: [] });
  // 그림 폭 980에서는 한 줄에 다섯 칸이라 "+1 더 보기" 칸은 다음 줄 첫 자리로 내려간다(그림 밖으로 넘치지 않는다).
  const map = buildMap(lineInput(["다", "라", "마", "바", "사"], ["가"], ["사"]));
  const layout = layoutTree(buildForest(map.bases, false), { ...OPEN, width: 980 });
  const line = layout.groups[0].rows.find((r) => r.key === "감독")!;
  assert.equal(layout.cols, 5);
  assert.equal(line.more!.x, line.workers[0].x);
  assert.ok(line.more!.y > line.workers[4].y);
  assert.ok(line.workers.every((c) => c.x + c.w <= layout.width) && line.more!.x + line.more!.w <= layout.width);
});

test("F5·F6 넘치지 않는 줄은 깨어 있는 역할 → 잠든 역할 순으로 전부, 펼친 줄도 같다", () => {
  const f5 = lineCase(["다", "라"], ["가", "나"], ["라"]);
  assert.deepEqual(f5.got, { shown: ["다", "라", "가", "나"], more: [] });
  const f6 = lineCase(["다", "라", "마", "바"], ["가", "나"], ["바"], 5, 4, true);
  assert.deepEqual(f6.got, { shown: ["다", "라", "마", "바", "가", "나"], more: [] });
});

test("F7 하위 역할 없는 슈퍼감독 줄: 잠든 슈퍼감독 때문에 넘쳐도 깨어 있는 슈퍼감독의 순서·보임은 그대로", () => {
  // 그림 폭 620이면 한 줄 3칸 × 2줄 = limit 6, keep 5. 깨어 있는 5(ㅂ만 자기 카드로 작업중) + 잠든 2.
  const awake = ["ㄷ-슈퍼", "ㄹ-슈퍼", "ㅁ-슈퍼", "ㅂ-슈퍼", "ㅅ-슈퍼"], asleep = ["ㄱ-슈퍼", "ㄴ-슈퍼"];
  const input = (sleeping: string[]): MapInput => ({
    hierarchy: Object.fromEntries([...awake, ...sleeping].map((n) => [n, "@user"])), alerts: null, held: {},
    live: awake.map((n) => on(n)), rows: [row("f/1", "ㅂ-슈퍼", "running")], stopped: sleeping, sleeping,
  });
  const loneOf = (sleeping: string[], expanded: string[] = []) => {
    const lone = layoutTree(buildForest(buildMap(input(sleeping)).bases, false),
      { ...OPEN, width: 620, expanded: new Set(expanded) }).lone!;
    return { shown: lone.cells.map((c) => c.unit.role), more: lone.more?.units.map((u) => u.role) ?? [] };
  };
  assert.deepEqual(loneOf([]), { shown: awake, more: [] }, "잠든 슈퍼감독이 없을 때: 6칸 이하라 그대로");
  assert.deepEqual(loneOf(asleep), { shown: awake, more: asleep }, "깨어 있는 5칸은 그대로, 잠든 2명만 더 보기");
  assert.deepEqual(loneOf(asleep, ["\u0000lone"]), { shown: [...awake, ...asleep], more: [] }, "펼치면 전부");
  // 깨어 있는 6(limit을 채움) + 잠든 1: 6칸 뒤에 "+1 더 보기"가 붙어 셋째 줄이 생긴다.
  const six = [...awake, "ㅇ-슈퍼"];
  const map = buildMap({ ...input(["ㄱ-슈퍼"]), hierarchy: Object.fromEntries([...six, "ㄱ-슈퍼"].map((n) => [n, "@user"])),
    live: six.map((n) => on(n)) });
  const lone = layoutTree(buildForest(map.bases, false), { ...OPEN, width: 620 }).lone!;
  assert.deepEqual([lone.cells.map((c) => c.unit.role), lone.more!.units.map((u) => u.role)], [six, ["ㄱ-슈퍼"]]);
  assert.equal(new Set([...lone.cells, lone.more!].map((c) => c.y)).size, 3);
});

test("F 원칙 표: 깨어 있는 0~7 × 잠든 0~3 × 작업중 자리 × 펼침 × 줄 종류 — 깨어 있는 쪽은 clip 그대로, 잠든 쪽은 늘 뒤", () => {
  const A = ["다", "라", "마", "바", "사", "아", "자"], Z = ["가", "나", "더"];
  let cases = 0;
  for (const [limit, keep] of [[5, 4], [8, 6], [6, 5]]) for (let n = 0; n <= 7; n++) for (let z = 0; z <= 3; z++)
    for (const busy of [[], A.slice(0, 1), A.slice(n - 1, n), A.slice(0, n)]) for (const all of [false, true]) {
      if (n + z === 0) continue;
      const awake = A.slice(0, n), asleep = Z.slice(0, z), label = JSON.stringify({ limit, keep, n, z, busy, all });
      const working = busy.filter((b) => awake.includes(b));
      const units = workersOf(lineInput(awake, asleep, working)), got = clipUnits(units, limit, keep, all);
      const ref = names(clip(workersOf(lineInput(awake, [], working)), limit, keep, all, isRunning));
      const awakeOf = (list: typeof units) => list.filter((u) => !isSleeping(u)).map((u) => u.role);
      // (1) 깨어 있는 역할의 순서·보임·묶음은 잠든 역할을 뺀 입력의 clip 결과와 같다.
      assert.deepEqual({ shown: awakeOf(got.shown), more: awakeOf(got.more) }, ref, label);
      // (2) 보이는 칸에서도 더 보기에서도 잠든 역할은 깨어 있는 역할 뒤, 잠든 역할끼리는 이름순.
      for (const list of [got.shown, got.more]) {
        const firstAsleep = list.findIndex(isSleeping);
        assert.ok(firstAsleep < 0 || list.slice(firstAsleep).every(isSleeping), label);
      }
      assert.deepEqual([...got.shown, ...got.more].filter(isSleeping).map((u) => u.role), asleep, label);
      // (3) 잠든 칸이 하나라도 보이면 깨어 있는 역할은 더 보기에 없다.
      if (got.shown.some(isSleeping)) assert.equal(got.more.some((u) => !isSleeping(u)), false, label);
      // (4) 펼치면 전부 보인다. 어느 경우에도 빠지거나 겹치는 역할이 없다.
      if (all) assert.equal(got.more.length, 0, label);
      assert.equal(new Set([...got.shown, ...got.more].map((u) => u.role)).size, units.length, label);
      assert.equal(got.shown.length + got.more.length, units.length, label);
      if (z === 0) assert.deepEqual(names(got), ref, label);
      cases++;
    }
  assert.ok(cases > 500, String(cases));
  // 표에 없는 조합에서 정한 규칙: 깨어 있는 칸이 keep보다 적으면 남는 자리만큼만 잠든 칸을 보인다.
  assert.deepEqual(lineCase(["다", "라"], ["가", "나", "더", "러"], []).got,
    { shown: ["다", "라", "가", "나"], more: ["더", "러"] });
  assert.deepEqual(lineCase([], ["가", "나", "더", "러", "머", "버"], []).got,
    { shown: ["가", "나", "더", "러"], more: ["머", "버"] });
});
