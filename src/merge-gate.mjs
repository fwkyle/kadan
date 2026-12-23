// Autopilot 중 자동 머지 관문: 슈퍼감독이 넘긴 gh JSON(stdin)으로 PR 하나의 통과/거절을 판정한다.
// 카단은 GitHub를 부르지 않는다. 판정만 하고 머지는 하지 않는다 — 머지는 슈퍼감독이 통과를 보고 직접 한다.
// 거절 이유는 모두 모아 보인다. Autopilot이 켜져 있으면 `autopilot-note gate` 한 줄만 남긴다(새 사건 종류 없음).
// 10배 점검: 명령 한 번에 업무·연결된 카드·원장·온톨로지를 한 번씩 읽는다(merge-check.mjs의 읽기).
// Autopilot 상태는 종류 색인의 마지막 한 줄이라 원장이 10배여도 그대로다. 상주 경로가 아니다.
import {WorkStore} from './work-store.mjs';
import {appendLedger, readLastAutopilotEvent} from './ledger.mjs';
import {mergeCheck} from './merge-check.mjs';
import {normalizeSha} from './review-sha.mjs';
import {DISMISSED_RESULT} from './review-dismissal.mjs';
import {autopilotState} from './autopilot.mjs';
import {buildAutopilotNote, cleanNoteText} from './autopilot-note.mjs';
import {decideNightMerge, gitOriginGithub, normalizeGithub} from './autopilot-repo-policy.mjs';

// 소문자 40자리만 인정한다. 공백·대문자를 맞춰 주지 않는다(애매하면 거절).
const FULL_SHA = /^[0-9a-f]{40}$/;
const PR_URL = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i;
const CLEAN_STATES = ['CLEAN', 'HAS_HOOKS'];
// `--allow`가 풀어 주는 정책 보류 이유는 이 셋뿐이다. setup-needed는 정책 파일 손상·잘못된 키도 같은 이유로 나오므로 풀지 않는다.
// deploy-unset(카드 `deploy: 자동`인데 배포 브랜치 미설정, 2026-11-23)은 deploy-branch와 같은 갈래(배포 브랜치로 가는 PR 보류)이고 kyle 원문이 있어야만 푸는 `--allow`라 함께 푼다.
export const ALLOW_RELEASES = ['night-merge-forbidden', 'deploy-branch', 'deploy-unset'];

const LOCK_FILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'cargo.lock', 'go.sum', 'poetry.lock', 'pipfile.lock', 'uv.lock'];
// 금지 경로는 경로 이름만으로 본다(저장소 이름으로 나누지 않는다). diff를 못 보므로 의존성 파일은 바뀐 것만으로 보류한다.
// 일부러 src/cli.mjs는 넣지 않았다: 대부분의 카단 PR이 이 파일을 건드려 넣으면 거의 모든 PR이 머지되지 않고 결정 요청으로 올라간다.
// 판정 논리는 merge-gate.mjs에 따로 있고, cli 연결을 바꾸는 PR도 같은 커밋 검수 PASS가 있어야 통과한다.
export const FORBIDDEN_PATHS = [
  'CI·비밀: .github/workflows/**, *.plist, .env*, *.pem, *.key',
  '의존성: package.json, package-lock.json, npm-shrinkwrap.json, pnpm-lock.yaml, yarn.lock, bun.lock*, Cargo.lock, go.sum, poetry.lock, Pipfile.lock, uv.lock',
  '규칙 문서: CLAUDE.md, AGENTS.md (어느 폴더든)',
  '관문과 판정 재료: src/merge-gate.mjs, src/merge-check.mjs, src/review-sha.mjs, src/review-flow.mjs, src/review-dismissal.mjs, src/review-dismiss-command.mjs, src/autopilot*.mjs, src/commands/autopilot.mjs',
];

const JUDGE_FILES = [
  'src/merge-gate.mjs', 'src/merge-check.mjs', 'src/review-sha.mjs', 'src/review-flow.mjs',
  'src/review-dismissal.mjs', 'src/review-dismiss-command.mjs', 'src/commands/autopilot.mjs',
];

