import "./helpers/isolated-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { buildKanban, kanbanLine, isMergeRequest, prNumbers, DONE_LIMIT, UNLINKED } from "../src/dashboard-kanban.mjs";
import { executionBucket, RECENT_MS } from "../src/dashboard-execution.mjs";
import { dashboardFixture } from "./helpers/dashboard-fixture.mjs";
import { appendLedger } from "../src/ledger.mjs";

// 감독별 칸반: 한 카드는 정확히 한 줄. 고정된 작은 입력만 쓴다.
const now = Date.parse("2026-10-21T12:00:00Z");
const ago = (ms) => new Date(now - ms).toISOString();
const row = (key, patch = {}) => ({ key, title: key, owner: "작업자", repo: "r", state: "running", bucket: "running", signalAt: ago(60_000), at: ago(60_000), ...patch });
const hierarchy = { 작업자: "감독A", 검수자: "감독A", 감독A: "슈퍼", 슈퍼: "@user", 고아: "없음" };
const works = [{ key: "r/work-1", title: "업무1", owner: "감독B", executions: [{ key: "r/c-w" }] }];
const lineOf = (result, key) => {
  const hits = result.boards.flatMap((b) => b.lines.flatMap((l) => l.cards.filter((c) => c.key === key).map(() => `${b.label}/${l.key}`)));
  assert.ok(hits.length <= 1, `${key}는 한 줄에만: ${hits}`);
  return hits[0];
};

test("줄 우선순위: 결정이 걸린 검수 카드는 kyle 확인 필요로 간다", () => {
  const rows = [row("r/rev", { rallyStep: "review" }), row("r/rev2", { rallyStep: "review" }), row("r/prof", { profile: "reviewer" })];
  const result = buildKanban({ rows, hierarchy, now, decisions: [{ id: "d", status: "open", card: "r/rev" }] });
  assert.equal(lineOf(result, "r/rev"), "감독A/decision");
  assert.equal(lineOf(result, "r/rev2"), "감독A/review");
  assert.equal(lineOf(result, "r/prof"), "감독A/review");
  assert.deepEqual(result.boards[0].lines[0].cards[0].marks.map((m) => m.kind), ["decision"]);
});

test("업무에 걸린 결정도 그 업무의 카드를 kyle 확인 필요로 보낸다. 닫힌 결정은 무시한다", () => {
  const rows = [row("r/c-w")];
  const open = buildKanban({ rows, works, hierarchy, now, decisions: [{ id: "d", status: "open", work: "work:r/work-1" }] });
  assert.equal(lineOf(open, "r/c-w"), "감독B/decision");
  const closed = buildKanban({ rows, works, hierarchy, now, decisions: [{ id: "d", status: "answered", work: "r/work-1" }] });
  assert.equal(lineOf(closed, "r/c-w"), "감독B/working");
  const unknown = buildKanban({ rows, works, hierarchy, now, decisions: null });
  assert.equal(lineOf(unknown, "r/c-w"), "감독B/working", "결정을 읽지 못하면 결정으로 추측하지 않는다");
});

test("막힘 판정은 전체 현황의 executionBucket을 그대로 따른다", () => {
  const card = { status: "running", displayState: "running", role: "작업자", runs: [{ role: "작업자", sentAt: ago(3_600_000), sessionState: "alive" }] };
  const bucket = executionBucket(card, now);
  assert.equal(bucket, "stuck", "시작 보고 없이 세션만 살아 있으면 지금 막힌 것");
  const result = buildKanban({ rows: [row("r/s", { bucket }), row("r/old", { bucket: "stale" })], hierarchy, now });
  assert.equal(lineOf(result, "r/s"), "감독A/decision");
  assert.equal(result.boards[0].lines[0].cards[0].marks[0].label, "막힘");
  assert.equal(lineOf(result, "r/old"), "감독A/working", "오래된 미확정은 막힘이 아니라 작업중 표시");
});

test("hold는 작업중에 일시정지로, archived는 발령 전에 보류로 간다", () => {
  const rows = [row("r/h", { state: "hold", bucket: "hold", rallyStep: "review" }), row("r/a", { state: "archived", bucket: "planned" }),
    row("r/d", { state: "draft", bucket: "planned" }), row("r/y", { state: "ready", bucket: "planned" }), row("r/w", { state: "waiting" }), row("r/n", { state: "assigned", bucket: "planned" })];
  const result = buildKanban({ rows, hierarchy, now });
  assert.equal(lineOf(result, "r/h"), "감독A/working");
  assert.equal(lineOf(result, "r/a"), "감독A/before");
  assert.equal(lineOf(result, "r/d"), "감독A/before");
  assert.equal(lineOf(result, "r/y"), "감독A/before");
  assert.equal(lineOf(result, "r/w"), "감독A/working");
  const cards = Object.fromEntries(result.boards[0].lines.flatMap((l) => l.cards).map((c) => [c.key, c.marks.map((m) => m.label)]));
  assert.deepEqual(cards["r/h"], ["일시정지"]);
  assert.deepEqual(cards["r/a"], ["보류"]);
});

test("24시간 경계: 안쪽 끝난 카드는 완료, 바깥은 제외한다. 대체·취소도 완료", () => {
  const rows = [row("r/in", { state: "done", signalAt: ago(RECENT_MS) }), row("r/out", { state: "done", signalAt: ago(RECENT_MS + 1) }),
    row("r/sup", { state: "superseded", signalAt: null, at: ago(1000) }), row("r/can", { state: "cancelled" }), row("r/fut", { state: "done", signalAt: ago(-5000) })];
  const result = buildKanban({ rows, hierarchy, now, decisions: [{ id: "d", status: "open", card: "r/in" }] });
  assert.equal(lineOf(result, "r/in"), "감독A/decision", "열린 결정이 걸린 끝난 카드는 24시간 안이어도 kyle 확인 필요");
  assert.equal(lineOf(result, "r/out"), undefined);
  assert.equal(lineOf(result, "r/sup"), "감독A/done");
  assert.equal(lineOf(result, "r/can"), "감독A/done");
  assert.equal(lineOf(result, "r/fut"), undefined, "미래 시각은 믿지 않는다");
});

