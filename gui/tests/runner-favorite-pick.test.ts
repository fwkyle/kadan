import test from "node:test";
import assert from "node:assert/strict";
import "../../tests/helpers/isolated-home.mjs";
import { checkChoice } from "../../src/runner-settings.mjs";
import { loadGui } from "./helpers/fake-react.ts";

// 즐겨찾기를 고를 때 강도를 넣을지는 서버(checkChoice)와 같은 역할 기준으로 정한다(발견 F08).
// 설명 AI는 exec 틀, 그 밖의 역할은 spawn 틀을 본다.
const saves: { action: string; fields: Record<string, string> }[] = [];
const gui = loadGui({
  resource: {
    useResource: () => ({ data: null, error: null, refresh: () => {} }),
    save: async (action: string, fields: Record<string, string>) => {
      saves.push({ action, fields });
      return { location: "", result: { revision: 2 } };
    },
  },
  navigation: {},
});
const { RunnerForm } = gui.source("pages/RunnerForm.tsx"), { AppContext } = gui.source("ui.tsx");

const templates: Record<string, { spawn: string; exec: string }> = {
  claude: { spawn: "claude --model {model} --effort {effort}", exec: "claude -p --model {model} {prompt}" },
  codex: { spawn: "codex --model {model} -c e={effort}", exec: "codex exec --model {model} -c e={effort} {prompt}" },
  onlyexec: { spawn: "x --model {model}", exec: "x -p --model {model} -e {effort} {prompt}" },
};
const favorites = Object.keys(templates).map((runner) => ({ runner, model: "m-" + runner, effort: "high" }));
const models = (runner: string) => [{ model: "m-" + runner, efforts: ["low", "high"] }];
const catalog = Object.fromEntries(Object.entries(templates).map(([runner, t]) => [runner, {
  spawn: t.spawn, table: { exec: t.exec }, needsEffort: t.spawn.includes("{effort}"), models: models(runner),
}]));
const server = {
  runners: Object.fromEntries(Object.entries(templates).map(([runner, t]) => [runner, { ...t, models: models(runner) }])),
  blocked: [],
};

async function pick(role: string, runner: string) {
  const staged: { runner: string; model: string; effort?: string }[] = [];
  const presets = { A: { roles: {}, fallback: {} } };
  const settings = { revision: 1, activePreset: "A", favorites, blocked: [], presets };
  const screen = gui.mount();
  await screen.draw(gui.React.createElement(AppContext.Provider,
    { value: { token: "fake", readOnly: false, draft: () => {}, notice: () => {} } },
    gui.React.createElement(RunnerForm, {
      data: { catalog, explain: { runners: Object.keys(templates), maxAttempts: 2 } }, settings, role,
      stage: (_role: string, _fallback: boolean, choice: typeof staged[0]) => staged.push(choice),
    })));
  const select = screen.container.all("label").find((l) => l.textContent.startsWith("즐겨찾기"))!.all("select")[0];
  await gui.change(select, String(favorites.findIndex((f) => f.runner === runner)));
  await screen.close();
  return staged.at(-1)!;
}

for (const [role, runner, effort] of [
  ["explain", "claude", ""],
  ["explain", "codex", "high"],
  ["explain", "onlyexec", "high"],
  ["worker", "claude", "high"],
  ["worker", "codex", "high"],
  ["worker", "onlyexec", ""],
  ["reviewer", "claude", "high"],
]) test(`${role} 줄에서 ${runner} 즐겨찾기를 고르면 강도는 '${effort}'이고 서버 저장 검사를 지난다`, async () => {
  const choice = await pick(role, runner);
  assert.deepEqual(choice, { runner, model: "m-" + runner, effort });
  // 저장 요청은 빈 강도를 빼고 보낸다.
  assert.doesNotThrow(() => checkChoice(server, role, { ...choice, effort: choice.effort || undefined }));
});

type Choice = { runner: string; model: string; effort?: string };
type Node = ReturnType<ReturnType<typeof gui.mount>["container"]["all"]>[number];
const reactProps = (node: Node) => {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"))!;
  return (node as unknown as Record<string, Record<string, (event: unknown) => unknown>>)[key];
};