// 금지 경로면 그 무리 이름, 아니면 null.
export function forbiddenGroup(file) {
  const p = String(file).replace(/^\.\//, '');
  const lower = p.toLowerCase(), base = lower.split('/').pop();
  if (lower.startsWith('.github/workflows/') || lower.includes('/.github/workflows/')) return 'CI·비밀';
  if (base.endsWith('.plist') || base.startsWith('.env') || base.endsWith('.pem') || base.endsWith('.key')) return 'CI·비밀';
  if (base === 'package.json' || LOCK_FILES.includes(base) || base.startsWith('bun.lock')) return '의존성';
  if (base === 'claude.md' || base === 'agents.md') return '규칙 문서';
  if (JUDGE_FILES.includes(lower) || /^src\/autopilot[^/]*\.mjs$/.test(lower)) return '관문 판정 재료';
  return null;
}

// GitHub REST 파일 목록(pulls/N/files)의 status 값. 이 밖의 값이나 값 없음은 사용 오류다.
const FILE_STATUSES = ['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged'];
const NEEDS_OLD_PATH = ['renamed', 'copied'];
const REPO_FLAGS = ['mergeCommitAllowed', 'squashMergeAllowed', 'rebaseMergeAllowed'];
// 머지 방식 고르는 순서: kyle 규칙 "main 머지는 머지 커밋"이 근거라 머지 커밋 → squash → rebase 순이다. 자리를 비운 동안은 사람이 없어 슈퍼감독의 기억에 맡기지 않고 입력(repo)에서 고른다.
export function pickMergeMethod(repo) {
  if (repo.mergeCommitAllowed) return 'merge';
  if (repo.squashMergeAllowed) return 'squash';
  if (repo.rebaseMergeAllowed) return 'rebase';
  return null;
}
const CHECK_RUNS_COMMAND = 'gh api --paginate --slurp repos/<소유자>/<이름>/commits/<head>/check-runs';
const usageError = message => Object.assign(new Error(message), {exitCode: 2});

// checkRuns(선택): 위 명령의 페이지 배열 또는 한 페이지 객체 {total_count, check_runs}. 모양이 틀리면 사용 오류다.
// 반환 {totals: 페이지마다의 total_count, runs: 모든 페이지의 검사}. 값이 맞는지(커밋·개수)는 checkRunsProblems가 본다.
function parseCheckRuns(value) {
  if (value === undefined || value === null) return null;
  const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const filled = v => typeof v === 'string' && v.trim() !== '';
  const pages = Array.isArray(value) ? value : [value];
  if (!pages.length) throw usageError(`checkRuns가 빈 배열입니다: ${CHECK_RUNS_COMMAND} 결과를 그대로 넘기세요`);
  pages.forEach((p, i) => {
    if (!isObj(p) || !Number.isInteger(p.total_count) || p.total_count < 0 || !Array.isArray(p.check_runs)) {
      throw usageError(`checkRuns[${i}]는 total_count(0 이상의 정수)와 check_runs(배열)가 있는 객체여야 합니다`);
    }
  });
  const runs = pages.flatMap(p => p.check_runs);
  runs.forEach((r, i) => {
    if (!isObj(r) || !Number.isInteger(r.id) || r.id <= 0) throw usageError(`checkRuns의 검사 ${i}번에 id(양의 정수)가 없습니다`);
    for (const k of ['name', 'head_sha', 'status']) {
      if (!filled(r[k])) throw usageError(`checkRuns의 검사 ${i}번 ${k}는 비어 있지 않은 문자열이어야 합니다`);
    }
    // 진행 중인 검사는 conclusion이 null이다. 칸 자체가 없으면 모양이 틀린 것이다.
    if (r.conclusion !== null && !filled(r.conclusion)) throw usageError(`checkRuns의 검사 ${i}번 conclusion은 null 또는 비어 있지 않은 문자열이어야 합니다`);
  });
  return {totals: pages.map(p => p.total_count), runs};
}

// 출력·원장에 싣는 상태 값: 짧은 낱말만 그대로 보이고, 그 밖의 글(경로 등)은 옮기지 않는다.
const safeWord = v => (v === null || /^[A-Za-z0-9_-]{1,32}$/.test(v) ? String(v) : '?');

// checkRuns 목록이 온전한지 본다(등록 검사와 완화 저장소가 함께 쓴다). 반환: 거절 이유 목록(비면 온전함).
// 다른 커밋의 결과나 일부만 받은 목록으로 통과하지 않게, 개수가 맞고 모든 항목의 head_sha가 head와 글자 그대로 같아야 한다.
// subject·purpose는 거절 문구의 앞머리다.
function checkRunsProblems(checkRuns, head, {subject, purpose}) {
  if (!FULL_SHA.test(head)) return [`${subject}를 PR head에 묶을 수 없음(head가 소문자 40자리 커밋이 아님)`];
  if (!checkRuns) return [`${purpose}에 필요한 checkRuns가 입력에 없음 — ${CHECK_RUNS_COMMAND} 결과를 넘기세요`];
  const {totals, runs} = checkRuns;
  const problems = [];
  if (new Set(totals).size > 1) problems.push(`checkRuns 페이지끼리 total_count가 다름(${[...new Set(totals)].join(', ')}) — 다시 받으세요`);
  else if (runs.length !== totals[0]) problems.push(`checkRuns 개수가 맞지 않음(받은 ${runs.length}개, total_count ${totals[0]}개) — 모든 페이지를 다시 받으세요`);
  if (new Set(runs.map(r => r.id)).size !== runs.length) problems.push('checkRuns에 같은 id가 겹침 — 다시 받으세요');
  const other = runs.filter(r => r.head_sha !== head).length;
  if (other) problems.push(`checkRuns의 head_sha가 PR head와 다름(${other}개)`);
  return problems;
}

// 등록 검사 판정: 브랜치 보호가 없는 저장소에서 kyle이 등록한 검사 이름이 모두 PR head 커밋에서 통과했는지 본다. 반환: 거절 이유 목록(비면 통과).
function registeredCheckProblems(names, checkRuns, head) {
  const problems = checkRunsProblems(checkRuns, head, {subject: '등록 검사', purpose: '등록 검사 판정'});
  if (problems.length) return problems;
  const {runs} = checkRuns;
  const byName = names.map(name => [name, runs.filter(r => r.name === name)]);
  const missing = byName.filter(([, matched]) => !matched.length).map(([name]) => name);
  // 같은 이름이 여럿이면 모두 통과해야 한다.
  const failed = byName.flatMap(([, matched]) => matched).filter(r => r.status !== 'completed' || r.conclusion !== 'success');
  if (missing.length) problems.push(`등록 검사 ${missing.length}건이 PR head에 없음: ${missing.slice(0, 5).join(', ')}`);
  if (failed.length) {
    const shown = failed.slice(0, 5).map(r => `${r.name}=${safeWord(r.status)}/${safeWord(r.conclusion)}`).join(', ');
    problems.push(`통과하지 않은 등록 검사 ${failed.length}건: ${shown}`);
  }
  return problems;
}

// 완화 저장소의 검사 이름은 PR 쪽이 정하는 글이라 공백을 접고 제어 문자를 지워 60자까지만 보인다.
const VISIBLE_NAME_LIMIT = 60;
const safeName = value => {
  const chars = [...cleanNoteText(value)];
  if (chars.length > VISIBLE_NAME_LIMIT) return `${chars.slice(0, VISIBLE_NAME_LIMIT - 1).join('')}…`;
  return chars.join('') || '(이름 없음)';
};

// 완화(relaxed) 저장소 판정: 필수·등록 검사가 모두 없을 때 PR head에 보이는 검사만 확인한다. 반환 {source, problems}.
// 실패·진행 중이 하나라도 있으면 거절, 성공이 있으면 통과(check-runs), 실제로 돈 검사가 없으면 검사 없이 통과(none)다.
const VISIBLE_OK = ['success', 'skipped', 'neutral'];
function visibleCheckProblems(checkRuns, head) {
  const problems = checkRunsProblems(checkRuns, head, {subject: '검사', purpose: 'PR head 검사 확인'});
  if (problems.length) return {source: 'none', problems};
  const {runs} = checkRuns;
  const bad = runs.filter(r => r.status !== 'completed' || !VISIBLE_OK.includes(r.conclusion));
  if (bad.length) {
    const shown = bad.slice(0, 5).map(r => `${safeName(r.name)}=${safeWord(r.status)}/${safeWord(r.conclusion)}`).join(', ');
    return {source: 'check-runs', problems: [`통과하지 않은 PR 검사 ${bad.length}건: ${shown}`]};
  }
  return {source: runs.some(r => r.conclusion === 'success') ? 'check-runs' : 'none', problems: []};
}

// stdin JSON의 모양을 검사한다. 틀리면 사용 오류(종료 코드 2). requiredChecks는 없어도 되지만(거절 이유가 된다) 있으면 배열이어야 한다.
function parseInput(raw) {
  let input;
  try { input = JSON.parse(raw); } catch { throw usageError('stdin이 JSON이 아닙니다. 사용: {"pr":{…},"files":[REST 페이지 배열],"requiredChecks":[…],"repo":{mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed},"checkRuns":[requiredChecks가 비었을 때 넘기는 PR head의 check-runs 페이지 배열]} | kadan merge-gate <저장소/업무ID>'); }
  const pr = input?.pr;
  if (!pr || typeof pr !== 'object' || Array.isArray(pr)) throw usageError('입력에 pr 객체가 필요합니다');
  const strings = ['url', 'state', 'mergeable', 'mergeStateStatus', 'headRefOid', 'baseRefName'];
  for (const k of strings) if (typeof pr[k] !== 'string') throw usageError(`pr.${k}는 문자열이어야 합니다`);
  if (!Number.isInteger(pr.number) || pr.number <= 0) throw usageError('pr.number는 양의 정수여야 합니다');
  if (typeof pr.isDraft !== 'boolean') throw usageError('pr.isDraft는 true/false여야 합니다');
  if (!Number.isInteger(pr.changedFiles) || pr.changedFiles < 0) throw usageError('pr.changedFiles는 0 이상의 정수여야 합니다');
  // 파일 목록은 GitHub REST(`gh api --paginate --slurp …/pulls/N/files`) 응답이다: 페이지 배열이거나 평평한 배열. 이름을 바꾼 옛 경로(previous_filename)는 gh pr view에 없어 REST로 받는다.
  if (!Array.isArray(input.files)) throw usageError('맨 위 files(gh api --paginate --slurp repos/<소유자>/<이름>/pulls/<번호>/files 응답)가 필요합니다');
  const files = input.files.flat(1);
  const isText = v => typeof v === 'string' && v.trim() !== '';
  files.forEach((f, i) => {
    if (!f || typeof f !== 'object' || Array.isArray(f) || !isText(f.filename)) throw usageError(`files[${i}]는 filename이 비어 있지 않은 객체여야 합니다`);
    if (!isText(f.status) || !FILE_STATUSES.includes(f.status)) throw usageError(`files[${i}].status는 ${FILE_STATUSES.join('·')} 중 하나여야 합니다(받은 값: ${JSON.stringify(f.status)})`);
    if (f.previous_filename !== undefined && !isText(f.previous_filename)) throw usageError(`files[${i}].previous_filename은 비어 있지 않은 문자열이어야 합니다`);
  });
  const seen = new Set();
  files.forEach((f, i) => {
    if (seen.has(f.filename)) throw usageError(`files[${i}]의 filename이 겹칩니다(${f.filename}): 중복을 지우지 않고 멈춥니다`);
    seen.add(f.filename);
  });
  const checks = input.requiredChecks;
  if (checks !== undefined && checks !== null) {
    if (!Array.isArray(checks)) throw usageError('requiredChecks는 검사 목록이어야 합니다');
    checks.forEach((c, i) => {
      if (!c || typeof c !== 'object' || Array.isArray(c) || !isText(c.name) || !isText(c.state) || !isText(c.bucket)) throw usageError(`requiredChecks[${i}]는 name·state·bucket이 모두 비어 있지 않은 문자열인 객체여야 합니다`);
    });
  }
  // repo는 `gh repo view <소유자/이름> --json mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed` 결과다. 세 칸 모두 true/false여야 한다.
  const repo = input.repo;
  if (!repo || typeof repo !== 'object' || Array.isArray(repo)) throw usageError('맨 위 repo(gh repo view <소유자/이름> --json mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed 결과)가 필요합니다');
  for (const k of REPO_FLAGS) if (typeof repo[k] !== 'boolean') throw usageError(`repo.${k}는 true/false여야 합니다`);
  return {pr, files, requiredChecks: checks ?? null, repo, checkRuns: parseCheckRuns(input.checkRuns)};
}

// deps(시험용 주입): now, origin(repoPath → 소유자/이름), readEntries, record.
export function mergeGate(workKey, raw, {home, by = '사람', deps = {}} = {}) {
  if (typeof workKey !== 'string' || !workKey.includes('/')) throw usageError('업무 키(저장소/업무ID)가 필요합니다');
  const {pr, files, requiredChecks, repo, checkRuns} = parseInput(raw);
  const now = (deps.now ?? Date.now)();
  const reasons = [];
  const reject = reason => reasons.push(reason);
  const head = pr.headRefOid; // 원문 그대로: trim·소문자 변환으로 맞춰 주지 않는다.
  // 저장소 정책은 한 번만 읽어 2번(등록 검사·관문 기준)과 7번(자동 머지 정책)에 같이 쓴다.
  const match = PR_URL.exec(pr.url);
  const github = match ? normalizeGithub(match[1]) : null;
  const policy = github ? decideNightMerge(home, {github, baseBranch: pr.baseRefName}) : null;
  // 완화라고 분명히 읽힌 저장소만 완화다. 정책 파일 손상·저장소 모름은 엄격으로 본다(실패 닫힘).
  const strictGate = !policy || policy.mergeGate !== 'relaxed';

  // 1. PR 상태
  if (pr.state !== 'OPEN') reject(`PR 상태가 OPEN이 아님(${pr.state})`);
  if (pr.isDraft) reject('초안(draft) PR');
  if (pr.mergeable !== 'MERGEABLE') reject(`합칠 수 있는 상태가 아님(mergeable ${pr.mergeable})`);
  if (!CLEAN_STATES.includes(pr.mergeStateStatus)) reject(`머지 상태가 CLEAN이 아님(${pr.mergeStateStatus}${pr.mergeStateStatus === 'UNKNOWN' ? ' — 잠시 뒤 다시 부르세요' : ''})`);
  // 2. 필수 검사. 브랜치 보호의 필수 검사가 있으면 그것만 보고, 비었을 때만 카단에 등록한 검사 이름으로 대신 판정한다.
  // 둘 다 없으면 엄격 저장소는 거절하고, 완화 저장소는 PR head에 보이는 검사만 확인한다(2026-12-23 kyle).
  let checkSource = requiredChecks?.length ? 'required' : policy?.requiredChecks?.length ? 'registered' : 'none';
  const registeredChecks = checkSource === 'registered' ? policy.requiredChecks : null;
  if (checkSource === 'none' && strictGate) reject('필수 검사 없음(브랜치 보호가 없는 저장소는 머지하지 않고 결정 요청으로 올림)');
  else if (checkSource === 'none') {
    const visible = visibleCheckProblems(checkRuns, head);
    checkSource = visible.source;
    visible.problems.forEach(reject);
  }
  else if (checkSource === 'registered') registeredCheckProblems(registeredChecks, checkRuns, head).forEach(reject);
  else {
    const bad = requiredChecks.filter(c => c.bucket !== 'pass');
    if (bad.length) reject(`통과하지 않은 필수 검사 ${bad.length}건: ${bad.slice(0, 5).map(c => `${c.name ?? '(이름 없음)'}=${c.bucket ?? c.state ?? '?'}`).join(', ')}`);
  }
  // 3. 파일 목록 잘림
  if (files.length !== pr.changedFiles) reject(`파일 목록 개수가 맞지 않음(받은 ${files.length}개, PR ${pr.changedFiles}개; REST는 3,000개까지만 줌)`);
  const noOld = files.filter(f => NEEDS_OLD_PATH.includes(f.status) && !f.previous_filename);
  if (noOld.length) reject(`이름을 바꾸거나 복사한 파일 ${noOld.length}개에 옛 경로(previous_filename)가 없음: ${noOld.slice(0, 3).map(f => f.filename).join(', ')}`);
  // 4. 금지 경로: 새 경로와 이름을 바꾸기 전 옛 경로 둘 다 본다.
  const paths = files.flatMap(f => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])]);
  const forbidden = paths.map(f => [f, forbiddenGroup(f)]).filter(([, g]) => g);
  if (forbidden.length) reject(`금지 경로 ${forbidden.length}개: ${forbidden.slice(0, 5).map(([f, g]) => `${f}(${g})`).join(', ')}`);
  // 5. 검수 대조: merge-check를 그대로 쓰고, 40자리 정확 일치를 더 요구한다(sameCommit의 앞자리 일치는 물려받지 않는다).
  // 업무는 검수 자료와 같은 스냅샷에서 한 번만 읽는다. 업무를 읽지 못한 실패만 입력 오류(종료 2)다.
  let work, review = null;
  const readWork = () => (work = new WorkStore(home).get(workKey));
  try {
    if (FULL_SHA.test(head)) review = mergeCheck(workKey, {head}, {home, readWork});
    else readWork();
  } catch (error) {
    if (work) throw error;
    throw usageError(`업무를 찾지 못했습니다: ${workKey} (${error.message})`);
  }
  if (!FULL_SHA.test(head)) reject(`PR head가 소문자 40자리 커밋이 아님(${JSON.stringify(pr.headRefOid)})`);
  else {
    // `같음(기각 있음)`은 검수자 한 명의 changes를 근거와 함께 기각한 기록이 조건을 모두 채운 경우뿐이다(review-dismissal.mjs).
    if (review.result !== '같음' && review.result !== DISMISSED_RESULT) reject(`검수 대조: ${review.result}`);
    else if (!FULL_SHA.test(review.reviewSha ?? '') || review.reviewSha !== head) reject(`검수 SHA가 PR head와 40자리로 정확히 같지 않음(${review.reviewSha})`);
    else if (review.dismissed?.some(d => d.sha !== head)) {
      reject('기각 기록의 SHA가 PR head와 40자리로 정확히 같지 않음');
    }
  }
  // 6. 업무·저장소 연결
  if (work.status !== 'open') reject(`업무가 열려 있지 않음(${work.status})`);
  if (match && Number(match[2]) !== pr.number) reject(`PR 주소의 번호(${match[2]})와 pr.number(${pr.number})가 다름`);
  const origin = work.repoPath ? (deps.origin ?? gitOriginGithub)(work.repoPath) : null;
  if (!github) reject(`PR 주소에서 저장소를 읽지 못함(${pr.url})`);
  else if (!origin || normalizeGithub(origin) !== github) reject(`PR 저장소(${github})가 업무 저장소(${origin ?? '읽지 못함'})와 다름`);
  // 6b. 머지 방식: 저장소가 허용하는 방식 중 하나가 있어야 한다.
  const mergeMethod = pickMergeMethod(repo);
  if (!mergeMethod) reject('허용된 머지 방식 없음(mergeCommitAllowed·squashMergeAllowed·rebaseMergeAllowed 모두 false)');
  // 7. 저장소 정책 (+ --allow)
  // 5번 뒤에 끈 Autopilot의 --allow를 쓰지 않게, 정책을 적용하는 지금 마지막 autopilot 한 건을 읽는다.
  const entries = deps.readEntries ? deps.readEntries() : [readLastAutopilotEvent(home)];
  const state = autopilotState(entries, now);
  const allow = state.on ? (state.start.allow ?? []) : [];
  let allowApplied = null;
  if (policy && policy.action !== 'merge') {
    if (ALLOW_RELEASES.includes(policy.reason) && allow.includes(github)) allowApplied = policy.reason;
    else reject(`저장소 정책이 Autopilot 중 자동 머지를 안 함(${policy.reason})${policy.detail ? `: ${policy.detail}` : ''}${ALLOW_RELEASES.includes(policy.reason) ? ` — autopilot on --allow ${github}로 풀 수 있음` : ''}`);
  }

  const verdict = reasons.length ? 'reject' : 'pass';
  const prRef = github ? `${github}#${pr.number}` : null;
  // 통과일 때만 그대로 칠 명령을 낸다(거절이면 내지 않는다). mergeMethod가 있고 github이 읽혔을 때만 통과가 가능하다.
  const mergeCommand = verdict === 'pass' ? `gh pr merge ${pr.number} --${mergeMethod} --match-head-commit ${head} -R ${github}` : null;
  const result = {verdict, reasons, work: workKey, pr: prRef, head: pr.headRefOid, reviewSha: review?.reviewSha ?? null,
    review: review?.review?.key ?? null, reviewResult: review?.result ?? null,
    dismissed: review?.dismissed ?? [], mergeMethod: verdict === 'pass' ? mergeMethod : null, mergeCommand,
    checkSource, registeredChecks, mergeGate: strictGate ? 'strict' : 'relaxed', policy, allowApplied, allow, autopilotOn: state.on, recorded: false};
  if (state.on) {
    const dismissed = verdict === 'pass' ? result.dismissed : [];
    const who = dismissed.map(d => d.by).join(',');
    const dismissText = dismissed.length
      ? ` — 검수 기각 ${dismissed.length}건(기록ID ${dismissed.map(d => d.id).join(',')}, 기록 ${who})` : '';
    // autopilot-note 이유는 200자에서 잘린다: 짧은 기록 ID와 건수만 싣고, 근거 원문은 기각 기록 스트림에서 찾게 한다.
    const dismissReason = dismissed.length
      ? `검수 기각 ${dismissed.length}건 기록ID ${dismissed.map(d => d.id).join(',')} (원문: works/${workKey}/dismissals.jsonl)`
      : '';
    const allowText = allowApplied ? ` (kyle 허용 --allow로 ${allowApplied} 보류를 풂)` : '';
    const noChecksText = checkSource === 'none' ? '(검사 없이 통과)' : '';
    const text = verdict === 'pass' ? `관문 통과${noChecksText}${dismissText}${allowText}` : `관문 거절: ${reasons[0]}`;
    const checkPart = {registered: 'registered-checks', none: 'no-checks', 'check-runs': 'check-runs'}[checkSource];
    const passParts = [allowApplied && `allow:${allowApplied}`, checkPart, dismissReason].filter(Boolean);
    const passReason = passParts.join(' / ') || '모든 조건 충족';
    const flags = {verdict, work: workKey, reason: verdict === 'pass' ? passReason : reasons.join(' / '),
      ...(prRef ? {pr: prRef} : {}), ...(normalizeSha(head) ? {sha: head} : {})};
    (deps.record ?? (entry => appendLedger(entry, home)))(buildAutopilotNote({words: ['gate', text], flags, by, now}));
    result.recorded = true;
  }
  return result;
}

