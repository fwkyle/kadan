// start 원장에 실행기·모델·명령 원문을 남긴다 (2026-09-06 [kyle] 결정).
// 이전에는 세션이 죽으면 "어느 실행기·어느 모델이었나"를 아무도 못 밝혔다 —
// 원장에는 PID와 창 종류만 있었고, 실제 명령줄은 ps로만 보였다.
import test from "node:test";
import assert from "node:assert/strict";
import { buildStartLedgerEntry, describeStartCmd } from "../src/cli.mjs";
import { serializeWords } from "../src/codex-option-merge.mjs";
import { withInlineScreen } from "../src/inline-screen.mjs";

// KDN-TODO-1164: 옛 읽기(4176552 정규식)는 따옴표 친 글 안의 `--model` 문구를 실제 옵션보다 먼저 잡았다.
// 옛 값이 옵션 자리의 값이 아니었던 명령만 여기 적는다: 명령 → [옛 오독, 실제 옵션 자리의 모델]. 나머지 명령의 결과는 그대로다.
const MISREAD_FIXED = {
  [`codex '--model' 'gpt-real' "explain --model demo"`]: ["demo", "gpt-real"],
  [`codex -m gpt-real "explain --model demo"`]: ["demo", "gpt-real"],
  [`'codex' '--model' 'gpt-real' 'explain --model demo' --no-alt-screen`]: ["demo", "gpt-real"],
  [`codex "describe --model x" --model fixture-old`]: ["x", "fixture-old"],
  [`codex -p 'a --model b' --model=gpt-z`]: ["b", "gpt-z"],
  [`codex --config 'p="--model z"' --model fixture-old`]: ["z", "fixture-old"],
  [`codex -m a "--model b"`]: ["b", "a"],
  // 옵션 종료 기호(--) 뒤는 모두 프롬프트다.
  [`codex -m real -- '--model=demo'`]: ["demo", "real"],
  [`codex '--model' real -- '--model=demo'`]: ["demo", "real"],
  ["codex -m real -- --model demo"]: ["demo", "real"],
};

test("codex 명령이면 실행기와 모델을 원장에 남기고 명령 원문도 보존한다 — 2026-09-06", () => {
  const entry = buildStartLedgerEntry({
    floorName: "tmux",
    role: "b1-작업자",
    session: "kadan-b1-작업자",
    evidence: { panePid: "111" },
    window: "rottie",
    cmd: 'codex -p lite --model gpt-6-astra -c model_reasoning_effort="medium"',
    env: {},
  });

  assert.equal(entry.harness, "codex");
  assert.equal(entry.model, "gpt-6-astra");
  // 강도는 실행기마다 플래그가 달라 따로 읽지 않는다. 명령 원문에 그대로 남는다.
  assert.match(entry.cmd, /model_reasoning_effort="medium"/);
});

test("codex인 줄 알았는데 omo였던 경우를 원장이 가른다 — 실행기 착각(2026-08-10 실측)", () => {
  const entry = buildStartLedgerEntry({
    floorName: "tmux",
    role: "b1-검수자",
    session: "kadan-b1-검수자",
    evidence: { panePid: "222" },
    window: "rottie",
    cmd: "omo --model openai-codex/gpt-6-astra --thinking high --no-recommended-models",
    env: {},
  });

  assert.equal(entry.harness, "omo");
  assert.equal(entry.model, "openai-codex/gpt-6-astra");
});

test("절대경로와 환경변수 접두가 붙어도 실행기 이름만 읽는다", () => {
  assert.equal(
    describeStartCmd('LC_ALL=C /opt/homebrew/bin/claude --model claude-fable-5-1').harness,
    "claude"
  );
  assert.equal(
    describeStartCmd('LC_ALL=C /opt/homebrew/bin/claude --model claude-fable-5-1').model,
    "claude-fable-5-1"
  );
});

