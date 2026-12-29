// kadan solo — 자유 세션(solo)을 한 낱말로 연다.
// Why: kyle이 긴 `kadan start <이름> --profile solo --cmd '…'` 대신 실행기·모델만 골라 바로 묻고 일하고 싶다.
// 띄우는 일은 `kadan start --profile solo`와 같은 함수(cmdStart)가 한다. 여기서는 (1) 무엇으로 띄울지 고르고 (2) 이름을 짓고
// (3) 새로 만든 경우에만 고른 값을 기억한다.
// - 어디서 온 값이든(직전 선택·즐겨찾기·실행기 지름길·직접 지정) 띄우기 직전에 지금 설정으로 다시 검사한다(checkChoice).
// - 다시 시도하는 실패는 "이름이 이미 쓰인다" 하나뿐이다. 그 밖의 실패는 그대로 알리고 끝낸다(잠긴 규칙 3). 잠금 파일은 없다.
// - 전체 화면 TUI가 아니다: node 내장 readline으로 번호를 받는다.
// 이 데이터가 10배면? 한 번 치고 끝나는 명령이다. 시작·관계표 기록과 카드·업무 요약을 한 번 읽고(재시도 때 다시 읽지 않는다),
// cmdStart가 시도마다 원장 전체를 읽는다(최대 4번). 둘 다 줄 수에 비례한다.
import readline from "node:readline";
import { floor } from "../floor.mjs";
import { ledgerHome, readRecoveryLedger } from "../ledger.mjs";
import { sessionName } from "../cli-basics.mjs";
import { CardStore } from "../card-store.mjs";
import { WorkStore } from "../work-store.mjs";
import { readActiveHierarchyStrict } from "../hierarchy-register.mjs";
import { workdirInsideHome, workdirInsideHomeMessage } from "../cli-start-support.mjs";
import { checkChoice, fillLaunchCommand, readSettings, runnerChoices } from "../runner-settings.mjs";
import { parseAsSpec } from "../start-as.mjs";
import { SOLO_PROFILE, soloNameRefusal } from "../solo-guard.mjs";
import { assertSoloNameable, nextSoloName } from "../solo-name.mjs";
import { readSoloLast, soloLastFor, writeSoloLast } from "../solo-last.mjs";
import { SESSION_EXISTS, cmdStart } from "./start.mjs";
import { SOLO_MAIL_USAGE, cmdSoloMail } from "../solo-mail.mjs";

export { SOLO_MAIL_USAGE };
export const SOLO_USAGE = "사용: kadan solo [<실행기> | <실행기>:<모델>[:<강도>] | --cmd '<실행 명령>']"
  + " [--name <이름>] [--hidden] [--json] — 자유 세션(solo)을 새로 연다. "
  + "인자가 없으면 번호로 고른다(터미널에서만, 엔터는 직전 선택). 실행기만 적으면 그 실행기로 마지막에 고른 모델로 연다. "
  + "--cmd는 실행 모델 설정에 없는 명령을 그대로 쓰고 직전 선택으로 기억하지 않는다. "
  + "이름은 <레포>-solo-N으로 자동으로 짓고 --name으로 직접 정할 수 있다. "
  + "살아 있는 자유 세션 여럿에게 한 번에 보내기: kadan solo mail <본문>(kadan solo mail --help)."
  + "\n  kadan solo options [--json] — 세션을 열지 않고 직전 선택과 고를 수 있는 모델을 보인다(읽기 전용)."
  + "\n  kadan solo <지정> --json — 연 세션의 이름을 JSON 한 줄로 낸다(안내는 표준 오류로, 고르는 화면은 띄우지 않는다).";

