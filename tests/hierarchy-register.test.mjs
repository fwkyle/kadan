import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { activeHierarchyPath, isKadanToolCommand, registerRoleManually, registerStartedRole, reparentStartedRole } from "../src/hierarchy-register.mjs";
import { withHierarchyLock } from "../src/hierarchy-lock.mjs";
import { describeWoken } from "../src/commands/reopen.mjs";

function makeHome(table) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kadan-register-"));
  const hierarchyPath = path.join(home, "관계표.json");
  fs.writeFileSync(hierarchyPath, JSON.stringify(table, null, 2));
  const entries = [{ kind: "hierarchy-loaded", path: hierarchyPath }];
  return { home, hierarchyPath, entries };
}

const 기본표 = { "판-슈퍼감독": "@user", "판-감독": "판-슈퍼감독" };

test("만든 감독을 상위로 적고 기존 줄은 그대로 둔다", () => {
  const { home, hierarchyPath, entries } = makeHome(기본표);
  const result = registerStartedRole({ role: "판-사진-작업자", creator: "판-감독", home, entries });
  assert.equal(result.registered, true);
  assert.equal(result.parent, "판-감독");
  const saved = JSON.parse(fs.readFileSync(hierarchyPath, "utf8"));
  assert.deepEqual(saved, { ...기본표, "판-사진-작업자": "판-감독" });
});

test("이미 있는 역할의 상위는 덮어쓰지 않는다", () => {
  const { home, hierarchyPath, entries } = makeHome({ ...기본표, "판-작업자": "판-슈퍼감독" });
  const result = registerStartedRole({ role: "판-작업자", creator: "판-감독", home, entries });
  assert.equal(result.registered, false);
  assert.equal(result.reason, "이미 등록됨");
  assert.equal(JSON.parse(fs.readFileSync(hierarchyPath, "utf8"))["판-작업자"], "판-슈퍼감독");
});

test("사람이 직접 띄우면 적지 않는다", () => {
  const { home, hierarchyPath, entries } = makeHome(기본표);
  for (const creator of ["사람", "watch", null]) {
    assert.equal(registerStartedRole({ role: "판-작업자", creator, home, entries }).registered, false);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(hierarchyPath, "utf8")), 기본표);
});

test("상위가 관계표에 없으면 끊긴 줄을 만들지 않는다", () => {
  const { home, hierarchyPath, entries } = makeHome(기본표);
  const result = registerStartedRole({ role: "판-작업자", creator: "모르는-감독", home, entries });
  assert.equal(result.registered, false);
  assert.match(result.reason, /관계표에 없음/);
  assert.deepEqual(JSON.parse(fs.readFileSync(hierarchyPath, "utf8")), 기본표);
});

test("감시기 관계표를 모르거나 파일이 깨졌으면 건너뛴다", () => {
  const { home } = makeHome(기본표);
  assert.equal(registerStartedRole({ role: "판-작업자", creator: "판-감독", home, entries: [] }).registered, false);
  const broken = path.join(home, "깨진.json");
  fs.writeFileSync(broken, "{");
  const result = registerStartedRole({
    role: "판-작업자",
    creator: "판-감독",
    home,
    entries: [{ kind: "hierarchy-loaded", path: broken }],
  });
  assert.equal(result.registered, false);
  assert.match(result.reason, /읽지 못함/);
});

