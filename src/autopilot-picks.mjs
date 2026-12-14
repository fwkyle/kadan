// kadan autopilot picks — 일감 후보 읽기. 설계: docs/daily/research/2026-11-02_나이트-모드-단계화.md 6절.
// 읽기만 한다: TODO 파일·카드·원장에 쓰지 않는다. 형식만 보고(의미 판단은 슈퍼감독 몫) 흐린 항목을 이유와 함께 걸러 낸다.
import fs from 'node:fs';
import path from 'node:path';
import {CardStore} from './card-store.mjs';

const ITEM = /^- \[([ xX])\] \*\*(.+?)\*\*(.*)$/;
const TAG = /^\s*\[(밤 허용 후보|밤 허용)\]/;
// 제목+상태줄형: `### <ID> - 제목` 아래 0칸 들여쓴 `- 상태:`·`- 태그:` 줄을 읽는다.
const HEADING_ID = /^([A-Za-z0-9][A-Za-z0-9-]*-TODO-\d+)\s+[-–—]\s+(.+)$/;
const STATUS_LINE = /^- 상태:\s*(.*)$/;
const TAG_LINE = /^- 태그:(.*)$/;
// 태그 칸의 표지는 구분자(공백·쉼표·가운뎃점·줄 끝) 사이에 있을 때만 센다(백틱 예시는 아님).
const FIELD_TAG = /(?:^|[\s,·])\[(밤 허용 후보|밤 허용)\](?=$|[\s,·])/g;
// 짝이 맞는 인라인 코드 스팬(같은 길이 백틱으로 열고 닫음)은 예시라서 표지 판정 전에 공백으로 지운다.
// 짝 없는 백틱은 그대로 두어 뒤쪽 실제 표지를 삼키지 않는다.
const CODE_SPAN = /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g;
// 흐림 검사 본문에서 빼는 칸: 상태·태그는 따로 읽고, 옛 위치의 구역 이름은 판정 재료가 아니다.
const NOT_BODY = /^- (?:상태|태그|옛 위치):/;
// CommonMark 울타리: 여는 줄은 들여쓰기 3칸 이하, 백틱·물결 3개 이상(백틱 울타리의 안내 글에는 백틱이 없어야 한다).
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
// 닫는 줄: 같은 글자, 여는 줄보다 짧지 않은 길이, 뒤에는 공백만.
const closesFence = (line, open) => {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return Boolean(m) && m[1][0] === open[0] && m[1].length >= open.length;
};
const openFence = line => {
  const m = FENCE_OPEN.exec(line);
  return m && !(m[1][0] === '`' && m[2].includes('`')) ? m[1] : null;
};
const plain = text => text.replaceAll('*', '');

// 항목 하나의 형식 검사. 걸린 이유를 모두 모은다(없으면 일감).
function skipReasons(item) {
  const reasons = [];
  const body = plain([item.rest, ...item.sub].join('\n'));
  const sub = plain(item.sub.join('\n'));
  if (!/Why\s*:/.test(body)) reasons.push('Why: 없음');
  if (!/확인(?: 방법)?\s*:/.test(sub)) reasons.push('확인: 없음(끝났는지 보는 방법)');
  if (/나중에 검토|카드 아님/.test(item.section)) reasons.push(`구역 "${item.section}"은 일감 구역이 아님`);
  if (/확인할 것\s*:/.test(sub)) reasons.push('확인할 것: 열린 질문 있음');
  if (/시작 조건\s*:/.test(sub)) reasons.push('시작 조건 있음, 슈퍼감독이 확인');
  return reasons;
}