// 이름이 겹쳤을 때 다음 번호로 다시 해 보는 횟수(첫 시도는 빼고 센다).
export const NAME_RETRIES = 3;
const SPEC_FORM = "<실행기>:<모델>[:<강도>]";
const OPTIONS = ["cmd", "name", "hidden", "json", "help"];
const NO_SETTINGS = "실행 모델 설정이 없다 — kadan runners init 먼저. 설정 없이 열려면: kadan solo --cmd '<실행 명령>'";
const NO_MODELS = "고를 수 있는 모델이 없다 — kadan runners show로 실행 모델 설정을 확인하라";
// 다른 프로그램(로티)이 읽는 JSON의 버전과 그룹 이름. 형식 원문: docs/runner-settings.md "다른 프로그램이 읽는 JSON".
const JSON_VERSION = 1;
const JSON_GROUPS = { "직전 선택": "last", "즐겨찾기": "favorite", "실행기와 모델": "runner" };

const refuse = (message, exitCode = 2) => Object.assign(new Error(message), { exitCode });
const filled = value => typeof value === "string" && value.trim() !== "";
const label = choice => [choice.runner, choice.model, choice.effort].filter(Boolean).join(" · ");
const spec = choice => [choice.runner, choice.model, choice.effort].filter(Boolean).join(":");
const needsEffort = (settings, runner) => settings.runners[runner].spawn.includes("{effort}");
const dim = text => `\x1b[2m${text}\x1b[0m`;

// 지금 설정으로 쓸 수 있으면 null, 아니면 이유. 자리가 없는 세션이라 역할 이름 없이 부른다(목록·강도·전역 차단과 그 일부만 푼 차단).
function choiceProblem(settings, choice) {
  try { checkChoice(settings, null, choice); return null; } catch (error) { return error.message; }
}

function assertFlags(flags, allowed, name) {
  const unknown = Object.keys(flags).filter(flag => !allowed.includes(flag));
  if (unknown.length)
    throw refuse(`${name}가 받지 않는 옵션: ${unknown.map(flag => `--${flag}`).join(", ")}\n${SOLO_USAGE}`);
  if (flags.json !== undefined && flags.json !== true) throw refuse("--json에는 값을 붙이지 않는다");
}

// 명령줄 → {cmd, name, hidden, json, runner, choice}. 받지 않는 옵션과 남는 인자는 모두 사용법과 함께 거절한다.
export function parseSoloArgs(argv, flags) {
  assertFlags(flags, OPTIONS, "kadan solo");
  if (argv.length > 1) throw refuse(`인자는 하나만 받는다: ${argv.join(" ")}\n${SOLO_USAGE}`);
  if (flags.cmd !== undefined && !filled(flags.cmd)) throw refuse("--cmd에는 실행 명령 하나가 필요하다");
  if (flags.name !== undefined && !filled(flags.name)) throw refuse("--name에는 이름 하나가 필요하다");
  if (flags.cmd !== undefined && argv.length) throw refuse("--cmd와 실행기 지정은 함께 쓸 수 없다");
  const out = { cmd: flags.cmd, name: flags.name, hidden: flags.hidden === true, json: flags.json === true,
    runner: null, choice: null };
  if (!argv.length) return out;
  if (!argv[0].includes(":")) return { ...out, runner: argv[0] };
  try { return { ...out, choice: parseAsSpec(argv[0]) }; }
  catch { throw refuse(`${SPEC_FORM} 꼴로 하나만 적는다(빈 칸·쉼표 없이): ${argv[0]}`); }
}

// 실행기 하나에서 지금 고를 수 있는 모델: [{runner, model, efforts}]. efforts는 강도를 받지 않는 실행기면 null.
// 강도 목록은 설정에서 온 값이라 첫 강도 하나로 모델의 등록·차단만 확인한다.
function openModels(settings, runner) {
  const listed = [...runnerChoices(settings, runner)], efforts = needsEffort(settings, runner);
  return listed
    .map(([model, levels]) => ({ runner, model, efforts: efforts ? levels : null }))
    .filter(({ model, efforts: levels }) => !choiceProblem(settings, { runner, model, effort: levels?.[0] }));
}

