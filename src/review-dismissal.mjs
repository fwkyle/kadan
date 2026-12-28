// 검수자 한 명만 changes일 때 그 지적을 근거와 함께 기각한 기록과, 그 기록이 머지 판정에 쓰일 수 있는지의 판정.
// 기록은 업무 이력(events.jsonl)과 따로 둔 append-only 스트림 `works/<저장소/업무ID>/dismissals.jsonl`(kadan.sqlite events)에 쓴다.
// 판정은 순수 함수다: 검수 명단·기록·결과 파일 읽기를 입력으로 받아 {ok, ...}를 돌려준다. 하나라도 못 읽으면 거절한다(실패 닫힘).
// 10배 점검: 명령 한 번에 업무 하나의 기록 몇 줄과 검수 결과 파일 하나만 읽는다. 상주 경로가 아니다.
import {createHash} from 'node:crypto';
import {appendStream, readStream} from './storage.mjs';
import {createMailGenerations} from './mail-generation.mjs';

export const DISMISSED_RESULT = '같음(기각 있음)';
const FULL_SHA = /^[0-9a-f]{40}$/;
const WORK_KEY = /^([\p{L}\p{N}_-]+)\/([\p{L}\p{N}_-]+)$/u;
const SEVERITIES = ['치명', '중요', '사소'];
const PRIOR_TITLE = '## 앞 지적 확인';
// 파일:줄 또는 파일:시작-끝. 공백·세로줄·등호는 허용하지 않는다(--finding 번호=위치 꼴과 섞이지 않게).
export const FILE_LINE = /^[^\s:|=][^\s|=]*:[1-9]\d*(?:-[1-9]\d*)?$/;

export function dismissalStream(workKey) {
  if (typeof workKey !== 'string' || !WORK_KEY.test(workKey)) throw new Error('업무 주소는 저장소/업무ID');
  return `works/${workKey}/dismissals.jsonl`;
}

export const readDismissals = (home, workKey) => readStream(home, dismissalStream(workKey), {optional: true});
// 낮은 층: 검증 없이 한 줄을 더한다. 사람이 쓰는 길은 review-dismiss-command의 recordDismissal이다.
export const appendDismissal = (home, row) => appendStream(home, dismissalStream(row.work), row);

const date = value => Date.parse(value) || 0;
// 검수 판정을 "최신"으로 고르는 기준. 기존 판정(reviewsFromCenter)과 기각 판정이 같은 함수를 쓴다:
// 결과 등록 시각이 늦은 것이 앞, 같은 시각이면 나중에 연결된 것이 앞.
export const newerFirst = (a, b) => date(b.at) - date(a.at) || b.index - a.index;