// `###` 묶음 하나를 항목으로 바꾼다. 상태가 모두 `TODO`이고 태그 칸에 표지가 있을 때만(그 밖은 빼는 쪽).
function headingItem(block) {
  const statuses = block.statuses.map(s => /^([A-Z_]+)(?:\s|$|\()/.exec(s.trim())?.[1]);
  if (!statuses.length || statuses.some(s => s !== 'TODO')) return null;
  const tags = block.tagText.flatMap(t => [...t.replace(CODE_SPAN, ' ').matchAll(FIELD_TAG)].map(m => m[1]));
  if (!tags.length) return null;
  const tag = tags.includes('밤 허용 후보') ? '밤 허용 후보' : '밤 허용';
  const m = HEADING_ID.exec(block.heading);
  return {file: block.file, line: block.line, ...(m ? {id: m[1], title: m[2].trim()} : {title: block.heading}),
    tag, section: block.section, rest: '', sub: block.body};
}

// TODO 글 하나를 읽어 열린 태그 항목만 돌려준다. 옛 체크박스형(`- [ ] **제목** [밤 허용]`)과
// 제목+상태줄형(`### <ID> - 제목` + `- 상태: TODO` + `- 태그: [밤 허용]`)을 함께 읽는다.
// 코드 울타리 안의 줄은 예시라서 건너뛴다(닫히지 않으면 파일 끝까지).
export function parseTodoItems(text, file) {
  // 줄 나누기는 여기 한 곳에서만 한다(CRLF·CR·LF 섞임 포함). 이후 판정은 정규화된 줄만 쓴다.
  const lines = text.split(/\r\n|\r|\n/);
  const items = [];
  let section = '', current = null, fence = null, block = null;
  // `###` 묶음은 다음 `#`·`##`·`###`·0칸 체크박스 줄·파일 끝에서 닫는다.
  const closeBlock = () => {
    const item = block && headingItem(block);
    if (item) items.push(item);
    block = null;
  };
  lines.forEach((line, index) => {
    if (fence) { if (closesFence(line, fence)) fence = null; return; }
    const opened = openFence(line);
    // 울타리는 체크박스 항목은 끊지만 `###` 묶음은 끊지 않는다(닫힌 뒤 같은 묶음을 계속 읽는다).
    if (opened) { fence = opened; current = null; return; }
    if (/^#{1,3} /.test(line)) {
      closeBlock();
      current = null;
      if (/^## /.test(line)) section = line.slice(3).trim();
      else if (/^### /.test(line)) {
        block = {file, line: index + 1, heading: line.slice(4).trim(), section, statuses: [], tagText: [], body: []};
      }
      return;
    }
    const m = ITEM.exec(line);
    if (m) closeBlock();
    if (block) {
      const status = STATUS_LINE.exec(line), tagLine = TAG_LINE.exec(line);
      if (status) block.statuses.push(status[1]);
      else if (tagLine) block.tagText.push(tagLine[1]);
      if (!NOT_BODY.test(line) && line.trim() !== '') block.body.push(line.trim());
      return;
    }
    if (m) {
      const tag = TAG.exec(m[3]);
      current = m[1] === ' ' && tag ? {file, line: index + 1, title: m[2].trim(), tag: tag[1], section, rest: m[3].slice(tag[0].length), sub: []} : null;
      if (current) items.push(current);
      return;
    }
    if (current && /^\s+\S/.test(line)) current.sub.push(line.trim());
    else if (line.trim() !== '') current = null;
  });
  closeBlock();
  return items;
}

// 미배정 ready 카드: 상태가 ready이고 배정(role)이 없는 것. 키·제목·저장소만 보인다.
function readyCards(home) {
  return new CardStore(home).listSummaries()
    .filter(c => c.status === 'ready' && !c.role)
    .map(c => ({key: c.key, title: c.title, repo: c.repo}));
}

export function collectPicks({todos, home, readFile = file => fs.readFileSync(file, 'utf8')}) {
  const result = {picks: [], skipped: [], candidates: [], readyCards: [], unreadable: []};
  for (const file of todos) {
    let text;
    try { text = readFile(file); } catch (error) { result.unreadable.push({file, reason: String(error.code ?? error.message).slice(0, 80)}); continue; }
    for (const item of parseTodoItems(text, file)) {
      const base = {file, line: item.line, ...(item.id ? {id: item.id} : {}), title: item.title};
      if (item.tag === '밤 허용 후보') { result.candidates.push(base); continue; }
      const reasons = skipReasons(item);
      if (reasons.length) result.skipped.push({...base, reasons}); else result.picks.push(base);
    }
  }
  result.readyCards = readyCards(home);
  return result;
}

export function formatPicks(r) {
  const row = x => x.id ? `  ${x.file}:${x.line} ${x.id} ${x.title}` : `  ${x.file}:${x.line} ${x.title}`;
  const section = (head, rows, empty = '  (없음)') => [head, ...(rows.length ? rows : [empty])];
  return [
    '읽기 전용, 쓰지 않음(TODO 파일·카드·원장). 크기·금지 목록·kyle 결정 선행 여부는 슈퍼감독이 판단합니다.',
    ...section(`(가) 일감 후보 ${r.picks.length}건`, r.picks.map(row)),
    ...section(`(나) 흐려서 건너뜀 ${r.skipped.length}건`, r.skipped.map(x => `${row(x)} — ${x.reasons.join('; ')}`)),
    ...section(`(다) [밤 허용 후보] ${r.candidates.length}건 (kyle이 볼 것, 일감으로 시작하지 않음)`, r.candidates.map(row)),
    ...section(`(라) 미배정 ready 카드 ${r.readyCards.length}건`, r.readyCards.map(c => `  ${c.key} ${c.title} (${c.repo})`)),
    ...(r.unreadable.length ? section(`읽지 못함 ${r.unreadable.length}건`, r.unreadable.map(u => `  ${u.file} — ${u.reason}`)) : []),
  ].join('\n');
}

// 인자 검사 포함. `--todo`가 없거나 절대경로가 아니면 종료 코드 2.
// rest: `--todo <경로1> <경로2>`처럼 `--todo` 뒤에 나열한 나머지 경로(위치 인자). `--todo`가 있을 때만 함께 읽는다.
export function picksCommand(flags, {home, deps = {}}, rest = []) {
  const given = flags.todo === undefined ? [] : Array.isArray(flags.todo) ? flags.todo : [flags.todo];
  const usage = 'kadan autopilot picks --todo <절대경로>… [--json]';
  if (!given.length || given.some(v => typeof v !== 'string' || !v)) {
    throw Object.assign(new Error(`--todo가 필요합니다(TODO 파일 절대경로). ${usage}`), {exitCode: 2});
  }
  const raw = [...given, ...rest];
  // 빈 글자도 절대경로가 아니다(나열 인자 `""`가 "읽지 못함"으로 새지 않게).
  const relative = raw.find(v => !path.isAbsolute(v));
  if (relative !== undefined) {
    throw Object.assign(new Error(`--todo는 절대경로여야 합니다: ${relative}. ${usage}`), {exitCode: 2});
  }
  const result = collectPicks({todos: raw, home, readFile: deps.readFile});
  return flags.json === true ? result : formatPicks(result);
}
