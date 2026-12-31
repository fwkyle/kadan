import test from "node:test";
import assert from "node:assert/strict";
import { currentRottieWindow, planRestore, runRestore } from "../src/restore.mjs";
import { planSecretaryTab } from "../src/secretary-tab.mjs";
import { buildRottieCreateArgv, openWindow, removeRottieWindow, showRottieWindow } from "../src/floor-tmux.mjs";

const start = (session, extra = {}) => ({ kind: "start", session, role: session.slice(6), cwd: "/w", ...extra });

test("현재 로티 탭: 마지막 start의 탭을 쓰고 뒤이은 window 기록이 갈아 끼운다", () => {
  const entries = [
    start("kadan-a", { rottieTerminalId: "t1" }),
    { kind: "window", session: "kadan-a", rottieTerminalId: "t2" },
    start("kadan-b", { rottieTerminalId: "x1" }),
  ];
  assert.deepEqual(currentRottieWindow(entries, "kadan-a"), { role: "a", cwd: "/w", rottieTerminalId: "t2" });
  assert.equal(currentRottieWindow(entries, "kadan-b").rottieTerminalId, "x1");
  assert.equal(currentRottieWindow(entries, "kadan-c"), null);
});

test("현재 로티 탭: 탭 없이 다시 띄운 세션은 옛 탭을 물려받지 않는다", () => {
  const entries = [start("kadan-a", { rottieTerminalId: "t1" }), start("kadan-a", { window: "hidden" })];
  assert.equal(currentRottieWindow(entries, "kadan-a"), null);
});

test("복구 대상: 끝난 탭·지워진 탭·화면이 0인 unknown 탭만 고르고, 살아 있거나 모르는 탭과 창 기록 없는 세션은 건너뛴다", () => {
  const entries = [
    start("kadan-live", { rottieTerminalId: "t-live" }),
    start("kadan-dead", { rottieTerminalId: "t-dead" }),
    start("kadan-gone", { rottieTerminalId: "t-gone" }),
    start("kadan-closed", { rottieTerminalId: "t-closed" }),
    start("kadan-watch", { window: "hidden" }),
  ];
  const states = { "t-live": "running", "t-dead": "unknown", "t-closed": "closed" };
  const sessions = ["kadan-live", "kadan-dead", "kadan-gone", "kadan-closed", "kadan-watch"].map((session, i) => ({ session, pid: String(100 + i) }));
  const asked = [];
  const { items, error } = planRestore({
    sessions,
    entries,
    show: (id) => (states[id] ? { ok: true, state: states[id] } : { ok: false, code: "ROTTIE_TERMINAL_NOT_FOUND" }),
    clients: (session) => { asked.push(session); return { ok: true, count: 0 }; },
  });
  assert.equal(error, undefined);
  const bySession = Object.fromEntries(items.map((item) => [item.session, item]));
  assert.equal(bySession["kadan-live"].action, "skip");
  assert.equal(bySession["kadan-watch"].reason, "로티 창 기록 없음");
  assert.equal(bySession["kadan-dead"].action, "restore");
  assert.equal(bySession["kadan-dead"].oldState, "unknown");
  assert.equal(bySession["kadan-dead"].pid, "101");
  assert.equal(bySession["kadan-gone"].oldState, "없음");
  assert.equal(bySession["kadan-closed"].action, "skip");
  assert.match(bySession["kadan-closed"].reason, /알 수 없어 새 탭을 열지 않음\(로티 상태 closed\)/);
  assert.deepEqual(asked, ["kadan-dead"], "화면 수는 unknown 탭에만 묻는다");
});

test("복구 대상: 탭 조회가 하나라도 실패하면 아무것도 고르지 않는다", () => {
  const entries = [start("kadan-a", { rottieTerminalId: "t1" }), start("kadan-b", { rottieTerminalId: "t2" })];
  const result = planRestore({
    sessions: [{ session: "kadan-a", pid: "1" }, { session: "kadan-b", pid: "2" }],
    entries,
    show: (id) => (id === "t1" ? { ok: true, state: "unknown" } : { ok: false, code: "ROTTIE_APP_NOT_RUNNING" }),
  });
  assert.equal(result.items, undefined);
  assert.match(result.error, /ROTTIE_APP_NOT_RUNNING/);
});