test("다른 등록이 진행 중이면 건드리지 않는다", () => {
  const { home, hierarchyPath, entries } = makeHome(기본표);
  const lockPath = path.join(home, "hierarchy-register.lock");
  fs.writeFileSync(lockPath, "");
  const result = registerStartedRole({ role: "판-작업자", creator: "판-감독", home, entries, lockWaitMs: 200 });
  assert.equal(result.registered, false);
  assert.equal(result.reason, "다른 등록이 진행 중");
  // 관계표를 찾았는데 못 적었으므로 hierarchyPath가 있어야 start·reopen이 경고한다(2026-12-18).
  assert.equal(result.hierarchyPath, hierarchyPath);
  const manual = registerRoleManually({ role: "판-수동", parent: "판-감독", home, entries, lockWaitMs: 50 });
  assert.deepEqual(manual, { registered: false, reason: "다른 등록이 진행 중", hierarchyPath });
  const moved = reparentStartedRole({ role: "판-감독", parent: "@user", home, entries, lockWaitMs: 50 });
  assert.deepEqual(moved, { changed: false, reason: "다른 등록이 진행 중", hierarchyPath });
  const errors = [];
  describeWoken("판-작업자", { session: "kadan-판-작업자", harness: "claude", model: "m", conversation: "c",
    window: "none", storedChecked: true, pending: [], registration: result },
  { out: () => {}, err: line => errors.push(line) });
  assert.deepEqual(errors, ["감시 등록 안 됨(다른 등록이 진행 중) — 알림 수신자를 직접 확인하라"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(hierarchyPath, "utf8")), 기본표);
  fs.unlinkSync(lockPath);
  assert.equal(registerStartedRole({ role: "판-작업자", creator: "판-감독", home, entries }).registered, true);
});

test("동시 시작으로 잠금이 짧게 겹치면 기다렸다가 등록한다", async () => {
  const { home, hierarchyPath, entries } = makeHome(기본표);
  const lockPath = path.join(home, "hierarchy-register.lock");
  fs.writeFileSync(lockPath, "");
  // 300ms 뒤 잠금을 푸는 별도 프로세스 — 등록은 그동안 잠금을 다시 시도한다.
  const releaser = spawn(process.execPath, [
    "-e",
    `setTimeout(() => { try { require("node:fs").unlinkSync(${JSON.stringify(lockPath)}); } catch {} }, 300)`,
  ]);
  const startedAt = Date.now();
  const result = registerStartedRole({ role: "판-작업자", creator: "판-감독", home, entries, lockWaitMs: 2000 });
  await new Promise((resolve) => releaser.once("exit", resolve));
  assert.equal(result.registered, true);
  assert.equal(result.parent, "판-감독");
  assert.ok(Date.now() - startedAt >= 250, "잠금이 풀릴 때까지 기다렸어야 한다");
  assert.equal(JSON.parse(fs.readFileSync(hierarchyPath, "utf8"))["판-작업자"], "판-감독");
});

test("사람이 직접 띄운 역할을 수동으로 등록한다", () => {
  const { home, hierarchyPath, entries } = makeHome(기본표);
  const top = registerRoleManually({ role: "비서", parent: "@user", home, entries });
  assert.equal(top.registered, true);
  assert.equal(top.parent, "@user");
  const under = registerRoleManually({ role: "판-임시작업자", parent: "판-감독", home, entries });
  assert.equal(under.registered, true);
  const saved = JSON.parse(fs.readFileSync(hierarchyPath, "utf8"));
  assert.equal(saved["비서"], "@user");
  assert.equal(saved["판-임시작업자"], "판-감독");
  // 같은 줄을 다시 넣거나 기존 줄을 고치지는 않는다.
  assert.equal(registerRoleManually({ role: "비서", parent: "판-감독", home, entries }).registered, false);
  assert.equal(JSON.parse(fs.readFileSync(hierarchyPath, "utf8"))["비서"], "@user");
  // 표에 없는 상위나 잘못된 이름은 거부한다.
  assert.equal(registerRoleManually({ role: "판-작업자", parent: "모르는-감독", home, entries }).registered, false);
  for (const [role, parent] of [["띄 어", "판-감독"], ["@user", "판-감독"], ["", "판-감독"], ["판-작업자", ""]]) {
    assert.equal(registerRoleManually({ role, parent, home, entries }).registered, false, JSON.stringify([role, parent]));
  }
  assert.equal(JSON.parse(fs.readFileSync(hierarchyPath, "utf8"))["판-작업자"], undefined);
});