// 지금 값이 current인 줄을 열어 둔 화면. 선택칸 값은 화면 코드가 React에 준 값으로 읽는다(시험이 써 넣은 node.value가 아니다).
async function open(role: string, current: Choice, favs: Choice[] = favorites) {
  const staged: Choice[] = [], registered: Choice[] = [];
  const settings = { revision: 1, activePreset: "A", favorites: favs, blocked: [],
    presets: { A: { roles: { [role]: current }, fallback: {} } } };
  const screen = gui.mount();
  await screen.draw(gui.React.createElement(AppContext.Provider,
    { value: { token: "fake", readOnly: false, draft: () => {}, notice: () => {} } },
    gui.React.createElement(RunnerForm, {
      data: { catalog, explain: { runners: Object.keys(templates), maxAttempts: 2 } }, settings, role,
      stage: (_role: string, _fallback: boolean, choice: Choice) => staged.push(choice),
      registered: (_role: string, _fallback: boolean, choice: Choice) => registered.push(choice),
    })));
  const field = (name: string, tag: string) =>
    screen.container.all("label").find((l) => l.textContent.startsWith(name))!.all(tag)[0];
  return {
    screen, staged, registered, field,
    favorite: () => Number(reactProps(field("즐겨찾기", "select")).value),
    star: () => screen.container.all("button").map((b) => b.textContent).find((t) => t.includes("즐겨찾기")),
  };
}
const HAS = "★ 즐겨찾기에 있음", ADD = "☆ 이 조합 즐겨찾기";
const claude = (effort: string, model = "m-claude") => ({ runner: "claude", model, effort });

test("설명 AI 줄에서 강도가 빠진 즐겨찾기를 골라도 선택칸과 별표가 그대로 남는다", async () => {
  const form = await open("explain", { runner: "codex", model: "m-codex", effort: "low" });
  assert.deepEqual([form.favorite(), form.star()], [-1, ADD], "고르기 전");
  await gui.change(form.field("즐겨찾기", "select"), "0");
  assert.deepEqual(form.staged.at(-1), claude(""));
  assert.deepEqual([form.favorite(), form.star()], [0, HAS]);
  await form.screen.close();
});

test("강도만 다른 즐겨찾기가 둘이면 설명 AI 줄에서도 방금 고른 쪽이 선택칸에 남는다", async () => {
  const form = await open("explain", { runner: "codex", model: "m-codex", effort: "low" }, [claude("low"), claude("high")]);
  for (const index of [1, 0]) {
    await gui.change(form.field("즐겨찾기", "select"), String(index));
    assert.deepEqual([form.favorite(), form.star()], [index, HAS]);
  }
  await form.screen.close();
});

test("강도를 받는 줄에서는 강도가 다르면 즐겨찾기로 보지 않는다", async () => {
  for (const [role, runner] of [["worker", "claude"], ["explain", "codex"]]) {
    const form = await open(role, { runner, model: "m-" + runner, effort: "low" });
    assert.deepEqual([form.favorite(), form.star()], [-1, ADD], role);
    await gui.change(form.field("추론 강도", "select"), "high");
    assert.deepEqual([form.favorite(), form.star()], [favorites.findIndex((f) => f.runner === runner), HAS], role);
    await form.screen.close();
  }
});

// '+ 새 모델 등록'도 강도를 이을지를 역할 기준으로 정한다. 지금 값에 강도가 남아 있던 줄에서 등록하는 경우다.
for (const [role, runner, effort] of [
  ["explain", "claude", ""],
  ["explain", "onlyexec", "high"],
  ["worker", "claude", "high"],
  ["worker", "onlyexec", ""],
]) test(`${role} 줄에서 ${runner}에 새 모델을 등록하면 강도는 '${effort}'이고 서버 저장 검사를 지난다`, async () => {
  const form = await open(role, { runner, model: "m-" + runner, effort: "high" });
  await gui.change(form.field("모델 이름", "input"), "m-new");
  await gui.change(form.field("강도 목록", "input"), "low,high");
  const register = form.screen.container.all("form").at(-1)!;
  await gui.React.act(async () => { await reactProps(register).onSubmit({ preventDefault: () => {} }); });
  assert.deepEqual([saves.at(-1)!.action, saves.at(-1)!.fields.model], ["/runners/model-add", "m-new"]);
  const choice = form.registered.at(-1)!;
  assert.deepEqual(choice, { runner, model: "m-new", effort });
  const after = structuredClone(server);
  after.runners[runner].models.push({ model: "m-new", efforts: ["low", "high"] });
  assert.doesNotThrow(() => checkChoice(after, role, { ...choice, effort: choice.effort || undefined }));
  await form.screen.close();
});