test("복구 대상: 역할을 고르면 그 세션만 보고 없는 세션은 알린다", () => {
  const entries = [start("kadan-a", { rottieTerminalId: "t1" }), start("kadan-b", { rottieTerminalId: "t2" })];
  const shown = [];
  const { items } = planRestore({
    sessions: [{ session: "kadan-a", pid: "1" }, { session: "kadan-b", pid: "2" }],
    entries,
    only: ["kadan-b", "kadan-z"],
    show: (id) => {
      shown.push(id);
      return { ok: true, state: "exited" };
    },
  });
  assert.deepEqual(shown, ["t2"]);
  assert.deepEqual(items.map((item) => [item.session, item.action]), [["kadan-z", "skip"], ["kadan-b", "restore"]]);
  assert.equal(items[0].reason, "세션 없음");
});

test("복구 실행: 새 멱등 키로 탭을 열고 window 기록을 남기며 죽은 옛 탭만 지운다", () => {
  const opened = [];
  const removed = [];
  const records = [];
  const lines = [];
  const items = [
    { session: "kadan-a", role: "a", cwd: "/w", pid: "10", oldTerminalId: "t1", oldState: "exited", action: "restore" },
    { session: "kadan-b", role: "b", cwd: "/w", pid: "11", oldTerminalId: "t2", oldState: "없음", action: "restore" },
    { session: "kadan-c", action: "skip", reason: "탭 살아 있음(running)" },
  ];
  const { failed } = runRestore({
    items,
    open: (item) => {
      opened.push(item);
      return { method: "rottie", rottieTerminalId: `new-${item.session}` };
    },
    remove: (id) => {
      removed.push(id);
      return { removed: true };
    },
    record: (entry) => records.push(entry),
    print: (line) => lines.push(line),
    now: () => 42,
  });
  assert.equal(failed, 0);
  // 데몬을 다시 켜도 로티는 멱등 키를 기억한다 — 옛 키(kadan-<세션>-<PID>)면 죽은 탭을 돌려준다.
  assert.deepEqual(opened.map((item) => item.idempotencyKey), ["kadan-kadan-a-10-after-t1", "kadan-kadan-b-11-after-t2"]);
  assert.notEqual(opened[0].idempotencyKey, "kadan-kadan-a-10");
  assert.deepEqual(removed, ["t1"]);
  assert.deepEqual(records[0], {
    kind: "window", role: "a", session: "kadan-a", rottieTerminalId: "new-kadan-a", restoredFrom: "t1", oldState: "exited", panePid: "10",
  });
  assert.equal(records.length, 2);
  assert.match(lines.at(-1), /건너뜀: kadan-c/);
});

test("복구 실행: 탭을 못 붙이면 기록 없이 실패로 센다", () => {
  const records = [];
  const { failed } = runRestore({
    items: [{ session: "kadan-a", role: "a", pid: "10", oldTerminalId: "t1", oldState: "exited", action: "restore" }],
    open: () => null,
    remove: () => assert.fail("옛 탭을 지우면 안 된다"),
    record: (entry) => records.push(entry),
    print: () => {},
  });
  assert.equal(failed, 1);
  assert.deepEqual(records, []);
});

test("로티 탭 생성 인자: 멱등 키를 주면 그 키를, 없으면 세션·PID 키를 쓴다", () => {
  const base = { role: "a", session: "kadan-a", cwd: "/w", socket: "kadan", panePid: "10" };
  const keyOf = (argv) => argv[argv.indexOf("--idempotency-key") + 1];
  assert.equal(keyOf(buildRottieCreateArgv(base)), "kadan-kadan-a-10");
  assert.equal(keyOf(buildRottieCreateArgv({ ...base, idempotencyKey: "k2" })), "k2");
});

