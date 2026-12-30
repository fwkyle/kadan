import "./helpers/isolated-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { attachWindowCwd } from "../src/commands/inspect.mjs";
import { ledgerHome, readLedger } from "../src/ledger.mjs";

test("attach 창은 역할의 시작 폴더로 연다", () => {
  assert.equal(attachWindowCwd({ cwd: "/work/kadan-worktrees/kyle/fix/x" }, "/caller"), "/work/kadan-worktrees/kyle/fix/x");
});

test("시작 기록이 없거나 폴더가 절대경로가 아니면 붙이는 쪽 폴더를 쓴다", () => {
  assert.equal(attachWindowCwd(null, "/caller"), "/caller");
  assert.equal(attachWindowCwd({ cwd: "relative/dir" }, "/caller"), "/caller");
  assert.equal(attachWindowCwd({}, "/caller"), "/caller");
});

import { openWindow } from "../src/floor-tmux.mjs";

const conflict = { status: 1, stdout: JSON.stringify({ ok: false, error: { code: "ROTTIE_IDEMPOTENCY_CONFLICT" } }) };
const created = { status: 0, stdout: JSON.stringify({ ok: true, result: { terminal: { id: "t-new", pid: 1 } } }) };
const keyOf = (argv) => argv[argv.indexOf("--idempotency-key") + 1];

test("로티 키 충돌이면 접미사 키로 한 번만 다시 연다", () => {
  const calls = [];
  const opened = openWindow("kadan-역할", "darwin", {
    choice: { kind: "rottie" }, role: "역할", cwd: "/work/repo", panePid: "42", rottieBin: "/bin/rottie",
    conflictKeySuffix: "attach-abc", waitForClient: () => true,
    spawnFn: (bin, argv) => { calls.push(argv); return calls.length === 1 ? conflict : created; },
  });
  assert.equal(opened.method, "rottie");
  assert.deepEqual(calls.map(keyOf), ["kadan-kadan-역할-42", "kadan-kadan-역할-42-attach-abc"]);
  assert.equal(calls[1][calls[1].indexOf("--workspace") + 1], "/work/repo");
});

test("접미사가 없으면 키 충돌을 그대로 실패로 둔다", () => {
  const calls = [];
  const opened = openWindow("kadan-역할", "darwin", {
    choice: { kind: "rottie" }, role: "역할", cwd: "/work/repo", panePid: "42", rottieBin: "/bin/rottie",
    waitForClient: () => true, spawnFn: (bin, argv) => { calls.push(argv); return conflict; },
  });
  assert.equal(opened, null);
  assert.equal(calls.length, 1);
});