test("--cmd 없이 띄운 세션과 이미 살아 있어 재사용한 세션에는 아무것도 적지 않는다 — 회귀 0", () => {
  const entry = buildStartLedgerEntry({
    floorName: "tmux",
    role: "b1-감독",
    session: "kadan-b1-감독",
    evidence: { panePid: "333" },
    window: "hidden",
    env: {},
  });

  assert.equal("cmd" in entry, false);
  assert.equal("harness" in entry, false);
  assert.equal("model" in entry, false);
  assert.deepEqual(describeStartCmd(undefined), {});
  assert.deepEqual(describeStartCmd("   "), {});
});

test("모델을 안 고정한 명령은 실행기만 남는다 — 없는 값을 지어내지 않는다", () => {
  const described = describeStartCmd("codex -p lite");

  assert.equal(described.harness, "codex");
  assert.equal("model" in described, false);
  assert.equal(described.cmd, "codex -p lite");
});

test("따옴표로 감싼 모델 이름은 벗겨서 남긴다 — 2026-09-12 kimi 발령 실측", () => {
  const described = describeStartCmd(`codex -p lite --model 'kimi/k3[1m]' -c model_reasoning_effort='"max"'`);

  assert.equal(described.harness, "codex");
  assert.equal(described.model, "kimi/k3[1m]");
});

// TODO 18행(2026-11-20): 비서 복원·재시작이 쓰는 따옴표 친 명령에서 실행기 이름과 모델을 못 읽어
// `kadan status`에 `'codex' · 모름 · 모름`으로 보였다. 기록용 칸만 고친다 — 카단은 이 값으로 판단하지 않는다.
test("따옴표 친 비서 명령도 실행기 이름(따옴표 없이)과 --model 값을 원장 start 칸에 남긴다 — TODO 18행", () => {
  const cmd = `'codex' 'resume' 'conv-1' '--model' 'gpt-x' '-c' 'model_reasoning_effort="high"' --no-alt-screen`;
  const entry = buildStartLedgerEntry({
    floorName: "tmux", role: "비서", session: "kadan-비서", evidence: { panePid: "444" }, window: "hidden", cmd, env: {},
  });

  assert.equal(entry.harness, "codex");
  assert.equal(entry.model, "gpt-x");
  assert.equal(entry.cmd, cmd, "명령 원문은 그대로 보존한다");
  // 새 비서의 첫 시작 명령 꼴(resume 없음)도 같다.
  const fresh = describeStartCmd(`'codex' '--model' 'gpt-x' '-c' 'model_reasoning_effort="medium"'`);
  assert.equal(fresh.harness, "codex");
  assert.equal(fresh.model, "gpt-x");
  // 큰따옴표·한 낱말 꼴·절대경로 실행기도 따옴표 없이 남는다.
  assert.deepEqual(
    [describeStartCmd(`"codex" "--model" "gpt-x"`), describeStartCmd(`'--model=gpt-x'`), describeStartCmd(`'/opt/bin/codex' '--model=gpt-x'`)]
      .map(({ harness, model }) => [harness, model]),
    [["codex", "gpt-x"], ["--model=gpt-x", "gpt-x"], ["codex", "gpt-x"]],
  );
});