test("로티 탭 상태 조회: 상태·없는 탭·JSON 아닌 실패를 구분한다", () => {
  const reply = (stdout, status = 0) => () => ({ stdout, status });
  const ok = showRottieWindow({ bin: "/r", terminalId: "t", spawnFn: reply(JSON.stringify({ ok: true, result: { terminal: { state: "unknown" } } })) });
  assert.deepEqual(ok, { ok: true, state: "unknown" });
  const missing = showRottieWindow({ bin: "/r", terminalId: "t", spawnFn: reply(JSON.stringify({ ok: false, error: { code: "ROTTIE_TERMINAL_NOT_FOUND" } }), 3) });
  assert.deepEqual(missing, { ok: false, code: "ROTTIE_TERMINAL_NOT_FOUND", message: "Rottie terminal show failed" });
  const broken = showRottieWindow({ bin: "/r", terminalId: "t", spawnFn: reply("boom", 4) });
  assert.deepEqual(broken, { ok: false, code: 4, message: "Rottie terminal show failed" });
});

test('숨김 역할에 붙인 Rottie 탭은 같은 pane 세대의 window 기록만 받는다', () => {
  const entries = [start('kadan-a', {window: 'hidden', panePid: '20'})];
  assert.equal(currentRottieWindow(entries, 'kadan-a'), null);
  entries.push({kind: 'window', session: 'kadan-a', panePid: '99', rottieTerminalId: 'wrong'});
  assert.equal(currentRottieWindow(entries, 'kadan-a'), null);
  entries.push({kind: 'window', session: 'kadan-a', panePid: '20', rottieTerminalId: 'attached'});
  assert.equal(currentRottieWindow(entries, 'kadan-a').rottieTerminalId, 'attached');
});

// 창 폴더: 살아 있는 역할에 다른 폴더에서 kadan start를 다시 치면 명령 없는 start가 붙고 폴더는 다시 친 쪽이다.
const launched = (extra = {}) => start("kadan-a", { cmd: "sleep 120", cwd: "/work", panePid: 10, ...extra });
const again = (extra = {}) => start("kadan-a", { cwd: "/other", panePid: 10, ...extra });
const attached = { kind: "window", session: "kadan-a", panePid: "10", rottieTerminalId: "t2" };
const stopped = { kind: "stop", session: "kadan-a", role: "a" };

// 죽은 탭을 되살리는 길을 끝까지 돌리고, 가짜 로티가 받은 --workspace와 새 창 기록을 돌려준다(실제 로티는 부르지 않는다).
function restoredWorkspace(entries, pid = "10") {
  const { items, error } = planRestore({
    sessions: [{ session: "kadan-a", pid }], entries, show: () => ({ ok: false, code: "ROTTIE_TERMINAL_NOT_FOUND" }),
  });
  assert.equal(error, undefined);
  const calls = [];
  const records = [];
  const { failed } = runRestore({
    items,
    open: (item) => openWindow(item.session, "darwin", {
      choice: { kind: "rottie" }, rottieBin: "/fake/rottie", waitForClient: () => true,
      role: item.role, cwd: item.cwd, panePid: item.pid, idempotencyKey: item.idempotencyKey,
      spawnFn: (bin, argv) => {
        calls.push(argv);
        return { status: 0, stdout: JSON.stringify({ ok: true, result: { terminal: { id: "t-new", pid: 1 } } }) };
      },
    }),
    remove: () => assert.fail("이미 없는 탭은 지우지 않는다"),
    record: (entry) => records.push(entry),
    print: () => {},
  });
  assert.equal(failed, 0);
  assert.equal(calls.length, 1);
  return { workspace: calls[0][calls[0].indexOf("--workspace") + 1], restoredFrom: records[0].restoredFrom };
}

