import "./helpers/isolated-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { scenario, surfaces, parents } from "./helpers/responsibility-scenario.mjs";
import { currentResponsibility, responsibilityTargets } from "../src/handover-state.mjs";
import { idleWorkEntries, assessSupervisorIdle } from "../src/watch-supervisor.mjs";
import { buildSupervisorScope } from "../src/watch-scope.mjs";
import { hierarchyRecipient } from "../src/hierarchy.mjs";
import { superProfiles } from "../src/super-role.mjs";
import { appendLedger } from "../src/ledger.mjs";
import { createReadAhead } from "../src/read-ahead.mjs";
import { createWatchMailReader } from "../src/watch-mail-reader.mjs";
import { createWatchStoreReaders } from "../src/watch-store-cache.mjs";
import { watchResponsibility } from "../src/watch-report.mjs";
import { runWatch } from "../src/watch-runner.mjs";
import { SupervisorHealth } from "../src/watch-supervisor-health.mjs";
import { WorkStore } from "../src/work-store.mjs";

// 실행 발령이 있는 열린 업무는 {감시 범위, 이전 세대 목록} 중 정확히 하나에 나온다.
const exactlyOne = (s) => {
  const { scopeRoles, previous } = surfaces(s);
  assert.equal(Number(scopeRoles.length > 0) + Number(previous.length > 0), 1, JSON.stringify({ scopeRoles, previous }));
  return { scopeRoles, previous };
};

test("재현: 새 대화 세대 × 같은 owner 재배정 × 과거 turnOwner — 감시와 이전 세대 목록 양쪽에서 빠지지 않는다", () => {
  const s = scenario({ run: ({ start, update }) => {
    start("r-감독"); update({ turnOwner: "r-감독" }); start("r-감독"); update({ owner: "r-감독" });
  } });
  const w = s.work;
  assert.equal(w.ownedAt, w.history.at(-1).ownerAssignedAt, "ownedAt은 재배정 시각이다");
  assert.ok(Date.parse(w.ownedAt) > Date.parse(w.turnAt), "재배정이 과거 차례보다 늦다");
  assert.equal(currentResponsibility(w, parents).since, w.ownedAt, "늦은 쪽(재배정)이 책임 시각");
  const { scopeRoles } = exactlyOne(s);
  assert.ok(scopeRoles.includes("r-감독"), "감독 응답 감시 범위에 든다");
  const idle = idleWorkEntries(s.works, s.cards, parents);
  assert.deepEqual(idle.map((e) => [e.role, e.ownedAt]), [["r-감독", w.ownedAt]]);
  const states = new Map(["r-슈퍼", "r-감독", "r-작업자"].map((r) => [`kadan-${r}`, { alive: true, digest: "same", unchangedMs: 3600e3 }]));
  const alerts = assessSupervisorIdle(s.entries, states, Date.now() + 3600e3, 60e3, null, parents,
    { works: s.works, cards: s.cards, waits: [], peerEntries: s.entries }).filter((a) => a.kind === "놀고 있음");
  assert.ok(alerts.some((a) => a.idleItems?.own?.includes("work:r/w1")), "유휴 감시 대상에도 든다");
});