// 고르는 화면의 줄: 직전 선택 → 즐겨찾기 → 실행기 표. 앞에 나온 것과 똑같은 선택은 다시 싣지 않는다.
// problem이 있는 줄은 보이기만 하고 고를 수 없다. 모델 목록을 못 읽은 실행기는 notes로 알리고 건너뛴다.
export function soloMenu(settings, last) {
  const rows = [], notes = [], seen = new Set();
  const add = row => {
    if (!row.efforts && seen.has(spec(row))) return;
    if (!row.efforts) seen.add(spec(row));
    rows.push(row);
  };
  if (last) add({ group: "직전 선택", ...last });
  for (const item of settings.favorites ?? []) add({ group: "즐겨찾기", ...item, problem: choiceProblem(settings, item) });
  for (const runner of Object.keys(settings.runners)) {
    try { for (const row of openModels(settings, runner)) add({ group: "실행기와 모델", ...row }); }
    catch (error) { notes.push(`${runner}: 모델 목록을 읽지 못해 뺐다(${error.message})`); }
  }
  return { rows, notes };
}

// 직전 선택을 지금 쓸 수 있으면 last, 없으면 null. 지금 쓸 수 없으면 problem(이유)과 dropped(알리는 글)가 있다.
function usableLast(settings, saved) {
  const problem = saved ? choiceProblem(settings, saved.last) : null;
  return { last: saved && !problem ? saved.last : null, problem,
    dropped: problem ? `직전 선택(${label(saved.last)})은 지금 쓸 수 없습니다(${problem}).` : "" };
}

// 고르는 화면과 `solo options`가 같이 쓰는 줄. 그룹이 바뀔 때 빈 줄과 그룹 이름을 먼저 싣는다.
function menuLines(rows, { shade = text => text, tail = () => "" } = {}) {
  return rows.flatMap((row, i) => {
    const line = `  ${i + 1}) ${label(row)}${tail(row)}`;
    return [...(row.group !== rows[i - 1]?.group ? ["", row.group] : []),
      row.problem ? shade(`${line} (고를 수 없음: ${row.problem})`) : line];
  });
}

// `kadan solo options [--json]` — 세션을 열지 않고 고를 수 있는 목록만 낸다(읽기 전용).
// 실행 모델 설정·실행기의 모델 목록 파일·직전 선택만 읽는다. 원장·카드·tmux·창 설정은 읽지도 쓰지도 않는다(cli.mjs도 이 명령은
// 창 채우기와 쓰기 검사를 건너뛴다). 이 데이터가 10배면? 원장·카드 수와 무관하고 설정에 적힌 모델 수에만 비례한다.
function readOptions(home, settingsOf) {
  const broken = problem => ({ problem, saved: null, lastProblem: null, dropped: "", rows: [], notes: [] });
  try {
    const settings = settingsOf(home);
    if (!settings) return broken(NO_SETTINGS);
    const saved = readSoloLast(home), { last, problem, dropped } = usableLast(settings, saved);
    return { problem: null, saved, lastProblem: problem, dropped, ...soloMenu(settings, last) };
  } catch (error) { return broken(`실행 모델 설정을 읽지 못했다(${error.message})`); }
}

function optionsJson({ problem, saved, lastProblem, rows, notes }) {
  // 없는 값은 칸을 빼지 않고 null로 적는다.
  const cells = ({ runner, model, effort }) =>
    ({ runner: runner ?? null, model: model ?? null, effort: effort ?? null });
  const items = rows.map(row => ({
    group: JSON_GROUPS[row.group], ...cells(row), arg: row.efforts ? null : spec(row),
    efforts: row.efforts?.map(effort => ({ effort, arg: spec({ ...row, effort }) })) ?? null,
    problem: row.problem ?? null,
  }));
  const last = saved ? { ...cells(saved.last), arg: spec(saved.last), problem: lastProblem } : null;
  return { version: JSON_VERSION, problem, last, items, notes };
}

function optionsText({ problem, dropped, rows, notes }) {
  if (problem) return problem;
  const lines = menuLines(rows, { tail: row => row.efforts ? ` (강도: ${row.efforts.join(", ")})` : "" });
  const shown = dropped ? [dropped, ...lines] : lines.slice(1);
  return [...shown, ...(rows.length ? [] : [NO_MODELS]), ...notes].join("\n");
}

