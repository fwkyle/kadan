// 머지 직전 표시: 독립 검수가 본 커밋(검수 SHA)과 PR head를 나란히 보인다. 표시만 한다 — 머지를 막는 관문이 아니다.
// PR head는 입력이다(슈퍼감독이 `gh pr view --json headRefOid`로 갖고 있는 값). 카단은 GitHub를 부르지 않는다.
// 판정: 같음 / 같음(기각 있음) / 같은 커밋 검수 changes / 다름 / 모호 / 검수 SHA 없음 / 검수 pass 없음.
// 같은 검수자가 같은 커밋에 pass를 낸 뒤 exception(검수 중단)을 내면 그 pass는 세지 않는다(withdrawPasses).
// 커밋을 적지 않은 exception은 앞서 낸 pass를 커밋과 상관없이 모두 세지 않게 한다.
// `같음(기각 있음)`은 검수자 한 명의 changes가 review-dismiss 기록으로 기각된 경우뿐이다(조건은 review-dismissal.mjs).
// 10배 점검: CLI 명령(mergeCheck·latestPassReview)은 원장을 한 번 훑어 검증하되 업무에 연결된 줄만 본문을 받고,
// 카드는 연결된 것만 읽는다(나머지는 주소만). 훑는 시간은 원장에, 메모리는 줄마다 쥐는 짧은 칸과 카드 주소 수에 비례한다.
// 상주 대시보드(src/dashboard/autopilot-view.mjs)는 순수 함수(indexCardsByKey·reviewsFromCenter·judgeReviews)만 공유한다.
// center.cards를 키→카드 Map으로 1회 색인해 업무 실행 찾기를 O(N*M)에서 O(N+M)로 낮춘다.
import {CardStore} from './card-store.mjs';
import {WorkStore} from './work-store.mjs';
import {buildCardCenter} from './card-center.mjs';
import {readLedger, readLinkedLedger, readRecoveryLedger} from './ledger.mjs';
import {storageSnapshot} from './storage.mjs';
import {readReviewResult, stage} from './review-flow.mjs';
import {normalizeSha, sameCommit} from './review-sha.mjs';
import {listFactsOf} from './card-list-facts.mjs';
import {DISMISSED_RESULT, judgeDismissal, newerFirst, readDismissals, roleGenerations} from './review-dismissal.mjs';

// 카드 목록을 키→카드 Map으로 한 번만 색인한다(중복 키는 앞 항목 우선).
export function indexCardsByKey(cards) {
  const byKey = new Map();
  for (const card of cards ?? []) {
    if (card?.key && !byKey.has(card.key)) byKey.set(card.key, card);
  }
  return byKey;
}

// 인계로 담당이 바뀐 결과면 {reportedRole: 결과를 등록한 담당}, 아니면 빈 객체. 이미 떠 있던 다른 검수자가 카드를 넘겨받아도
// (`kadan swap --existing`) 등록한 담당이 다른 판정끼리는 서로 덮지 못하게 가른다.
function handedOver(card, role) {
  const reportedRole = listFactsOf(card).registered?.role?.trim();
  return role && reportedRole && reportedRole !== role ? {reportedRole} : {};
}

