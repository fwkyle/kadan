// 작업자와 검수자가 같은 계열이면 경고·원장만 남기고 send는 막지 않는다.
import './helpers/isolated-home.mjs';
import test from "node:test";
import assert from "node:assert/strict";
import {
  dutyHead,
  familyConflictAlerts,
  guardedSend,
  modelFamily,
} from "../src/cli.mjs";

function floorAlive() {
  return {
    name: "fake",
    alive: () => true,
    pid: () => "111",
    send: () => ({}),
  };
}

function start(role, model) {
  return {
    kind: "start",
    role,
    session: `kadan-${role}`,
    panePid: "111",
    ...(model ? { model } : {}),
  };
}

test("openai-codex 접두가 있어도 gpt로 읽고, 모르는 이름은 모름이다", () => {
  assert.equal(modelFamily("openai-codex/gpt-6-astra"), "gpt");
  assert.equal(modelFamily("gpt-6-astra"), "gpt");
  assert.equal(modelFamily("anthropic/claude-opus-5"), "claude");
  assert.equal(modelFamily("claude-fable-5-1"), "claude");
  // claude 실행기의 짧은 별명 (claude --model fable / --model opus)
  assert.equal(modelFamily("fable"), "claude");
  assert.equal(modelFamily("opus"), "claude");
  assert.equal(modelFamily("zai/glm-5.3-flash"), "glm");
  assert.equal(modelFamily("kimi/k3[1m]"), "kimi");
  assert.equal(modelFamily("xai/grok-4.6"), "grok");
  assert.equal(modelFamily("command-code/deepseek-deepseek-v4-flash"), "deepseek");
  assert.equal(modelFamily("google/gemini-2.5-pro"), "gemini");
  // devin 실행기 (devin --model swe-2-max)
  assert.equal(modelFamily("swe-2-max"), "swe");
  assert.equal(modelFamily("swe-2-high"), "swe");
  assert.equal(modelFamily("mystery-model"), "모름");
  assert.equal(modelFamily(undefined), "모름");
  assert.equal(modelFamily(""), "모름");
});

test("판 접두사를 뺀 첫 직무 조각이 검수자면 비교하고, 후임 -2도 검수자다", () => {
  assert.equal(dutyHead("p-검수자"), "검수자");
  assert.equal(dutyHead("p-검수자-2"), "검수자");
  assert.equal(dutyHead("card47-검수자-2"), "검수자");
  assert.equal(dutyHead("p-작업자"), "작업자");
  assert.equal(dutyHead("p-작업자-감독보조"), "작업자");
  assert.equal(dutyHead("p-감독"), "감독");
});

test("정상 경로: 작업자 gpt / 검수자 claude → 경고 없음, 원장 alert 0줄, send 성공", () => {
  const records = [];
  const warnings = [];
  const previous = console.error;
  console.error = (line) => warnings.push(String(line));
  try {
    const sent = guardedSend({
      floor: floorAlive(),
      session: "kadan-p-검수자",
      role: "p-검수자",
      message: "검수해라",
      recordedPid: "111",
      env: { KADAN_ROLE: "p-감독" },
      record: (entry) => records.push(entry),
      readEntries: () => [
        start("p-작업자", "gpt-6-astra"),
        start("p-검수자", "anthropic/claude-opus-5"),
      ],
    });
    assert.equal(sent.kind, "send");
    assert.equal(sent.role, "p-검수자");
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, "send");
    assert.equal(warnings.length, 0);
  } finally {
    console.error = previous;
  }
});

test("작업자와 검수자가 같은 계열이어도 조용히 통과하던 것 — 2026-09-06", () => {
  const records = [];
  const warnings = [];
  const previous = console.error;
  console.error = (line) => warnings.push(String(line));
  try {
    const sent = guardedSend({
      floor: floorAlive(),
      session: "kadan-p-검수자",
      role: "p-검수자",
      message: "검수해라",
      recordedPid: "111",
      env: { KADAN_ROLE: "p-감독" },
      record: (entry) => records.push(entry),
      readEntries: () => [
        start("p-작업자", "gpt-6-astra"),
        start("p-검수자", "openai-codex/gpt-6-astra"),
      ],
    });
    assert.equal(sent.kind, "send");
    assert.equal(records.filter((entry) => entry.kind === "send").length, 1);
    const alerts = records.filter((entry) => entry.kind === "alert");
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].alertKind, "계열겹침");
    assert.equal(alerts[0].level, "AMBER");
    assert.equal(alerts[0].role, "p-검수자");
    assert.equal(alerts[0].counterpart, "p-작업자");
    assert.equal(alerts[0].model, "openai-codex/gpt-6-astra");
    assert.equal(alerts[0].counterpartModel, "gpt-6-astra");
    assert.equal(alerts[0].by, "p-감독");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /계열겹침/);
    assert.match(warnings[0], /p-작업자/);
    assert.match(warnings[0], /p-검수자/);
    assert.match(warnings[0], /gpt/);
  } finally {
    console.error = previous;
  }
});

