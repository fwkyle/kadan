import "./helpers/isolated-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createDatabase, writeStorageMarker } from "../src/storage.mjs";
import { WorkStore } from "../src/work-store.mjs";
import { CardStore } from "../src/card-store.mjs";
import { cardCommand } from "../src/card-command.mjs";
import { readLedger } from "../src/ledger.mjs";
import { buildCardCenter } from "../src/card-center.mjs";
import { mergeCheck } from "../src/merge-check.mjs";
import { autopilotState } from "../src/autopilot.mjs";
import { autopilotStrip, prHeadOf, ciLineOf, reviewsOfWork, judgeHead, mergeLineInfo, mergeContext } from "../src/dashboard/autopilot-view.mjs";
import { frontStrip } from "../src/dashboard/front.mjs";

// Why: PR3 Autopilot 띠가 스냅샷(최신 상태 결정)으로도 autopilot status와 같은 켜짐/꺼짐을 내는지,
// 머지 줄의 검수 SHA·커밋 같음 판정이 merge-check와 같은 결과인지 확인한다.
const NOW = Date.parse("2026-11-03T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const on = { kind: "autopilot", phase: "on", by: "사람", text: "자라", t: iso(NOW - 3600_000), until: iso(NOW + 3600_000), level: "autopilot" };
const answer = (at, by = "사람") => ({ id: "d1", status: "answered", to: "@user", answer: { by, at: iso(at), text: "응" } });
const snap = (entries, decisions = [], over = {}) => ({ entries, ledgerLines: entries.length, decisions, decisionError: null, ...over });

test("autopilotStrip: 켜짐 — autopilotState(이벤트)와 같은 결과, 단계·끝 시각을 싣는다", () => {
  const strip = autopilotStrip(snap([{ kind: "x" }, on, { kind: "y" }]), NOW);
  assert.deepEqual(strip, { on: true, since: on.t, until: on.until, level: "autopilot" });
  assert.equal(autopilotState([on], NOW).on, true);
});

test("autopilotStrip: 결정 답은 영향이 없다 — 켜짐·끝 시각 없음·끝 시각 지남·깨진 끝 시각", () => {
  for (const decisions of [[answer(NOW - 1800_000)], [answer(NOW - 1800_000, "감독")], [{ id: "d2", status: "open", to: "@user" }]]) {
    assert.equal(autopilotStrip(snap([on], decisions), NOW).on, true);
  }
  const noEnd = { ...on };
  delete noEnd.until;
  assert.deepEqual(autopilotStrip(snap([noEnd]), NOW + 30 * 86400_000), { on: true, since: on.t, until: null, level: "autopilot" });
  assert.equal(autopilotState([noEnd], NOW + 30 * 86400_000).on, true);
  const expired = autopilotStrip(snap([{ ...on, until: iso(NOW - 60_000) }]), NOW);
  assert.equal(expired.on, false);
  assert.equal(expired.last.phase, "expired");
  assert.equal(autopilotStrip(snap([{ ...on, until: "깨짐" }]), NOW).on, false);
});

test("autopilotStrip: 켠 적 없음·끝 사건 있음·읽기 실패(모름)", () => {
  assert.deepEqual(autopilotStrip(snap([{ kind: "x" }]), NOW), { on: false, last: null });
  const off = { kind: "autopilot", phase: "off", startedAt: on.t, endedAt: iso(NOW - 600_000), t: iso(NOW - 600_000) };
  assert.deepEqual(autopilotStrip(snap([on, off]), NOW), { on: false, last: { since: on.t, endedAt: off.endedAt, phase: "off" } });
  assert.equal(autopilotStrip({ entries: [], ledgerLines: null, decisions: [] }, NOW).on, null);
  // 결정 기록을 못 읽어도 켜짐 판정에는 쓰지 않는다
  assert.equal(autopilotStrip(snap([on], [], { decisionError: "손상" }), NOW).on, true);
});

test("결정 글에서 PR head·CI 줄은 적혀 있을 때만 읽는다", () => {
  const head = "a".repeat(40);
  assert.equal(prHeadOf({ question: `머지?\nPR head: ${head}` }), head);
  assert.equal(prHeadOf({ reason: "headRefOid=ABCDEF1234" }), "abcdef1234");
  assert.equal(prHeadOf({ question: "head 가 바뀌었나요? https://github.com/o/r/pull/1" }), null);
  assert.equal(prHeadOf({ question: "커밋 abcdef1234 를 봤다" }), null, "head 표시 없이 적힌 해시는 PR head로 보지 않는다");
  assert.equal(ciLineOf({ question: "머지?\nCI 통과 (11:02 기록)\n끝" }), "CI 통과 (11:02 기록)");
  assert.equal(ciLineOf({ question: "머지?" }), null);
});

test("PR head 표시가 '커밋'으로 끝나도 읽고, 표시와 해시 사이에 다른 글이 있으면 읽지 않는다", () => {
  const head = "0123456789abcdef0123456789abcdef01234567";
  const read = (question) => prHeadOf({ question });
  for (const text of [`head 커밋: ${head}`, `head 커밋 ${head}`, `PR head 커밋: \`${head}\``, `head커밋=${head}`, `head 커밋(${head})`, `head 커밋${head}`])
    assert.equal(read(text), head, text);
  for (const text of [`head: ${head}`, `head ${head}`, `head SHA ${head}`, `head sha: ${head}`, `headRefOid=${head}`])
    assert.equal(read(text), head, text);
  for (const text of [`head 커밋을 ${head}`, `head 커밋 메시지 ${head}`, `header ${head}`, `heads: ${head}`, `head_sha: ${head}`,
    `ahead 커밋: ${head}`, `headRefOidX=${head}`, `head${head}`, "head 커밋: abc123", `head 커밋: ${head}0`])
    assert.equal(read(text), null, text);
});

test("frontStrip: 머지 요청에만 mergeInfo를 싣고, 안 주면 모양이 그대로", () => {
  const dec = (id, question) => ({ id, status: "open", to: "@user", requestedBy: "슈퍼", card: "r/c", question });
  const list = [dec("m", "https://github.com/o/r/pull/9"), dec("q", "그냥 질문")];
  const plain = frontStrip({ decisions: list, stoppedRows: [] });
  assert.ok(plain.decisions.every((d) => !("mergeInfo" in d)));
  const out = frontStrip({ decisions: list, stoppedRows: [], mergeInfo: (d) => ({ id: d.id }) });
  assert.deepEqual(out.decisions.find((d) => d.id === "m").mergeInfo, { id: "m" });
  assert.ok(!("mergeInfo" in out.decisions.find((d) => d.id === "q")));
});

// ---- merge-check와 맞춰 보기(진짜 카드·업무·검수 보고) ----
const A = "a".repeat(40), B = "b".repeat(40);
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kadan-autopilot-view-"));
  const repoDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kadan-nv-repo-")));
  assert.equal(spawnSync("git", ["-C", repoDir, "init", "--quiet"], { encoding: "utf8" }).status, 0);
  createDatabase(home); writeStorageMarker(home, "sqlite");
  const store = new WorkStore(home), cards = new CardStore(home);
  store.create({ key: "repo/w", title: "업무", goal: "결과", scope: "범위", acceptance: "조건", owner: "감독", repoPath: repoDir });
  const addReview = (round, { role = "rv-test", assign = true } = {}) => {
    store.change("repo/w", "execute", { title: `검수${round}`, body: `# 검수\n\n## 읽고 시작할 것\n- ${home}/AGENTS.md — 규칙\n`, phase: "review", round: String(round) },
      { revision: store.get("repo/w").revision, by: "감독", note: "검수 발령" });
    const key = store.get("repo/w").executions.at(-1).key;
    if (assign) {
      cards.update(key, { status: "assigned", scope: "범위", board: "b", role, rallyId: "w", rallyTitle: "업무", rallyRound: String(round), rallyStep: "review" },
        { revision: cards.get(key).revision, by: "감독", note: "발령", manual: true });
    }
    return key;
  };
  const report = (key, outcome, flags = {}, by = "rv-test") => {
    const card = cards.get(key);
    fs.writeFileSync(card.resultPath, `검수 결과 ${key}`);
    return cardCommand(["report", key], { revision: card.revision, outcome, ...flags }, { home, by });
  };
  const center = () => buildCardCenter({ cards: new CardStore(home).list(), entries: readLedger(home), tree: [], runtimeKnown: false });
  return { home, store, cards, addReview, report, center };
}

