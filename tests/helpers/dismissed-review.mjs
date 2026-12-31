// 기각(review-dismiss)이 성립하는 격리 홈을 만든다: 다른 검수자 pass, 한 검수자의 changes 두 번(반박 재판정), 판정표, 실제 커밋.
// 기각 기록은 진짜 명령(recordDismissal)으로 남긴다. 대시보드·오늘 패널 시험이 merge-check와 같은 자료를 읽게 하려는 도우미다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createDatabase, writeStorageMarker} from '../../src/storage.mjs';
import {WorkStore} from '../../src/work-store.mjs';
import {CardStore} from '../../src/card-store.mjs';
import {DecisionStore} from '../../src/decisions.mjs';
import {cardCommand} from '../../src/card-command.mjs';
import {appendLedger} from '../../src/ledger.mjs';
import {execPrefix} from '../../src/review-dismissal.mjs';
import {recordDismissal} from '../../src/review-dismiss-command.mjs';

const FINDING = '- 1 | 중요 | src/x.mjs:3 | 호출 경로 없음 | 재현: 없음';
const tmp = name => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `kadan-dismissed-${name}-`)));
const tick = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4);

function commitRepo() {
  const dir = tmp('repo');
  const git = (...args) => {
    const done = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com',
      '-c', 'commit.gpgsign=false', ...args], {encoding: 'utf8'});
    if (done.status !== 0) throw new Error(done.stderr);
    return done.stdout.trim();
  };
  git('init', '--quiet');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src/x.mjs'), 'one\ntwo\nthree\nfour\n');
  git('add', '.');
  git('commit', '--quiet', '-m', 'c1');
  return {dir, head: git('rev-parse', 'HEAD')};
}

export function dismissedReviewHome() {
  const home = tmp('home'), {dir: repo, head} = commitRepo();
  createDatabase(home);
  writeStorageMarker(home, 'sqlite');
  const works = new WorkStore(home), cards = new CardStore(home);
  const decisions = new DecisionStore(home, {notify: () => ({delivered: true})});
  const now = () => new Date().toISOString();
  const startRole = role => appendLedger({kind: 'start', role, session: `kadan-${role}`, panePid: 100, by: '사람',
    t: new Date(Date.now() - 60_000).toISOString()}, home);
  for (const role of ['maker', 'rv-a', 'rv-b']) startRole(role);
  const addWork = (id, title = `업무 ${id}`) => works.create({key: `repo/${id}`, title, goal: '결과', scope: '범위',
    acceptance: '조건', owner: '감독', repoPath: repo}).key;
  // 실행 하나를 연결·배정하고, deliver면 실제 전달(원장 send)을 남긴다. 묶음은 업무마다 하나다.
  const open = (work, phase, role, {round = 1, deliver = true} = {}) => {
    tick();
    const body = `# 실행\n\n## 읽고 시작할 것\n- ${home}/AGENTS.md — 규칙\n`;
    works.change(work, 'execute', {title: `${phase} ${role}`, body, phase, round: String(round)},
      {revision: works.get(work).revision, by: '감독', note: '등록'});
    const key = works.get(work).executions.at(-1).key;
    cards.update(key, {status: 'assigned', scope: '범위', board: 'b', role, rallyId: work.split('/')[1],
      rallyTitle: works.get(work).title, rallyRound: String(round), rallyStep: phase},
    {revision: cards.get(key).revision, by: '감독', note: '발령', manual: true});
    if (deliver) appendLedger({kind: 'send', role, taskId: key, executionKey: key, by: '감독', t: now()}, home);
    return key;
  };
  const report = (key, outcome, sha = null, text = `# 검수\n\n## 지적\n${FINDING}\n\n## 후속 후보\n- 없음\n`) => {
    tick();
    const card = cards.get(key);
    fs.writeFileSync(card.resultPath, text);
    cardCommand(['report', key], {revision: card.revision, outcome, ...(sha ? {sha} : {})}, {home, by: card.role});
    return key;
  };
  const run = (work, phase, role, outcome, sha) => report(open(work, phase, role), outcome, sha);
  const dismiss = (work, execution) => {
    const table = path.join(home, `table-${execPrefix(execution)}.md`);
    fs.writeFileSync(table, '# 누적 판정표\n\n## 판정표\n'
      + `- ${execPrefix(execution)}-1 | 중요 | src/x.mjs:3 | 기각 | src/x.mjs:3 | - | - | -\n`);
    return recordDismissal(work, {execution, sha: head, finding: '1=src/x.mjs:3', table}, {home, by: '감독'});
  };
  // 기각 조건을 채운 장면. 기각 기록은 남기지 않고 그 대상 실행 키를 돌려준다(dismiss로 남긴다).
  const disputed = work => {
    run(work, 'implementation', 'maker', 'implemented');
    run(work, 'review', 'rv-a', 'pass', head);
    run(work, 'review', 'rv-b', 'changes', head);
    return run(work, 'review', 'rv-b', 'changes', head);
  };
  const askMerge = (work, pr = 7, sha = head) => decisions.request(works.get(work).executions[0].key, {work,
    question: `PR #${pr} 머지할까요?\n- PR: https://github.com/acme/app/pull/${pr}\n- head: ${sha}\n- CI: 모두 통과`,
    options: ['합치기', '보류'], recommendation: '합치기', reason: '검수 결과\n- 확인 경로 없음: 시험'}, '슈퍼감독');
  return {home, repo, head, works, cards, decisions, addWork, open, report, run, dismiss, disputed, askMerge};
}