test("창 폴더: 로티 탭 역할에 다른 폴더에서 start를 다시 쳐도 그 세대를 띄운 폴더로 되살린다", () => {
  const entries = [launched({ rottieTerminalId: "t1" }), again({ rottieTerminalId: "t1b" })];
  assert.deepEqual(currentRottieWindow(entries, "kadan-a"), { role: "a", cwd: "/work", rottieTerminalId: "t1b" });
  assert.deepEqual(restoredWorkspace(entries), { workspace: "/work", restoredFrom: "t1b" });
});

test("창 폴더: 숨김 시작 → 다른 폴더에서 다시 start → attach 뒤에도 그 세대를 띄운 폴더로 되살린다", () => {
  const entries = [launched({ window: "hidden" }), again({ window: "hidden" }), attached];
  assert.deepEqual(currentRottieWindow(entries, "kadan-a"), { role: "a", cwd: "/work", rottieTerminalId: "t2" });
  assert.deepEqual(restoredWorkspace(entries), { workspace: "/work", restoredFrom: "t2" });
});

test("창 폴더: stop 뒤 다른 폴더에서 새로 띄운 세대는 새 폴더를 쓴다", () => {
  const before = [launched({ rottieTerminalId: "t1" }), stopped];
  const relaunched = [...before, launched({ cwd: "/other", panePid: 11, rottieTerminalId: "t3" })];
  assert.deepEqual(restoredWorkspace(relaunched, "11"), { workspace: "/other", restoredFrom: "t3" });
  // 명령을 모르는 새 세대는 PID가 우연히 같아도 끈 세대의 폴더를 빌리지 않는다.
  const unknownCmd = [...before, again({ rottieTerminalId: "t3" })];
  assert.equal(currentRottieWindow(unknownCmd, "kadan-a").cwd, "/other");
});

test("창 폴더: 띄운 기록이 안 보이면 마지막 start의 폴더를 쓰고, 탭·숨김 판정은 마지막 start 그대로다", () => {
  const tail = [again({ rottieTerminalId: "t1" })];
  assert.equal(currentRottieWindow(tail, "kadan-a").cwd, "/other");
  const hiddenAgain = [launched({ rottieTerminalId: "t1" }), again({ window: "hidden" })];
  assert.equal(currentRottieWindow(hiddenAgain, "kadan-a"), null);
  assert.equal(currentRottieWindow([...hiddenAgain, { ...attached, panePid: "99" }], "kadan-a"), null);
});

// ---- KDN-TODO-152: kadan restore와 비서 탭이 로티 탭 상태를 같은 기준으로 읽는다 ----
const TAB = [start("kadan-비서", { rottieTerminalId: "old" })];
const restoreVerdict = (shown, clients) => {
  const plan = planRestore({ sessions: [{ session: "kadan-비서", pid: "1" }], entries: TAB, show: () => shown, clients });
  return plan.items?.[0].action === "restore";
};
const secretaryVerdict = (shown, clients) => planSecretaryTab({
  setting: { window: "rottie", rottieBin: "/fixture/rottie" }, env: { KADAN_WINDOW: "rottie" }, session: "kadan-비서",
  entries: TAB, connect: () => ({ ok: true }), show: () => shown, clients,
}).open;

test("탭 상태 판정: 로티 답 × tmux 화면 수마다 kadan restore와 비서 탭의 답이 같다", () => {
  const state = (value) => ({ ok: true, state: value });
  const failed = (code) => ({ ok: false, code });
  const zero = () => ({ ok: true, count: 0 });
  const reads = { 없음: undefined, "0개": zero, "1개": () => ({ ok: true, count: 1 }), 못읽음: () => ({ ok: false, code: "tmux-exit-1" }),
    던짐: () => { throw new Error("boom"); }, 이상한값: () => ({ ok: true, count: "0" }), 빈답: () => undefined };
  const opens = (shown, name) => shown.state === "exited" || shown.code === "ROTTIE_TERMINAL_NOT_FOUND"
    || (shown.state === "unknown" && name === "0개");
  const shows = [...["running", "created", "exited", "unknown", "closed", "lost", "", "weird"].map(state),
    failed("ROTTIE_TERMINAL_NOT_FOUND"), failed("ROTTIE_APP_NOT_RUNNING")];
  for (const shown of shows) {
    for (const [name, clients] of Object.entries(reads)) {
      const label = `${JSON.stringify(shown)} · 화면 ${name}`;
      assert.equal(secretaryVerdict(shown, clients), opens(shown, name), `비서 탭: ${label}`);
      assert.equal(restoreVerdict(shown, clients), opens(shown, name), `restore: ${label}`);
    }
  }
});