test("따옴표 없는 기존 명령의 describeStartCmd 결과는 글자 하나 달라지지 않는다 — TODO 18행 회귀 0", () => {
  // 기준값은 이 수정을 넣기 전 코드가 같은 입력에 낸 실제 출력이다(2026-11-20 수정 전 코드로 뽑아 옮겼다).
  const before = {
    "codex": {"harness": "codex", "conversationMode": "new", "cmd": "codex"},
    "codex -p lite --model gpt-6-astra -c model_reasoning_effort=\"medium\"": {"harness": "codex", "model": "gpt-6-astra", "conversationMode": "new", "cmd": "codex -p lite --model gpt-6-astra -c model_reasoning_effort=\"medium\""},
    "codex --model=gpt-6-sol": {"harness": "codex", "model": "gpt-6-sol", "conversationMode": "new", "cmd": "codex --model=gpt-6-sol"},
    "LC_ALL=C /opt/homebrew/bin/claude --model claude-fable-5-1": {"harness": "claude", "model": "claude-fable-5-1", "conversationMode": "new", "cmd": "LC_ALL=C /opt/homebrew/bin/claude --model claude-fable-5-1"},
    "omo --model openai-codex/gpt-6-astra --thinking high": {"harness": "omo", "model": "openai-codex/gpt-6-astra", "conversationMode": "new", "cmd": "omo --model openai-codex/gpt-6-astra --thinking high"},
    "claude": {"harness": "claude", "conversationMode": "new", "cmd": "claude"},
    "codex resume abc --model gpt-6-luna": {"harness": "codex", "model": "gpt-6-luna", "conversationMode": "resume", "conversationRef": "abc", "cmd": "codex resume abc --model gpt-6-luna"},
    "codex -p lite --model 'kimi/k3[1m]'": {"harness": "codex", "model": "kimi/k3[1m]", "conversationMode": "new", "cmd": "codex -p lite --model 'kimi/k3[1m]'"},
  };
  for (const [cmd, expected] of Object.entries(before)) assert.deepEqual(describeStartCmd(cmd), expected, cmd);
});

// 검수(exec-adb719cf) 중요 1건: 따옴표 친 프롬프트 끝의 `--model`을 옵션으로 읽어 원장 model이 `--model`로 적혔다.
test("따옴표 친 프롬프트 끝이 --model이어도 실제 --model 옵션 값을 남긴다 — 검수 재현 명령", () => {
  const cmd = 'codex "please describe --model" --model fixture-old';
  const entry = buildStartLedgerEntry({
    floorName: "tmux", role: "review-fixture-quoted-prompt", session: "kadan-review-fixture-quoted-prompt",
    evidence: { panePid: "555" }, window: "hidden", cmd, env: {},
  });

  assert.equal(entry.harness, "codex");
  assert.equal(entry.model, "fixture-old");
  assert.equal(entry.cmd, cmd);
  // 따옴표 친 옵션 낱말 뒤가 다시 옵션이면 그것을 모델로 읽지 않는다.
  assert.equal(describeStartCmd('codex "--model" --model y').model, "y");
});

test("프롬프트·옵션·복원 명령 꼴별 모델 칸: 따옴표 없는 꼴은 원래 코드(4176552)와 같고 따옴표 친 옵션만 새로 읽는다", () => {
  // 앞 6줄의 기대값은 이 묶음을 넣기 전 코드(4176552)가 같은 입력에 낸 실제 출력이다(옵션 자리에 모델이 없을 때 프롬프트 안의
  // `--model x`를 값으로 읽는 기존 한계도 그대로다). 옵션 자리에 모델이 있는 1·5번째 줄만 그 값으로 바로잡았다(MISREAD_FIXED). 뒤 4줄은 따옴표 친 꼴로, 원래 코드는 대부분 모델을 못 읽었고 harness에 따옴표가 남았다(2026-11-20 TODO 18행).
  const cases = [
    ['codex "describe --model x" --model fixture-old', "fixture-old"],
    ['codex "describe --model x"', "x"],
    ['codex --model="gpt-x" -c a=b', "gpt-x"],
    ["codex --model='gpt-x'", "gpt-x"],
    ["codex -p 'a --model b' --model=gpt-z", "gpt-z"],
    ["codex --model=gpt-x", "gpt-x"],
    [`'codex' '--model' 'gpt-x' '-c' 'k=v'`, "gpt-x"],
    [`'codex' '--model=gpt-x'`, "gpt-x"],
    [`'codex' 'resume' 'c1' '--model' 'gpt-x'`, "gpt-x"],
    [`"codex" "--model" "gpt-x"`, "gpt-x"],
  ];
  for (const [cmd, model] of cases) {
    const described = describeStartCmd(cmd);
    assert.equal(described.model, model, cmd);
    assert.equal(described.harness, "codex", cmd);
  }
});