test("옛 원장 줄(model 없음)은 모름으로 읽고 알리되 send를 막지 않는다", () => {
  const records = [];
  const sent = guardedSend({
    floor: floorAlive(),
    session: "kadan-p-검수자",
    role: "p-검수자",
    message: "검수해라",
    recordedPid: "111",
    env: { KADAN_ROLE: "p-감독" },
    record: (entry) => records.push(entry),
    readEntries: () => [start("p-작업자"), start("p-검수자", "anthropic/claude-opus-5")],
  });
  assert.equal(sent.kind, "send");
  const alerts = records.filter((entry) => entry.kind === "alert");
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].alertKind, "계열겹침");
  assert.equal(alerts[0].counterpartFamily, "모름");
  assert.equal("counterpartModel" in alerts[0], false);
});

test("검수자가 아닌 역할에게 보낼 때는 비교 자체를 하지 않는다", () => {
  const worker = familyConflictAlerts({
    role: "p-작업자",
    session: "kadan-p-작업자",
    entries: [start("p-작업자", "gpt-6-astra"), start("p-검수자", "gpt-6-astra")],
  });
  const supervisor = familyConflictAlerts({
    role: "p-감독",
    session: "kadan-p-감독",
    entries: [start("p-작업자", "gpt-6-astra"), start("p-검수자", "gpt-6-astra")],
  });
  assert.deepEqual(worker, []);
  assert.deepEqual(supervisor, []);

  const records = [];
  guardedSend({
    floor: floorAlive(),
    session: "kadan-p-작업자",
    role: "p-작업자",
    message: "일해라",
    recordedPid: "111",
    record: (entry) => records.push(entry),
    readEntries: () => [start("p-작업자", "gpt-6-astra"), start("p-검수자", "gpt-6-astra")],
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].kind, "send");
});

// 살아 있는 역할에 kadan start를 다시 치면 명령·모델이 없는 start가 끝에 붙는다(retyped). 그 세대를 띄운 기록의 모델로 본다.
const launched = (role, model, panePid = "111") => ({ ...start(role, model), harness: "codex", cmd: `codex --model ${model}`, panePid });
const retyped = (role, panePid = "111") => ({ ...start(role), panePid });
const stopped = (role) => ({ kind: "stop", role, session: `kadan-${role}` });
const WORKER = "p-작업자", REVIEWER = "p-검수자";
const conflicts = (entries) => familyConflictAlerts({ role: REVIEWER, session: `kadan-${REVIEWER}`, entries })
  .map(({ alert }) => [alert.counterpart, alert.counterpartModel ?? null, alert.model ?? null]);

test("다시 친 start 뒤에도 띄운 모델로 계열을 비교하고, 새 세대면 앞 세대 모델을 빌리지 않는다", () => {
  const pair = [launched(WORKER, "opus"), launched(REVIEWER, "gpt-6-sol")];
  const same = [launched(WORKER, "gpt-6-astra"), launched(REVIEWER, "gpt-6-sol")];
  const table = [
    ["다른 계열", pair, []],
    ["다른 계열 + 검수자 다시 침", [...pair, retyped(REVIEWER)], []],
    ["다른 계열 + 작업자·검수자 여러 번 다시 침", [...pair, retyped(REVIEWER), retyped(WORKER), retyped(REVIEWER)], []],
    ["같은 계열 + 검수자 다시 침", [...same, retyped(REVIEWER)], [[WORKER, "gpt-6-astra", "gpt-6-sol"]]],
    ["검수자 PID가 바뀐 명령 없는 start", [...pair, retyped(REVIEWER, "222")], [[WORKER, "opus", null]]],
    ["검수자 stop 뒤 명령 없는 start(PID 우연 일치)", [...pair, stopped(REVIEWER), retyped(REVIEWER)], [[WORKER, "opus", null]]],
    ["작업자 stop 뒤 명령 없는 start", [...pair, stopped(WORKER), retyped(WORKER)], [[WORKER, null, "gpt-6-sol"]]],
    ["끈 작업자는 마지막 세대의 모델", [...same, stopped(WORKER)], [[WORKER, "gpt-6-astra", "gpt-6-sol"]]],
    ["시작 기록 없이 stop만 있는 작업자는 비교하지 않는다", [...pair, stopped("p-작업자-2")], []],
  ];
  for (const [name, entries, want] of table) assert.deepEqual(conflicts(entries), want, name);
});

test("계열 비교는 받은 원장 배열을 한 번만 훑는다 — 작업자 수를 따라가지 않는다", () => {
  const workers = Array.from({ length: 20 }, (_, i) => launched(`p-작업자-${i}`, "opus"));
  let reads = 0;
  const entries = new Proxy([...workers, launched(REVIEWER, "gpt-6-sol")], {
    get(target, key) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key);
    },
  });
  assert.deepEqual(conflicts(entries), []);
  assert.equal(reads, entries.length);
});