// 업무에 연결된 review 단계 실행 중 낡지 않은 pass·changes 판정. 최근 것부터(같은 시각이면 나중에 연결된 것이 앞).
// 같은 검수자의 뒤 exception으로 무효가 된 pass는 outcome이 WITHDRAWN이다. exception 자체는 담지 않는다.
export function reviewsFromCenter(center, work, cardsByKey = null) {
  const byKey = cardsByKey ?? indexCardsByKey(center?.cards);
  const picks = [];
  const executions = work?.executions ?? [];
  for (let index = 0; index < executions.length; index++) {
    const link = executions[index];
    const card = byKey.get(link.key);
    if (!card || (link.phase !== 'review' && card.rallyStep !== 'review')) continue;
    const s = stage(card);
    if (!['pass', 'changes', 'exception'].includes(s.outcome)) continue;
    const role = typeof card.role === 'string' && card.role.trim() ? card.role.trim() : null;
    // 새 발령·확정 인계 없이 담당만 바뀐 changes는 담당을 비워 카드별로 센다: 지금 담당으로 묶으면 다른 카드의 pass에 가려진다.
    // 등록한 담당은 담당이 비워진 카드에서도 남긴다(커밋 없는 changes를 누가 냈는지 가릴 때 쓴다).
    const moved = s.outcome === 'changes' && s.reassigned;
    const reportedRole = moved ? listFactsOf(card).registered?.role?.trim() : null;
    picks.push({
      key: card.key,
      role: moved ? null : role,
      ...(moved ? (reportedRole ? {reportedRole} : {}) : handedOver(card, role)),
      at: s.resultAt,
      outcome: s.outcome,
      index,
      sha: normalizeSha(card.result?.reviewedSha),
      source: card.result?.reviewedShaSource ?? null,
    });
  }
  return withdrawPasses(picks.sort(newerFirst)).filter(r => r.outcome !== 'exception');
}

// 카드 목록과 원장을 한 번 읽어 카드 중심 표를 만든다(entries는 부르는 쪽이 책임 감독 확인에 다시 쓴다).
export function loadCenter(home) {
  const entries = readLedger(home);
  const center = buildCardCenter({cards: new CardStore(home).list(), entries, tree: [], runtimeKnown: false});
  return {center, entries};
}

const LINKED_KINDS = new Set(['plan', 'send', 'done']);
const badAddress = value => value != null && typeof value !== 'string';
// loadCenter와 같은 판정 재료를 업무 하나에 연결된 것만 읽어 만든다. center.cards에는 연결된 카드만 있다.
// - 카드: 업무의 실행에 연결된 카드만 이력째 읽는다(본문 card.md는 판정에 쓰지 않는다). 중앙에 없는 실행 키는 건너뛴다.
// - 주소: 짧은 ID가 다른 저장소와 겹치는지는 모든 카드 주소로 가린다. 연결 카드만 주면 모호한 기록이 풀린 것으로 바뀐다.
// - 원장: 손상 검사는 전체 읽기와 같다. 과거 원문은 통째로 넘겨 깨진 줄의 거절도 buildCardCenter가 똑같이 한다.
//   주소가 문자열이 아닌 줄은 종류와 상관없이 넘겨 buildCardCenter의 주소 해석이 전체 읽기와 똑같이 거절하게 한다.
// readLinked: 연결된 줄을 읽는 방법. work show가 후속 상태와 원장을 한 번에 읽으려고 넘긴다(work-command.mjs).
function loadLinkedCenter(home, work, readLinked = readLinkedLedger) {
  const store = new CardStore(home), addresses = store.listAddresses();
  const known = new Set(addresses.map(card => card.key));
  const linked = [...new Set((work?.executions ?? []).map(link => link.key))].filter(key => known.has(key));
  const cards = linked.map(key => store.get(key, {body: false}));
  const names = new Set(cards.flatMap(card => [card.key, card.id]));
  const {legacy, kept} = readLinked(home, entry => entry.kind === 'handover'
    || badAddress(entry.taskId) || badAddress(entry.executionKey)
    || (LINKED_KINDS.has(entry.kind) && (names.has(entry.executionKey) || names.has(entry.taskId))));
  const entries = [...legacy, ...kept.map(({entry}) => entry)];
  return buildCardCenter({cards, identityCards: addresses, entries, tree: [], runtimeKnown: false});
}

function currentReviews(home, work, readLinked) {
  return storageSnapshot(home, () => reviewsFromCenter(loadLinkedCenter(home, work, readLinked), work));
}

const ENDED = new Set(['cancelled', 'superseded']);