// 수정 2(재검수 exec-bc4f1434): 정규식을 반례마다 고치면 다음 반례가 나온다. 그래서 기준을 "원래 코드(main 4176552)의 결과"로
// 고정한다 — 원래 읽던 값은 그대로 쓰고, 원래 못 읽던 따옴표 친 낱말(`'--model' 'x'`)만 새로 읽는다.
test("기대 결과 표: 모델·실행기 칸 — 재검수 반례 포함", () => {
  const table = [
    [`codex --cd="--model" "inspect project" --model fixture-old`, "fixture-old", "codex"],
    [`codex "please describe --model" --model fixture-old`, "fixture-old", "codex"],
    [`codex "--model" --model y`, "y", "codex"],
    [`'codex' 'resume' 'conv-1' '--model' 'gpt-x'`, "gpt-x", "codex"],
    [`"codex" "--model" "gpt-x"`, "gpt-x", "codex"],
    [`codex "describe --model x"`, "x", "codex"], // 알려진 한계: 원래 코드와 같다
  ];
  for (const [cmd, model, harness] of table) {
    const described = describeStartCmd(cmd);
    assert.deepEqual([described.model, described.harness], [model, harness], cmd);
  }
});

test("main 동치: 4176552의 모델 읽기가 값을 내는 입력은 바로잡은 오독(MISREAD_FIXED) 말고는 새 함수도 같은 값을 낸다", () => {
  // 4176552 src/cli-start-support.mjs의 모델 읽기 원문(사본).
  const mainModel = text => text.match(/--model[=\s]+["']*([^\s"']+)["']*/)?.[1];
  const commands = [
    "codex", "claude", 'codex -p lite --model gpt-6-astra -c model_reasoning_effort="medium"', "codex --model=gpt-6-sol",
    "LC_ALL=C /opt/homebrew/bin/claude --model claude-fable-5-1", "omo --model openai-codex/gpt-6-astra --thinking high",
    "codex resume abc --model gpt-6-luna", `codex -p lite --model 'kimi/k3[1m]'`,
    `codex --cd="--model" "inspect project" --model fixture-old`, `codex "please describe --model" --model fixture-old`,
    `codex "--model" --model y`, `codex "describe --model x" --model fixture-old`, `codex "describe --model x"`,
    `codex --model="gpt-x" -c a=b`, `codex --model='gpt-x'`, `codex -p 'a --model b' --model=gpt-z`,
    `codex --cd '--model' 'inspect' --model fixture-old`, `codex 'x --model' --model=fixture-old`,
    `codex "a" "--model" --model y`, `codex --config 'p="--model z"' --model fixture-old`,
    `codex "--model=" --model fixture-old`, `codex -m a "--model b"`, `FOO="--model" codex --model m1`,
    `'codex' '--model=gpt-x'`, `'codex' '--model' 'gpt-x' '-c' 'k=v'`,
  ];
  for (const cmd of commands) {
    const expected = MISREAD_FIXED[cmd]?.[1] ?? mainModel(cmd.trim());
    if (expected !== undefined) assert.equal(describeStartCmd(cmd).model, expected, cmd);
  }
  // 원래 못 읽던 따옴표 친 낱말만 새로 읽는다.
  assert.equal(mainModel(`'codex' '--model' 'gpt-x'`), undefined);
  assert.equal(describeStartCmd(`'codex' '--model' 'gpt-x'`).model, "gpt-x");
  // 실행기: 낱말 전체가 따옴표로 감싸인 경우에만 벗기고, 따옴표 없는 낱말은 원래대로다.
  assert.equal(describeStartCmd(`'/opt/bin/codex' 'resume' 'c1'`).harness, "codex");
  assert.equal(describeStartCmd("/opt/bin/codex resume c1").harness, "codex");
  assert.equal(describeStartCmd(`LC_ALL=C 'claude' '--model' 'm'`).harness, "claude");
});