test("성질: 어떤 상황에서도 정확히 하나에 나온다", () => {
  const cases = {
    "같은 이름 재배정 뒤 새 세대": [({ start, update }) => { start("r-감독"); update({ turnOwner: "r-감독" }); start("r-감독"); update({ owner: "r-감독" }); }, "scope"],
    "차례≠owner, owner가 옛 세대": [({ start, update }) => { start("r-슈퍼"); start("r-슈퍼"); update({ turnOwner: "r-감독" }); }, "scope"],
    "차례≠owner, 차례가 옛 세대": [({ start, update }) => { update({ turnOwner: "r-감독" }); start("r-감독"); start("r-감독"); }, "scope"],
    "차례≠owner, 둘 다 옛 세대": [({ start, update }) => { update({ turnOwner: "r-감독" }); start("r-감독"); start("r-감독"); start("r-슈퍼"); start("r-슈퍼"); }, "previous"],
    "평범한 현재": [() => {}, "scope"],
    "차례=작업자": [({ update }) => update({ turnOwner: "r-작업자" }), "scope"],
    "차례=작업자, 그 작업자가 새 세대": [({ start, update }) => { update({ turnOwner: "r-작업자" }); start("r-작업자"); start("r-작업자"); }, "scope"],
    "owner가 옛 세대(차례 없음)": [({ start }) => { start("r-감독"); start("r-감독"); }, "previous"],
  };
  for (const [name, [run, expected]] of Object.entries(cases)) {
    const { scopeRoles, previous } = exactlyOne(scenario({ owner: name.startsWith("차례≠owner") ? "r-슈퍼" : "r-감독", run }));
    assert.equal(scopeRoles.length > 0 ? "scope" : "previous", expected, `${name}: ${JSON.stringify({ scopeRoles, previous })}`);
  }
});

test("작업자 차례: 응답 점검 대상은 감독뿐이고, 그 작업자를 stop해도 죽음 경보가 없다. owner 감독은 범위에 남는다", () => {
  const s = scenario({ run: ({ update }) => update({ turnOwner: "r-작업자" }) });
  assert.deepEqual(currentResponsibility(s.work, parents), { role: "r-감독", since: s.work.ownedAt });
  assert.deepEqual(responsibilityTargets(s.work, parents).map((t) => t.role), ["r-감독"]);
  const scope = buildSupervisorScope(s.cards, s.entries, parents, s.works);
  assert.ok(scope.sessions.has("kadan-r-감독"));
  assert.ok(!scope.sessions.has("kadan-r-작업자"), "작업자는 응답 점검 대상이 아니다");
  // 작업자를 stop한 상태(세션 없음)를 관찰로 넣는다.
  const observations = new Map([["kadan-r-작업자", { alive: false }], ["kadan-r-감독", { alive: true, pid: 1, expectedPid: 1, screen: "ok", startedAt: new Date().toISOString() }],
    ["kadan-r-슈퍼", { alive: true, pid: 2, expectedPid: 2, screen: "ok", startedAt: new Date().toISOString() }]]);
  const { alerts } = new SupervisorHealth().select({ scope, observations, entries: s.entries, cards: s.cards, now: Date.now(), enabled: false });
  assert.deepEqual(alerts.filter((a) => a.id === "supervisor-health:kadan-r-작업자"), []);
});

test("차례가 owner와 다른 감독이면 지금처럼 그 감독과 차례 시각이다", () => {
  const s = scenario({ run: ({ update }) => update({ turnOwner: "r-감독" }), owner: "r-슈퍼" });
  assert.deepEqual(currentResponsibility(s.work, parents), { role: "r-감독", since: s.work.turnAt });
  assert.deepEqual(responsibilityTargets(s.work, parents).map((t) => t.role), ["r-슈퍼", "r-감독"]);
});

// KDN-TODO-255: 아직 하위가 없는 새 감독이 차례를 받으면 감시가 그 차례를 버리고 옛 책임 감독의 할 일로 셌다.
const tree = new Map([...parents, ["r-새감독", "r-슈퍼"]]);
const idleOf = (s, use, profiles) => assessSupervisorIdle(buildSupervisorScope(s.cards, s.entries, use, s.works).entries,
  new Map([...use.keys()].map((r) => [`kadan-${r}`, { alive: true, digest: "same", unchangedMs: 3600e3 }])),
  Date.now() + 3600e3, 60e3, null, use,
  { works: s.works, cards: s.cards, peerEntries: s.entries, profiles }).filter((a) => a.kind === "놀고 있음");
