import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { COMMANDS, LEGACY_ALIASES, WINDOW_NOTICE_COMMANDS, main } from "../src/cli.mjs";
import { appendLedger } from "../src/ledger.mjs";

const cliPath = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

test("wall은 dashboard의 옛 이름이다 — kadan wall로도 관제 화면이 열린다", () => {
  const logs = [];
  const original = console.log;
  console.log = (...parts) => logs.push(parts.join(" "));
  try {
    main(["wall", "--help"]);
    main(["dashboard", "--help"]);
  } finally {
    console.log = original;
  }
  assert.equal(logs.length, 2);
  assert.equal(logs[1], logs[0]);
  assert.match(logs[0], /사용법: kadan dashboard/);
});

test("심볼릭 링크로 불러도 명령이 실행된다 — npm link 뒤 kadan이 조용히 아무것도 안 하면 안 된다(2026-09-06)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kadan-link-"));
  const linkPath = path.join(dir, "kadan");
  fs.symlinkSync(cliPath, linkPath);
  try {
    for (const command of ["wall", "dashboard"]) {
      const out = execFileSync(process.execPath, [linkPath, command, "--help"], {
        encoding: "utf8",
      });
      assert.match(
        out,
        /사용법: kadan dashboard/,
        `${command} --help 출력이 비어 있으면 안 된다`,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 정식 이름과 옛 이름(2026-12-08 [kyle] 확정, 2026-12-11 promote → take). 옛 이름은 main() 입구에서 정식 이름으로 한 번만 바뀐다.
// 한 정식 이름에 옛 이름이 둘일 수 있다(adopt·promote → take).
const RENAMED = { adopt: "take", promote: "take", handover: "swap", wall: "dashboard", reopen: "wake", advise: "senior" };

function autopilotOn(home) {
  appendLedger({ kind: "autopilot", phase: "on", by: "사람", text: "시험", viaChat: false, to: [], delivered: [],
    until: new Date(Date.now() + 3_600_000).toISOString(), t: new Date().toISOString() }, home);
}

function runIn(home, args, extra = {}) {
  const env = { ...process.env, KADAN_HOME: home, KADAN_WINDOW: "none", KADAN_NOTIFY: "off" };
  delete env.KADAN_ROLE;
  // take가 이 시험을 돌리는 Claude 대화를 옮길 대화로 읽지 않게 한다(어차피 설정이 없어 시작 전에 멈추지만 입력부터 뺀다).
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CLAUDE_EFFORT;
  delete env.CODEX_THREAD_ID;
  Object.assign(env, extra);
  const { status, stdout, stderr } = spawnSync(process.execPath, [cliPath, ...args], { env, encoding: "utf8" });
  return { status, stdout, stderr };
}

test("옛 이름 표가 확정 표 그대로이고, 창 안내는 정식 이름만 본다", () => {
  assert.deepEqual(LEGACY_ALIASES, RENAMED);
  for (const [old, name] of Object.entries(RENAMED)) {
    assert.ok(COMMANDS[name], name);
    assert.equal(COMMANDS[old], undefined, old);
    assert.ok(!WINDOW_NOTICE_COMMANDS.includes(old), old);
  }
  for (const name of ["take", "swap", "wake", "senior"]) assert.ok(WINDOW_NOTICE_COMMANDS.includes(name), name);
  assert.ok(!WINDOW_NOTICE_COMMANDS.includes("dashboard"));
});

test("--help·조회 오류가 옛 이름과 정식 이름에서 똑같이 나온다", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kadan-rename-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const [old, name] of Object.entries(RENAMED)) {
    const help = runIn(home, [name, "--help"]);
    assert.equal(help.status, 0, help.stderr);
    assert.ok(help.stdout.includes(`kadan ${name} `), `${name} 사용법: ${help.stdout}`);
    assert.deepEqual(runIn(home, [old, "--help"]), help, old);
  }
  assert.match(runIn(home, ["take", "--help"]).stdout, /카단으로 승격/);
  assert.match(runIn(home, ["swap", "--help"]).stdout, /새 세션 토스/);
  for (const args of [["take", "status", "없는-id"], ["swap", "status", "없는-id"], ["take", "--hidden"],
    ["wake"], ["senior", "하나", "둘"]]) {
    const [name, ...rest] = args;
    const olds = Object.keys(RENAMED).filter((key) => RENAMED[key] === name);
    assert.ok(olds.length > 0, name);
    const result = runIn(home, args);
    assert.notEqual(result.status, 0, args.join(" "));
    for (const old of olds) assert.deepEqual(runIn(home, [old, ...rest]), result, `${old}: ${args.join(" ")}`);
  }
});

test("옛 send는 1:1 이름 바꾸기가 아니라 자기 처리기를 쓴다", () => {
  assert.equal(LEGACY_ALIASES.send, undefined);
  assert.equal(typeof COMMANDS.send, "function");
  assert.notEqual(COMMANDS.send, COMMANDS.mail);
  assert.notEqual(COMMANDS.send, COMMANDS.dispatch);
});

test("reopen은 wake의 파서를 쓴다 — 이름 앞의 --json이 역할을 값으로 삼키지 않는다", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kadan-alias-parser-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // tmux가 아닌 바닥은 세션을 건드리기 전에 거절하므로, 파서가 넘긴 역할 이름만 확인된다.
  const env = { KADAN_FLOOR: "herdr" };
  const canonical = runIn(home, ["wake", "--json", "a"], env);
  assert.equal(canonical.status, 2, canonical.stderr);
  assert.deepEqual(JSON.parse(canonical.stdout).results.map((r) => [r.role, r.code]), [["a", "non-tmux"]]);
  assert.deepEqual(runIn(home, ["reopen", "--json", "a"], env), canonical);
});