test("복구 대상: unknown인데 화면이 붙어 있거나 수를 모르면 열지 않고 이유를 알린다", () => {
  const plan = (clients, state = "unknown") => planRestore({ sessions: [{ session: "kadan-비서", pid: "1" }], entries: TAB,
    show: () => ({ ok: true, state }), clients }).items[0];
  const one = plan(() => ({ ok: true, count: 1 }));
  assert.deepEqual([one.action, /unknown.*화면 1개/.test(one.reason)], ["skip", true], one.reason);
  const unread = plan(() => ({ ok: false, code: "tmux-exit-1" }));
  assert.deepEqual([unread.action, /화면 수.*tmux-exit-1/.test(unread.reason)], ["skip", true], unread.reason);
  const other = plan(() => assert.fail("unknown이 아니면 tmux에 묻지 않는다"), "lost");
  assert.deepEqual([other.action, /lost/.test(other.reason)], ["skip", true], other.reason);
});

// 옛 탭 상태가 unknown인 세션 하나를 되살린다. 부른 순서와 원장 기록, 출력을 돌려준다.
function runUnknown({ removal = { removed: true }, opened = { rottieTerminalId: "new" } } = {}) {
  const calls = [], records = [], lines = [];
  const { failed } = runRestore({
    items: [{ session: "kadan-a", role: "a", pid: "10", oldTerminalId: "t1", oldState: "unknown", action: "restore" }],
    open: () => { calls.push("open"); return opened; },
    remove: (id) => { calls.push(`remove ${id}`); return removal; },
    record: (entry) => records.push(entry), print: (line) => lines.push(line),
  });
  return { calls, records, failed, text: lines.join("\n") };
}

test("복구 실행: unknown이면 옛 탭 제거가 먼저이고, 지워졌거나 이미 없을 때만 새 탭을 연다", () => {
  for (const removal of [{ removed: true }, { removed: false, code: "ROTTIE_TERMINAL_NOT_FOUND" }]) {
    const done = runUnknown({ removal });
    assert.deepEqual([done.calls, done.failed, done.records.length], [["remove t1", "open"], 0, 1], JSON.stringify(removal));
    assert.deepEqual([done.records[0].rottieTerminalId, done.records[0].oldState], ["new", "unknown"]);
  }
  for (const code of ["ROTTIE_TERMINAL_RUNNING", "ROTTIE_TERMINAL_QUERY_FAILED", "ETIMEDOUT"]) {
    const refused = runUnknown({ removal: { removed: false, code } });
    assert.deepEqual([refused.calls, refused.failed, refused.records], [["remove t1"], 1, []], code);
    assert.match(refused.text, new RegExp(code));
  }
});

test("복구 실행: unknown 옛 탭을 지운 뒤 새 탭이 안 열리거나 옛 탭과 같은 ID가 오면 기록 없이 실패다", () => {
  for (const opened of [null, { rottieTerminalId: "t1", created: false }]) {
    const lost = runUnknown({ opened });
    assert.deepEqual([lost.calls, lost.failed, lost.records], [["remove t1", "open"], 1, []], JSON.stringify(opened));
    assert.match(lost.text, /복구 실패: kadan-a/);
  }
});

