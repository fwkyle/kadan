// 검수자 한 명만 changes일 때 그 지적을 근거와 함께 기각한 기록과, 그 기록이 머지 판정에 쓰일 수 있는지의 판정.
// 기록은 업무 이력(events.jsonl)과 따로 둔 append-only 스트림 `works/<저장소/업무ID>/dismissals.jsonl`(kadan.sqlite events)에 쓴다.
// 판정은 순수 함수다: 검수 명단·기록·결과 파일 읽기를 입력으로 받아 {ok, ...}를 돌려준다. 하나라도 못 읽으면 거절한다(실패 닫힘).
// 10배 점검: 명령 한 번에 업무 하나의 기록 몇 줄과 검수 결과 파일 하나만 읽는다. 상주 경로가 아니다.
import {appendStream, readStream} from './storage.mjs';

export const DISMISSED_RESULT = '같음(기각 있음)';
const FULL_SHA = /^[0-9a-f]{40}$/;
const WORK_KEY = /^([\p{L}\p{N}_-]+)\/([\p{L}\p{N}_-]+)$/u;
const SEVERITIES = ['치명', '중요', '사소'];
// 파일:줄 또는 파일:시작-끝. 공백·세로줄·등호는 허용하지 않는다(--finding 번호=위치 꼴과 섞이지 않게).
export const FILE_LINE = /^[^\s:|=][^\s|=]*:\d+(?:-\d+)?$/;

export function dismissalStream(workKey) {
  if (typeof workKey !== 'string' || !WORK_KEY.test(workKey)) throw new Error('업무 주소는 저장소/업무ID');
  return `works/${workKey}/dismissals.jsonl`;
}

export const readDismissals = (home, workKey) => readStream(home, dismissalStream(workKey), {optional: true});
// 낮은 층: 검증 없이 한 줄을 더한다. 사람이 쓰는 길은 review-dismiss-command의 recordDismissal이다.
export const appendDismissal = (home, row) => appendStream(home, dismissalStream(row.work), row);

// 검수 결과 본문의 `## 지적` 절을 읽는다. 줄 모양: `- <번호> | <치명|중요|사소> | <파일:줄> | <내용> | 재현: …`.
// 절이 없거나 모양을 못 읽은 줄이 하나라도 있으면 실패다. 지적 없음(`- 없음`)은 성공이되 findings가 비어 있다.
export function parseFindings(body) {
  if (typeof body !== 'string') return {ok: false, reason: '검수 결과 본문을 읽지 못함'};
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === '## 지적');
  if (start < 0) return {ok: false, reason: '검수 결과에 `## 지적` 절이 없음'};
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => /^##\s/.test(line));
  const section = (end < 0 ? rest : rest.slice(0, end)).map(line => line.trim()).filter(Boolean);
  if (section.length === 1 && /^-\s*없음$/.test(section[0])) return {ok: true, findings: []};
  const findings = [];
  for (const line of section) {
    const parts = /^-\s+(.*)$/.exec(line)?.[1].split('|').map(part => part.trim());
    if (!parts || parts.length < 3 || !parts[0] || /\s/.test(parts[0]) || !SEVERITIES.includes(parts[1])) {
      return {ok: false, reason: `지적 줄을 읽지 못함: ${line.slice(0, 60)}`};
    }
    if (findings.some(f => f.id === parts[0])) return {ok: false, reason: `지적 번호가 겹침: ${parts[0]}`};
    findings.push({id: parts[0], severity: parts[1]});
  }
  return findings.length ? {ok: true, findings} : {ok: false, reason: '`## 지적` 절이 비어 있음'};
}

const no = reason => ({ok: false, reason});

// roster: 업무에 연결된 review 단계 실행(끝난 것 제외) {key, role, outcome(pass|changes|null), sha(원문), index(연결 순서)}.
// records: 이 업무의 기각 기록 줄들. readBody(실행키): 그 검수 결과 본문(등록 당시 지문 확인) 또는 null.
// 조건을 모두 채울 때만 {ok:true, dismissal, pass}를 돌려준다. 이유는 가장 먼저 걸린 조건 하나다.
export function judgeDismissal({roster, head, records, readBody}) {
  if (!FULL_SHA.test(head ?? '')) return no('head가 소문자 40자리가 아님');
  const latest = new Map(), byRole = new Map();
  for (const entry of roster) {
    const role = typeof entry.role === 'string' ? entry.role.trim() : '';
    if (!role) {
      if (entry.outcome) return no(`담당 역할이 없는 검수 카드가 있음(${entry.key})`);
      continue;
    }
    byRole.set(role, [...(byRole.get(role) ?? []), entry]);
    if (!latest.has(role) || entry.index > latest.get(role).index) latest.set(role, entry);
  }
  const changes = [...latest].filter(([, e]) => e.outcome === 'changes');
  if (changes.length !== 1) return no(`changes인 검수자가 ${changes.length}명(정확히 1명이어야 함)`);
  const [[role, target]] = changes;
  const others = [...latest].filter(([name]) => name !== role).map(([, e]) => e);
  if (!others.length) return no('다른 검수자가 없음(검수자 한 명뿐)');
  const notPass = others.find(e => e.outcome !== 'pass' || e.sha !== head);
  if (notPass) return no(`다른 검수자 전원이 같은 40자리 head의 pass가 아님(${notPass.key})`);
  if (target.sha !== head) return no('changes 검수가 이 head를 본 것이 아님');
  const rebuttals = byRole.get(role).filter(e => e.outcome === 'changes' && e.sha === head);
  if (rebuttals.length < 2) return no('반박 재판정이 없음(같은 head의 changes 실행이 하나뿐)');
  const record = [...(records ?? [])].reverse().find(r => r?.execution === target.key && r.sha === head);
  if (!record) return no('이 검수 실행(최신 changes)을 가리키는 기각 기록이 없음');
  const parsed = parseFindings(readBody(target.key));
  if (!parsed.ok) return no(parsed.reason);
  if (!parsed.findings.length) return no('기각할 지적이 없음');
  const critical = parsed.findings.find(f => f.severity === '치명');
  if (critical) return no(`치명 지적이 있음(${critical.id})`);
  const given = new Map((record.findings ?? []).map(f => [f.id, f.at]));
  const covered = parsed.findings.length === given.size
    && parsed.findings.every(f => FILE_LINE.test(given.get(f.id) ?? ''));
  if (!covered) return no('기각 근거(파일:줄)가 검수 결과의 모든 지적을 덮지 못함');
  const pick = others.reduce((a, b) => (b.index > a.index ? b : a));
  return {
    ok: true,
    pass: pick,
    dismissal: {
      execution: target.key, role, sha: head, by: record.by, at: record.at, note: record.note ?? '',
      findings: parsed.findings.map(f => ({id: f.id, severity: f.severity, at: given.get(f.id)})),
    },
  };
}