// 지금의 옛 이름에는 Autopilot이 막는 명령이 없어, 시험용 옛 이름 표를 main()에 넘겨 본다(제품 표는 그대로).
test("Autopilot 거절은 옛 이름을 바꾼 정식 이름으로 판정한다", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kadan-normalize-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  autopilotOn(home);
  const script = `import {main} from ${JSON.stringify(pathToFileURL(cliPath).href)};`
    + `main(["oldlimit", "set", "conductor-works", "3"], {aliases: {oldlimit: "limit"}});`;
  const env = { ...process.env, KADAN_HOME: home, KADAN_WINDOW: "none", KADAN_NOTIFY: "off", KADAN_ROLE: "시험-감독" };
  const guarded = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" });
  assert.equal(guarded.status, 2, guarded.stderr);
  assert.match(guarded.stderr, /Autopilot이 켜져 있어 .*`kadan limit set`/);
});

test("저장 전환 중 쓰기 검사: swap은 읽기만 하는 status만 통과하고 나머지는 모두 막는다", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kadan-rename-paused-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, "storage-paused.json"), "{}");
  const id = "11111111-2222-4333-8444-555555555555", dir = path.join(home, "handovers");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, from: "선임", to: "후임", phase: "prepared" }));
  const files = () => fs.readdirSync(home, { recursive: true }).sort()
    .map((name) => [name, fs.statSync(path.join(home, name)).isFile() ? fs.readFileSync(path.join(home, name), "utf8") : null]);
  const before = files();
  const both = (args) => {
    const result = runIn(home, ["swap", ...args]);
    assert.deepEqual(runIn(home, ["handover", ...args]), result, args.join(" "));
    return result;
  };
  const shown = both(["status", id]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).phase, "prepared");
  // show·list는 없는 하위 명령이라 선임 이름으로 읽힌다: 뒤에 --to를 붙이면 새 인계가 시작되므로 막는다.
  const start = ["--to", "후임", "--at-boundary", "--hierarchy", "/tmp/h.json", "--context", "/tmp/c.md"];
  for (const args of [["선임"], ["선임", ...start], ["show"], ["list"], ["show", ...start], ["list", ...start],
    ["accept", id, "--receipt", "/tmp/r.json"], ["finish", id], ["abort", id], ["--nope"], ["선임", "--nope"], ["show", "--nope"]]) {
    const result = both(args);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, /저장 전환 중/, args.join(" "));
  }
  // status에 인계 시작 옵션이나 --manual을 붙여도 새 인계로 흐르지 않고 명령 안에서 거절된다.
  for (const args of [["status", ...start], ["status", id, ...start], ["status", "--manual", ...start], ["--manual", "status", ...start],
    ["status", id, "accept"], ["status"]]) {
    const result = both(args);
    assert.equal(result.status, 1, args.join(" "));
    assert.doesNotMatch(result.stderr, /저장 전환 중/, args.join(" "));
  }
  assert.deepEqual(files(), before, "어느 호출도 홈에 아무것도 쓰지 않는다");
  // --help는 어느 꼴이든 쓰기 검사를 건너뛰고 사용법을 낸다.
  for (const args of [["--help"], ["선임", "--help"], ["accept", "--help"], ["show", "--help"], ["list", "--help"]]) {
    const result = both(args);
    assert.equal(result.status, 0, result.stderr);
  }
});

// 별칭 정규화로 옛 이름의 허용·거절이 바뀌면 안 된다. 새 이름과 견주지 않고 값을 고정한다(둘이 함께 바뀌는 것을 잡는다).
// wall·dashboard는 --help만 부른다: 그 밖의 호출은 대시보드 서버를 띄운다.
const OLD_HELP = ["adopt", "handover", "advise", "wall", "reopen"];

test("옛 이름 회귀: --help·잘못된 호출·저장 전환 중의 종료 코드가 그대로다", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kadan-old-names-"));
  const paused = fs.mkdtempSync(path.join(os.tmpdir(), "kadan-old-names-paused-"));
  t.after(() => [home, paused].forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
  fs.writeFileSync(path.join(paused, "storage-paused.json"), "{}");
  for (const old of OLD_HELP) assert.equal(runIn(home, [old, "--help"]).status, 0, old);
  assert.equal(runIn(home, ["adopt", "status", "없는-id"]).status, 2);
  assert.equal(runIn(home, ["handover", "status", "없는-id"]).status, 1);
  assert.equal(runIn(home, ["advise", "하나", "둘"]).status, 1);
  assert.equal(runIn(home, ["reopen"]).status, 1);
  const statuses = OLD_HELP.map((old) => [old, runIn(paused, [old, "--help"]).status]);
  assert.deepEqual(statuses, [["adopt", 0], ["handover", 0], ["advise", 0], ["wall", 0], ["reopen", 0]]);
});

test("옛 이름 회귀: Autopilot이 켜진 역할 세션에서도 막히지 않는다(막는 명령은 그대로 막힌다)", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kadan-old-names-autopilot-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  autopilotOn(home);
  const asRole = { KADAN_ROLE: "시험-감독" };
  // 대조군: Autopilot이 실제로 켜져 있다.
  const blocked = runIn(home, ["limit", "set", "conductor-works", "3"], asRole);
  assert.equal(blocked.status, 2, blocked.stderr);
  assert.match(blocked.stderr, /Autopilot이 켜져 있어/);
  for (const old of OLD_HELP) {
    const result = runIn(home, [old, "--help"], asRole);
    assert.equal(result.status, 0, `${old}: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /Autopilot/, old);
  }
});
