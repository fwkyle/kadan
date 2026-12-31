// 대시보드 '길잡이' 화면의 재료. docs/how-to.md 한 파일만 읽어 기존 문서 렌더러로 그린다.
// 원장·카드·우편을 읽지 않는다(요청마다 고정 크기 파일 하나).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { documentLink, escapeHtml, renderCardDocument } from "./card-content.mjs";

// 설치본 기준 위치(src/dashboard-static.mjs가 gui/dist를 찾는 방식과 같다).
const defaultFile = fileURLToPath(new URL("../docs/how-to.md", import.meta.url));
const MAX_BYTES = 256 * 1024;
// 공개 사이트(site/site.config.json의 repoUrl)와 같은 주소다. 설치본에는 site/가 없어 여기에 적고, 시험이 두 값을 대조한다.
const REPO_URL = "https://github.com/fwkyle/kadan";
const ROOT = fs.realpathSync.native(fileURLToPath(new URL("../", import.meta.url)));
// 이 컴퓨터에는 있어도 공개 저장소에는 없는 문서(.gitignore): 비공개 기록, 로컬 지침, 점으로 시작하는 폴더, 설치된 꾸러미.
const PRIVATE = /^docs\/daily\/|(^|\/)(AGENTS|CLAUDE)\.md$|(^|\/)(\.|node_modules\/)/i;
const MISSING =
  "길잡이 문서(docs/how-to.md)를 읽을 수 없습니다. 설치한 폴더의 docs/how-to.md를 확인하세요.";

// 링크마다 파일 하나를 확인한다(문서 크기 상한 안의 링크 수만큼, 길잡이를 열 때만). 원장·카드가 늘어도 비용은 같다.
function isPublicDocument(file) {
  if (!file.endsWith(".md") || file.startsWith("../") || PRIVATE.test(file)) return false;
  const full = path.join(ROOT, file);
  // 맥은 이름의 대소문자가 달라도 파일을 열어 준다. GitHub는 구별하므로 디스크에 적힌 이름과 같을 때만 연다.
  try {
    return fs.statSync(full).isFile() && fs.realpathSync.native(full) === full;
  } catch {
    return false;
  }
}

// 문서 사이 링크(adopt.md 등)는 대시보드 주소가 아니다. 공개 저장소에 있는 문서는 GitHub 주소로 열고(scripts/build-site.mjs와 같은 꼴),
// 나머지는 죽은 링크로 만들지 않고 저장소 경로를 글자로 보인다.
function howToLink(label, target) {
  const raw = String(target).trim();
  const outside =
    /^[a-z][a-z\d+.-]*:/i.test(raw) || raw.startsWith("//") || raw.startsWith("#");
  if (outside || /[\u0000-\u001f\u007f]/u.test(raw)) return documentLink(label, raw);
  const [file, anchor] = raw.split("#");
  const repoPath = path.posix.normalize("docs/" + file);
  if (isPublicDocument(repoPath)) {
    const href = encodeURI(`${REPO_URL}/blob/main/${repoPath}`);
    return documentLink(label, href + (anchor ? "#" + encodeURIComponent(anchor) : ""));
  }
  const shown = repoPath + (anchor ? "#" + anchor : "");
  return (
    `<span class="dw-document-reference" title="${escapeHtml("저장소 안 문서: " + shown)}">` +
    `${escapeHtml(label)} <code>${escapeHtml(shown)}</code></span>`
  );
}

// 본문 속 명령을 낱말(띄어쓰기 사이)마다 묶는다. 좁은 화면에서 `"<이유>"`가 기호 자리에서 갈라지지 않게 한다(공개 사이트와 같은 방식).
// 글자는 더하거나 바꾸지 않아 복사한 명령이 그대로다. 여러 줄 명령 상자(pre)는 건드리지 않는다.
const wrapCodeWords = (html) =>
  html.replace(/(?<!<pre>)<code>([^<]*)<\/code>/g, (_, inner) =>
    `<code>${inner.replace(/[^ ]+/g, (word) => `<span class="w">${word}</span>`)}</code>`);

export function howToData({ file = defaultFile } = {}) {
  let text;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("unreadable");
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { title: null, html: null, error: MISSING };
  }
  // 첫 줄의 큰 제목은 화면 제목으로 따로 보낸다(본문에서 두 번 보이지 않게).
  const head = text.match(/^﻿?#\s+(.+)\r?\n/);
  return {
    title: head ? head[1].trim() : null,
    html: wrapCodeWords(
      renderCardDocument(head ? text.slice(head[0].length) : text, { link: howToLink }),
    ),
    error: null,
  };
}