const turnTo = (role, roleProfile, owner = "r-감독") => scenario({ owner, run: ({ start, update }) => {
  start(role, roleProfile ? { roleProfile } : {}); update({ turnOwner: role });
} });

test("하위 없는 감독·슈퍼감독 프로필이 차례를 받으면 감시 범위·이전 세대·놀고 있음이 모두 그 감독을 책임자로 본다", () => {
  for (const profile of ["conductor", "super"]) {
    const s = turnTo("r-새감독", profile), profiles = superProfiles(s.entries);
    assert.equal(currentResponsibility(s.work, tree, null, profiles).role, "r-새감독", profile);
    assert.deepEqual(responsibilityTargets(s.work, tree, null, profiles).map((t) => t.role), ["r-감독", "r-새감독"]);
    assert.deepEqual(surfaces(s, tree), { scopeRoles: ["r-감독", "r-새감독", "r-슈퍼"], previous: [] });
    const alerts = idleOf(s, tree, () => profiles);
    assert.ok(alerts.find((a) => a.role === "r-새감독")?.idleItems.own.includes("work:r/w1"), "새 감독 본인의 할 일이다");
    for (const a of alerts.filter((x) => x.role !== "r-새감독")) assert.ok(!a.idleItems.own.includes("work:r/w1"), a.role);
  }
  // 책임이 새 감독의 앞 세대에 붙었으면 owner만 범위에 남는다.
  const s = scenario({ run: ({ start, update }) => {
    start("r-새감독", { roleProfile: "conductor" }); update({ turnOwner: "r-새감독" });
    start("r-새감독", { roleProfile: "conductor" });
  } });
  assert.ok(!surfaces(s, tree).scopeRoles.includes("r-새감독"));
});

test("작업자·검수자·자유 세션·프로필 없음·관계표 미등록은 차례를 받아도 지금처럼 owner가 책임자다", () => {
  for (const profile of ["worker", "reviewer", "secretary", null]) {
    const s = turnTo("r-새감독", profile), profiles = superProfiles(s.entries);
    assert.equal(currentResponsibility(s.work, tree, null, profiles).role, "r-감독", String(profile));
    assert.ok(!surfaces(s, tree).scopeRoles.includes("r-새감독"), String(profile));
  }
  // 자유 세션은 업무 저장소가 차례를 거절하므로(solo-guard) 판정 함수에 직접 넣어 본다.
  const solo = { ...turnTo("r-새감독", "worker").work };
  assert.equal(currentResponsibility(solo, tree, null, new Map([["r-새감독", "solo"]])).role, "r-감독");
  const s = turnTo("r-밖감독", "conductor");
  assert.equal(currentResponsibility(s.work, tree, null, superProfiles(s.entries)).role, "r-감독");
});

test("프로필은 하위 없는 차례를 볼 때만 읽는다", () => {
  const never = () => assert.fail("프로필을 읽었다");
  const s = scenario({ owner: "r-슈퍼", run: ({ update }) => update({ turnOwner: "r-감독" }) });
  assert.equal(currentResponsibility(s.work, tree, null, never).role, "r-감독");
});