test("마지막으로 읽힌 관계표를 현재 경로로 본다", () => {
  assert.equal(activeHierarchyPath([]), null);
  assert.equal(
    activeHierarchyPath([
      { kind: "hierarchy-loaded", path: "/옛/표.json" },
      { kind: "start", role: "판-작업자" },
      { kind: "hierarchy-loaded", path: "/새/표.json" },
    ]),
    "/새/표.json"
  );
});

test("카단 감시기·대시보드 세션은 관계표에 넣지 않는다(2026-09-23 실제 명령)", () => {
  for (const cmd of [
    "env -u KADAN_ROLE /opt/node/bin/kadan watch --profile /opt/kadan/watch-profile.json",
    "/usr/local/bin/node /opt/kadan/src/cli.mjs dashboard --port 8790",
    "kadan wall --port 8800",
    "KADAN_HOME=/tmp/x kadan watch",
  ]) {
    assert.equal(isKadanToolCommand(cmd), true, cmd);
    const { home, hierarchyPath, entries } = makeHome(기본표);
    const result = registerStartedRole({ role: "watch", creator: "판-감독", cmd, home, entries });
    assert.equal(result.registered, false, cmd);
    assert.equal(result.reason, "카단 운영 도구 세션");
    assert.deepEqual(JSON.parse(fs.readFileSync(hierarchyPath, "utf8")), 기본표);
  }
  for (const cmd of ["codex -p lite --model gpt-6-sol", "claude --model claude-opus-5-5", "kadan send 판-감독 hi", "node /x/other.mjs watch", undefined, "echo watch; kadan watch"]) {
    assert.equal(isKadanToolCommand(cmd), false, String(cmd));
  }
  const { home, entries } = makeHome(기본표);
  assert.equal(registerStartedRole({ role: "판-작업자", creator: "판-감독", cmd: "codex --model x", home, entries }).registered, true);
});

// 관계표가 심볼릭 링크일 때(2026-12-23): 링크 경로로 이름을 바꾸면 링크가 일반 파일로 바뀌어 원본과 갈라지고,
// 잠금 폴더도 인계·정리(실제 경로 기준)와 달라 서로 막지 못한다.
function linkedHome(table) {
  const { home, hierarchyPath: real } = makeHome(table);
  const linkDir = path.join(home, "링크자리");
  fs.mkdirSync(linkDir);
  const link = path.join(linkDir, "관계표.json");
  fs.symlinkSync(real, link);
  return { home, real, link, linkDir, entries: [{ kind: "hierarchy-loaded", path: link }] };
}
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));

test("심볼릭 링크 관계표: 등록·직접 추가·상위 변경 뒤에도 링크가 남고 원본 파일이 바뀐다", () => {
  const { home, real, link, linkDir, entries } = linkedHome({ ...기본표, "판-감독-2": "판-슈퍼감독" });
  const steps = [
    [() => registerStartedRole({ role: "판-작업자", creator: "판-감독", home, entries }).registered, "판-작업자", "판-감독"],
    [() => registerRoleManually({ role: "판-검수자", parent: "판-감독", home, entries }).registered, "판-검수자", "판-감독"],
    [() => reparentStartedRole({ role: "판-작업자", parent: "판-감독-2", home, entries }).changed, "판-작업자", "판-감독-2"],
  ];
  for (const [run, role, parent] of steps) {
    assert.equal(run(), true);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true, `${role}: 링크 유지`);
    assert.equal(readJson(real)[role], parent, `${role}: 원본 갱신`);
  }
  assert.deepEqual(fs.readdirSync(linkDir), ["관계표.json"], "링크 폴더에 임시·잠금 파일이 남지 않는다");
});

test("심볼릭 링크 관계표: 실제 경로 폴더의 잠금(인계·정리와 같은 잠금)을 쓰고, 링크 폴더의 잠금은 보지 않는다", () => {
  const { home, real, link, linkDir, entries } = linkedHome(기본표);
  const lock = path.join(path.dirname(real), "hierarchy-register.lock");
  fs.writeFileSync(lock, "");
  const busy = registerStartedRole({ role: "판-작업자", creator: "판-감독", home, entries, lockWaitMs: 0 });
  assert.deepEqual(busy, { registered: false, reason: "다른 등록이 진행 중", hierarchyPath: link });
  assert.deepEqual(readJson(real), 기본표);
  fs.unlinkSync(lock);
  fs.writeFileSync(path.join(linkDir, "hierarchy-register.lock"), "");
  assert.equal(registerStartedRole({ role: "판-작업자", creator: "판-감독", home, entries, lockWaitMs: 0 }).registered, true);
});