function cmdSoloOptions(argv, flags, { home, settingsOf }) {
  assertFlags(flags, ["json", "help"], "kadan solo options");
  if (argv.length) throw refuse(`kadan solo options는 인자를 받지 않는다: ${argv.join(" ")}\n${SOLO_USAGE}`);
  const found = readOptions(home, settingsOf);
  console.log(flags.json ? JSON.stringify(optionsJson(found)) : optionsText(found));
}

// 한 줄씩 묻는다. 입력이 끝나거나(Ctrl+D) 끊기면(Ctrl+C) null. 미리 붙여 넣은 줄도 잃지 않게 차례로 쌓아 둔다.
function lineAsker({ stdin, stdout }) {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  const lines = [];
  let waiting = null, closed = false;
  const give = value => { const resolve = waiting; waiting = null; resolve(value); };
  rl.on("line", line => waiting ? give(line) : lines.push(line));
  rl.on("close", () => { closed = true; if (waiting) give(null); });
  return {
    ask(question) {
      if (lines.length) { stdout.write(question); return Promise.resolve(lines.shift()); }
      if (closed) return Promise.resolve(null);
      return new Promise(resolve => { waiting = resolve; rl.setPrompt(question); rl.prompt(); });
    },
    close: () => rl.close(),
  };
}

// 1~count 중 하나를 받을 때까지 묻는다. check(번호)가 이유를 돌려주면 알리고 다시 묻는다. fallback은 엔터의 뜻(없으면 null).
async function askNumber({ asker, stdout, question, count, fallback = null, check = () => null }) {
  for (;;) {
    const answer = await asker.ask(question);
    if (answer === null) { stdout.write("\n"); throw refuse("고르지 않고 끝냈다 — 세션을 띄우지 않았다", 1); }
    const typed = answer.trim();
    const picked = typed === "" && fallback !== null ? fallback : /^[0-9]+$/.test(typed) ? Number(typed) : 0;
    if (picked < 1 || picked > count) { stdout.write(`1부터 ${count}까지의 번호를 적으세요.\n`); continue; }
    const problem = check(picked);
    if (!problem) return picked;
    stdout.write(`${picked}번은 고를 수 없습니다: ${problem}\n`);
  }
}

async function pickFromMenu({ settings, last, dropped, io }) {
  const { stdout } = io;
  const { rows, notes } = soloMenu(settings, last);
  if (!rows.some(row => !row.problem))
    throw refuse([NO_MODELS, ...notes].join("\n"));
  if (dropped) stdout.write(`${dropped} 다시 고르세요.\n`);
  stdout.write("자유 세션을 열 실행기와 모델을 고르세요.\n");
  for (const line of [...menuLines(rows, { shade: dim }), ...notes]) stdout.write(`${line}\n`);
  const asker = lineAsker(io);
  try {
    const picked = await askNumber({ asker, stdout, count: rows.length, fallback: last ? 1 : null,
      question: last ? "\n번호 (엔터는 1번 직전 선택): " : "\n번호: ", check: n => rows[n - 1].problem });
    const { runner, model, effort, efforts } = rows[picked - 1];
    if (!efforts) return { runner, model, ...(effort ? { effort } : {}) };
    stdout.write(`\n${runner} · ${model}의 강도를 고르세요.\n`);
    efforts.forEach((name, i) => stdout.write(`  ${i + 1}) ${name}\n`));
    const level = await askNumber({ asker, stdout, count: efforts.length, question: "\n번호: " });
    return { runner, model, effort: efforts[level - 1] };
  } finally { asker.close(); }
}

