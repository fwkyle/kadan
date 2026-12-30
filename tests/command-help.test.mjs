import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { COMMANDS, LEGACY_ALIASES } from "../src/cli.mjs";
import { ATTACH_NOTE, GROUPS, HIDDEN_COMMANDS, SHORT_LIST, coverageProblems, displayWidth } from "../src/command-help.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const cliPath = path.join(root, "src", "cli.mjs");
const readme = fs.readFileSync(path.join(root, "README.ko.md"), "utf8");
const readmeEn = fs.readFileSync(path.join(root, "README.md"), "utf8");
const commandsDoc = fs.readFileSync(path.join(root, "docs", "commands.md"), "utf8");
const keys = Object.keys(COMMANDS);
const nameOf = row => row.replace(/^kadan /, "").split(/\s/)[0];

test("COMMANDS 키 전부가 help --all 줄이나 숨김 목록 중 정확히 한 곳에 있다", () => {
  assert.deepEqual(coverageProblems(keys), []);
});

test("명령 하나를 일부러 빼거나 겹치게 하면 위 검사가 실패한다", () => {
  const without = GROUPS.map(([title, rows]) => [title, rows.filter(([name]) => name !== "mail")]);
  assert.match(coverageProblems(keys, without).join("\n"), /mail: help --all에 없다/);
  const twice = [...GROUPS, ["겹침", [["mail", "또 한 번"]]]];
  assert.match(coverageProblems(keys, twice).join("\n"), /mail: 2곳에 있다/);
  assert.match(coverageProblems(keys, GROUPS, [...HIDDEN_COMMANDS, "mail"]).join("\n"), /mail: 2곳/);
  assert.match(coverageProblems(keys.filter(key => key !== "recovery")).join("\n"), /recovery: COMMANDS에 없는 이름/);
});

test("짧은 목록 9개의 명령 이름이 모두 COMMANDS에 있다", () => {
  assert.equal(SHORT_LIST.length, 9);
  for (const [command] of SHORT_LIST) assert.ok(keys.includes(nameOf(command)), command);
});

test("README의 표와 5분 시작 블록에 적힌 kadan 명령은 모두 COMMANDS에 있다", () => {
  const start = readme.indexOf("## 5분 시작하기");
  const end = readme.indexOf("### 데이터와 설정");
  const lines = readme.slice(start, end).split("\n").filter(line => /^(\||kadan )/.test(line));
  const found = new Set();
  for (const line of lines) for (const m of line.matchAll(/kadan ([a-z][a-z-]*)/g)) found.add(m[1]);
  assert.ok(found.size >= 9);
  for (const name of found) assert.ok(keys.includes(name), `README의 죽은 명령: kadan ${name}`);
});

test("영문 README의 코드 표기 안 kadan 명령은 모두 COMMANDS나 옛 이름에 있고, 핵심 명령이 빠지지 않는다", () => {
  const known = new Set([...keys, ...Object.keys(LEGACY_ALIASES)]);
  const used = new Set();
  for (const code of readmeEn.matchAll(/`([^`\n]*kadan [a-z][^`\n]*)`/g)) {
    for (const m of code[1].matchAll(/kadan ([a-z][a-z-]*)/g)) used.add(m[1]);
  }
  for (const block of readmeEn.matchAll(/```[a-z]*\n([\s\S]*?)```/g)) {
    for (const m of block[1].matchAll(/^kadan ([a-z][a-z-]*)/gm)) used.add(m[1]);
  }
  for (const name of ["init", "runners", "up", "doctor", "attach", "take", "promote", "adopt", "super", "refresh", "claude", "swap", "status", "mail", "stop", "sleep", "wake", "work"])
    assert.ok(used.has(name), `영문 README에 kadan ${name} 없음`);
  for (const name of used) assert.ok(known.has(name), `영문 README의 죽은 명령: kadan ${name}`);
});

test("영문 README의 5분 시작 블록이 init, runners init, up, doctor, super 순서이고 한국어 판과 같은 순서를 지킨다", () => {
  const block = readmeEn.slice(readmeEn.indexOf("## Quick start"), readmeEn.indexOf("## Honest rough edges"));
  const order = ["kadan init", "kadan runners init --reason", "kadan up", "kadan doctor", "kadan super"];
  const at = order.map(piece => block.indexOf(piece));
  assert.ok(at.every(i => i >= 0), at.join());
  assert.deepEqual([...at].sort((a, b) => a - b), at);
});

