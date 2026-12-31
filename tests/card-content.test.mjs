// 문서 렌더러(src/card-content.mjs)의 중첩 목록 계약. 카드 본문·길잡이·공개 사이트가 같은 렌더러를 쓴다.
import "./helpers/isolated-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { renderCardDocument } from "../src/card-content.mjs";

const render = (lines, source) => renderCardDocument(lines.join("\n"), source);

test("중첩 목록: 들여 쓴 항목은 윗항목 안의 목록이 된다", () => {
  assert.equal(render(["- 가", "  - 나"]), "<ul><li>가<ul><li>나</li></ul></li></ul>");
  // 세 단계까지 내려갔다가 가운데 단계와 맨 위 단계로 돌아온다.
  assert.equal(
    render(["- 가", "  - 나", "    - 다", "  - 라", "- 마"]),
    "<ul><li>가<ul><li>나<ul><li>다</li></ul></li><li>라</li></ul></li><li>마</li></ul>",
  );
  // 세 단계에서 맨 위로 한 번에 돌아온다.
  assert.equal(
    render(["- 가", "  - 나", "    - 다", "- 라"]),
    "<ul><li>가<ul><li>나<ul><li>다</li></ul></li></ul></li><li>라</li></ul>",
  );
});

test("중첩 목록: 순서 목록과 비순서 목록이 서로를 품고, 바깥 번호가 이어진다", () => {
  assert.equal(
    render(["1. 가", "   - 나", "   - 다", "2. 라"]),
    "<ol><li>가<ul><li>나</li><li>다</li></ul></li><li>라</li></ol>",
  );
  assert.equal(
    render(["- 가", "  1. 나", "  2) 다", "- 라"]),
    "<ul><li>가<ol><li>나</li><li>다</li></ol></li><li>라</li></ul>",
  );
  // 같은 깊이에서 종류가 바뀌면 그 자리에서 목록을 나눈다. 맨 위 단계는 전과 같은 모양이다.
  assert.equal(
    render(["- 가", "  - 나", "  1. 다"]),
    "<ul><li>가<ul><li>나</li></ul><ol><li>다</li></ol></li></ul>",
  );
  assert.equal(render(["- 가", "1. 나", "- 다"]), "<ul><li>가</li></ul><ol><li>나</li></ol><ul><li>다</li></ul>");
});

test("중첩 목록: 탭·불규칙 들여쓰기도 짝이 맞는 태그로 그린다", () => {
  const nested = "<ul><li>가<ul><li>나</li></ul></li></ul>";
  // 탭은 네 칸이다. 공백 뒤의 탭은 다음 네 칸 자리까지다.
  for (const indent of ["\t", "    ", "  \t", "   ", "        "]) assert.equal(render(["- 가", indent + "- 나"]), nested);
  assert.equal(render(["- 가", "\t- 나", "    - 다"]), "<ul><li>가<ul><li>나</li><li>다</li></ul></li></ul>");
  // 한 칸 차이는 들여쓰기로 보지 않는다(GitHub에서 보는 모양과 같다).
  assert.equal(render(["- 가", " - 나", "- 다"]), "<ul><li>가</li><li>나</li><li>다</li></ul>");
  // 덜 들여 쓴 줄: 윗항목보다 깊으면 형제로, 아니면 바깥 단계로 돌아간다.
  assert.equal(render(["- 가", "      - 나", "   - 다"]), "<ul><li>가<ul><li>나</li><li>다</li></ul></li></ul>");
  // 첫 줄이 들여 써 있어도 그 줄이 맨 위 단계다.
  assert.equal(render(["    - 가", "- 나", "  - 다"]), "<ul><li>가</li><li>나<ul><li>다</li></ul></li></ul>");
});

test("중첩 목록: 목록이 아닌 줄을 만나면 모두 닫고 그 줄을 전처럼 그린다", () => {
  const nested = "<ul><li>가<ul><li>나</li></ul></li></ul>";
  const cases = [
    [["", "- 다"], "<ul><li>다</li></ul>"],
    [["", "문단"], "<p>문단</p>"],
    [["이어 쓴 문단"], "<p>이어 쓴 문단</p>"],
    [["## 제목"], "<h3>제목</h3>"],
    [["> 인용"], "<blockquote>인용</blockquote>"],
    [["```", "  - 코드 <b>", "```"], "<pre><code>  - 코드 &lt;b&gt;</code></pre>"],
    [
      ["| 항목 | 값 |", "| --- | --- |", "| A | B |"],
      '<div class="dw-document-table"><table><thead><tr><th scope="col">항목</th><th scope="col">값</th></tr></thead>' +
        "<tbody><tr><td>A</td><td>B</td></tr></tbody></table></div>",
    ],
  ];
  for (const [after, html] of cases) assert.equal(render(["- 가", "  - 나", ...after]), nested + html, after.join("\\n"));
});

test("중첩 목록: 안쪽 항목의 글자·링크·이미지도 바깥 항목과 같은 안전 처리를 거친다", () => {
  const texts = [
    `<script>alert("1")</script> & '따옴표'`,
    "**굵게 <b>** `코드 <i>`",
    "[나쁨](javascript:alert(1)) [자료](data:text/html,x) [주소](//evil.test/x)",
    "[밖](https://example.com/a?b=1&c=2) ![사진](https://example.com/i.png)",
    "[문서](../docs/a.md)",
  ];
  const source = { path: "/repo/cards/card.md" };
  for (const text of texts) {
    const flat = render(["- " + text], source).replace(/^<ul><li>|<\/li><\/ul>$/g, "");
    assert.equal(
      render(["- " + text, "  1. " + text, "     - " + text], source),
      `<ul><li>${flat}<ol><li>${flat}<ul><li>${flat}</li></ul></li></ol></li></ul>`,
    );
    assert.doesNotMatch(flat, /<script|<b>|<i>|<img|href="(?!https:\/\/example\.com\/)/);
  }
  // 문서 종류마다 다른 링크 표시(source.link)도 안쪽 항목에 그대로 쓰인다.
  const link = (label, target) => `[${label}→${target}]`;
  assert.equal(render(["- 가", "  - [나](b.md)"], { link }), "<ul><li>가<ul><li>[나→b.md]</li></ul></li></ul>");
});

test("중첩 목록: 줄이 많거나 아주 깊어도 태그 짝이 맞는다", () => {
  const count = (html, tag) => html.split(tag).length - 1;
  const deep = render(Array.from({ length: 3000 }, (_, n) => " ".repeat(n * 2) + "- 가"));
  const wide = render(Array.from({ length: 20000 }, (_, n) => " ".repeat((n % 4) * 2) + "- 가"));
  for (const [html, items] of [[deep, 3000], [wide, 20000]]) {
    assert.equal(count(html, "<li>"), items);
    assert.equal(count(html, "</li>"), items);
    assert.equal(count(html, "<ul>"), count(html, "</ul>"));
  }
  assert.equal(count(deep, "<ul>"), 3000);
});
