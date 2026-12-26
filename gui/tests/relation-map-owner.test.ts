import test from "node:test";
import assert from "node:assert/strict";
import "../../tests/helpers/isolated-home.mjs";
import { loadGui } from "./helpers/fake-react.ts";

// 관계도 '담당별' 보기에서 담당 미배정 묶음 아래에 역할 트리가 한 번 더 그려지지 않는지 본다(발견 2026-12-26 F05).
const gui = loadGui({
  resource: { useResource: () => ({ data: null, error: null, refresh: () => {} }), save: async () => ({}) },
  navigation: { cardUrl: (key: string) => "/?card=" + key },
});
const RelationMap = gui.source("pages/RelationMap.tsx").default;
const card = (key: string, owner: string) => ({
  key, owner, kind: "execution", title: "제목 " + key, healthKind: "ok", healthLabel: "정상", healthReason: "",
});
const owned = [card("r/1", "감독"), card("r/2", "작업자"), card("r/3", "작업자")];
const free = [card("r/4", ""), card("r/5", "")];
const parents = { 슈퍼: "@user", 감독: "슈퍼", 작업자: "감독" };

for (const [name, rows, tree, groups] of [
  ["관계표 있음, 미배정 카드 있음", [...owned, ...free], parents,
    ["슈퍼 · 카드 0장", "감독 · 카드 1장", "작업자 · 카드 2장", "담당 미배정 · 카드 2장"]],
  ["관계표 있음, 미배정 카드 없음", owned, parents,
    ["슈퍼 · 카드 0장", "감독 · 카드 1장", "작업자 · 카드 2장"]],
  ["관계표 없음, 미배정 카드 있음", [...owned, ...free], null,
    ["감독 · 카드 1장", "작업자 · 카드 2장", "담당 미배정 · 카드 2장"]],
  ["관계표 없음, 미배정 카드 없음", owned, null, ["감독 · 카드 1장", "작업자 · 카드 2장"]],
  ["관계표 있음, 미배정 카드만 있음", free, parents, ["담당 미배정 · 카드 2장"]],
  ["관계표 없음, 미배정 카드만 있음", free, null, ["담당 미배정 · 카드 2장"]],
] as [string, ReturnType<typeof card>[], Record<string, string> | null, string[]][]) {
  test(`담당별 관계도 ${name}: 묶음과 카드가 한 번씩만 나온다`, async (t) => {
    const screen = gui.mount();
    t.after(screen.close);
    await screen.draw(gui.React.createElement(RelationMap, { rows, works: [], parents: tree, byRole: true }));
    const texts = (tag: string) => screen.container.all(tag).map((n) => n.textContent);
    assert.deepEqual(texts("summary"), groups);
    assert.deepEqual(texts("h3").sort(), rows.map((r) => r.title).sort());
    assert.equal(screen.container.all("article").length, rows.length);
  });
}