test("판: 업무 owner > 관계표 부모 > 미연결. 감독 판정은 기존 super-role", () => {
  const rows = [row("r/c-w"), row("r/own"), row("r/orphan", { owner: "고아" }), row("r/none", { owner: "" }), row("r/top", { owner: "슈퍼" })];
  const result = buildKanban({ rows, works, hierarchy, now });
  assert.equal(lineOf(result, "r/c-w"), "감독B/working", "업무 owner가 관계표 부모보다 먼저");
  assert.equal(lineOf(result, "r/own"), "감독A/working");
  assert.equal(lineOf(result, "r/orphan"), "없음/working", "관계표 부모는 부모 이름 그대로");
  assert.equal(lineOf(result, "r/none"), `${UNLINKED}/working`);
  assert.equal(lineOf(result, "r/top"), `${UNLINKED}/working`, "부모가 @user면 감독이 없으므로 미연결");
  assert.equal(result.boards.at(-1).label, UNLINKED, "미연결은 맨 아래");
  const a = result.boards.find((b) => b.label === "감독A");
  assert.equal(a.super, "슈퍼");
  assert.equal(a.isSuper, false);
  assert.equal(buildKanban({ rows: [row("r/x")], hierarchy: null, now }).boards[0].label, UNLINKED, "관계표를 모르면 조용히 빼지 않고 미연결");
});

test("완료 줄은 최신 순 상한과 나머지 개수를 낸다", () => {
  const rows = Array.from({ length: DONE_LIMIT + 3 }, (_, i) => row(`r/${i}`, { state: "done", signalAt: ago(1000 * (i + 1)) }));
  const done = buildKanban({ rows, hierarchy, now }).boards[0].lines.find((l) => l.key === "done");
  assert.equal(done.count, DONE_LIMIT + 3);
  assert.equal(done.hidden, 3);
  assert.equal(done.cards.length, DONE_LIMIT);
  assert.equal(done.cards[0].key, "r/0", "가장 최근이 앞");
});

test("F1: 끝난 카드에 걸린 열린 카드 결정은 kyle 확인 필요(24시간 밖이어도)", () => {
  const rows = [row("r/done", { state: "done", signalAt: ago(RECENT_MS + 1) })];
  const result = buildKanban({ rows, hierarchy, now, decisions: [{ id: "d", status: "open", card: "r/done" }] });
  assert.equal(lineOf(result, "r/done"), "감독A/decision");
  assert.deepEqual(result.boards[0].lines[0].cards[0].marks.map((m) => m.label), ["결정 대기(카드)"]);
  const closed = buildKanban({ rows, hierarchy, now, decisions: [{ id: "d", status: "answered", card: "r/done" }] });
  assert.equal(closed.boards.length, 0, "닫힌 결정이면 24시간 밖 완료는 지금처럼 제외");
});

test("F1: 24시간+1ms 지난 완료 카드뿐인 업무에 열린 업무 결정이 있으면 판이 생기고 최근 1장만 kyle 확인", () => {
  const w = [{ key: "r/work-2", title: "업무2", owner: "감독C", executions: [{ key: "r/old1" }, { key: "r/old2" }] }];
  const rows = [row("r/old1", { state: "done", signalAt: ago(RECENT_MS + 5000) }), row("r/old2", { state: "done", signalAt: ago(RECENT_MS + 1) })];
  const result = buildKanban({ rows, works: w, hierarchy, now, decisions: [{ id: "d", status: "open", work: "r/work-2" }] });
  assert.equal(lineOf(result, "r/old2"), "감독C/decision", "가장 최근 실행");
  assert.equal(lineOf(result, "r/old1"), undefined, "나머지 옛 카드는 올리지 않는다");
  assert.deepEqual(result.boards[0].lines[0].cards[0].marks.map((m) => m.label), ["결정 대기(업무)"]);
  const closed = buildKanban({ rows, works: w, hierarchy, now, decisions: [{ id: "d", status: "closed", work: "r/work-2" }] });
  assert.equal(closed.boards.length, 0);
});

test("F1: 끝나지 않은 카드가 있는 업무의 업무 결정은 그 카드로 간다(끝난 카드를 따로 올리지 않는다)", () => {
  const w = [{ key: "r/work-3", title: "업무3", owner: "감독C", executions: [{ key: "r/live" }, { key: "r/fin" }] }];
  const rows = [row("r/live"), row("r/fin", { state: "done", signalAt: ago(1000) })];
  const result = buildKanban({ rows, works: w, hierarchy, now, decisions: [{ id: "d", status: "open", work: "work:r/work-3" }] });
  assert.equal(lineOf(result, "r/live"), "감독C/decision");
  assert.equal(lineOf(result, "r/fin"), "감독C/done");
});

test("F1: 완료 11장 중 가장 오래된 카드에 열린 결정이 있어도 완료 상한과 무관하게 kyle 확인", () => {
  const rows = Array.from({ length: DONE_LIMIT + 1 }, (_, i) => row(`r/${i}`, { state: "done", signalAt: ago(1000 * (i + 1)) }));
  const oldest = `r/${DONE_LIMIT}`;
  const result = buildKanban({ rows, hierarchy, now, decisions: [{ id: "d", status: "open", card: oldest }] });
  assert.equal(lineOf(result, oldest), "감독A/decision");
  const done = result.boards[0].lines.find((l) => l.key === "done");
  assert.equal(done.count, DONE_LIMIT, "결정으로 올라간 카드는 완료 줄에서 빠진다");
  assert.equal(done.hidden, 0);
});

test("F1: 막힘은 끝나지 않은 카드에만 적용한다", () => {
  const result = buildKanban({ rows: [row("r/d", { state: "done", bucket: "stuck" })], hierarchy, now });
  assert.equal(lineOf(result, "r/d"), "감독A/done");
});

// 열린 결정 id → 칸반 어디에 보이는가. 불변식: 열린 결정은 최소 한 장에 보인다.
const shownDecisions = (result) => new Set(result.boards.flatMap((b) => b.lines.flatMap((l) => l.cards.flatMap((c) => c.decisionIds ?? []))));
const openIds = (decisions) => new Set(decisions.filter((d) => d.status === "open").map((d) => d.id));

test("F2: 실행 0장 업무 + 조율 카드 출처의 열린 결정은 업무 자체 카드로 kyle 확인 필요에 보인다", () => {
  const w = [{ key: "r/empty", title: "빈 업무", owner: "감독C", status: "open", executions: [] }];
  const coord = row("r/origin", { workType: "coordination" });
  const decisions = [{ id: "d1", status: "open", card: "r/origin", work: "r/empty", at: ago(5000) }];
  const result = buildKanban({ rows: [], lookup: [coord], works: w, hierarchy, now, decisions });
  assert.equal(lineOf(result, "work:r/empty"), "감독C/decision");
  const card = result.boards[0].lines[0].cards[0];
  assert.equal(card.title, "빈 업무");
  assert.equal(card.role, "감독C");
  assert.equal(card.since, ago(5000), "경과 시간은 결정 요청 시각");
  assert.deepEqual(card.marks.map((m) => m.label), ["결정 대기(업무)"]);
  assert.deepEqual(shownDecisions(result), openIds(decisions));
});