// 실행기 지름길: 그 실행기로 마지막에 고른 값. 없거나 지금 쓸 수 없으면 고를 수 있는 모델을 알리고 거절한다.
function pickByRunner(settings, saved, runner) {
  if (!Object.hasOwn(settings.runners, runner))
    throw refuse(`등록되지 않은 실행기: ${runner} — 등록된 실행기: ${Object.keys(settings.runners).join(", ") || "없음"}`);
  const last = soloLastFor(saved, runner);
  const problem = last ? choiceProblem(settings, last) : null;
  if (last && !problem) return { runner, model: last.model, effort: last.effort };
  const why = last ? `${runner}의 직전 선택(${label(last)})은 지금 쓸 수 없다(${problem})`
    : `${runner}로 마지막에 고른 모델이 없다`;
  let models;
  try { models = openModels(settings, runner); }
  catch (error) { throw refuse(`${why} — 모델 목록도 읽지 못했다(${error.message})`); }
  if (!models.length)
    throw refuse(`${why} — 지금 고를 수 있는 ${runner} 모델도 없다(kadan runners show로 확인)`);
  const lines = models.map(({ model, efforts }) =>
    `  kadan solo ${runner}:${model}${efforts ? `:<${efforts.join("|")}>` : ""}`);
  throw refuse(`${why} — 모델을 함께 적으세요:\n${lines.join("\n")}`);
}

const aliveMessage = name => `이미 살아 있는 이름이다: ${name} — 그 창은 kadan attach ${name}로 열고, `
  + "새로 열려면 다른 이름을 쓰거나 --name을 빼라";

// 자동 이름에 쓸 기록을 한 번 읽는다. 읽지 못하면 이름이 비어 있다고 보지 않고 멈춘다(cmdStart의 이름 검사와 같은 태도).
function nameRecords(home) {
  try {
    const entries = readRecoveryLedger(home, ["start", "hierarchy-loaded"]);
    return { entries, hierarchy: readActiveHierarchyStrict(entries),
      cards: new CardStore(home).listSummaries(), works: new WorkStore(home).listLatest() };
  } catch (error) { throw refuse(`자동 이름을 지을 기록을 읽지 못했다(${error.message}) — 고친 뒤 다시 열어라`); }
}

// 새 세션을 하나 만들고 그 이름을 돌려준다. start가 정상으로 돌아온 것만 성공이다(createOnly라 살아 있는 세션에 붙지 않는다).
// command: 시도마다 불러 띄울 명령을 받는 함수. 쓸 수 없는 선택이면 여기서 거절해 세션을 만들지 않는다.
function openSession({ name, command, hidden, cwd, home, alive, start }) {
  // cmdStart가 받은 옵션 객체를 고쳐 쓰므로 시도마다 새로 만든다.
  const options = () => ({ profile: SOLO_PROFILE, cmd: command(), ...(hidden ? { hidden: true } : {}) });
  // 자동 이름은 고른 뒤에 남이 쓰기 시작한 번호도 피한다(unusedOnly). 직접 준 이름은 꺼진 이름을 다시 쓸 수 있다.
  const open = role => start([role], options(), { createOnly: true, ...(name ? {} : { unusedOnly: true }) });
  const taken = error => error?.code === SESSION_EXISTS;
  if (name) {
    try { open(name); return name; } catch (error) { throw taken(error) ? refuse(aliveMessage(name)) : error; }
  }
  const records = nameRecords(home), skip = new Set();
  for (;;) {
    const role = nextSoloName({ cwd, home, ...records, alive, skip });
    try { open(role); return role; } catch (error) {
      if (!taken(error)) throw error;
      skip.add(role);
      if (skip.size > NAME_RETRIES) {
        throw refuse(`이름이 ${skip.size}번 연달아 겹쳐 멈췄다(${[...skip].join(", ")}) — 잠시 뒤 다시 치거나 --name <이름>을 써라`, 1);
      }
      console.error(`${role}은 방금 다른 곳에서 쓰기 시작한 이름이다 — 다음 번호로 다시 연다`);
    }
  }
}

// --json으로 열 때: 시작 함수(cmdStart)가 표준 출력에 내는 안내를 그동안만 표준 오류로 돌린다. 여는 길은 모두 동기 호출이다.
function withLogsOnStderr(open) {
  const log = console.log;
  console.log = (...args) => console.error(...args);
  try { return open(); } finally { console.log = log; }
}