test("영문 README의 필수 구성: 3명령, 비교표, 역할 예시, 한국어 UI 안내, 하단 고급 접기", () => {
  for (const text of [
    "### 1. `kadan super`", "### 2. `kadan take`", "### 3. `kadan refresh`",
    "## Independent cross-model review & human merge gate",
    "## Why fail-closed tmux + SQLite?",
    "## How Kadan compares",
    "## Honest rough edges",
    "## Scaling to multiple repositories",
    "`supervisor`", "`worker`", "`reviewer`",
    "Korean UI today", "Advanced:", "KADAN_HERDR_SOCKET"
  ])
    assert.ok(readmeEn.includes(text), `영문 README에 "${text}" 없음`);
  // 고급 구조도·내부 환경변수는 첫 화면(비교표)보다 아래에 있다.
  assert.ok(readmeEn.indexOf("Advanced:") > readmeEn.indexOf("## How Kadan compares"));
  // 비서는 첫 화면에 없고 하단 Scaling 절에서만 나온다.
  const firstScreen = readmeEn.slice(0, readmeEn.indexOf("## Scaling to multiple repositories"));
  assert.ok(!firstScreen.includes("secretary"), "첫 화면에 비서");
  assert.ok(!/kadan run\b/.test(readmeEn), "아직 없는 명령(run)을 README가 소개한다");
  assert.ok(!/\bamnesic\b/i.test(readmeEn), "사실과 다른 amnesic 표현이 남아 있다");
  assert.ok(readmeEn.indexOf("KADAN_HERDR_SOCKET") > readmeEn.indexOf("Advanced:"));
  for (const bad of ["/" + "Users/", "docs/" + "daily/"]) assert.ok(!readmeEn.includes(bad), `영문 README에 공개 금지 문자열 ${bad}`);
});

test("두 README의 수동 예시는 카드 발령에 필요한 모델 지정(--model)을 가진 실행기 명령을 쓴다", () => {
  for (const [name, text] of [["README.md", readmeEn], ["README.ko.md", readme]]) {
    const starts = [...text.matchAll(/^kadan start \S+ --cmd '([^']*)'/gm)].map(m => m[1]);
    assert.ok(starts.length >= 1, `${name}에 수동 start 예시 없음`);
    for (const cmd of starts) assert.match(cmd, /(^|\s)(--model|-m)(\s|=)/, `${name}: 모델 지정 없는 실행기 명령 '${cmd}'`);
  }
});

test("영문 README의 take 예시는 Claude Code와 Codex(--resume --harness codex)를 나란히 둔다", () => {
  assert.match(readmeEn, /^kadan take$/m);
  assert.match(readmeEn, /^kadan take --model <model> --resume <conversation-id> --harness codex$/m);
});

test("두 README가 kadan refresh와 kadan claude refresh를 한 줄씩 나란히 구분한다", () => {
  assert.ok(readmeEn.includes("- `kadan refresh` — Keep the ledger") && readmeEn.includes("- `kadan claude refresh` — Restart the same"), "영문 README 구분 줄 없음");
  assert.ok(readme.includes("- `kadan refresh`: 원장 유지") && readme.includes("- `kadan claude refresh`: 같은 대화 유지"), "한국어 README 구분 줄 없음");
});

test("짧은 목록 9개의 명령과 문구가 README에 그대로 있다", () => {
  for (const [command, text] of SHORT_LIST) assert.ok(readme.includes(`| \`${command}\` | ${text} |`), command);
});

test("기본 창 설정의 접속 안내가 짧은 도움말과 README에 같은 문장으로 있다", () => {
  assert.ok(readme.includes(ATTACH_NOTE));
  assert.ok(run(["help"]).stdout.includes(ATTACH_NOTE));
});

test("5분 시작 블록이 docs/ai-install.md 3·4단계와 같은 순서로 runners init과 doctor를 두고, 저장소의 kadan super로 이어진다", () => {
  const block = readme.slice(readme.indexOf("## 5분 시작하기"), readme.indexOf("## 자주 쓰는 명령"));
  // 비서 접속은 첫 흐름이 아니라 하단 '여러 저장소로 넓히기' 절에 있다(영문판 Scaling 절과 같은 구조).
  assert.ok(!block.includes("kadan attach 비서"), "5분 시작에 비서 접속");
  const order = ["kadan init", "kadan runners init --reason", "kadan up", "kadan doctor", "kadan super"];
  const at = order.map(piece => block.indexOf(piece));
  assert.ok(at.every(i => i >= 0), at.join());
  assert.deepEqual([...at].sort((a, b) => a - b), at);
});

test("docs/commands.md에 최상위 명령이 모두 나온다", () => {
  for (const key of keys) {
    assert.ok(new RegExp(`\`kadan ${key}[ \`\\[|]`).test(commandsDoc), `commands.md에 없는 명령: ${key}`);
  }
});

