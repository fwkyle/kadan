import "./helpers/isolated-home.mjs";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { dashboardFixture } from "./helpers/dashboard-fixture.mjs";
import { appendLedger } from "../src/ledger.mjs";
import { dashboardData } from "../src/dashboard-api.mjs";
import { sidebarRepos, alertsOfRepo, answeredMergesToday } from "../src/dashboard/repo-view.mjs";
import { UNKNOWN_REPO } from "../src/dashboard/front.mjs";

// PR2 왼쪽 사이드 탭: ?repo= 거르기, ?super= 우선, 사이드 탭 재료, 칸반 기본 묶음.
const ask = (question) => ({ question, options: ["예", "아니오"], recommendation: "예", reason: "시험\n- 확인 경로 없음: 합성 데이터" });

function twoRepos() {
  const f = dashboardFixture({ count: 2 });
  f.cards.create({ repo: "other", id: "o-1", repoPath: f.home, title: "다른 저장소 카드", body: "# 목표\n\n## 완료 조건\n확인", by: "사람" });
  f.decisions.request("other/o-1", ask("머지할까요? https://github.com/o/other/pull/7"), "슈퍼감독");
  f.decisions.request("other/o-1", ask("방향을 정할까요?"), "슈퍼감독");
  return f;
}
const get = (f, path) => dashboardData(f.snapshot(), new URL("http://local/api/dashboard/" + path));

test("사이드 탭 재료: 저장소 합집합과 결정·머지 수, 거르기와 무관하게 전체", () => {
  const f = twoRepos();
  try {
    const all = get(f, "status"), one = get(f, "status?repo=other");
    const by = Object.fromEntries(all.sidebar.map((r) => [r.repo, r]));
    assert.deepEqual([by.demo.decisions, by.demo.merges], [2, 0]);
    assert.deepEqual([by.other.decisions, by.other.merges], [1, 1]);
    assert.equal(all.repo, null);
    assert.deepEqual(one.sidebar, all.sidebar, "저장소를 골라도 목록은 전체");
    assert.equal(one.repo, "other");
  } finally { f.server.close(); }
});

test("?repo= 거르기: 행·워크·결정·front가 그 저장소만, 저장소 모름도 거른다", () => {
  const f = twoRepos();
  try {
    const one = get(f, "status?repo=other");
    assert.ok(one.rows.every((r) => r.repo === "other") && one.rows.length === 1);
    assert.ok(one.works.every((w) => (w.repo || "other") === "other"));
    assert.equal(one.decisions.length, 2);
    assert.deepEqual(one.front.repos.map((r) => r.repo), ["other"]);
    assert.equal(one.front.decisions.filter((d) => d.merge).length, 1);
    const demo = get(f, "status?repo=demo");
    assert.equal(demo.decisions.length, 2);
    assert.ok(demo.rows.length > 0 && demo.rows.every((r) => r.repo === "demo"));
    const unknown = get(f, "status?repo=" + encodeURIComponent(UNKNOWN_REPO));
    assert.equal(unknown.rows.length, 0);
    assert.equal(unknown.decisions.length, 0);
    // 거르면 응답이 작아진다.
    assert.ok(JSON.stringify(one).length < JSON.stringify(get(f, "status")).length);
  } finally { f.server.close(); }
});