// 상위 감독이 살아 있는 정상 경로와 기본 설정(--user-notify 꺼짐) 기준이다. 상위가 모두 꺼져 있으면 다른 감독처럼 @user로 올라간다.
test("상위가 살아 있는 기본 설정: 최상위를 새로 점검 범위에 넣지 않고, 새 책임자의 2단 알림은 직속 상위 감독에게 간다", () => {
  // 하위 없는 최상위가 차례여도 감시 범위·할 일은 프로필을 모를 때와 같다.
  const top = new Map([...parents, ["r-새슈퍼", "@user"]]);
  const s = turnTo("r-새슈퍼", "super"), profiles = superProfiles(s.entries);
  assert.equal(currentResponsibility(s.work, top, null, profiles).role, "r-감독");
  assert.ok(!surfaces(s, top).scopeRoles.includes("r-새슈퍼"));
  assert.deepEqual(idleOf(s, top, profiles), idleOf(s, top, null));
  // 다른 최상위 아래의 새 감독이 차례를 받아도 그 최상위는 이 업무 때문에 새로 점검하지 않는다.
  const other = new Map([...top, ["r-새감독", "r-새슈퍼"]]);
  const away = turnTo("r-새감독", "conductor");
  assert.deepEqual(surfaces(away, other).scopeRoles, ["r-감독", "r-새감독", "r-슈퍼"]);
  // 2단(상위에게) 수신자로 센 사용자 알림 수: 고친 뒤가 고치기 전(프로필 없음)보다 많지 않다.
  const live = new Set([...tree.keys()].map((r) => `kadan-${r}`));
  const toUser = (alerts) => alerts.filter((a) => a.stage === 2 && hierarchyRecipient(a.role, tree, live) === "@user").map((a) => a.role);
  for (const owner of ["r-감독", "r-슈퍼"]) {
    const w = turnTo("r-새감독", "conductor", owner);
    const before = toUser(idleOf(w, tree, null)), after = toUser(idleOf(w, tree, superProfiles(w.entries)));
    assert.ok(after.length <= before.length, JSON.stringify({ owner, before, after }));
    assert.equal(hierarchyRecipient("r-새감독", tree, live), "r-슈퍼");
  }
});

test("감시기 전체 순회(모두 살아 있음·기본 설정): 하위 없는 새 감독의 차례는 본인·상위에게만 알리고 @user 경보는 프로필이 없을 때보다 늘지 않는다", async () => {
  const run = async (roleProfile) => {
    const s = turnTo("r-새감독", roleProfile), epoch = Date.now(), sent = [], rows = [];
    let minute = 0;
    const controller = new AbortController();
    const live = [...tree.keys()].map((role) => ({ session: `kadan-${role}`, pid: 1, alive: true }));
    const starts = [...tree.keys()].map((role) => ({ kind: "start", role, session: `kadan-${role}`, panePid: 1,
      t: new Date(epoch - 60e3).toISOString(), ...(role === "r-새감독" && roleProfile ? { roleProfile } : {}) }));
    const cards = s.cards.map((c) => ({ ...c, status: "done" }));
    await runWatch({ signal: controller.signal, intervalMs: 60_000, stallN: 1000, idleMs: 15 * 60_000, parents: tree,
      routes: new Map(), superRole: null, now: () => epoch + minute * 60_000,
      floor: { list: () => live, read: () => "멈춘 화면", alive: () => true },
      readEntries: () => [...starts, ...s.entries.filter((e) => e.kind !== "start"), ...rows], readCards: () => cards, readWorks: () => s.works,
      sendAlert: (role, message) => { sent.push([role, String(message)]); return { ok: true }; },
      sendNudge: (role, message) => { sent.push([role, String(message)]); return { ok: true }; },
      record: (e) => rows.push({ ...e, t: new Date(epoch + minute * 60_000).toISOString() }),
      spawn: () => ({ status: 0, stdout: "" }), print: () => {},
      sleep: async () => { await setImmediate(); if (++minute >= 50) controller.abort(); } });
    const idle = sent.filter(([, message]) => /놀고 있음/.test(message));
    return { self: idle.filter(([role]) => role === "r-새감독").length, boss: idle.filter(([role]) => role === "r-감독").length,
      user: rows.filter((e) => e.kind === "alert" && e.recipient === "@user").length };
  };
  const before = await run(null), after = await run("conductor");
  assert.equal(before.self, 0);
  assert.ok(after.self >= 1, JSON.stringify({ before, after }));
  assert.ok(before.boss >= 1 && after.boss === 0, JSON.stringify({ before, after }));
  assert.ok(after.user <= before.user, JSON.stringify({ before, after }));
});