// 수정 3(세 번째 검수 exec-182e4440): main(4176552)이 값을 내는 입력은 그 값이고, 프롬프트 따옴표 안의 `--model`은 옵션이 아니다.
// KDN-TODO-287부터는 main이 못 읽던 따옴표 친 옵션(`'--model' 'x'`)을 등록 실행기의 옵션 자리에서만 낱말 단위로 읽는다. 카단이 만든 꼴은 serializeWords(낱말마다 통째로 따옴표) + withInlineScreen이
// 끝에 따옴표 없이 붙이는 `--no-alt-screen`이다(secretary-resume.mjs·commands/start.mjs가 같은 순서로 만든다).
const MAIN_MODEL = text => text.match(/--model[=\s]+["']*([^\s"']+)["']*/)?.[1];
const MAIN_HARNESS = cmd => {
  const tokens = cmd.trim().split(/\s+/);
  let index = 0;
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index += 1;
  return tokens[index]?.split("/").pop();
};

test("세 번째 검수 반례: 프롬프트 따옴표 안의 '--model'은 옵션이 아니다 — 진짜 옵션 자리의 값만 읽는다", () => {
  for (const [cmd, model] of [
    [`codex "please say '--model' aloud" '--model' 'fixture-old'`, "fixture-old"],
    [`codex '--model' 'fixture-old' "please say '--model' aloud"`, "fixture-old"],
    [`codex "please say '--model' aloud"`, undefined],
  ]) {
    const described = describeStartCmd(cmd);
    assert.equal(MAIN_MODEL(cmd), undefined, cmd);
    assert.equal(described.model, model, cmd);
    assert.equal(described.harness, "codex", cmd);
  }
});

test("실제 카단 비서 명령 꼴(복원·첫 시작, 끝의 --no-alt-screen 포함)은 그 모델·실행기로 읽힌다", () => {
  const restore = withInlineScreen(serializeWords(["codex", "resume", "exact-conversation", "--model", "gpt-6-sol",
    "-c", 'model_reasoning_effort="medium"', "--dangerously-bypass-approvals-and-sandbox"]));
  const fresh = withInlineScreen(serializeWords(["codex", "--model", "gpt-6-sol", "-c", 'model_reasoning_effort="medium"']));
  const absolute = withInlineScreen(serializeWords(["/opt/bin/codex", "resume", "exact-conversation", "--model", "gpt-6-sol"]));
  // 이 시험이 실제 꼴을 쓰고 있는지: 낱말마다 따옴표, 끝만 따옴표 없는 --no-alt-screen.
  assert.match(restore, /^'codex' 'resume' 'exact-conversation' '--model' 'gpt-6-sol' .* --no-alt-screen$/);
  assert.match(fresh, /^'codex' '--model' 'gpt-6-sol' '-c' .* --no-alt-screen$/);
  for (const cmd of [restore, fresh, absolute]) {
    assert.equal(MAIN_MODEL(cmd), undefined, `main은 못 읽던 꼴: ${cmd}`);
    const described = describeStartCmd(cmd);
    assert.deepEqual([described.harness, described.model], ["codex", "gpt-6-sol"], cmd);
  }
});