// 업무에 연결된 review 단계 실행 전부(끝난 것 제외)와 낡지 않은 판정. 기각 판정이 "검수자 전원"을 셀 때 쓴다.
// 판정이 없는 실행(진행 중·중간 검수 ok·낡은 결과)도 담아 그 역할이 아직 끝나지 않았음을 보인다.
// 인계로 한 역할에 모인 다른 검수자의 판정이 changes와 부딪히면, 넘겨받은 실행의 담당을 비워 기각 길을 닫는다
// (judgeDismissal은 담당 없는 판정이 하나라도 있으면 거절한다).
// 부딪히지 않으면 명단은 지금 담당 그대로다. 넘겨받은 pass를 떼어 "다른 검수자의 pass"로 만들지 않는다.
// 무효가 된 pass는 WITHDRAWN으로 남긴다. 빼면 그 검수자의 더 앞선 판정이 최신이 되어 기각 길이 열릴 수 있다.
export function reviewRoster(work, byKey) {
  const roster = [];
  const withdrawn = new Set(reviewsFromCenter(null, work, byKey).filter(r => r.outcome === WITHDRAWN).map(r => r.key));
  (work?.executions ?? []).forEach((link, index) => {
    const card = byKey.get(link.key);
    if (!card || (link.phase !== 'review' && card.rallyStep !== 'review') || ENDED.has(card.displayState)) return;
    const s = stage(card), outcome = ['pass', 'changes'].includes(s.outcome) ? s.outcome : null;
    // 새 발령·확정 인계 없이 담당만 바뀐 changes도 담당을 비운다: 지금 담당의 판정으로 세면 그 담당의 pass·changes에 가려진다.
    const named = !(outcome === 'changes' && s.reassigned) && typeof card.role === 'string';
    const role = named && card.role.trim() ? card.role.trim() : null;
    // 실제 전달 시각: 원장 send 중 이 실행 키로 이 역할에 간 첫 전달. 배정·결과만 있으면 null(반박 증명이 거절된다).
    const sends = (card.runs ?? []).filter(r => r.role === role && r.taskConnection?.state === 'resolved'
      && r.executionKey === card.key).map(r => Date.parse(r.firstSentAt));
    const sentAt = sends.length && sends.every(Number.isFinite) ? new Date(Math.min(...sends)).toISOString() : null;
    roster.push({
      key: card.key, role, ...(outcome ? handedOver(card, role) : {}), outcome,
      sha: outcome ? normalizeSha(card.result?.reviewedSha) : null,
      at: outcome ? s.resultAt : null, sentAt, index,
    });
  });
  const clashes = (a, b) => a.role === b.role && a.outcome && b.outcome && [a.outcome, b.outcome].includes('changes')
    && (a.reportedRole ?? a.role) !== (b.reportedRole ?? b.role) && (!a.sha || !b.sha || sameCommit(a.sha, b.sha));
  return roster.map(entry => ({
    ...entry,
    ...(entry.reportedRole && roster.some(other => clashes(entry, other)) ? {role: null} : {}),
    ...(withdrawn.has(entry.key) ? {outcome: WITHDRAWN} : {}),
  }));
}

// 등록 당시 지문이 맞는 검수 결과 본문. 못 읽으면 null.
export function resultBodyOf(byKey) {
  return key => {
    const card = byKey.get(key);
    const read = card ? readReviewResult(card) : null;
    return read && !read.error ? read.body : null;
  };
}

// 담당 역할별 묶음 키. 인계받은 판정은 등록한 담당까지 같아야 한 묶음이다(담당 묶음을 더 잘게 나누기만 한다).
// 역할이 없는 카드는 서로 합치지 않고 실제 역할 이름과도 충돌하지 않게 분리한다.
function roleGroupKey(review, index) {
  const role = typeof review?.role === 'string' ? review.role.trim() : '';
  if (role && review.reportedRole) return `handed:${JSON.stringify([review.reportedRole, role])}`;
  if (role) return `role:${role}`;
  if (review?.key) return `card:${review.key}`;
  return `anon:${index}`;
}