// 검수 결과 본문의 `## 지적` 절을 닫힌 방식으로 읽는다: 모양을 하나라도 못 알아보면 실패다.
// 줄 모양: `- <번호> | <치명|중요|사소> | <파일:줄> | <내용> | 재현: <비지 않음>`(정확히 5칸) 또는 절 전체가 `- 없음` 한 줄.
// `#`로 시작하고 `지적`이 든 줄은 정확히 `## 지적` 하나여야 한다(제목 변형·둘 이상이면 실패). 절은 다음 `#`·`##` 제목에서 끝난다.
// 예외 하나: 재검수 결과 형식의 `## 앞 지적 확인`(tiki-taka 결과 형식)은 세지 않는다. 지적 줄로 읽지 않는 절이다.
// 절 안의 그 밖의 줄(부제목·설명·형식 밖 줄)이 하나라도 있으면 실패다.
export function parseFindings(body) {
  if (typeof body !== 'string') return {ok: false, reason: '검수 결과 본문을 읽지 못함'};
  const lines = body.split(/\r?\n/);
  const isTitle = line => /^\s*#/.test(line) && line.includes('지적') && line.trim() !== PRIOR_TITLE;
  const titles = lines.map((line, i) => (isTitle(line) ? i : -1)).filter(i => i >= 0);
  if (titles.length !== 1) return {ok: false, reason: `\`#\` 제목 중 \`지적\`이 든 줄이 ${titles.length}개(정확히 하나여야 함)`};
  if (lines[titles[0]].trim() !== '## 지적') return {ok: false, reason: '지적 제목이 정확히 `## 지적`이 아님'};
  const rest = lines.slice(titles[0] + 1);
  const end = rest.findIndex(line => /^#{1,2}\s/.test(line));
  const section = (end < 0 ? rest : rest.slice(0, end)).map(line => line.trim()).filter(Boolean);
  if (section.length === 1 && /^-\s+없음$/.test(section[0])) return {ok: true, findings: []};
  const findings = [];
  for (const line of section) {
    const parts = /^-\s+(.*)$/.exec(line)?.[1].split('|').map(part => part.trim());
    const filled = parts?.length === 5 && parts.slice(0, 4).every(Boolean) && /^재현\s*:\s*\S/.test(parts[4]);
    const closed = filled && !/\s/.test(parts[0]) && SEVERITIES.includes(parts[1])
      && FILE_LINE.test(parts[2]) && rangeOk(parts[2]);
    if (!closed) {
      return {ok: false, reason: `지적 줄이 형식(번호|심각도|파일:줄|내용|재현: 내용)과 다름: ${line.slice(0, 60)}`};
    }
    if (findings.some(f => f.id === parts[0])) return {ok: false, reason: `지적 번호가 겹침: ${parts[0]}`};
    findings.push({id: parts[0], severity: parts[1]});
  }
  return findings.length ? {ok: true, findings} : {ok: false, reason: '`## 지적` 절이 비어 있음'};
}

// `파일:줄` 또는 `파일:시작-끝`에서 줄 범위를 낸다. 끝이 시작보다 앞이면 null.
export function lineRange(place) {
  const cut = String(place).lastIndexOf(':');
  const [from, to = from] = String(place).slice(cut + 1).split('-').map(Number);
  return from >= 1 && to >= from ? {file: String(place).slice(0, cut), from, to} : null;
}
const rangeOk = place => lineRange(place) !== null;

// 역할마다 첫 시작 시각과 새 세대 경계 시각들. 세대 판정은 우편·책임과 같은 createMailGenerations를 그대로 쓴다:
// start·stop을 순서대로 먹이다가 그 역할의 세대 수가 늘면 그 start의 시각이 경계다. 같은 정체로 이어 연 start는 경계가 아니다.
export function roleGenerations(entries) {
  const generations = createMailGenerations(), roles = new Map();
  (entries ?? []).forEach((entry, index) => {
    // stop도 공용 판독에 먹인다: 종료된 세션은 살아 있는 세션에서 빠져, 같은 PID의 새 start도 새 세대가 된다.
    if (entry?.kind === 'stop') return generations.apply(entry, index);
    if (entry?.kind !== 'start') return;
    const role = entry.role ?? String(entry.session ?? '').replace(/^kadan-/, '');
    // 역할을 못 읽는 start는 어느 역할의 경계인지 알 수 없다: 전체를 못 읽는 것으로 표시한다(키 '').
    if (!role) return roles.set('', {first: null, boundaries: [], broken: true});
    const before = generations.generationOf(role);
    generations.apply(entry, index);
    const info = roles.get(role) ?? {first: null, boundaries: [], broken: false};
    const at = Date.parse(entry.t);
    if (!Number.isFinite(at)) info.broken = true; // 시각을 못 읽는 start가 하나라도 있으면 그 역할은 증명할 수 없다
    else {
      info.first = info.first === null ? at : Math.min(info.first, at);
      if (generations.generationOf(role) > before) info.boundaries.push(at);
    }
    roles.set(role, info);
  });
  return roles;
}

// 감독 판정표(`## 판정표`)가 지적마다 그 검수 실행·번호를 가리키고 판정이 `기각`이며 같은 파일:줄 근거를 갖는지 본다.
// 지적 ID는 `exec-`를 뺀 실행 ID 앞 8자리-번호다(tiki-taka 판정표 형식). 후보는 반박 증명에 쓴 두 실행(prefixes)뿐이다.
// 같은 실행·지적 ID에 행이 둘 이상이거나, 후보 행 중 하나라도 기각이 아니거나 근거가 다르면 거절한다(닫힘).
export function checkTable(text, prefixes, findings) {
  const lines = String(text ?? '').split(/\r?\n/);
  const starts = lines.map((line, i) => (/^##\s*판정표\s*$/.test(line.trim()) ? i : -1)).filter(i => i >= 0);
  if (starts.length !== 1) return no('판정표 파일에 `## 판정표` 절이 하나 있어야 함');
  const rest = lines.slice(starts[0] + 1);
  const end = rest.findIndex(line => /^##\s/.test(line));
  const rows = (end < 0 ? rest : rest.slice(0, end)).map(line => line.trim()).filter(line => line.startsWith('-'))
    .map(line => line.replace(/^-\s*/, '').split('|').map(cell => cell.trim()));
  for (const finding of findings) {
    const found = [];
    for (const prefix of prefixes) {
      const same = rows.filter(cells => cells[0] === `${prefix}-${finding.id}`);
      if (same.length > 1) return no(`판정표에 ${prefix}-${finding.id} 행이 둘 이상`);
      found.push(...same);
    }
    if (!found.length) return no(`판정표에 지적 ${finding.id}의 행이 없음(ID는 <실행 앞 8자리>-<번호>)`);
    for (const row of found) {
      if (row[3] !== '기각') return no(`판정표에서 지적 ${finding.id}의 판정이 기각이 아님(${row[0]}: ${row[3] ?? '칸 없음'})`);
      if (!(row[4] ?? '').split(/[\s,;]+/).includes(finding.at)) return no(`판정표 근거에 ${finding.at}가 없음(${row[0]})`);
    }
  }
  return {ok: true};
}

export const execPrefix = key => String(key).split('/').pop().replace(/^exec-/, '').slice(0, 8);
export const recordId = row => createHash('sha256')
  .update(JSON.stringify([row.work, row.execution, row.sha, row.at, row.by, row.findings])).digest('hex').slice(0, 8);

const no = reason => ({ok: false, reason});
const ms = value => (Number.isFinite(Date.parse(value)) ? Date.parse(value) : null);

// roster: 업무에 연결된 review 단계 실행(끝난 것 제외).
//   {key, role, outcome(pass|changes|null), sha(원문), at(결과 등록 시각), sentAt(그 역할에 첫 실제 전달 시각), index(연결 순서)}
// records: 이 업무의 기각 기록 줄들. readBody(실행키): 그 검수 결과 본문(등록 당시 지문 확인) 또는 null.
// generations: roleGenerations(원장) 결과. 조건을 모두 채울 때만 {ok:true, dismissal, pass, chain}를 돌려준다. 이유는 가장 먼저 걸린 조건 하나다.
export function judgeDismissal({roster, head, records, readBody, generations}) {
  if (!FULL_SHA.test(head ?? '')) return no('head가 소문자 40자리가 아님');
  const byRole = new Map();
  for (const entry of roster) {
    const role = typeof entry.role === 'string' ? entry.role.trim() : '';
    if (!role) {
      if (entry.outcome) return no(`담당 역할이 없는 검수 카드가 있음(${entry.key})`);
      continue;
    }
    byRole.set(role, [...(byRole.get(role) ?? []), entry]);
  }
  const latest = new Map();
  for (const [role, entries] of byRole) {
    const done = entries.filter(e => e.outcome).sort(newerFirst);
    if (!done.length) return no(`판정을 낸 적 없는 검수자가 있음(${role})`);
    if (entries.some(e => !e.outcome && e.index > done[0].index)) return no(`아직 판정을 안 낸 검수 실행이 남은 검수자가 있음(${role})`);
    latest.set(role, done[0]);
  }
  const changes = [...latest].filter(([, e]) => e.outcome === 'changes');
  if (changes.length !== 1) return no(`changes인 검수자가 ${changes.length}명(정확히 1명이어야 함)`);
  const [[role, target]] = changes;
  const others = [...latest].filter(([name]) => name !== role).map(([, e]) => e);
  if (!others.length) return no('다른 검수자가 없음(검수자 한 명뿐)');
  const notPass = others.find(e => e.outcome !== 'pass' || e.sha !== head);
  if (notPass) return no(`다른 검수자 전원이 같은 40자리 head의 pass가 아님(${notPass.key})`);
  if (target.sha !== head) return no('changes 검수가 이 head를 본 것이 아님');
  // 반박 재판정: 이 실행이 실제로 그 역할에 전달된 시각(원장 send)이 앞 changes 결과 등록 시각보다 뒤이고,
  // 그 앞 실행과 같은 역할 세대에서 나온 같은 head의 changes여야 한다. 쓸 수 없는 자료가 하나라도 있으면 증명 실패다.
  const earlier = byRole.get(role).filter(e => e !== target && e.outcome === 'changes' && e.sha === head);
  const delivered = ms(target.sentAt), generation = generations?.get(role);
  const unreadable = !generation || generation.broken || generations.get('')?.broken || generation.first === null;
  const proved = earlier.filter(prior => {
    const done = ms(prior.at), mine = ms(target.at);
    if (unreadable || done === null || mine === null || delivered === null) return false;
    return delivered > done && generation.first <= done && !generation.boundaries.some(b => b > done && b <= mine);
  }).sort(newerFirst);
  if (!proved.length) return no('반박 재판정을 증명하지 못함(앞 changes 결과 뒤에 실제로 전달된 같은 역할 세대의 같은 head changes가 없음)');
  const record = [...(records ?? [])].reverse().find(r => r?.execution === target.key && r.sha === head);
  if (!record) return no('이 검수 실행(그 역할의 최신 판정)을 가리키는 기각 기록이 없음');
  if (!/^[0-9a-f]{64}$/.test(record.table?.sha256 ?? '') || !String(record.table?.path ?? '').startsWith('/')) {
    return no('기각 기록에 판정표 경로·SHA-256이 없음');
  }
  const parsed = parseFindings(readBody(target.key));
  if (!parsed.ok) return no(parsed.reason);
  if (!parsed.findings.length) return no('기각할 지적이 없음');
  const critical = parsed.findings.find(f => f.severity === '치명');
  if (critical) return no(`치명 지적이 있음(${critical.id})`);
  const given = new Map((record.findings ?? []).map(f => [f.id, f.at]));
  const covered = parsed.findings.length === given.size
    && parsed.findings.every(f => FILE_LINE.test(given.get(f.id) ?? ''));
  if (!covered) return no('기각 근거(파일:줄)가 검수 결과의 모든 지적을 덮지 못함');
  const pick = others.reduce((a, b) => (newerFirst(a, b) <= 0 ? a : b));
  return {
    ok: true,
    pass: pick,
    chain: [target, proved[0]].map(e => e.key),
    dismissal: {
      id: record.id ?? recordId(record), execution: target.key, role, sha: head, by: record.by, at: record.at,
      note: record.note ?? '', table: record.table,
      findings: parsed.findings.map(f => ({id: f.id, severity: f.severity, at: given.get(f.id)})),
    },
  };
}