test("F2: 업무 없는 조율 카드 출처 결정은 출처 카드를 관계표 부모 판에, 출처도 없으면 미연결에 둔다", () => {
  const coord = row("r/coord", { workType: "coordination", owner: "작업자" });
  const decisions = [{ id: "d1", status: "open", card: "r/coord", at: ago(1) }, { id: "d2", status: "open", card: "r/gone", at: ago(2) }];
  const result = buildKanban({ rows: [], lookup: [coord], hierarchy, now, decisions });
  assert.equal(lineOf(result, "r/coord"), "감독A/decision");
  assert.equal(lineOf(result, "r/gone"), `${UNLINKED}/decision`);
  assert.deepEqual(shownDecisions(result), openIds(decisions));
});

test("F2: 같은 업무의 결정 둘은 업무 카드 한 장, 같은 결정으로 카드가 두 번 나오지 않는다", () => {
  const w = [{ key: "r/empty", title: "빈 업무", owner: "감독C", executions: [] }];
  const decisions = [{ id: "d1", status: "open", work: "r/empty", card: "r/c1", at: ago(9000) }, { id: "d2", status: "open", work: "work:r/empty", card: "r/c2", at: ago(1000) }];
  const result = buildKanban({ rows: [], works: w, hierarchy, now, decisions });
  const cards = result.boards.flatMap((b) => b.lines.flatMap((l) => l.cards));
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].decisionIds, ["d1", "d2"]);
  assert.equal(cards[0].since, ago(1000), "가장 최근 요청 시각");
});

test("F2 불변식: 고정 입력 여러 개에서 열린 결정 수 = 칸반에 걸린 서로 다른 열린 결정 수", () => {
  const w = [
    { key: "r/empty", title: "빈 업무", owner: "감독C", executions: [] },
    { key: "r/finished", title: "끝난 업무", owner: "감독C", executions: [{ key: "r/f1" }, { key: "r/f2" }] },
    { key: "r/live", title: "진행 업무", owner: "감독B", executions: [{ key: "r/l1" }] },
  ];
  const rows = [row("r/f1", { state: "done", signalAt: ago(RECENT_MS + 9) }), row("r/f2", { state: "done", signalAt: ago(RECENT_MS + 1) }),
    row("r/l1"), row("r/free"), row("r/old", { state: "done", signalAt: ago(RECENT_MS * 3) }), row("r/orphan", { owner: "고아" })];
  const lookup = [...rows, row("r/coord", { workType: "coordination" })];
  const inputs = [
    [],
    [{ id: "a", status: "open", card: "r/coord", work: "r/empty", at: ago(1) }],
    [{ id: "a", status: "open", card: "r/coord", at: ago(1) }, { id: "b", status: "open", card: "r/nowhere", at: ago(2) }],
    [{ id: "a", status: "open", work: "r/finished", card: "r/coord", at: ago(1) }, { id: "b", status: "open", card: "r/old", at: ago(2) }],
    [{ id: "a", status: "open", work: "r/live", card: "r/free", at: ago(1) }, { id: "b", status: "answered", card: "r/free" }, { id: "c", status: "cancelled", work: "r/empty" }],
    [{ id: "a", status: "open", card: "r/orphan" }, { id: "b", status: "open", work: "r/missing-work", card: "r/coord" }, { id: "c", status: "open", work: "r/empty", card: "r/free" }],
    // F3: 실행 카드 결정 + 별도 조율 출처의 업무 결정, 같은 카드 출처의 카드+업무 결정
    [{ id: "a", status: "open", card: "r/l1", at: ago(2) }, { id: "b", status: "open", card: "r/coord", work: "r/live", at: ago(1) }],
    [{ id: "a", status: "open", card: "r/l1", work: "r/live" }, { id: "b", status: "open", card: "r/f1", work: "r/finished" }, { id: "c", status: "open", card: "r/coord", work: "r/finished" }],
    [{ id: "a", status: "open", card: "r/coord", work: "r/empty" }, { id: "b", status: "open", card: "r/coord", work: "r/live" }, { id: "c", status: "open", card: "r/coord", work: "r/finished" }],
  ];
  for (const decisions of inputs) for (const h of [hierarchy, null]) {
    const result = buildKanban({ rows, lookup, works: w, hierarchy: h, now, decisions });
    assert.deepEqual([...shownDecisions(result)].sort(), [...openIds(decisions)].sort(), JSON.stringify(decisions));
    const keys = result.boards.flatMap((b) => b.lines.flatMap((l) => l.cards.map((c) => c.key)));
    assert.equal(new Set(keys).size, keys.length, "한 카드는 한 번만");
  }
});

test("F3: 카드 결정과 업무 결정이 한 카드에 겹치면 두 결정 ID와 두 표시를 모두 싣는다", () => {
  const w = [{ key: "r/w", title: "업무", owner: "감독C", executions: [{ key: "r/live" }] }];
  const coord = row("r/coord", { workType: "coordination" });
  const decisions = [{ id: "D1", status: "open", card: "r/live", at: ago(2) }, { id: "D2", status: "open", card: "r/coord", work: "r/w", at: ago(1) }];
  const result = buildKanban({ rows: [row("r/live")], lookup: [row("r/live"), coord], works: w, hierarchy, now, decisions });
  const card = result.boards[0].lines[0].cards[0];
  assert.deepEqual(card.decisionIds, ["D1", "D2"]);
  assert.deepEqual(card.marks.map((m) => m.label), ["결정 대기(카드)", "결정 대기(업무)"]);
  assert.deepEqual(shownDecisions(result), openIds(decisions));
  const both = buildKanban({ rows: [row("r/live")], works: w, hierarchy, now, decisions: [{ id: "A", status: "open", card: "r/live", work: "r/w" }, { id: "B", status: "open", work: "r/w", card: "r/coord" }] });
  assert.deepEqual(both.boards[0].lines[0].cards[0].decisionIds, ["A", "B"], "같은 카드 출처의 카드+업무 결정도 한 장에 두 ID, 중복 없음");
});