// 새 탭은 만들어졌는데 응답만 잃은 경우(exec-ffbd2dc6 지적 1). 가짜 로티는 실제 규칙을 따른다(Rottie cli/memory.rs resolve_idempotency):
// 있는 탭의 키로 다시 만들면 그 탭을 created:false로 돌려주고, 제거한 탭의 키면 충돌이다.
// first·second: 첫째·둘째로 만든 탭의 상태. running이 아니면 화면이 붙지 않는다. lost·lostSecond: 그 탭을 만든 응답을 잃는다.
function restoreWithLostReply(oldState, { first = "running", second = "running", lost = true, lostSecond = false } = {}) {
  const session = "kadan-a", entries = [start(session, { rottieTerminalId: "old", panePid: "10" })];
  const tabs = new Map(oldState === "없음" ? [] : [["old", oldState]]), byKey = new Map(), keys = [], states = [];
  const reply = (result) => ({ status: 0, stdout: JSON.stringify({ ok: true, result }) });
  const refuse = (code) => ({ status: 3, stdout: JSON.stringify({ ok: false, error: { code } }) });
  const spawnFn = (bin, args) => {
    const id = args[args.indexOf("--terminal") + 1];
    if (args[1] === "show") return tabs.has(id) ? reply({ terminal: { state: tabs.get(id) } }) : refuse("ROTTIE_TERMINAL_NOT_FOUND");
    if (args[1] === "remove") return tabs.delete(id) ? reply({}) : refuse("ROTTIE_TERMINAL_NOT_FOUND");
    assert.equal(args[1], "create");
    const key = args[args.indexOf("--idempotency-key") + 1];
    keys.push(key);
    const saved = byKey.get(key);
    if (saved) return tabs.has(saved) ? reply({ terminal: { id: saved, pid: 1 }, created: false }) : refuse("ROTTIE_IDEMPOTENCY_CONFLICT");
    const made = `new-${byKey.size + 1}`;
    byKey.set(key, made);
    tabs.set(made, { "new-1": first, "new-2": second }[made] ?? "running");
    if ((made === "new-1" && lost) || (made === "new-2" && lostSecond)) return { status: null, stdout: "" };
    return reply({ terminal: { id: made, pid: 1 }, created: true });
  };
  const rottie = { bin: "/fake/rottie", spawnFn };
  // 시각이 다른 두 번의 kadan restore. 화면 수는 0으로 둔다(NOT_FOUND 길은 화면 수를 보지 않는다).
  const restore = (time) => {
    const { items } = planRestore({ sessions: [{ session, pid: "10" }], entries, clients: () => ({ ok: true, count: 0 }),
      show: (terminalId) => showRottieWindow({ ...rottie, terminalId }) });
    states.push(items[0].oldState);
    return runRestore({ items, now: () => time, print: () => {}, record: (entry) => entries.push(entry),
      remove: (terminalId) => removeRottieWindow({ ...rottie, terminalId }),
      open: (item) => openWindow(item.session, "darwin", { choice: { kind: "rottie" }, rottieBin: rottie.bin, spawnFn, warn: () => {},
        waitForClient: () => [...tabs.values()].includes("running"),
        role: item.role, cwd: item.cwd, panePid: item.pid, idempotencyKey: item.idempotencyKey }) }).failed;
  };
  return { restore, tabs, byKey, keys, states, windows: () => entries.filter((entry) => entry.kind === "window") };
}