// 무효가 된 pass의 outcome. 통과 근거로는 세지 않지만 목록에서 빼지도 않는다:
// 그 pass가 있어서 거절이던 판정(커밋 없는 changes·모호·기각 명단)이 통과로 바뀌지 않게 한다.
const WITHDRAWN = 'withdrawn';

// 같은 묶음(roleGroupKey)이 같은 커밋에 뒤이어 exception을 낸 pass를 무효로 표시한다. reviews는 최근 것부터다.
// 커밋 없는 exception은 어느 커밋의 검수를 멈춘 것인지 모르므로 앞선 pass를 커밋 유무·값과 상관없이 모두 무효로 본다.
// changes는 건드리지 않고, exception보다 나중에 낸 pass도 그대로다. 다시 불러도 결과가 같다.
// 10배 점검: 목록을 한 번 훑고, pass마다 그 묶음의 exception만 견준다(상주 대시보드도 부르는 경로).
function withdrawPasses(reviews) {
  const stopped = new Map();
  return reviews.map((review, i) => {
    if (review.outcome !== 'pass' && review.outcome !== 'exception') return review;
    const group = roleGroupKey(review, i);
    if (!stopped.has(group)) stopped.set(group, []);
    const shas = stopped.get(group);
    if (review.outcome === 'exception') shas.push(review.sha);
    else if (shas.some(sha => !sha || sameCommit(sha, review.sha))) return {...review, outcome: WITHDRAWN};
    return review;
  });
}

// 아직 풀리지 않은 SHA 없는 changes 하나. 어느 커밋을 본 지적인지 모르므로 다음 둘 중 하나면 통과로 세지 않는다.
// (1) 이 head의 최신 pass보다 나중에 등록됐다. (2) 이 head에 pass를 낸 담당이 그 뒤에 직접 등록했고, 다시 pass를 내지 않았다.
// reviews는 최근 것부터다. 10배 점검: 검수 목록을 한 번만 훑는다(상주 대시보드도 부르는 경로).
function openChangesWithoutSha(reviews, headSha) {
  const passed = new Set(), waiting = new Map();
  for (const review of reviews) {
    const reporter = review.reportedRole || review.role?.trim() || null;
    if (['pass', WITHDRAWN].includes(review.outcome) && sameCommit(review.sha, headSha)) {
      if (waiting.has(reporter)) return waiting.get(reporter);
      if (review.outcome === 'pass') passed.add(reporter);
    } else if (review.outcome === 'changes' && !review.sha) {
      if (!passed.size) return review;
      if (reporter && !passed.has(reporter) && !waiting.has(reporter)) waiting.set(reporter, review);
    }
  }
  return null;
}