// 감독 점검 요청은 감시기의 원장 손잡이로, 보고 접수는 watch-report 명령의 원장 배열로 책임 지문을 낸다. 갈리면 보고가 버려진다.
test("하위 없는 새 감독의 차례도 감시기와 watch-report 명령이 같은 책임 지문을 낸다", () => {
  for (const profile of ["conductor", "worker"]) {
    const s = turnTo("r-새감독", profile);
    for (const role of ["r-감독", "r-슈퍼"]) appendLedger({ kind: "start", role, session: `kadan-${role}`, panePid: "1" }, s.home);
    const stores = createWatchStoreReaders(s.home), reader = createWatchMailReader(s.home, null, { readCards: stores.cards.read });
    const cards = stores.cards.read();
    const watch = reader.project(reader.readEntries(), cards), command = createReadAhead(s.home).readEntries();
    assert.equal(superProfiles(watch).get("r-새감독"), profile);
    const scope = (entries) => [...buildSupervisorScope(cards, entries, tree, s.works).sessions].sort();
    assert.deepEqual(scope(watch), scope(command));
    assert.equal(scope(watch).includes("kadan-r-새감독"), profile === "conductor");
    for (const role of ["r-새감독", "r-감독", "r-슈퍼"]) {
      const print = (entries) => watchResponsibility(role, cards, entries, tree, "supervisor-health", s.works);
      if (role !== "r-새감독" || profile === "conductor") assert.ok(print(watch), `${profile} ${role}`);
      assert.equal(print(watch), print(command), `${profile} ${role}`);
    }
  }
});

// 검수 7e7f764b-2: 프로필만으로 넣은 새 감독의 사슬은 최상위를 빼는데, 그 중간 감독을 "이미 다 넣은 역할"로 읽어 질문의 최상위까지 빠졌다.
test("새 감독의 차례로 중간 감독이 먼저 들어와도, 그 감독이 받은 질문은 최상위까지 점검 범위에 넣는다", () => {
  const branch = new Map([...parents, ["qa-top", "@user"], ["qa-mid", "qa-top"], ["r-new", "qa-mid"]]);
  const s = turnTo("r-new", "conductor");
  const starts = [["qa-mid", "conductor"], ["qa-top", "super"]].map(([role, roleProfile]) => ({ kind: "start", role,
    session: `kadan-${role}`, panePid: 1, roleProfile, t: new Date(Date.now() - 60e3).toISOString() }));
  const ask = (mailId, by = "r-new", role = "qa-mid") => ({ kind: "send", mailId, by, role, session: `kadan-${role}`,
    transport: "mailbox", expectReply: true, t: new Date().toISOString() });
  const entries = (...asked) => [...starts, ...s.entries, ...asked];
  const roles = (list, works) => [...buildSupervisorScope(s.cards, list, branch, works).sessions].map((x) => x.slice(6)).sort();
  assert.deepEqual(roles(entries(ask("q1")), []).filter((r) => r.startsWith("qa-")), ["qa-mid", "qa-top"], "질문만");
  assert.deepEqual(roles(entries(), s.works), ["qa-mid", "r-new", "r-감독", "r-슈퍼"], "업무만: 최상위는 새로 넣지 않는다");
  assert.deepEqual(roles(entries(ask("q1")), s.works), ["qa-mid", "qa-top", "r-new", "r-감독", "r-슈퍼"], "질문과 업무");
  // 질문이 오가도 이미 범위에 든 중간 감독의 책임 지문은 그대로다(진행 중인 관찰을 버리지 않는다).
  const print = (role, list) => watchResponsibility(role, s.cards, list, branch, "supervisor-health", s.works);
  assert.ok(print("qa-mid", entries()));
  assert.equal(print("qa-mid", entries(ask("q1"))), print("qa-mid", entries()));
  assert.equal(print("qa-mid", entries(ask("q1"), ask("q2"))), print("qa-mid", entries()));
  // 최상위가 다른 일로 이미 다 들어 있으면 질문이 그 지문을 바꾸지 않는다.
  const joined = new Map([...parents, ["qa-mid", "r-슈퍼"], ["r-new", "qa-mid"]]);
  const top = (list) => watchResponsibility("r-슈퍼", s.cards, list, joined, "supervisor-health", s.works);
  const began = { ...starts[1], role: "r-슈퍼", session: "kadan-r-슈퍼" };
  assert.ok(top(entries(began)));
  assert.equal(top(entries(began, ask("q1"))), top(entries(began)));
});