test("F3: 같은 조율 출처에서 서로 다른 두 업무 결정은 각 업무 판에 한 장씩, 두 ID 보존", () => {
  const w = [{ key: "r/w1", title: "업무1", owner: "감독B", executions: [] }, { key: "r/w2", title: "업무2", owner: "감독C", executions: [] }];
  const decisions = [{ id: "x1", status: "open", card: "r/coord", work: "r/w1" }, { id: "x2", status: "open", card: "r/coord", work: "r/w2" }];
  const result = buildKanban({ rows: [], lookup: [row("r/coord", { workType: "coordination" })], works: w, hierarchy, now, decisions });
  assert.equal(lineOf(result, "work:r/w1"), "감독B/decision");
  assert.equal(lineOf(result, "work:r/w2"), "감독C/decision");
  assert.deepEqual(shownDecisions(result), openIds(decisions));
});

test("kanbanLine: 모르는 상태(실패·세션 확인 필요)는 끝난 것처럼 숨기지 않고 작업중에 둔다", () => {
  for (const state of ["failed", "orphaned", "unconfirmed", "needs-check"]) assert.equal(kanbanLine({ state, bucket: "stale" }, { now }), "working");
});

// 머지 요청 줄(2단계). 판정: 열린 결정 + kyle 앞 + 질문/이유에 GitHub PR 주소.
const PR = "https://github.com/o/r/pull/228";
const mergeD = (id, patch = {}) => ({ id, status: "open", to: "@user", question: `PR ${PR}을 머지할까요?`, ...patch });
const cellsOf = (result, id) => result.boards.flatMap((b) => b.lines.flatMap((l) => l.cards.filter((c) => (c.decisionIds ?? []).includes(id)).map(() => l.key)));

test("머지 요청 판정: 질문·이유의 PR 주소 + kyle 앞 + 열린 결정일 때만 참이다", () => {
  assert.equal(isMergeRequest(mergeD("a")), true);
  assert.equal(isMergeRequest(mergeD("b", { question: "머지할까요?", reason: `근거 ${PR}` })), true, "이유에만 있어도 참");
  assert.equal(isMergeRequest(mergeD("c", { question: "머지할까요?" })), false, "주소 없음");
  assert.equal(isMergeRequest(mergeD("d", { to: "슈퍼" })), false, "kyle 앞이 아님");
  assert.equal(isMergeRequest(mergeD("e", { status: "answered" })), false, "열린 결정이 아님");
  assert.equal(isMergeRequest(mergeD("f", { question: "https://github.com/o/r/issues/3" })), false, "PR 주소가 아님");
  assert.deepEqual(prNumbers(mergeD("g", { reason: "https://github.com/o/r/pull/7 와 github.com/o/r/pull/228 와 pull/9" })), ["228", "7"]);
});

test("머지 요청만 걸린 카드는 merge, 다른 결정이 섞이면 decision, 끝난 카드도 merge다", () => {
  const rows = [row("r/m"), row("r/mix"), row("r/end", { state: "done", bucket: "done", signalAt: ago(RECENT_MS * 3), at: ago(RECENT_MS * 3) })];
  const decisions = [mergeD("d1", { card: "r/m" }), mergeD("d2", { card: "r/mix" }), { id: "d3", status: "open", to: "@user", card: "r/mix" }, mergeD("d4", { card: "r/end" })];
  const result = buildKanban({ rows, hierarchy, now, decisions });
  assert.equal(lineOf(result, "r/m"), "감독A/merge");
  assert.equal(lineOf(result, "r/mix"), "감독A/decision");
  assert.equal(lineOf(result, "r/end"), "감독A/merge", "완료가 아니라 머지 요청");
  assert.deepEqual(shownDecisions(result), openIds(decisions));
  for (const d of decisions) assert.equal(cellsOf(result, d.id).length, 1, `${d.id}는 한 줄에만`);
});

test("실행 0장 업무의 머지 요청 결정은 대신 보이는 카드가 merge 줄에 나온다. PR 번호 표시를 붙인다", () => {
  const w = [{ key: "r/empty", title: "빈 업무", owner: "감독C", status: "open", executions: [] }];
  const decisions = [mergeD("d1", { work: "r/empty", at: ago(5000) }), mergeD("d2", { work: "r/empty", question: "https://github.com/o/r/pull/9" })];
  const result = buildKanban({ rows: [], works: w, hierarchy, now, decisions });
  assert.equal(lineOf(result, "work:r/empty"), "감독C/merge");
  const card = result.boards[0].lines.find((l) => l.key === "merge").cards[0];
  assert.deepEqual(card.marks.map((m) => m.label), ["결정 대기(업무)", "PR #228", "PR #9"]);
  const mixed = buildKanban({ rows: [], works: w, hierarchy, now, decisions: [...decisions, { id: "d3", status: "open", to: "@user", work: "r/empty" }] });
  assert.equal(lineOf(mixed, "work:r/empty"), "감독C/decision", "다른 결정이 섞이면 kyle 확인 필요");
  assert.deepEqual(shownDecisions(mixed), new Set(["d1", "d2", "d3"]));
});

test("카드 머지 요청 표시: 카드와 업무 결정이 모두 머지 요청이면 두 표시와 PR 번호", () => {
  const decisions = [mergeD("d1", { card: "r/c-w" }), mergeD("d2", { work: "r/work-1", question: "https://github.com/o/r/pull/5" })];
  const result = buildKanban({ rows: [row("r/c-w")], works, hierarchy, now, decisions });
  assert.equal(lineOf(result, "r/c-w"), "감독B/merge");
  const card = result.boards[0].lines.find((l) => l.key === "merge").cards[0];
  assert.deepEqual(card.marks.map((m) => m.label), ["결정 대기(카드)", "결정 대기(업무)", "PR #228", "PR #5"]);
});

test("열린 결정 카드는 완료 줄에 들어가지 않는다(전체 보기에서 완료를 접어도 결정이 숨지 않는다)", () => {
  const old = { state: "done", bucket: "done", signalAt: ago(RECENT_MS * 3), at: ago(RECENT_MS * 3) };
  const decisions = [{ id: "d1", status: "open", to: "@user", card: "r/x" }];
  const result = buildKanban({ rows: [row("r/x", old), row("r/y", { state: "done", bucket: "done" })], hierarchy, now, decisions });
  const done = result.boards[0].lines.find((l) => l.key === "done");
  assert.deepEqual(done.cards.map((c) => c.key), ["r/y"]);
  assert.equal(lineOf(result, "r/x"), "감독A/decision");
});