export async function cmdSolo(argv, flags, deps = {}) {
  const { start = cmdStart, alive = name => floor.alive(name), cwd = process.cwd(), home = ledgerHome(),
    stdin = process.stdin, stdout = process.stdout, settingsOf = readSettings } = deps;
  // `mail`은 실행기 이름이 아니라 일괄 우편 하위 명령이다(solo-mail.mjs). 세션을 열지 않는다.
  if (argv[0] === "mail") {
    const sent = cmdSoloMail(argv.slice(1), flags, deps.mail);
    if (sent.exitCode) process.exitCode = sent.exitCode;
    return;
  }
  // `options`도 하위 명령이다. 이름·폴더 검사 없이 목록만 낸다.
  if (argv[0] === "options") return cmdSoloOptions(argv.slice(1), flags, { home, settingsOf });
  const wanted = parseSoloArgs(argv, flags);
  const { name, hidden, json } = wanted;
  // 고르기 전에 이름부터 본다: 다 고른 뒤에 이름 때문에 거절당하지 않게. 카드·업무까지 보는 전체 검사는 cmdStart가 띄우기 직전에 한다.
  if (name) {
    const inside = workdirInsideHome(cwd, home);
    const refused = inside ? workdirInsideHomeMessage(inside) : soloNameRefusal({ role: name });
    if (refused) throw refuse(refused);
    if (alive(sessionName(name))) throw refuse(aliveMessage(name));
  } else assertSoloNameable({ cwd, home });

  const rawCmd = wanted.cmd?.trim();
  let command = () => rawCmd, choice = null;
  if (!rawCmd) {
    const load = () => {
      let settings;
      try { settings = settingsOf(home); } catch (error) { throw refuse(error.message); }
      if (!settings) throw refuse(NO_SETTINGS);
      return settings;
    };
    const settings = load(), saved = readSoloLast(home);
    if (wanted.runner) choice = pickByRunner(settings, saved, wanted.runner);
    else if (wanted.choice) choice = wanted.choice;
    else {
      const { last, dropped } = usableLast(settings, saved);
      if (json || !stdin.isTTY || !stdout.isTTY) {
        const tail = `${name ? ` --name ${name}` : ""}${hidden ? " --hidden" : ""}${json ? " --json" : ""}`;
        throw refuse(`${json ? "--json으로는" : "터미널이 아니라"} 고르는 화면을 띄울 수 없다.${dropped ? ` ${dropped}` : ""} 이렇게 치세요:`
          + `\n  kadan solo ${last ? spec(last) : SPEC_FORM}${tail}`);
      }
      choice = await pickFromMenu({ settings, last, dropped, io: { stdin, stdout } });
    }
    // 고르는 동안에도, 이름이 겹쳐 다시 하는 사이에도 설정이 바뀔 수 있다: 시도마다 설정을 다시 읽어 검사하고 명령도 그 설정으로 만든다.
    command = () => {
      const now = load(), problem = choiceProblem(now, choice);
      if (problem) throw refuse(`${label(choice)}로 열 수 없다 — ${problem}`);
      return fillLaunchCommand(now, choice, { roleProfile: SOLO_PROFILE, home });
    };
  }

  const open = () => openSession({ name, command, hidden, cwd, home, alive, start });
  const role = json ? withLogsOnStderr(open) : open();
  if (json) {
    const { runner = null, model = null, effort } = choice ?? {};
    console.log(JSON.stringify({ version: JSON_VERSION, role, session: sessionName(role),
      runner, model, effort: effort ?? null }));
  } else console.log(`자유 세션을 열었다: ${role}${choice ? ` (${label(choice)})` : ""}`);
  if (!choice) return;
  // 세션은 이미 떴다. 기억을 못 남겨도 실패로 만들지 않고 알리기만 한다.
  try { writeSoloLast(home, choice); } catch (error) { console.error(`직전 선택을 저장하지 못했다(${error.message}) — 세션은 열렸다`); }
}