// 검수 7e7f764b-3: 하위 없는 감독이 가진 업무의 몫이, 무관한 다른 업무가 있느냐에 따라 상위와 본인 사이를 오갔다.
test("하위 없는 감독이 가진 업무의 몫은 다른 업무가 더해져도 바뀌지 않는다", () => {
  const states = new Map([...tree.keys()].map((r) => [`kadan-${r}`, { alive: true, digest: "same", unchangedMs: 3600e3 }]));
  const owners = (s, works, extra = []) => {
    const alerts = assessSupervisorIdle(extra, states, Date.now() + 3600e3, 60e3, null, tree,
      { works, cards: s.cards, peerEntries: s.entries, profiles: superProfiles(s.entries) });
    return { of: (id) => alerts.filter((a) => a.idleItems?.own.includes(id)).map((a) => a.role), alerts };
  };
  for (const [profile, holder] of [["conductor", "r-새감독"], ["super", "r-새감독"], ["worker", "r-슈퍼"], [null, "r-슈퍼"]]) {
    const s = turnTo("r-새감독", profile, "r-새감독");
    const w2 = { ...s.work, key: "r/w2", owner: "r-감독", executions: [] };
    assert.deepEqual(owners(s, s.works).of("work:r/w1"), [holder], `${profile} 단독`);
    assert.deepEqual(owners(s, [...s.works, w2]).of("work:r/w1"), [holder], `${profile} 다른 업무 추가`);
    assert.deepEqual(owners(s, [...s.works, w2]).of("work:r/w2"), [profile === "conductor" || profile === "super" ? "r-새감독" : "r-감독"]);
    // owner인 업무는 예전처럼 상위 사슬 끝까지 점검 범위에 든다.
    assert.deepEqual(surfaces(s, tree).scopeRoles, ["r-새감독", "r-슈퍼"], String(profile));
  }
  // 새 감독이 받은 발령(카드)의 몫은 지금처럼 직속 상위다. 업무가 함께 있어도 옮겨 가거나 상위를 "하위"로 세지 않는다.
  const s = turnTo("r-새감독", "conductor", "r-새감독");
  const card = { kind: "send", role: "r-새감독", taskId: "r/card", t: s.work.at };
  const both = owners(s, s.works, [card]);
  assert.deepEqual([owners(s, [], [card]).of("r/card"), both.of("r/card"), both.of("work:r/w1")], [["r-슈퍼"], ["r-슈퍼"], ["r-새감독"]]);
  assert.deepEqual(both.alerts.find((a) => a.role === "r-새감독").lower, {});
  // 관찰 상태가 없어도 몫은 그대로 본인이다. 상위 몫으로 넘기면 최상위의 할 일이 돼 @user에게 올라간다(검수 8952c95b-1).
  states.delete("kadan-r-새감독");
  assert.deepEqual(owners(s, s.works).alerts.map((a) => [a.role, a.kind]), [["r-새감독", "모름"]]);
});