test("정리 요청 글: 카드의 실제 마지막 신호를 적고, ?repo=면 그 저장소의 오래된 카드만 싣는다", () => {
  const f = twoRepos();
  try {
    const assign = (key, role, sentAt) => {
      f.cards.update(key, { role, status: "assigned", board: "정리판", scope: "시험", rallyId: "r-" + role, rallyTitle: "묶음", rallyRound: "1", rallyStep: "implementation" },
        { revision: f.cards.get(key).revision, by: "감독", note: "배정" });
      if (sentAt) appendLedger({ kind: "send", role, by: "감독", taskId: key, executionKey: key, t: sentAt }, f.home);
    };
    assign("demo/card-1", "없는담당", new Date(Date.now() - 49 * 3600_000).toISOString());
    assign("demo/card-2", "신호없는담당", null);
    assign("other/o-1", "다른담당", new Date(Date.now() - 73 * 3600_000).toISOString());
    const text = (query) => get(f, "status" + query).cleanupRequest;
    const line = (body, key) => body.split("\n").find((l) => l.startsWith(`- ${key} `)) ?? null;
    const all = text("");
    assert.match(all, /오래된 미확정 실행 3장/);
    assert.match(line(all, "demo/card-1"), /마지막 신호 (?!없음).* · 2일 전\)/);
    assert.match(line(all, "other/o-1"), /마지막 신호 (?!없음).* · 3일 전\)/);
    assert.match(line(all, "demo/card-2"), /마지막 신호 없음\)/, "신호가 없는 카드는 그대로 없음");
    const demo = text("?repo=demo"), other = text("?repo=other");
    assert.match(demo, /오래된 미확정 실행 2장/);
    assert.equal(line(demo, "other/o-1"), null, "다른 저장소 카드는 싣지 않는다");
    assert.match(other, /오래된 미확정 실행 1장/);
    assert.ok(line(other, "other/o-1") && !line(other, "demo/card-1"));
    assert.equal(line(text(""), "other/o-1"), line(all, "other/o-1"), "저장소를 고른 뒤에도 전체는 그대로");
  } finally { f.server.close(); }
});

test("?super=와 ?repo=가 함께 오면 ?super=가 이기고 ?repo=는 무시된다", () => {
  const f = twoRepos();
  try {
    const file = path.join(f.home, "hierarchy.json");
    fs.writeFileSync(file, JSON.stringify({ "작업자": "qa-슈퍼감독", "qa-슈퍼감독": "@user" }));
    appendLedger({ kind: "hierarchy-loaded", path: file, by: "watch", t: new Date().toISOString() }, f.home);
    const only = get(f, "status?super=qa-슈퍼감독");
    const both = get(f, "status?super=qa-슈퍼감독&repo=other");
    const strip = ({ collectedAt, ...rest }) => rest;
    assert.deepEqual(strip(both), strip(only), "repo가 super 응답을 바꾸지 않는다");
    assert.ok(!("sidebar" in both) && !("front" in both), "?super= 응답 모양은 그대로");
  } finally { f.server.close(); }
});

test("repo-view 함수: 모름 결정, 경보 거르기, 오늘 머지 근거", () => {
  const rows = [{ key: "a/1", repo: "a" }, { key: "x", repo: "" }];
  assert.deepEqual(sidebarRepos({ rows, decisions: null, supervisors: null }).map((r) => [r.repo, r.decisions, r.merges, r.super]),
    [["a", null, null, null], [UNKNOWN_REPO, null, null, null]]);
  const supervisors = { items: [{ super: "슈퍼A", repos: ["a"] }, { super: "슈퍼B", repos: ["a"] }] };
  assert.equal(sidebarRepos({ rows, decisions: [], supervisors })[0].super, "슈퍼A, 슈퍼B");
  const alerts = { count: 3, items: [{ role: "r1", recipient: "p" }, { role: "r2", recipient: "q" }, { role: "r3", recipient: "r1" }] };
  assert.equal(alertsOfRepo(alerts, new Set(["r1"])).count, 2);
  assert.deepEqual(alertsOfRepo(alerts, new Set(["r1"])).byRole, { r1: 1, r3: 1 });
  assert.equal(alertsOfRepo(null, new Set()), null);
  const now = Date.parse("2026-11-03T12:00:00+09:00");
  const dec = (id, at, over = {}) => ({ id, status: "answered", to: "@user", card: "a/1", question: "https://github.com/o/a/pull/5", answer: { at }, ...over });
  const got = answeredMergesToday([dec("m1", new Date(now - 60_000).toISOString()), dec("m2", "2020-01-01T00:00:00Z"), dec("m3", new Date(now).toISOString(), { card: "b/1" })], "a", now);
  assert.deepEqual(got.map((x) => x.id), ["m1"]);
  assert.equal(answeredMergesToday(null, "a", now), null);
});