test("머지 줄 판정은 mergeCheck와 같다: pass 없음·SHA 없음·같음·다름·changes", () => {
  const f = fixture();
  const compare = (head) => {
    const expected = mergeCheck("repo/w", { head }, { home: f.home }).result;
    const reviews = reviewsOfWork(f.center(), f.store.get("repo/w"));
    assert.equal(judgeHead(reviews, head), expected);
    return expected;
  };
  assert.equal(compare(A), "검수 pass 없음");
  const first = f.addReview(1);
  f.report(first, "pass");
  assert.equal(compare(A), "검수 SHA 없음");
  const second = f.addReview(2);
  f.report(second, "pass", { sha: A });
  assert.equal(compare(A), "같음");
  assert.equal(compare(B), "다름");
  const third = f.addReview(3);
  f.report(third, "changes", { sha: B });
  assert.equal(compare(B), "같은 커밋 검수 changes");
});

test("mergeLineInfo: 연결 업무가 없으면 '검수 기록 모름', 있으면 검수 SHA와 (head가 적힌 때만) 같음 판정", () => {
  const f = fixture();
  f.report(f.addReview(1), "pass", { sha: A });
  const snapshot = { center: f.center(), entries: [], ledgerLines: 0, decisions: [] };
  const shaped = { ...snapshot, home: f.home, registeredWorks: f.store.list() };
  const none = mergeLineInfo(shaped, { id: "d", card: "nowhere/c", at: iso(NOW) });
  assert.equal(none.review, "검수 기록 모름");
  assert.equal(none.reviewSha, null);
  assert.equal(none.match, null);
  const linked = mergeLineInfo(shaped, { id: "d", work: "repo/w", question: `PR head: ${A}\nCI 통과`, at: iso(NOW) });
  assert.equal(linked.work, "repo/w");
  assert.equal(linked.reviewSha, A);
  assert.equal(linked.match, "같음");
  assert.equal(linked.ci, "CI 통과");
  const noHead = mergeLineInfo(shaped, { id: "d", work: "repo/w", at: iso(NOW) });
  assert.equal(noHead.match, null, "PR head가 결정 글에 없으면 같음/다름을 말하지 않는다");
});