// 수정 2라운드: 줄은 결정 묶음(연결 요소) 단위, PR 표시는 머지 요청에서만, 주소 경계.
const kinds = (result, id) => new Set(cellsOf(result, id).map((l) => (l === "merge" ? "merge" : "decision")));

test("F1 검수 반례(dualTarget): 머지 결정과 일반 결정이 한 업무를 공유하면 결정 ID마다 한 줄 종류만 나온다", () => {
  const rs = [row("r/source", { state: "done", bucket: "done", signalAt: "2020-01-01T00:00:00Z", at: "2020-01-01T00:00:00Z" }), row("r/a"), row("r/b")];
  const w = [{ key: "r/work", owner: "감독B", executions: [{ key: "r/a" }, { key: "r/b" }] }];
  const decisions = [mergeD("merge", { card: "r/source", work: "r/work" }), { id: "normal", status: "open", to: "@user", card: "r/a", question: "범위를 늘릴까요?" }];
  const result = buildKanban({ rows: rs, works: w, hierarchy, now, decisions });
  assert.deepEqual([...kinds(result, "merge")], ["decision"]);
  assert.deepEqual([...kinds(result, "normal")], ["decision"]);
  for (const key of ["r/source", "r/a", "r/b"]) assert.equal(lineOf(result, key).split("/")[1], "decision", key);
});

test("F1 사슬: 카드 a{merge1, normal}, b{merge1, merge2}, c{merge2}는 모두 decision이고 merge2도 decision에만 나온다", () => {
  const rs = [row("r/a"), row("r/b"), row("r/c")];
  const w = [{ key: "r/w1", owner: "감독B", executions: [{ key: "r/b" }] }, { key: "r/w2", owner: "감독B", executions: [{ key: "r/c" }] }];
  const decisions = [
    mergeD("merge1", { card: "r/a", work: "r/w1" }), { id: "normal", status: "open", to: "@user", card: "r/a" },
    mergeD("merge2", { card: "r/b", work: "r/w2" }),
  ];
  const result = buildKanban({ rows: rs, works: w, hierarchy, now, decisions });
  for (const key of ["r/a", "r/b", "r/c"]) assert.equal(lineOf(result, key).split("/")[1], "decision", key);
  for (const id of ["merge1", "merge2", "normal"]) assert.deepEqual([...kinds(result, id)], ["decision"], id);
});

test("F1 불변식: 모든 열린 결정 ID가 정확히 한 줄 종류에만 나온다(대신 보이는 카드 포함)", () => {
  const w = [{ key: "r/empty", title: "빈 업무", owner: "감독C", executions: [] }, { key: "r/work-1", title: "업무1", owner: "감독B", executions: [{ key: "r/c-w" }] }];
  const decisions = [
    mergeD("m1", { work: "r/empty" }), mergeD("m2", { card: "r/lone" }), { id: "n1", status: "open", to: "@user", card: "r/lone" },
    mergeD("m3", { card: "r/c-w" }), mergeD("m4", { work: "r/work-1" }), mergeD("m5", { card: "r/none" }),
  ];
  const result = buildKanban({ rows: [row("r/c-w")], lookup: [row("r/c-w"), row("r/lone", { workType: "coordination" })], works: w, hierarchy, now, decisions });
  for (const d of decisions) assert.equal(kinds(result, d.id).size, 1, `${d.id}는 한 줄 종류에만`);
  assert.deepEqual(shownDecisions(result), openIds(decisions));
  assert.deepEqual([...kinds(result, "m2")], ["decision"], "같은 출처 카드의 일반 결정이 섞이면 묶음 전체가 kyle 확인 필요");
  assert.deepEqual([...kinds(result, "m5")], ["merge"]);
});

test("F2: kyle 앞이 아닌 결정의 PR 주소로는 PR 표시를 만들지 않는다(카드·대신 보이는 카드 모두)", () => {
  const other = { id: "o1", status: "open", to: "다른역할", card: "r/a", question: PR };
  const result = buildKanban({ rows: [row("r/a")], hierarchy, now, decisions: [other] });
  assert.equal(lineOf(result, "r/a"), "감독A/decision");
  assert.deepEqual(result.boards[0].lines[0].cards[0].marks.map((m) => m.label), ["결정 대기(카드)"]);
  const stand = buildKanban({ rows: [], lookup: [row("r/a")], hierarchy, now, decisions: [other] });
  assert.deepEqual(stand.boards[0].lines[0].cards[0].marks.map((m) => m.label), ["결정 대기(카드)"]);
});

test("F3: PR 주소 경계 — 정확한 github.com 호스트, 번호 뒤 숫자·영문자 없음", () => {
  const nums = (question) => prNumbers({ question });
  for (const text of ["https://github.com/o/r/pull/12.", "https://github.com/o/r/pull/12,", "(https://github.com/o/r/pull/12)",
    "[PR](https://github.com/o/r/pull/12)", "https://github.com/o/r/pull/12/files", "github.com/o/r/pull/12 머지", "PR github.com/o/r/pull/12",
    "<https://github.com/o/r/pull/12>", "<github.com/o/r/pull/12>", "https://www.github.com/o/r/pull/12", "www.github.com/o/r/pull/12",
    "https://GitHub.com/o/r/pull/12", "\"https://github.com/o/r/pull/12\"", "'github.com/o/r/pull/12'"]) {
    assert.deepEqual(nums(text), ["12"], text);
  }
  for (const text of ["https://github.com/o/r/issues/12", "https://notgithub.com/o/r/pull/12", "https://github.com.evil/o/r/pull/12",
    "https://github.com/o/r/pull/12abc", "https://github.com/o/r/pull/12a", "xgithub.com/o/r/pull/12",
    "https://example.test//github.com/o/r/pull/12", "https://example.test/?next=//github.com/o/r/pull/12"]) {
    assert.deepEqual(nums(text), [], text);
    assert.equal(isMergeRequest(mergeD("x", { question: text })), false, text);
  }
});