// 새 홈에서 모든 명령에 --help와 -h를 붙여 본다. 문서의 "--help를 받지 않는" 목록은 이 실제 동작과 같아야 한다.
// 새 명령이 --help를 무시하거나 홈을 만들면 여기서 걸린다.
test("모든 명령의 --help와 -h는 새 홈을 만들지 않고, docs/commands.md의 --help 안내가 실제 동작과 같다", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "kadan-help-all-"));
  const ignored = { "--help": [], "-h": [] }, touched = [];
  const check = ([key, help]) => new Promise((done, fail) => {
    const home = path.join(base, `${key}${help}`);
    const env = { ...process.env, HOME: base, KADAN_HOME: home, KADAN_WINDOW: "none", KADAN_NOTIFY: "off" };
    delete env.KADAN_ROLE;
    const child = spawn(process.execPath, [cliPath, key, help], { env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", fail);
    child.on("close", status => {
      if (status !== 0 || stderr || !new RegExp(`kadan ${key}(?![a-z-])`).test(stdout)) ignored[help].push(key);
      if (fs.existsSync(home)) touched.push(`${key} ${help}`);
      done();
    });
  });
  const queue = keys.flatMap(key => [[key, "--help"], [key, "-h"]]);
  await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) await check(queue.shift()); }));
  const sentence = commandsDoc.match(/^- 모든 옵션은 명령이 직접 알려 준다\..*$/m)?.[0] ?? "";
  assert.match(sentence, /`kadan <명령> --help`\(짧게 `-h`\)는 실행하지 않고 사용법만 보인다/);
  const listed = sentence.match(/((?:`[a-z-]+`·?)+)는 `--help`를 받지 않는다/)?.[1] ?? "";
  const documented = [...listed.matchAll(/`([a-z-]+)`/g)].map(m => m[1]).sort();
  for (const [help, names] of Object.entries(ignored)) assert.deepEqual(names.sort(), documented, help);
  assert.deepEqual(touched.sort(), []);
});

test("묶음 목록 줄은 정렬된 두 칸이다 — 한글을 2칸으로 센다", () => {
  assert.equal(displayWidth("비서 abc"), 8);
  const lines = run(["help", "--all"]).stdout.split("\n").filter(line => line.startsWith("  kadan "));
  assert.ok(lines.length >= keys.length - 1);
  const columns = lines.map(line => displayWidth(line.match(/^(.*?\S)( {3,})(?=\S)/)[0]));
  assert.equal(new Set(columns).size, 1, columns.join());
});

function run(args) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kadan-help-"));
  const env = { ...process.env, KADAN_HOME: home, KADAN_WINDOW: "none", KADAN_NOTIFY: "off" };
  delete env.KADAN_ROLE;
  const result = spawnSync(process.execPath, [cliPath, ...args], { env, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("종료 코드와 출력 경로: help·--help·-h·인자 없음은 stdout 0, --all도 stdout 0", () => {
  const shortLines = SHORT_LIST.map(([command]) => command);
  for (const args of [["help"], ["--help"], ["-h"], []]) {
    const result = run(args);
    assert.equal(result.status, 0, args.join(" "));
    assert.equal(result.stderr, "");
    for (const command of shortLines) assert.ok(result.stdout.includes(command), command);
    assert.match(result.stdout, /전체: `kadan help --all` · 명령어 사전: docs\/commands\.md/);
    assert.doesNotMatch(result.stdout, /kadan dispatch/);
  }
  const all = run(["help", "--all"]);
  assert.equal(all.status, 0);
  assert.equal(all.stderr, "");
  for (const [, rows] of GROUPS) for (const [name] of rows) assert.ok(all.stdout.includes(`kadan ${name}`), name);
  // 옛 이름은 help에 보이지 않고, 호환 표 안내 한 줄만 남는다.
  const shown = [...all.stdout.matchAll(/^  kadan (\S+)/gm)].map(m => m[1]);
  for (const name of [...Object.keys(LEGACY_ALIASES), ...HIDDEN_COMMANDS]) assert.ok(!shown.includes(name), name);
  assert.match(all.stdout, /구 명령어 호환 표/);
});

test("종료 코드와 출력 경로: 모르는 명령은 stderr에 안내와 짧은 목록, stdout 비어 있고 1", () => {
  const result = run(["없는명령"]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^모르는 명령: 없는명령\n/);
  for (const [command] of SHORT_LIST) assert.ok(result.stderr.includes(command), command);
});

test("옛 이름은 COMMANDS·help에 없고 정식 이름을 가리키며, commands.md 호환 표에 모두 있다", () => {
  for (const [old, name] of Object.entries(LEGACY_ALIASES)) {
    assert.ok(!keys.includes(old), `${old}: COMMANDS에 옛 이름이 남았다`);
    assert.ok(keys.includes(name), `${old} → ${name}: 없는 명령`);
  }
  const table = commandsDoc.split(/^## 구 명령어 호환 표$/m)[1]?.split(/^## /m)[0] ?? "";
  for (const [old, name] of Object.entries(LEGACY_ALIASES))
    assert.ok(table.includes(`| \`kadan ${old}\` | \`kadan ${name}\` |`), `호환 표에 ${old} → ${name} 없음`);
  assert.ok(table.includes("| `kadan send` |"), "호환 표에 send 없음");
});
