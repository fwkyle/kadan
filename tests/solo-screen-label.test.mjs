// 자유 세션(solo) 표시(2026-12-23 [kyle] K5 A): 원장 → 현황 응답(live·lastRuns의 profile) → 전략 맵 종류, 그리고 역할 나무 글자.
import "./helpers/isolated-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CardStore } from "../src/card-store.mjs";
import { buildCardCenter } from "../src/card-center.mjs";
import { buildTree, renderTree } from "../src/cli-tree.mjs";
import { appendLedger, readLedger } from "../src/ledger.mjs";
import { createDatabase, writeStorageMarker } from "../src/storage.mjs";
import { dashboardData } from "../src/dashboard-api.mjs";
import { lastRuns } from "../src/dashboard/summary.mjs";

const now = Date.now();
const at = (hoursAgo) => new Date(now - hoursAgo * 3_600_000).toISOString();
const start = (role, roleProfile, more = {}) => ({ kind: "start", role, session: `kadan-${role}`, panePid: "7", cmd: "claude --model sonnet",
  harness: "claude", model: "sonnet", by: "사람", t: at(9), ...(roleProfile ? { roleProfile } : {}), ...more });
const stop = (role, sleep) => ({ kind: "stop", role, session: `kadan-${role}`, by: "사람", t: at(3), ...(sleep ? { sleep: true } : {}) });
const alive = (...roles) => Object.fromEntries(roles.map((role) => [`kadan-${role}`, { session: `kadan-${role}`, alive: true, pid: "7" }]));

test("원장에서 지도까지: 산 solo·잠든 solo는 '자유 세션', 프로필 없는 잠든 역할은 예전대로, 꺼진 solo는 싣지 않는다", async () => {
  const { buildMap, KIND_LABEL } = await import("../gui/src/strategy-map.ts");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kadan-solo-label-"));
  createDatabase(home);
  writeStorageMarker(home, "sqlite");
  const file = path.join(home, "hierarchy.json");
  fs.writeFileSync(file, JSON.stringify({ "판-가": "@user" }));
  const cards = new CardStore(home);
  for (const entry of [
    { kind: "hierarchy-loaded", path: file, by: "watch", t: at(10) },
    start("판-가", "super"), start("메모-산", "solo"), start("메모-잠", "solo"), start("일반-잠"), start("메모-끔", "solo"),
    stop("메모-잠", true), stop("일반-잠", true), stop("메모-끔"),
  ]) appendLedger(entry, home);
  const entries = readLedger(home), tree = buildTree(entries, alive("판-가", "메모-산"), []);
  const data = dashboardData({
    home, collectedAt: new Date(now).toISOString(), centerError: null, entries, ledgerLines: entries.length,
    center: buildCardCenter({ cards: cards.list(), entries, tree, runtimeKnown: true, now }),
    registeredWorks: [], resources: null, resourceError: "격리 시험", tree, decisions: [],
  }, new URL("http://local/api/dashboard/status"));
  assert.deepEqual([...data.sleeping].sort(), ["메모-잠", "일반-잠"]);
  assert.equal(data.live.find((s) => s.role === "메모-산").profile, "solo");
  assert.deepEqual(data.lastRuns, {
    "메모-잠": { harness: "claude", model: "sonnet", profile: "solo" }, "일반-잠": { harness: "claude", model: "sonnet" },
  }, "잠든 역할만 더해진다. 관계표에 없는 꺼진 과거 역할로 넓히지 않는다");
  const map = buildMap({ hierarchy: data.hierarchy, rows: data.rows, live: data.live, alerts: data.alerts, lastRuns: data.lastRuns,
    stopped: data.stopped, sleeping: data.sleeping, held: data.held });
  assert.deepEqual(map.bases.map((b) => [b.id, b.units.map((u) => [u.role, KIND_LABEL[u.kind], u.state])]), [
    ["판-가", [["판-가", "슈퍼감독", "idle"]]],
    ["관계표 밖", [["메모-산", "자유 세션", "idle"], ["메모-잠", "자유 세션", "sleeping"], ["일반-잠", "작업자·검수자", "sleeping"]]],
  ]);
});

test("lastRuns: sleeping이 없거나 null이면 예전과 같고, 실행 기록이 없는 잠든 solo도 프로필은 싣는다", () => {
  const role = (name, more) => ({ role: name, life: { state: "dead" }, harness: "모름", model: "모름", ...more });
  const center = { runtimeKnown: true, cards: [], roles: [role("메모", { roleProfile: "solo" }), role("빈손", {}),
    { ...role("산", { roleProfile: "solo" }), life: { state: "alive" } }] };
  assert.deepEqual(lastRuns(center), {});
  assert.deepEqual(lastRuns(center, { sleeping: null }), {});
  assert.deepEqual(lastRuns(center, { sleeping: ["메모", "빈손", "산"] }), { "메모": { harness: null, model: null, profile: "solo" } });
});

test("역할 나무(kadan tree --legacy): solo 줄 끝에만 '자유 세션'이 붙고 다른 줄은 한 글자도 바뀌지 않는다", () => {
  const lines = (profile) => renderTree(buildTree([start("메모", profile), start("일반"), start("판-나", "worker")],
    alive("메모", "일반", "판-나"))).split("\n");
  const solo = lines("solo"), plain = lines(null);
  const changed = solo.map((line, i) => [line, plain[i]]).filter(([a, b]) => a !== b);
  assert.equal(solo.length, plain.length);
  assert.equal(changed.length, 1);
  assert.equal(changed[0][0], changed[0][1] + "  자유 세션");
  assert.match(changed[0][0], /^  역할 메모 /);
  assert.ok(solo.some((line) => /^  역할 일반 +살아있음 PID일치  claude · sonnet · \S+$/.test(line)), solo.join("\n"));
});