// main이 못 읽던 꼴만 달라진다(KDN-TODO-287·059): 실행기에 남던 따옴표를 벗기고, 비어 있던 모델을 옵션 자리에서 읽는다.
const BEYOND_MAIN = {
  [`codex "please say '--model' aloud" '--model' 'fixture-old'`]: ["codex", "fixture-old"],
  [`codex '--model' 'fixture-old' "please say '--model' aloud"`]: ["codex", "fixture-old"],
  [`codex '--model' 'gpt-x'`]: ["codex", "gpt-x"],
  [`'codex' '--model' 'gpt-x' -c k=v`]: ["codex", "gpt-x"],
  [`'codex' 'say' '--model' 'x' extra`]: ["codex", "x"],
  [`LC_ALL=C 'codex' '--model' 'gpt-x' plain`]: ["codex", "gpt-x"],
};
test("main 동치 불변식: main(4176552)이 읽던 모델·실행기는 바로잡은 오독 말고는 그대로다 — 지난 세 검수 반례 전부", () => {
  const inputs = [
    "codex", "claude", 'codex -p lite --model gpt-6-astra -c model_reasoning_effort="medium"', "codex --model=gpt-6-sol",
    "LC_ALL=C /opt/homebrew/bin/claude --model claude-fable-5-1", "omo --model openai-codex/gpt-6-astra --thinking high",
    "codex resume abc --model gpt-6-luna", `codex -p lite --model 'kimi/k3[1m]'`,
    `codex --cd="--model" "inspect project" --model fixture-old`, `codex "please describe --model" --model fixture-old`,
    `codex "--model" --model y`, `codex "describe --model x" --model fixture-old`, `codex "describe --model x"`,
    `codex --model="gpt-x" -c a=b`, `codex --model='gpt-x'`, `codex -p 'a --model b' --model=gpt-z`,
    `codex --cd '--model' 'inspect' --model fixture-old`, `codex 'x --model' --model=fixture-old`,
    `codex "a" "--model" --model y`, `codex --config 'p="--model z"' --model fixture-old`,
    `codex "--model=" --model fixture-old`, `codex -m a "--model b"`, `FOO="--model" codex --model m1`,
    `codex "please say '--model' aloud" '--model' 'fixture-old'`, `codex '--model' 'fixture-old' "please say '--model' aloud"`,
    `codex "please say '--model' aloud"`, `codex '--model' 'gpt-x'`, `'codex' '--model' 'gpt-x' -c k=v`,
    `'codex' 'say' '--model' 'x' extra`, `LC_ALL=C 'codex' '--model' 'gpt-x' plain`,
  ];
  for (const cmd of inputs) {
    const described = describeStartCmd(cmd);
    if (Object.hasOwn(BEYOND_MAIN, cmd)) {
      assert.equal(MAIN_MODEL(cmd.trim()), undefined, `main이 읽던 모델은 바꾸지 않는다: ${cmd}`);
      assert.deepEqual([described.harness, described.model], BEYOND_MAIN[cmd], cmd);
      continue;
    }
    assert.equal(described.model, MISREAD_FIXED[cmd]?.[1] ?? MAIN_MODEL(cmd.trim()), `model: ${cmd}`);
    assert.equal(described.harness, MAIN_HARNESS(cmd), `harness: ${cmd}`);
  }
});

test("옵션 자리의 모델을 프롬프트 안 --model 문구보다 먼저 읽는다 — KDN-TODO-1164", () => {
  for (const [cmd, [misread, model]] of Object.entries(MISREAD_FIXED)) {
    assert.equal(MAIN_MODEL(cmd), misread, `옛 읽기의 오독: ${cmd}`);
    const described = describeStartCmd(cmd);
    assert.deepEqual([described.harness, described.model, described.cmd], ["codex", model, cmd], cmd);
  }
});

test("옛 읽기가 이미 옵션 자리의 값을 잡던 명령은 뒤에 다른 --model이 있어도 그대로다", () => {
  for (const [cmd, model] of [
    [`codex --model gpt-real "explain --model demo"`, "gpt-real"],
    [`codex --model=gpt-real "explain --model demo"`, "gpt-real"],
    ["codex --model real --cd '--model' inspect", "real"],
    ["claude --model a --model b", "a"],
    ["codex --model b -m a", "b"],
    ["codex -m real --model=demo", "demo"], // `--`가 없으면 뒤의 --model도 실제 옵션이다
    ["codex --model real -- '--model=demo'", "real"],
    // 옵션 자리에서 모델을 읽지 못하는 명령은 옛 읽기 그대로다.
    ["mytool --model m1", "m1"],
    ["codex --model gpt-x; rm x", "gpt-x;"],
    [`codex -- "explain --model demo"`, "demo"],
  ]) {
    assert.equal(MAIN_MODEL(cmd), model, cmd);
    assert.equal(describeStartCmd(cmd).model, model, cmd);
  }
});

