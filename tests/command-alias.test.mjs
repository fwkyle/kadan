import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { COMMANDS, WINDOW_NOTICE_COMMANDS, main } from "../src/cli.mjs";

const cliPath = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

test("dashboard는 wall의 별명이다 — kadan dashboard로도 관제 화면이 열린다", () => {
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
  assert.match(logs[0], /사용법: kadan wall/);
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
        /사용법: kadan wall/,
        `${command} --help 출력이 비어 있으면 안 된다`,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// bring·swap이 대표 이름이고 adopt·handover는 옛 이름이다(2026-12-08 [kyle]). 두 이름은 같은 명령이어야 한다.
const RENAMED = [["bring", "adopt", /카단으로 이어가기/], ["swap", "handover", /새 세션 토스/]];

function runIn(home, args) {
  const env = { ...process.env, KADAN_HOME: home, KADAN_WINDOW: "none", KADAN_NOTIFY: "off" };
  delete env.KADAN_ROLE;
  const { status, stdout, stderr } = spawnSync(process.execPath, [cliPath, ...args], { env, encoding: "utf8" });
  return { status, stdout, stderr };
}

test("bring·swap은 adopt·handover와 같은 함수이고 창 안내 대상도 같다", () => {
  for (const [name, old] of RENAMED) {
    assert.equal(COMMANDS[name], COMMANDS[old], name);
    for (const command of [name, old]) assert.ok(WINDOW_NOTICE_COMMANDS.includes(command), command);
  }
});

test("--help·사용법·조회 오류가 새 이름과 옛 이름에서 똑같이 나온다", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kadan-rename-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const [name, old, label] of RENAMED) {
    const help = runIn(home, [name, "--help"]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, label);
    assert.ok(help.stdout.includes(`kadan ${name} `), `${name} 사용법`);
    assert.deepEqual(runIn(home, [old, "--help"]), help, old);
    const missing = runIn(home, [name, "status", "없는-id"]);
    assert.notEqual(missing.status, 0, name);
    assert.deepEqual(runIn(home, [old, "status", "없는-id"]), missing, old);
  }
  const usage = runIn(home, ["bring", "--hidden"]);
  assert.equal(usage.status, 2, usage.stderr);
  assert.match(usage.stderr, /사용법: kadan bring <감독이름>/);
  assert.deepEqual(runIn(home, ["adopt", "--hidden"]), usage);
});

test("저장 전환 중 쓰기 검사: swap은 handover처럼 show·list만 입구 검사를 건너뛴다", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kadan-rename-paused-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, "storage-paused.json"), "{}");
  // 입구 검사는 --help보다 먼저라, --help를 붙이면 명령 안쪽 저장 검사와 섞이지 않고 입구 규칙만 드러난다.
  for (const args of [["--help"], ["선임", "--help"], ["accept", "--help"], ["abort", "--help"]]) {
    const result = runIn(home, ["swap", ...args]);
    assert.match(result.stderr, /저장 전환 중/, args.join(" "));
    assert.deepEqual(runIn(home, ["handover", ...args]), result, args.join(" "));
  }
  for (const args of [["show", "--help"], ["list", "--help"]]) {
    const result = runIn(home, ["swap", ...args]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(runIn(home, ["handover", ...args]), result, args.join(" "));
  }
});