// PR head와 같은 커밋(SHA)을 본 검수를 묶음(roleGroupKey)별 최신 1건씩 모아 판정한다(순수 함수, 대시보드 공유).
export function judgeReviews(given, headSha) {
  const reviews = withdrawPasses(given);
  const passes = reviews.filter(r => r.outcome === 'pass');
  const base = {reviewSha: null, review: null, passShas: []};
  if (!passes.length) {
    // 무효가 된 pass만 있고 이 head에 changes가 남았으면 그 지적을 보인다(둘 다 거절이고, 다른 pass가 없어 기각 길도 열리지 않는다).
    const left = reviews.some(r => r.outcome === WITHDRAWN)
      && reviews.find(r => r.outcome === 'changes' && sameCommit(r.sha, headSha));
    return left ? {...base, result: '같은 커밋 검수 changes', review: left, reviewSha: left.sha}
      : {...base, result: '검수 pass 없음'};
  }
  const passShas = passes
    .filter(r => r.sha)
    .slice(0, 5)
    .map(r => ({sha: r.sha, key: r.key}));
  if (!passShas.length) return {...base, result: '검수 SHA 없음', review: passes[0]};
  const near = reviews.filter(r => ['pass', 'changes', WITHDRAWN].includes(r.outcome) && sameCommit(r.sha, headSha));
  const same = near.filter(r => r.outcome !== WITHDRAWN);
  if (!same.length) {
    return {
      ...base,
      result: '다름',
      review: passes.find(r => r.sha),
      reviewSha: passShas[0].sha,
      passShas,
    };
  }
  const ambiguous = near.some(x => near.some(y => !sameCommit(x.sha, y.sha)));
  if (ambiguous) {
    return {...base, result: '모호', passShas: near.map(r => ({sha: r.sha, key: r.key}))};
  }
  const byRole = [];
  const seen = new Set();
  for (let i = 0; i < same.length; i++) {
    const groupKey = roleGroupKey(same[i], i);
    if (seen.has(groupKey)) continue;
    seen.add(groupKey);
    byRole.push(same[i]);
  }
  const latestChange = byRole.find(r => r.outcome === 'changes');
  if (latestChange) {
    return {
      ...base,
      result: '같은 커밋 검수 changes',
      review: latestChange,
      reviewSha: latestChange.sha,
    };
  }
  const unknown = openChangesWithoutSha(reviews, headSha);
  if (unknown) return {...base, result: '검수 SHA 없음', review: unknown};
  return {...base, result: '같음', review: byRole[0], reviewSha: byRole[0].sha};
}

// 업무에 연결된 review 단계 실행 중 낡지 않은 pass 가운데 가장 최근 것. 없으면 null. readLinked는 loadLinkedCenter와 같다.
export function latestPassReview(home, work, readLinked) {
  return currentReviews(home, work, readLinked).find(r => r.outcome === 'pass') ?? null;
}

// PR head와 같은 커밋(SHA)을 본 검수를 골라 판정한다. 다른 PR의 검수가 나중에 있어도 덮이지 않는다.
// readWork: 업무를 읽는 방법. merge-gate가 같은 스냅샷에서 읽은 업무를 함께 쓰려고 넘긴다(업무를 두 번 읽지 않는다).
export function mergeCheck(workKey, {head} = {}, {home, readWork = () => new WorkStore(home).get(workKey)}) {
  if (typeof workKey !== 'string' || !workKey.includes('/')) {
    throw usage('업무 키(저장소/업무ID)가 필요합니다');
  }
  const headSha = normalizeSha(head);
  if (!headSha) throw usage('--head에는 PR head 커밋(7~40자리 16진)이 필요합니다');
  // 업무·카드·원장·세대를 한 시점에서 읽는다. 업무만 먼저 읽으면 그 사이 연결된 검수를 놓친다.
  return storageSnapshot(home, () => {
    const work = readWork(), center = loadLinkedCenter(home, work);
    // 세대(start·stop)는 기각 길이 열릴 때만 읽는다. 원장 손상은 위 읽기가 이미 걸렀다.
    return judgeWork({home, workKey, headSha, work, center,
      generationRows: () => readRecoveryLedger(home, ['start', 'stop'])});
  });
}