export function formatMergeGate(r) {
  const lines = [r.verdict === 'pass' ? '관문: 통과' : '관문: 거절', `PR: ${r.pr ?? '(저장소 모름)'}`, `PR head: ${r.head}`, `검수 SHA: ${r.reviewSha ?? '-'}${r.review ? ` (${r.review})` : ''}`];
  lines.push(`관문 기준: ${r.mergeGate === 'strict' ? '엄격(strict)' : '완화(relaxed)'}`);
  if (r.checkSource === 'registered') lines.push(`등록 검사: ${r.registeredChecks.join(' · ')}`);
  if (r.verdict === 'pass' && r.checkSource === 'none') lines.push('검사: 없음(비엄격 저장소 — 검사 없이 통과)');
  if (r.verdict === 'pass' && r.checkSource === 'check-runs') lines.push('PR 검사: 통과(보이는 검사 확인)');
  if (r.policy) lines.push(`저장소 정책: ${r.policy.action === 'merge' ? 'Autopilot 중 자동 머지' : `보류(${r.policy.reason})`}`);
  if (r.allowApplied) lines.push(`kyle 허용(--allow)으로 ${r.allowApplied} 보류를 풂`);
  for (const d of r.dismissed ?? []) {
    lines.push(`검수 기각 근거: ${d.execution} (역할 ${d.role}, 기록 ${d.by} ${d.at}, 기록ID ${d.id})`);
    lines.push(...d.findings.map(f => `  지적 ${f.id}(${f.severity}) ${f.at}`));
  }
  for (const reason of r.reasons) lines.push(`!! ${reason}`);
  lines.push(r.recorded ? '관문 기록을 남겼습니다(autopilot note gate).' : '기록 없음(Autopilot 꺼짐)');
  if (r.verdict === 'pass') lines.push(`머지는 하지 않았습니다. 아래 명령을 그대로 치세요(방식을 바꾸지 않습니다): ${r.mergeCommand}`, `그 뒤: kadan autopilot note merge … --pr ${r.pr} --sha <mergeCommit>`);
  return lines.join('\n');
}

// 명령 몸체. stdin은 함수로 받는다(시험은 문자열을 준다). 반환: {result, text}. 거절이면 부르는 쪽이 종료 코드 1을 낸다.
export function mergeGateCommand(argv, flags, {home, by, stdin, deps}) {
  const result = mergeGate(argv[0], stdin(), {home, by, deps});
  return {result, text: flags.json === true ? JSON.stringify(result, null, 2) : formatMergeGate(result)};
}