// 검수 8952c95b-1: 관찰 밖 새 감독에게 차례를 넘긴 미발령 업무가 최상위 몫이 되면, 모두 살아 있어도 30분 뒤 kyle에게 올라갔다.
test("감시기 40분 순회(모두 살아 있음·기본 설정): 미발령 업무의 차례가 새 감독에게 있어도 사용자 알림은 0건이다", async () => {
  assert.equal(process.env.KADAN_NOTIFY, "off");
  const run = async ({ profile = "conductor", second = true, observed = false }) => {
    const s = scenario({ run: ({ start, update }) => {
      start("r-새감독", { roleProfile: profile }); update({ turnOwner: observed ? "r-새감독" : "r-감독" });
    } });
    const store = new WorkStore(s.home);
    if (second) {
      const w = store.create({ key: "r/w2", owner: "r-감독", title: "t", scope: "s", goal: "g", acceptance: "a", repoPath: s.home, by: "사람" });
      store.change(w.key, "update", { turnOwner: "r-새감독" }, { revision: w.revision, by: "사람", note: "차례" });
    }
    const works = store.list(), epoch = Date.now(), sent = [], rows = [], controller = new AbortController();
    const at = (ms) => new Date(epoch + ms).toISOString();
    const profiles = { "r-슈퍼": "super", "r-감독": "conductor", "r-작업자": "worker", "r-새감독": profile };
    const live = [...tree.keys()].map((role) => ({ session: `kadan-${role}`, pid: 1, alive: true }));
    const cards = s.cards.map((c) => ({ ...c, status: "done" }));
    const initial = [...[...tree.keys()].map((role) => ({ kind: "start", role, session: `kadan-${role}`, panePid: 1,
      roleProfile: profiles[role], t: at(-120e3) })), ...s.entries.filter((e) => e.kind !== "start"),
    { kind: "done", role: "r-작업자", taskId: s.execution, executionKey: s.execution, result: "ok", t: at(0) }];
    assert.equal(buildSupervisorScope(cards, initial, tree, works).sessions.has("kadan-r-새감독"), observed);
    const sink = path.join(s.home, "sink.jsonl"), before = process.env.KADAN_TEST_NOTIFY_SINK;
    const capture = (role, message) => { sent.push([role, String(message)]); return { ok: true }; };
    let minute = 0;
    process.env.KADAN_TEST_NOTIFY_SINK = sink;
    try {
      await runWatch({ signal: controller.signal, intervalMs: 60e3, stallN: 1000, idleMs: 15 * 60e3, parents: tree,
        routes: new Map(), superRole: null, now: () => epoch + minute * 60e3, home: s.home,
        floor: { list: () => live, read: () => "멈춘 화면", alive: () => true },
        readEntries: () => [...initial, ...rows], readCards: () => cards, readWorks: () => works,
        sendAlert: capture, sendNudge: capture, record: (e) => rows.push({ ...e, t: at(minute * 60e3) }),
        spawn: () => ({ status: 0, stdout: "" }), print: () => {},
        sleep: async () => { await setImmediate(); if (++minute >= 40) controller.abort(); } });
    } finally {
      if (before === undefined) delete process.env.KADAN_TEST_NOTIFY_SINK; else process.env.KADAN_TEST_NOTIFY_SINK = before;
    }
    return { notices: fs.existsSync(sink) ? fs.readFileSync(sink, "utf8").trim().split("\n") : [],
      user: rows.filter((e) => e.kind === "alert" && !e.resolved && e.recipient === "@user").map((e) => e.id),
      nudged: [...new Set(sent.filter(([, m]) => m.includes("놀고 있음") && m.includes("work:r/w")).map(([role]) => role))] };
  };
  for (const [name, options] of [["미발령 업무 없음", { second: false }], ["작업자 차례의 미발령 업무", { profile: "worker" }],
    ["관찰 중인 새 감독의 차례", { observed: true }], ["관찰 밖 새 감독의 차례", {}]]) {
    const { notices, user, nudged } = await run(options);
    assert.deepEqual({ notices, user }, { notices: [], user: [] }, name);
    assert.ok(nudged.includes(options.observed ? "r-새감독" : "r-감독"), `${name}: 실제로 놀고 있음을 본 장면이다 ${nudged}`);
  }
});