// -m(짧은 옵션)으로 띄운 역할도 원장 model 칸을 채운다. main이 `--model`에서 값을 읽던 명령은 위 main 동치 규칙 그대로다.
test("-m으로 띄운 명령은 모델 칸을 채우고, 프롬프트 안의 --model보다 먼저 읽는다", () => {
  const table = [
    ["codex -m gpt-6-sol", "gpt-6-sol", "codex"],
    ["codex -p lite -m gpt-6-sol -c model_reasoning_effort=\"high\"", "gpt-6-sol", "codex"],
    ["LC_ALL=C /opt/bin/codex -m 'kimi/k3[1m]'", "kimi/k3[1m]", "codex"],
    [`'codex' '-m' 'gpt-6-sol' --no-alt-screen`, "gpt-6-sol", "codex"],
    ["codex -p lite", undefined, "codex"],
    ["codex -m", undefined, "codex"],
    ["codex \"use -m x\"", undefined, "codex"],
    ["python3 -m http.server", undefined, "python3"], // 등록 실행기가 아니면 -m은 모델이 아니다
    ["codex -m gpt-6-sol; rm x", undefined, "codex"],
    [`codex -m a "--model b"`, "a", "codex"],
    [`codex '--model' 'gpt-x'`, "gpt-x", "codex"],
    [`codex "please say '--model' aloud" '--model' 'fixture-old'`, "fixture-old", "codex"],
    [`codex "please say '--model' aloud" -m gpt-6-sol`, "gpt-6-sol", "codex"],
    [`codex -m real -- '--model' 'demo'`, "real", "codex"],
  ];
  for (const [cmd, model, harness] of table) {
    const described = describeStartCmd(cmd);
    assert.deepEqual([described.model, described.harness, described.cmd], [model, harness, cmd], cmd);
  }
});

test("앞붙임 환경 변수 값에 공백이 있어도 실행기·모델을 읽고 값 조각을 칸에 남기지 않는다", () => {
  for (const [name, prefix] of [["공백", "KT_DIR='/a b/한글'"], ["여럿", "KT_VALUE=/a KT_DIR='/a b'"],
    ["작은따옴표", `KT_DIR='it'"'"'s x'`], ["값 안 --model", "KT_DIR='x --model wrong'"]]) {
    for (const cmd of ["claude --model m --effort low", "'/opt/bin/claude' '--model' 'm' '--resume' 'c1'"]) {
      const { harness, model } = describeStartCmd(`${prefix} ${cmd}`);
      assert.ok(harness === "claude" && model === "m", name);
    }
  }
});

test("앞붙임 환경 변수 값에 --model이 있어도 -m 모델을 읽는다", () => {
  const { harness, model } = describeStartCmd("KT_DIR='x --model wrong' codex -m gpt-6-sol");
  assert.deepEqual([harness, model], ["codex", "gpt-6-sol"]);
});

test("실행기 없이 앞붙임 환경 변수만 있으면 실행기 칸을 비우고 값 조각을 남기지 않는다", () => {
  for (const [name, cmd] of [["하나", "KT_DIR='/a KTPART'"], ["여럿", "KT_VALUE=/a KT_DIR='/a KTPART'"],
    ["큰따옴표", 'KT_DIR="/a KTPART"'], ["뒤 공백", "KT_DIR='/a KTPART' "], ["값 안 --model", "KT_DIR='x --model KTPART'"]]) {
    const { harness, model } = describeStartCmd(cmd);
    assert.ok(harness === undefined && model === undefined, name);
  }
});