test("복구 실행: 새 탭 생성 응답만 잃어도 다시 치면 같은 키로 그 탭을 돌려받아 탭 1개·창 기록 1개만 남는다", () => {
  for (const [oldState, second] of [["unknown", "없음"], ["exited", "exited"], ["없음", "없음"]]) {
    const run = restoreWithLostReply(oldState);
    assert.deepEqual([run.restore(1000), run.windows().length], [1, 0], `${oldState}: 응답을 잃으면 기록 없이 실패다`);
    assert.equal(run.restore(2000), 0, oldState);
    assert.deepEqual(run.states, [oldState, second], `${oldState}: 두 번째에 본 옛 탭 상태`);
    assert.deepEqual([...run.tabs.keys()], ["new-1"], `${oldState}: 탭은 하나다`);
    assert.equal(new Set(run.keys).size, 1, `${oldState}: 같은 옛 탭을 바꾸는 시도는 같은 키다`);
    assert.deepEqual(run.windows().map((entry) => [entry.rottieTerminalId, entry.restoredFrom]), [["new-1", "old"]]);
    // 그 새 탭이 다시 끊기면 옛 탭 ID가 바뀐 것이라 키도 달라지고, 새 탭을 따로 연다.
    run.tabs.set("new-1", "unknown");
    assert.equal(run.restore(3000), 0, oldState);
    assert.deepEqual([...run.tabs.keys()], ["new-2"], oldState);
    assert.equal(new Set(run.keys).size, 2, `${oldState}: 옛 탭이 다르면 키도 다르다`);
  }
});

// 응답은 정상인데 새 탭이 화면을 붙이기 전에 끝난 경우(exec-b8e3db09 지적 1). 같은 키만 쓰면 로티가 그 끝난 탭을 계속 돌려준다.
test("복구 실행: 새 탭이 붙기 전에 끝났으면 다음 restore가 그 탭을 건너뛰고 새 탭 하나를 붙인다", () => {
  for (const oldState of ["unknown", "exited", "없음"]) {
    for (const lost of [false, true]) {
      const label = `${oldState} · 응답 ${lost ? "잃음" : "정상"}`;
      const run = restoreWithLostReply(oldState, { first: "exited", lost });
      assert.deepEqual([run.restore(1000), run.windows().length], [1, 0], label);
      assert.equal(run.byKey.size, 1, `${label}: 한 번에 탭을 하나만 만든다`);
      assert.equal(run.restore(2000), 0, label);
      assert.deepEqual(run.windows().map((entry) => [entry.rottieTerminalId, entry.restoredFrom]), [["new-2", "old"]], label);
      assert.equal(run.tabs.get("new-1"), "exited", `${label}: 끝난 탭을 스스로 지우지 않는다`);
      assert.deepEqual([run.restore(3000), run.byKey.size, run.windows().length], [0, 2, 1], `${label}: 세 번째는 살아 있어 건너뛴다`);
    }
  }
});

test("복구 실행: 첫 확인 때 안 붙었다가 늦게 붙은 탭은 그대로 쓰고 하나 더 만들지 않는다", () => {
  const run = restoreWithLostReply("unknown", { first: "created", lost: false });
  assert.equal(run.restore(1000), 1);
  assert.equal(run.restore(2000), 1, "아직 끝났다고 확인되지 않았으면 기다린다");
  run.tabs.set("new-1", "running");
  assert.equal(run.restore(3000), 0);
  assert.deepEqual([[...run.tabs.keys()], run.windows().length], [["new-1"], 1]);
});

// 화면 확인은 세션에 붙은 연결만 본다. 끝난 첫 탭이 둘째 탭의 연결을 자기 것으로 세면 원장에 끝난 탭이 남는다(exec-6a5e0891 지적 1).
test("복구 실행: 첫 탭이 끝난 뒤 둘째 탭이 늦게 붙거나 그 응답을 잃어도 끝난 첫 탭이 아니라 둘째 탭을 기록한다", () => {
  for (const [label, options] of [["늦게 붙음", { second: "created" }], ["응답 잃음", { lostSecond: true }]]) {
    const run = restoreWithLostReply("unknown", { first: "exited", lost: false, ...options });
    assert.deepEqual([run.restore(1000), run.restore(2000), run.windows().length], [1, 1, 0], label);
    run.tabs.set("new-2", "running");
    assert.equal(run.restore(3000), 0, label);
    assert.deepEqual(run.windows().map((entry) => entry.rottieTerminalId), ["new-2"], label);
    assert.equal(run.byKey.size, 2, `${label}: 탭을 더 만들지 않는다`);
  }
});