test("PR 주소: 한글·콜론에 붙여 쓴 주소도 읽고, pull은 소문자만 받는다(KDN-TODO-347)", () => {
  for (const text of ["PR:https://github.com/o/r/pull/12", "PR:github.com/o/r/pull/12", "확인https://github.com/o/r/pull/12",
    "확인github.com/o/r/pull/12", "확인:www.github.com/o/r/pull/12", "HTTPS://GITHUB.COM/o/r/pull/12", "PR:HTTPS://WWW.GitHub.com/o/r/pull/12",
    "참고 https://example.test/a PR:https://github.com/o/r/pull/12"]) {
    assert.deepEqual(prNumbers({ question: text }), ["12"], text);
    assert.equal(isMergeRequest(mergeD("x", { question: text })), true, text);
  }
  for (const text of ["https://github.com/o/r/PULL/12", "https://github.com/o/r/Pull/12", "PR:https://github.com/o/r/PULL/12",
    "//github.com/o/r/pull/12", "PR://github.com/o/r/pull/12", "https://evil.com/github.com/o/r/pull/12",
    "https://evil.com/https://github.com/o/r/pull/12", "notgithub.com/o/r/pull/12", "PR:notgithub.com/o/r/pull/12",
    "sub.github.com/o/r/pull/12", "확인sub.github.com/o/r/pull/12", "PR:https://github.com/o/r/pull/12abc",
    // 다른 주소 안의 한글·콜론 뒤는 그 주소의 일부다.
    "https://evil.com/확인https://github.com/o/r/pull/12", "https://evil.com/a:github.com/o/r/pull/12", "https://user:github.com/o/r/pull/12",
    "https://evil.com/?next=https://github.com/o/r/pull/12"]) {
    assert.deepEqual(prNumbers({ question: text }), [], text);
    assert.equal(isMergeRequest(mergeD("x", { question: text })), false, text);
  }
});

test("PR 주소: 업무 키·슬래시 뒤에 붙인 주소와 쉼표로 이은 여러 주소를 읽고, 긴 글도 한 번만 훑는다", () => {
  const url = (n) => `https://github.com/o/r/pull/${n}`;
  for (const [text, expected] of [
    [`repo/w1:${url(12)}`, ["12"]], ["repo/w1:github.com/o/r/pull/12", ["12"]],
    [`검토/확인${url(12)}`, ["12"]], ["검토/확인github.com/o/r/pull/12", ["12"]],
    [`PR:${url(12)},PR:${url(13)}`, ["12", "13"]], [`${url(12)},확인${url(13)}`, ["12", "13"]],
    [`${url(12)},${url(13)}`, ["12", "13"]], [`${url(12)}/files,PR:${url(13)}`, ["12", "13"]],
    [`https://github.com/o/r/issues/3,PR:${url(13)}`, ["13"]],
    // PR 주소 자신의 뒷부분에 든 주소는 따로 세지 않는다.
    [`${url(12)}?next=${url(13)}`, ["12"]], [`${url(12)}#확인${url(13)}`, ["12"]],
  ]) {
    assert.deepEqual(prNumbers({ question: text }), expected, text);
    assert.equal(isMergeRequest(mergeD("x", { question: text })), true, text);
  }
  // 앞부분을 되짚으면 12만 자에 3초가 걸렸다. 한 번 훑으면 수 ms라 느린 CI에서도 1초를 넘지 않는다.
  for (const text of ["가github.com".repeat(10_000), "확인github.com".repeat(10_000)]) {
    const started = performance.now();
    assert.deepEqual(prNumbers({ question: text }), []);
    assert.ok(performance.now() - started < 1000, text.slice(0, 12));
  }
});