// Why: 이 head를 통과한 검수가 있는데 커밋 없는 changes가 막는 경우를 통과 검수의 커밋 누락과 구분해 보인다(TODO:KDN-TODO-1026).
// 판정(judgeHead·mergeCheck)은 그대로 '검수 SHA 없음'이고 줄의 문구만 다르다.
test("mergeLineInfo: SHA 없는 changes가 막을 때만 전용 문구, 판정은 mergeCheck와 같다", () => {
  const LABEL = "SHA 없는 changes가 막는 중", NO_SHA = "검수 SHA 없음";
  const rows = [
    ["pass(A) 뒤 changes(null)", [["pass", A], ["changes", null]], NO_SHA, LABEL, A],
    ["pass(A)·pass(null) 뒤 changes(null)", [["pass", A], ["pass", null], ["changes", null]], NO_SHA, LABEL, null],
    ["pass(null)·pass(A) 뒤 changes(null)", [["pass", null], ["pass", A], ["changes", null]], NO_SHA, LABEL, A],
    ["pass(null) 단독", [["pass", null]], NO_SHA, NO_SHA, null],
    ["pass(null) 뒤 changes(null)", [["pass", null], ["changes", null]], NO_SHA, NO_SHA, null],
    ["changes(null) 단독", [["changes", null]], "검수 pass 없음", "검수 pass 없음", null],
  ];
  for (const [name, reviews, judged, match, reviewSha] of rows) {
    const f = fixture();
    reviews.forEach(([outcome, sha], i) =>
      f.report(f.addReview(i + 1, { role: `rv-${i}` }), outcome, sha ? { sha } : {}, `rv-${i}`));
    const center = f.center(), work = f.store.get("repo/w");
    assert.equal(mergeCheck("repo/w", { head: A }, { home: f.home }).result, judged, name);
    assert.equal(judgeHead(reviewsOfWork(center, work), A), judged, name);
    const shaped = { center, entries: [], ledgerLines: 0, decisions: [], home: f.home, registeredWorks: f.store.list() };
    const line = mergeLineInfo(shaped, { id: "d", work: "repo/w", question: `PR head: ${A}`, at: iso(NOW) });
    assert.deepEqual([line.match, line.reviewSha], [match, reviewSha], name);
    assert.equal(mergeLineInfo(shaped, { id: "d", work: "repo/w", at: iso(NOW) }).match, null, `${name}: head 모름`);
  }
});

