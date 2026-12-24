import test from "node:test";
import assert from "node:assert/strict";
import "../../tests/helpers/isolated-home.mjs";
import { checkChoice } from "../../src/runner-settings.mjs";
import { loadGui } from "./helpers/fake-react.ts";

// 즐겨찾기를 고를 때 강도를 넣을지는 서버(checkChoice)와 같은 역할 기준으로 정한다(발견 F08).
// 설명 AI는 exec 틀, 그 밖의 역할은 spawn 틀을 본다.
const gui = loadGui({
  resource: {
    useResource: () => ({ data: null, error: null, refresh: () => {} }),
    save: async () => ({ location: "", result: {} }),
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