test("읽기 전용 새 주소 /api/dashboard/kanban: 쓰기 없이 판을 낸다", async (t) => {
  const f = dashboardFixture({ mode: "sqlite" });
  t.after(() => f.server.close());
  await new Promise((resolve) => f.server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + f.server.address().port + "/api/dashboard/";
  const get = async (route) => {
    const r = await fetch(base + route);
    const text = await r.text();
    assert.equal(r.status, 200, text);
    return JSON.parse(text);
  };
  const data = await get("kanban?group=owner"); // 기본 묶음은 프로젝트별(PR2)이라 감독별은 group=owner
  assert.ok(data.boards.length > 0);
  assert.deepEqual(data.lines.map((l) => l.key), ["decision", "merge", "review", "working", "before", "done"]);
  assert.ok(data.owners.includes(data.boards[0].label));
  assert.ok(data.boards.reduce((n, b) => n + b.lines.reduce((m, l) => m + l.count, 0), 0) > 0);
  assert.equal(data.decisionError, null);
  const label = data.boards[0].label;
  const one = await get("kanban?group=owner&owner=" + encodeURIComponent(label));
  assert.deepEqual(one.boards.map((b) => b.label), [label]);
  assert.deepEqual(one.owners, data.owners, "감독 고르기 목록은 거르기 전 전체");
  const post = await fetch(base + "kanban", { method: "POST", body: "{}" });
  assert.notEqual(post.status, 200, "쓰기 요청은 받지 않는다");
  assert.deepEqual((await get("kanban?group=owner")).boards, data.boards, "읽어도 바뀌지 않는다");
});

// 프로젝트별 보기(group=project): 판 나누기 키만 repo로 바꾼다. 줄·묶음 규칙은 감독별과 같다.
const projectOf = (result, key) => result.boards.filter((b) => b.lines.some((l) => l.cards.some((c) => c.key === key))).map((b) => b.label);
const cardOf = (result, key) => result.boards.flatMap((b) => b.lines.flatMap((l) => l.cards)).find((c) => c.key === key);

test("프로젝트별: 두 저장소 카드가 각 판에 나뉘고 repo 없는 카드는 저장소 모름 판에 둔다", () => {
  const rows = [row("a/c1", { repo: "a" }), row("b/c2", { repo: "b" }), row("x/c3", { repo: "" })];
  const result = buildKanban({ rows, hierarchy, now, group: "project" });
  assert.equal(result.group, "project");
  assert.deepEqual(result.boards.map((b) => b.label), ["a", "b", "저장소 모름"], "저장소 모름은 맨 아래");
  assert.deepEqual(projectOf(result, "x/c3"), ["저장소 모름"]);
  assert.equal(buildKanban({ rows, hierarchy, now }).group, "owner");
});

test("프로젝트별: 감독 배지는 감독별 보기에서 그 카드의 판 주인과 같고, 단계 값이 없으면 단계 배지가 없다", () => {
  const w = [{ key: "a/work-1", title: "업무", owner: "감독B", repo: "a", executions: [{ key: "a/c1", phase: "review" }] }];
  const rows = [row("a/c1", { repo: "a" }), row("a/c2", { repo: "a", rallyStep: "fix" }), row("a/c3", { repo: "a", rallyStep: "엉뚱" }), row("a/orphan", { repo: "a", owner: "무소속" })];
  const byOwner = buildKanban({ rows, works: w, hierarchy, now });
  const byProject = buildKanban({ rows, works: w, hierarchy, now, group: "project" });
  for (const r of rows) assert.equal(cardOf(byProject, r.key).supervisor, lineOf(byOwner, r.key).split("/")[0], r.key);
  assert.equal(cardOf(byProject, "a/orphan").supervisor, UNLINKED);
  assert.deepEqual([cardOf(byProject, "a/c1").phase, cardOf(byProject, "a/c1").phaseLabel], ["review", "검수"], "업무 실행 phase");
  assert.equal(cardOf(byProject, "a/c2").phaseLabel, "수정", "업무에 없으면 카드의 rallyStep");
  assert.ok(!("phase" in cardOf(byProject, "a/c3")), "모르는 값은 지어내지 않는다");
  assert.ok(!("supervisor" in cardOf(byOwner, "a/c1")), "감독별 보기의 카드 모양은 그대로");
  assert.deepEqual(byProject.supervisors, ["감독A", "감독B", UNLINKED].sort((a, b) => a.localeCompare(b, "ko")));
});

test("프로젝트별 불변식: 같은 입력에서 열린 결정 ID는 감독별과 같은 줄 종류에만 나온다", () => {
  const w = [{ key: "a/empty", title: "빈 업무", owner: "감독C", repo: "a", executions: [] }, { key: "a/work-1", title: "업무1", owner: "감독B", repo: "a", executions: [{ key: "a/c-w" }, { key: "b/c-x" }] }];
  const decisions = [
    mergeD("m1", { work: "a/empty" }), mergeD("m2", { card: "a/lone" }), { id: "n1", status: "open", to: "@user", card: "a/lone" },
    mergeD("m3", { card: "a/c-w" }), mergeD("m4", { work: "a/work-1" }), mergeD("m5", { card: "b/none" }),
  ];
  const input = { rows: [row("a/c-w", { repo: "a" }), row("b/c-x", { repo: "b" })], lookup: [row("a/c-w", { repo: "a" }), row("b/c-x", { repo: "b" }), row("a/lone", { repo: "a", workType: "coordination" })], works: w, hierarchy, now, decisions };
  const owner = buildKanban(input);
  const project = buildKanban({ ...input, group: "project" });
  for (const d of decisions) {
    assert.equal(kinds(project, d.id).size, 1, `${d.id}는 한 줄 종류에만`);
    assert.deepEqual([...kinds(project, d.id)], [...kinds(owner, d.id)], `${d.id} 줄 종류가 감독별과 같다`);
  }
  assert.deepEqual(shownDecisions(project), openIds(decisions));
  assert.deepEqual(projectOf(project, "a/c-w"), ["a"]);
  assert.deepEqual(projectOf(project, "b/c-x"), ["b"], "한 묶음이 두 저장소에 걸쳐 두 판에 나뉘어도 줄 종류는 같다");
  assert.deepEqual(projectOf(project, "work:a/empty"), ["a"], "대신 보이는 업무 카드는 업무의 repo");
  assert.deepEqual(projectOf(project, "b/none"), ["저장소 모름"], "출처를 못 찾은 자리표시 카드");
});

test("프로젝트별 owner 거르기: 그 감독의 카드만 프로젝트로 묶고 완료 상한도 그 안에서 센다", () => {
  const done = Array.from({ length: DONE_LIMIT + 2 }, (_, i) => row(`a/d${i}`, { repo: "a", state: "done", bucket: "done", owner: "작업자", signalAt: ago(60_000 + i) }));
  const other = row("a/o", { repo: "a", owner: "무소속" });
  const result = buildKanban({ rows: [...done, other], hierarchy, now, group: "project", only: "감독A" });
  assert.ok(!cardOf(result, "a/o"), "다른 감독 카드는 올리지 않는다");
  assert.equal(result.boards[0].lines.at(-1).hidden, 2);
  assert.deepEqual(result.supervisors, ["감독A", UNLINKED].sort((a, b) => a.localeCompare(b, "ko")), "고르기 목록은 거르기 전 전체");
});

test("프로젝트별 주소: ?group=project와 ?owner=를 같이 쓰면 그 감독 카드만", async (t) => {
  const f = dashboardFixture({ mode: "sqlite" });
  t.after(() => f.server.close());
  await new Promise((resolve) => f.server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + f.server.address().port + "/api/dashboard/";
  const get = async (route) => JSON.parse(await (await fetch(base + route)).text());
  const all = await get("kanban?group=project");
  assert.equal(all.group, "project");
  const cards = (d) => d.boards.flatMap((b) => b.lines.flatMap((l) => l.cards));
  assert.ok(cards(all).length > 0 && cards(all).every((c) => typeof c.supervisor === "string"));
  assert.deepEqual(all.owners, all.supervisors ?? all.owners);
  const who = cards(all)[0].supervisor;
  const one = await get("kanban?group=project&owner=" + encodeURIComponent(who));
  assert.ok(cards(one).length > 0 && cards(one).every((c) => c.supervisor === who));
  assert.deepEqual(one.owners, all.owners, "감독 고르기 목록은 거르기 전 전체");
  assert.equal((await get("kanban")).group, "project", "기본 묶음은 프로젝트별(PR2)");
  assert.equal((await get("kanban?group=owner")).group, "owner");
});

test("F1: 실행 없는 업무의 결정 카드는 감독별 보기에서 main과 같다(새 최상위 칸만 다르다)", () => {
  const w = [{ key: "alpha/work", title: "알파 업무", owner: "감독B", repo: "alpha", executions: [] }];
  const input = { rows: [], lookup: [row("alpha/src", { repo: "src-repo", workType: "coordination" })], works: w, hierarchy, now, decisions: [mergeD("m1", { work: "alpha/work", card: "alpha/src" })] };
  const { group, supervisors, ...rest } = buildKanban(input);
  assert.equal(group, "owner");
  assert.ok(Array.isArray(supervisors));
  assert.equal(cardOf(rest, "work:alpha/work").repo, "src-repo", "카드 칸은 출처 카드 값 그대로(업무 repo를 넣지 않는다)");
  const project = buildKanban({ ...input, group: "project" });
  assert.deepEqual(projectOf(project, "work:alpha/work"), ["alpha"], "판 키는 업무 repo");
  const { boards: ob } = buildKanban({ ...input, group: "owner" });
  assert.deepEqual(rest.boards, ob);
});

test("F2: 업무 repo가 비면 출처 카드 repo로 분류하지 않고 저장소 모름에 둔다. 업무가 없을 때만 출처 카드 repo", () => {
  const w = [{ key: "alpha/w", title: "업무", owner: "감독B", repo: "", executions: [] }];
  const lookup = [row("alpha/src", { repo: "unrelated-source", workType: "coordination" })];
  const withWork = buildKanban({ rows: [], lookup, works: w, hierarchy, now, group: "project", decisions: [mergeD("m1", { work: "alpha/w", card: "alpha/src" })] });
  assert.deepEqual(projectOf(withWork, "work:alpha/w"), ["저장소 모름"]);
  const noWork = buildKanban({ rows: [], lookup, works: [], hierarchy, now, group: "project", decisions: [mergeD("m2", { card: "alpha/src" })] });
  assert.deepEqual(projectOf(noWork, "alpha/src"), ["unrelated-source"]);
});

// 12-26 발견 F09: 마지막 실행 신호가 24시간을 넘긴 카드를 오늘 닫으면 완료 줄에 나오지 않고 판에서 바로 사라졌다.
test("완료 줄: 오래된 신호의 카드를 오늘 닫으면 닫은 시각으로 24시간·since·정렬을 잰다", () => {
  const old = ago(RECENT_MS * 3);
  for (const state of ["done", "cancelled", "superseded"]) {
    const closed = row("r/closed", { state, signalAt: old, changedAt: ago(1000), at: ago(500) });
    const recent = row("r/recent", { state: "done", signalAt: ago(5000), changedAt: old });
    const done = buildKanban({ rows: [recent, closed], hierarchy, now }).boards[0].lines.at(-1);
    assert.deepEqual(done.cards.map((c) => [c.key, c.since]), [["r/closed", ago(1000)], ["r/recent", ago(5000)]],
      state);
    assert.equal(done.cards[0].signalAt, old, "신호 값 자체는 바꾸지 않는다");
  }
});

test("완료 줄 반대쪽: 제목·본문만 고친 옛 카드·미래 시각은 올라오지 않고, 시각을 모를 때만 at을 쓴다", () => {
  const old = ago(RECENT_MS + 1);
  const line = (patch) => kanbanLine(row("r/x", { state: "done", at: ago(1000), ...patch }), { now });
  assert.equal(line({ signalAt: old, changedAt: old }), null, "(a) 발령 이력이 있는 옛 카드의 편집");
  assert.equal(line({ signalAt: null, changedAt: old }), null, "(b) 발령 이력이 없는 옛 카드의 편집");
  assert.equal(line({ signalAt: old, changedAt: ago(RECENT_MS) }), "done", "닫은 시각의 24시간 경계 안쪽");
  assert.equal(line({ signalAt: old, changedAt: ago(-5000) }), null, "미래 시각은 최근으로 보지 않는다");
  assert.equal(line({ signalAt: old, changedAt: null }), null, "변경 시각을 모르면 신호로 잰다");
  assert.equal(line({ signalAt: null, changedAt: null }), "done", "둘 다 모를 때만 at");
});

test("완료가 아닌 카드의 줄·since·정렬은 changedAt이 있어도 그대로다", () => {
  const plain = [row("r/run", { signalAt: ago(9000) }), row("r/new", { signalAt: ago(3000) }),
    row("r/draft", { state: "draft", bucket: "planned", signalAt: null, at: ago(7000) }),
    row("r/hold", { state: "hold", signalAt: ago(8000) }),
    row("r/ended", { state: "done", signalAt: ago(RECENT_MS * 2) })];
  const decisions = [{ id: "d", status: "open", card: "r/ended" }];
  const lines = (rows) => buildKanban({ rows, hierarchy, now, decisions }).boards[0].lines
    .map((l) => l.cards.map((c) => [c.key, c.since]));
  assert.deepEqual(lines(plain.map((r) => ({ ...r, changedAt: ago(10) }))), lines(plain));
});

test("실제 카드 명령·칸반 주소: 오늘 닫은 옛 카드는 완료 줄에 나오고, 오늘 제목·본문만 고친 옛 카드는 나오지 않는다", async (t) => {
  const f = dashboardFixture({ mode: "sqlite", count: 6 });
  t.after(() => f.server.close());
  const real = Date.now(), old = real - RECENT_MS * 3, iso = (ms) => new Date(ms).toISOString();
  const change = (n, patch) => f.cards.update("demo/card-" + n, patch,
    { revision: f.cards.get("demo/card-" + n).revision, by: "감독", note: "시험" });
  const dispatch = (n) => {
    change(n, { status: "ready", scope: "시험" });
    change(n, { status: "assigned", role: "작업자", board: "검증판", rallyId: "r-" + n,
      rallyTitle: "묶음", rallyRound: "1", rallyStep: "implementation" });
    send(n);
  };
  const send = (n) => appendLedger({ kind: "send", by: "감독", role: "작업자", taskId: "card-" + n,
    executionKey: "demo/card-" + n, t: iso(old) }, f.home);
  t.mock.timers.enable({ apis: ["Date"], now: old });
  dispatch(3); dispatch(4); dispatch(5);
  change(5, { status: "cancelled" }); // 발령 이력이 있고 사흘 전에 닫음
  change(6, { status: "cancelled" }); // 발령 이력이 없고 사흘 전에 닫음
  t.mock.timers.setTime(real);
  change(3, { status: "cancelled" }); // 신호는 사흘 전, 오늘 취소
  change(4, { status: "done" }); // 신호는 사흘 전, 오늘 완료
  change(5, { title: "오늘 제목만 고침" });
  change(6, { title: "오늘 제목만 고침" });
  t.mock.timers.reset();
  await new Promise((resolve) => f.server.listen(0, "127.0.0.1", resolve));
  const response = await fetch(`http://127.0.0.1:${f.server.address().port}/api/dashboard/kanban`);
  const data = await response.json();
  const cards = data.boards.flatMap((b) => b.lines.find((l) => l.key === "done").cards);
  console.log("F09 완료 줄:", JSON.stringify(cards.map((c) => [c.key, c.signalAt, c.since])));
  assert.deepEqual(cards.map((c) => c.key).sort(), ["demo/card-3", "demo/card-4"]);
});