test("칸반: 기본은 프로젝트별, ?group=owner는 감독별, ?repo=는 그 저장소 판만", () => {
  const f = twoRepos();
  try {
    const def = get(f, "kanban");
    assert.equal(def.group, "project");
    assert.deepEqual(def.boards.map((b) => b.label).sort(), ["demo", "other"]);
    assert.equal(get(f, "kanban?group=project").group, "project", "옛 주소도 프로젝트별");
    assert.equal(get(f, "kanban?group=owner").group, "owner");
    const one = get(f, "kanban?repo=other");
    assert.deepEqual(one.boards.map((b) => b.label), ["other"]);
    assert.equal(one.repo, "other");
  } finally { f.server.close(); }
});

test("저장소를 알 수 없는 열린 결정: 저장소 탭에는 끼워 넣지 않고 건수만 싣는다(KDN-TODO-125)", () => {
  const f = twoRepos();
  try {
    const plain = ["status?repo=demo", "kanban?repo=demo"].map((path) => get(f, path));
    for (const data of plain) assert.equal("unknownRepoDecisions" in data, false, "0건이면 칸이 없다");
    const chat = (question) => f.decisions.request(null, { question, chat: true }, "슈퍼감독");
    chat("순서를 바꿀까요?");
    const closed = chat("이미 닫은 질문");
    chat("교대할까요?");
    f.decisions.cancel(closed.id, { revision: closed.revision, reason: "답 받음" }, "슈퍼감독");
    const status = get(f, "status?repo=demo"), kanban = get(f, "kanban?repo=demo");
    assert.deepEqual([status.unknownRepoDecisions, kanban.unknownRepoDecisions], [2, 2]);
    assert.deepEqual([status.decisions, status.front.decisions], [plain[0].decisions, plain[0].front.decisions]);
    assert.deepEqual(kanban.boards, plain[1].boards);
    for (const path of ["status", "kanban", "status?repo=", "kanban?repo="].concat(
      ["status", "kanban"].map((name) => `${name}?repo=${encodeURIComponent(UNKNOWN_REPO)}`)))
      assert.equal("unknownRepoDecisions" in get(f, path), false, path);
    // 결정 기록을 못 읽으면 0건이 아니라 모름이므로 건수를 싣지 않는다.
    const broken = { ...f.snapshot(), decisions: [], decisionError: "못 읽음" };
    for (const name of ["status", "kanban"])
      assert.equal("unknownRepoDecisions" in dashboardData(broken, new URL(`http://local/api/dashboard/${name}?repo=demo`)), false, name);
  } finally { f.server.close(); }
});

test("summary 사이드 탭 재료(PR2 검수 S2): 저장소·결정·머지 수가 status와 같고, 가벼운 읽기 경로도 같다", async () => {
  const { createDashboardSummaryReader } = await import("../src/dashboard-summary-reader.mjs");
  const f = twoRepos();
  try {
    const sum = get(f, "summary"), status = get(f, "status");
    const tally = (list) => Object.fromEntries(list.map((r) => [r.repo, [r.decisions, r.merges]]));
    assert.deepEqual(tally(sum.sidebar), tally(status.sidebar), "두 응답의 저장소 목록·수가 같다");
    assert.deepEqual(tally(sum.sidebar).other, [1, 1]);
    assert.ok(sum.sidebar.every((r) => r.super === null), "슈퍼감독 이름은 summary에 없다(관계표 계산 필요)");
    // 결정 0인 저장소도 줄은 있고 수는 0이다. 가벼운 읽기 경로(summary reader)도 같은 값이다.
    const read = createDashboardSummaryReader(f.home, { listSessions: () => [] });
    assert.deepEqual(read().sidebar, sum.sidebar);
    // 입력이 그대로면 같은 배열 객체를 돌려준다(다시 세지 않는다).
    assert.equal(read().sidebar, read().sidebar);
    assert.ok(JSON.stringify(sum.sidebar).length < 200 * sum.sidebar.length + 10, "저장소 한 줄은 작다");
  } finally { f.server.close(); }
});