test("깨진 심볼릭 링크 관계표: 던지지 않고 이유와 경로를 돌려주며 아무 파일도 만들지 않는다", () => {
  const { home, real, link, linkDir, entries } = linkedHome(기본표);
  fs.renameSync(real, `${real}.moved`);
  const result = registerStartedRole({ role: "판-작업자", creator: "판-감독", home, entries, lockWaitMs: 0 });
  assert.equal(result.registered, false);
  assert.match(result.reason, /읽지 못함/);
  assert.equal(result.hierarchyPath, link, "경로가 있어야 start·wake가 경고한다");
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(fs.existsSync(real), false);
  assert.deepEqual(fs.readdirSync(linkDir), ["관계표.json"]);
});

// KDN-TODO-731: 잠금 파일을 못 만든 모든 이유가 "다른 등록이 진행 중"으로 보여 폴더 없음·권한 오류를 알 수 없었다.
test("잠금 파일이 이미 있을 때만 HIERARCHY_LOCKED이고, 그 밖의 오류는 실제 코드·원인·관계표 경로를 알린다", t => {
  const { home, hierarchyPath } = makeHome(기본표);
  const caught = file => { try { withHierarchyLock(file, () => assert.fail("잠금 없이 실행됨")); } catch (error) { return error; } };
  const lock = path.join(home, "hierarchy-register.lock");
  fs.writeFileSync(lock, "");
  assert.equal(caught(hierarchyPath).code, "HIERARCHY_LOCKED");
  fs.unlinkSync(lock);
  const missing = path.join(home, "없는 폴더", "관계표.json");
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (file, ...rest) => {
    if (file !== lock) return open(file, ...rest);
    throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  });
  for (const [file, code] of [[missing, "ENOENT"], [hierarchyPath, "EACCES"]]) {
    const error = caught(file);
    assert.equal(error.code, code);
    assert.match(error.message, new RegExp(code));
    assert.ok(error.message.includes(file), error.message);
  }
});

test("관계표 폴더가 없으면 등록·상위 변경은 던지거나 기다리지 않고 실제 원인과 경로를 돌려준다", () => {
  const { home } = makeHome(기본표);
  const missing = path.join(home, "없는 폴더", "관계표.json");
  const entries = [{ kind: "hierarchy-loaded", path: missing }];
  const startedAt = Date.now();
  const results = [
    registerRoleManually({ role: "판-작업자", parent: "판-감독", home, entries }),
    registerStartedRole({ role: "판-작업자", creator: "판-감독", home, entries }),
    reparentStartedRole({ role: "판-작업자", parent: "판-감독", home, entries }),
  ];
  assert.ok(Date.now() - startedAt < 1500, "잠금이 풀리기를 기다리지 않는다");
  for (const result of results) {
    assert.match(result.reason, /관계표 잠금 파일을 만들지 못함: ENOENT/);
    assert.ok(result.reason.includes(missing), result.reason);
    assert.equal(result.hierarchyPath, missing);
  }
  assert.deepEqual(results.map(r => r.registered ?? r.changed), [false, false, false]);
});

test("등록 작업 안에서 난 오류는 잠금 오류로 바꾸지 않고 그대로 올린다", () => {
  const { home, hierarchyPath } = makeHome(기본표);
  assert.throws(() => withHierarchyLock(hierarchyPath, () => { throw Object.assign(new Error("안쪽"), { code: "ENOENT" }); }), /^Error: 안쪽$/);
  assert.equal(fs.existsSync(path.join(home, "hierarchy-register.lock")), false);
});