test("PR-A 대시보드 동등 판정: 다중 검수자·같은 역할 재판정·교대 superseded·역할 없음이 mergeCheck와 일치한다", () => {
  const compare = (f, head) => {
    const expected = mergeCheck("repo/w", { head }, { home: f.home }).result;
    const center = f.center();
    const work = f.store.get("repo/w");
    assert.equal(judgeHead(reviewsOfWork(center, work), head), expected);
    const shaped = { center, entries: [], ledgerLines: 0, decisions: [], home: f.home, registeredWorks: f.store.list() };
    assert.equal(mergeLineInfo(shaped, { id: "d", work: "repo/w", question: `PR head: ${head}`, at: iso(NOW) }).match, expected);
    return expected;
  };

  // 대입표 1행: A changes → B pass / B pass → A changes
  const ab = fixture();
  ab.report(ab.addReview(1, { role: "rv-a" }), "changes", { sha: A }, "rv-a");
  ab.report(ab.addReview(2, { role: "rv-b" }), "pass", { sha: A }, "rv-b");
  assert.equal(compare(ab, A), "같은 커밋 검수 changes");

  const ba = fixture();
  ba.report(ba.addReview(1, { role: "rv-b" }), "pass", { sha: A }, "rv-b");
  ba.report(ba.addReview(2, { role: "rv-a" }), "changes", { sha: A }, "rv-a");
  assert.equal(compare(ba, A), "같은 커밋 검수 changes");

  // 대입표 3행: 같은 역할 A가 재판정 pass
  ab.report(ab.addReview(3, { role: "rv-a" }), "pass", { sha: A }, "rv-a");
  assert.equal(compare(ab, A), "같음");

  // 대입표 4행: 교대 시 앞 changes 카드 superseded 전환 전후
  const rot = fixture();
  const oldKey = rot.addReview(1, { role: "rv-old" });
  const newKey = rot.addReview(2, { role: "rv-new" });
  rot.report(oldKey, "changes", { sha: A }, "rv-old");
  rot.report(newKey, "pass", { sha: A }, "rv-new");
  assert.equal(compare(rot, A), "같은 커밋 검수 changes");
  rot.cards.update(oldKey, { status: "superseded", replacedBy: newKey }, { revision: rot.cards.get(oldKey).revision, by: "감독", note: "교대 대체" });
  assert.equal(compare(rot, A), "같음");

  // 담당 역할 없는 카드 2장: changes 뒤 pass
  const anon = fixture();
  anon.report(anon.addReview(1, { assign: false }), "changes", { sha: A }, "사람");
  anon.report(anon.addReview(2, { assign: false }), "pass", { sha: A }, "사람");
  assert.equal(compare(anon, A), "같은 커밋 검수 changes");
});

test("PR-A 2라운드: mergeContext는 머지 요청 0건일 때 카드를 색인하지 않고, 2건 이상일 때 1회만 색인한다", () => {
  const f = fixture();
  f.report(f.addReview(1, { role: "rv-a" }), "pass", { sha: A }, "rv-a");
  const rawCenter = f.center();
  let reads = 0;
  let iterations = 0;
  const trackedCards = Object.assign([...rawCenter.cards], {
    [Symbol.iterator]() {
      iterations++;
      return Array.prototype[Symbol.iterator].call(this);
    },
  });
  const trackedCenter = {
    ...rawCenter,
    get cards() {
      reads++;
      return trackedCards;
    },
  };
  const shaped = { center: trackedCenter, entries: [], ledgerLines: 0, decisions: [], home: f.home, registeredWorks: f.store.list() };

  // (a) 머지 요청 0건: mergeContext 생성, 비-머지 질문 frontStrip, 연결 업무 없는 결정 모두 카드 색인 0회
  const ctx = mergeContext(shaped);
  assert.equal(reads, 0);
  assert.equal(iterations, 0);
  frontStrip({
    decisions: [{ id: "q1", status: "open", to: "@user", requestedBy: "슈퍼", card: "repo/c", question: "그냥 질문" }],
    stoppedRows: [],
    mergeInfo: (d) => mergeLineInfo(shaped, d, ctx),
  });
  assert.equal(reads, 0);
  assert.equal(iterations, 0);
  assert.equal(mergeLineInfo(shaped, { id: "d0", card: "nowhere/c", at: iso(NOW) }, ctx).review, "검수 기록 모름");
  assert.equal(reads, 0);
  assert.equal(iterations, 0);

  // (b) 머지 요청 2건: 같은 ctx를 공유하면 카드 색인은 첫 조회 때 1회만 일어난다
  const d1 = { id: "m1", status: "open", to: "@user", requestedBy: "슈퍼", work: "repo/w", question: `https://github.com/o/r/pull/1\nPR head: ${A}`, at: iso(NOW) };
  const d2 = { id: "m2", status: "open", to: "@user", requestedBy: "슈퍼", work: "repo/w", question: `https://github.com/o/r/pull/2\nPR head: ${A}`, at: iso(NOW) };
  const out = frontStrip({ decisions: [d1, d2], stoppedRows: [], mergeInfo: (d) => mergeLineInfo(shaped, d, ctx) });
  assert.equal(out.decisions[0].mergeInfo.match, "같음");
  assert.equal(out.decisions[1].mergeInfo.match, "같음");
  assert.equal(reads, 1);
  assert.equal(iterations, 1);
});