// 실제 CLI와 격리 tmux 서버로 본다. 로티는 가짜 실행 파일이다: 받은 인자를 적고, 진짜 탭처럼 받은 명령으로 client를 붙인다.
// 운영 바닥 거절(live-floor-guard)은 KADAN_WINDOW=rottie를 막으므로 attach 자식 실행 하나에만 KADAN_ALLOW_LIVE_FLOOR=1을 준다
// (소켓은 격리 이름, 로티는 가짜, KADAN_ROTTIE_AUTO_ATTACH=off — tests/start-register-order.test.mjs와 같은 방식).
test("다른 폴더에서 kadan start를 다시 친 뒤에도 attach는 그 세대를 띄운 폴더로 창을 연다", {
  skip: process.platform !== "darwin" || spawnSync("tmux", ["-V"]).status !== 0
    || !fs.existsSync("/usr/bin/script"),
}, (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMUX_TMPDIR || "/tmp", "kac-")));
  const socket = `kac${process.pid}`, role = "attach-again", session = `kadan-${role}`;
  const env = { ...process.env, KADAN_SOCKET: socket, TMUX_TMPDIR: root, KADAN_FLOOR: "tmux",
    KADAN_WINDOW: "none", KADAN_ROTTIE_AUTO_ATTACH: "off", KADAN_NOTIFY: "off", KADAN_ROLE: "" };
  delete env.TMUX; delete env.TMUX_PANE;
  t.after(() => {
    console.error(`격리 소켓 kill-server: -L ${socket} (TMUX_TMPDIR=${root})`);
    spawnSync("tmux", ["-L", socket, "kill-server"], { env }); // 이 시험이 만든 격리 소켓만 끈다
    fs.rmSync(root, { recursive: true, force: true });
  });
  const [work, other, caller] = ["work", "other", "caller"].map(name => path.join(root, name));
  for (const dir of [work, other, caller]) fs.mkdirSync(dir);
  const calls = path.join(root, "calls.jsonl"), rottie = path.join(root, "rottie");
  fs.writeFileSync(rottie, `#!${process.execPath}
const args = process.argv.slice(2);
require("fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
const command = args[args.indexOf("--command") + 1];
require("child_process").spawn("/usr/bin/script", ["-q", "/dev/null", "/bin/sh", "-c", command],
  { detached: true, stdio: "ignore", env: { ...process.env, TERM: "xterm-256color" } }).unref();
console.log(JSON.stringify({ ok: true, result: { terminal: { id: "t-new", pid: 1 } } }));
`, { mode: 0o700 });
  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const kadan = (args, cwd, extra = {}) => {
    const result = spawnSync(process.execPath, [cli, ...args],
      { cwd, encoding: "utf8", timeout: 60000, env: { ...env, ...extra } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  kadan(["start", role, "--cmd", "sleep 120", "--no-prompt", "--hidden"], work);
  kadan(["start", role, "--no-prompt"], other);
  const starts = readLedger(ledgerHome()).filter(e => e.kind === "start" && e.session === session);
  assert.deepEqual(starts.map(e => e.cwd), [work, other]);

  kadan(["attach", role], caller, { KADAN_WINDOW: "rottie", KADAN_ROTTIE_BIN: rottie,
    KADAN_ALLOW_FAKE_ROTTIE: "1", KADAN_ALLOW_LIVE_FLOOR: "1" });
  const argvs = fs.readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const create = argvs.find(argv => argv[1] === "create");
  assert.equal(create[create.indexOf("--workspace") + 1], work);
  // 다시 친 기록에도 같은 PID가 있어 창 기록이 빠지지 않고, 창 기록의 폴더도 원래 폴더다.
  const window = readLedger(ledgerHome()).findLast(e => e.kind === "window" && e.session === session);
  assert.deepEqual([window?.cwd, String(window?.panePid), window?.rottieTerminalId],
    [work, String(starts[0].panePid), "t-new"]);
});

// 창 설정이 none(기본값)이면 창을 열지 않는다. 열렸다고 하지 않고 직접 붙는 명령을 알려 준다(KDN-TODO-351).
test("창 설정이 none이면 attach는 창 열림이라 하지 않고 직접 붙는 명령을 알려 준다", {
  skip: process.platform !== "darwin" || spawnSync("tmux", ["-V"]).status !== 0,
}, (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMUX_TMPDIR || "/tmp", "kan-")));
  const socket = `kan${process.pid}`, role = "attach-none", session = `kadan-${role}`;
  const env = { ...process.env, KADAN_SOCKET: socket, TMUX_TMPDIR: root, KADAN_FLOOR: "tmux",
    KADAN_WINDOW: "none", KADAN_ROTTIE_AUTO_ATTACH: "off", KADAN_NOTIFY: "off", KADAN_ROLE: "" };
  delete env.TMUX; delete env.TMUX_PANE;
  t.after(() => {
    console.error(`격리 소켓 kill-server: -L ${socket} (TMUX_TMPDIR=${root})`);
    spawnSync("tmux", ["-L", socket, "kill-server"], { env }); // 이 시험이 만든 격리 소켓만 끈다
    fs.rmSync(root, { recursive: true, force: true });
  });
  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const kadan = (args, childEnv = env) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", timeout: 60000, env: childEnv });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  kadan(["start", role, "--cmd", "sleep 120", "--no-prompt", "--hidden"]);
  const unset = { ...env };
  delete unset.KADAN_WINDOW; // 환경변수가 없으면 기계 설정, 그것도 없으면 기본값 none이다
  for (const [name, childEnv] of [["환경변수 none", env], ["설정 없음(기본값)", unset], ["기계 설정 none", unset]]) {
    if (name === "기계 설정 none") kadan(["window", "set", "none"], childEnv);
    const out = kadan(["attach", role], childEnv);
    assert.doesNotMatch(out, /창 열림/, name);
    assert.match(out, /창 설정이 none/, name);
    assert.ok(out.includes(`tmux -L ${socket} attach -t ${session}`), `${name}: ${out}`);
  }
});