// 읽어 온 재료로 판정한다. 전체 읽기와 연결된 것만 읽기가 같은 판정을 쓴다(시험이 둘을 맞춘다).
export function judgeWork({home, workKey, headSha, work, center, generationRows}) {
  const byKey = indexCardsByKey(center.cards);
  const reviews = reviewsFromCenter(center, work, byKey);
  // 이 head에 낸 pass가 무효가 됐고 그 검수자가 다시 pass를 내지 않은 것. 안내 줄에만 쓰고 판정에는 쓰지 않는다.
  const onHead = outcome => reviews.filter(r => r.outcome === outcome && sameCommit(r.sha, headSha));
  const live = new Set(onHead('pass').map(roleGroupKey));
  const lost = onHead(WITHDRAWN).find((r, i) => !live.has(roleGroupKey(r, i)));
  const base = {workKey, head: headSha, ...judgeReviews(reviews, headSha), ...(lost ? {withdrawnPass: lost.key} : {})};
  // 기각 길은 "같은 커밋 검수 changes"일 때만 열린다. 그 밖의 결과는 기록이 있어도 그대로 둔다.
  if (base.result !== '같은 커밋 검수 changes') return base;
  const judged = judgeDismissal({
    roster: reviewRoster(work, byKey),
    head: headSha,
    records: readDismissals(home, workKey),
    readBody: resultBodyOf(byKey),
    generations: roleGenerations(generationRows()),
  });
  if (!judged.ok) return base;
  const source = byKey.get(judged.pass.key)?.result?.reviewedShaSource ?? null;
  return {
    ...base, result: DISMISSED_RESULT, review: {...judged.pass, source}, reviewSha: headSha,
    dismissed: [judged.dismissal],
  };
}

const usage = message => Object.assign(new Error(message), {exitCode: 2});

const warnings = {
  '다름': '!! 다름 — 이 PR head를 본 검수가 없습니다(다른 커밋의 pass만 있음)',
  '같은 커밋 검수 changes': '!! 같은 커밋 검수 changes — 이 PR head를 본 검수 중 미해결 changes가 남아 있습니다',
  '모호': '!! 모호 — 짧은 head가 서로 다른 검수 커밋 둘 이상과 맞습니다. 더 긴 head를 주세요',
};

// 이 head의 pass가 빠져서 `다름`이면 "본 검수가 없다"는 말이 아래 `세지 않은 pass` 줄과 어긋나므로 따로 적는다.
const DIFFERENT_WITHDRAWN = '!! 다름 — 이 PR head에 유효한 검수 pass가 없습니다(다른 커밋의 pass만 남음)';

export function formatMergeCheck(r) {
  const lines = [];
  const warning = r.result === '다름' && r.withdrawnPass ? DIFFERENT_WITHDRAWN : warnings[r.result];
  if (warning) lines.push(warning);
  lines.push(`결과: ${r.result}`, `검수 SHA: ${r.reviewSha ?? '-'}`, `PR head: ${r.head}`);
  if (r.review) {
    lines.push(`검수 실행: ${r.review.key} (SHA 출처: ${r.review.source ?? '없음'})`);
  }
  // 통과가 아닐 때만, 이 head의 pass가 왜 빠졌고 어떻게 다시 세는지 알린다.
  if (r.withdrawnPass && r.result !== '같음' && r.result !== DISMISSED_RESULT) {
    lines.push(`세지 않은 pass: ${r.withdrawnPass} — 같은 검수자가 그 뒤에 exception(검수 중단)을 등록했습니다. `
      + '다시 세려면 같은 검수자가 새 검수 실행에서 --sha <40자리 커밋>을 붙인 pass를 등록하세요');
  }
  for (const d of r.dismissed ?? []) {
    lines.push(`기각된 changes: ${d.execution} (역할 ${d.role}, SHA ${d.sha})`);
    lines.push(...d.findings.map(f => `  지적 ${f.id}(${f.severity}) 기각 근거 ${f.at}`));
    lines.push(`  기록: ${d.by} ${d.at} (기록ID ${d.id}, 판정표 ${d.table.path})${d.note ? ` — ${d.note}` : ''}`);
  }
  if (r.passShas?.length) {
    lines.push(
      r.result === '모호' ? '맞는 검수 SHA:' : 'pass 검수 SHA(최근 것부터):',
      ...r.passShas.map(p => `  ${p.sha}  ${p.key}`),
    );
  }
  lines.push('표시만 합니다. 머지를 막지 않습니다.');
  return lines.join('\n');
}
