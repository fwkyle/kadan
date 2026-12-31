// 실제 `kadan swap` 명령(격리 홈·격리 tmux·가짜 실행기)으로 책임을 넘긴 뒤 갇힌 인계(TODO-924)와
// 자동 전달 도중 인계(TODO-949), 책임을 넘기기 전에 선임이 사라진 인계(TODO-962), 편지가 갔는지 모르는 인계(TODO-963)를 재현한다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {WorkStore} from '../src/work-store.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {hasTmux, swapRig, until, IDLE} from './helpers/swap-rig.mjs';

delete process.env.TMUX;delete process.env.TMUX_PANE;
const options = {skip: !hasTmux, timeout: 90_000};
const OLD = 'qa-감독', NEXT = 'qa-감독-2', THIRD = 'qa-감독-3', WORKER = 'qa-작업자', TOP = 'qa-상위', WORK = 'qa/work';
const DONE = /인계 전환 완료/;
const setup = async (before = () => {}) => {
  const rig = swapRig({parents: {[WORKER]: OLD, [OLD]: TOP, [TOP]: '@user'}, by: TOP});
  await rig.start(OLD, IDLE, 'conductor');
  await before(rig);
  const s = await rig.prepareSwap(OLD, NEXT);
  rig.status = () => rig.json(['swap', 'status', s.id]);
  rig.refused = (command, why, ...more) => {
    const r = rig.raw(['swap', command, s.id, ...(command === 'finish' ? ['--timeout', '0'] : []), ...more]);
    assert.notEqual(r.status, 0, r.stdout); assert.match(r.stderr, why);
  };
  // 후임 창에 사람이 입력하는 중이라 편지가 붙기 전에 멈춘 상태.
  rig.held = () => { rig.typing(NEXT); rig.refused('finish', /사람이 이 창에서 최근 입력/); assert.equal(rig.status().phase, 'stopped'); };
  rig.kill = role => assert.equal(rig.tmux('kill-session', '-t', `=kadan-${role}`).status, 0);
  return {rig, s};
};

test('TODO-924 실제 swap: 편지 전에 후임이 재시작되면 finish가 새 세대에 한 번 보내고 닫는다', options, async () => {
  const {rig, s} = await setup();
  try {
    rig.held();
    rig.run(['stop', NEXT]);
    await rig.start(NEXT, IDLE, 'conductor');
    assert.equal(rig.finish(s).phase, 'complete');
    assert.equal(rig.mails(NEXT, DONE).length, 1);
    assert.equal(rig.received(NEXT).split('인계 전환 완료').length - 1, 1, '화면에도 한 번');
    assert.equal(rig.finish(s).phase, 'complete');
    assert.equal(rig.mails(NEXT, DONE).length, 1);
  } finally { rig.cleanup(); }
});

test('TODO-924 실제 swap: 보류가 아닌 전송 전 거절(시작 기록과 PID가 다름)도 기록이 맞으면 같은 finish로 닫힌다', options, async () => {
  const {rig, s} = await setup();
  try {
    const start = rig.ledger().findLast(e => e.kind === 'start' && e.role === NEXT), {t, ...row} = start;
    appendLedger({...row, panePid: '999999'}, rig.home); // 살아 있는 후임과 어긋난 시작 기록
    rig.refused('finish', /다른 프로세스/);
    assert.equal(rig.alive(OLD), false);
    assert.equal(rig.mails(NEXT, DONE).length, 0);
    appendLedger(row, rig.home);
    assert.equal(rig.finish(s).phase, 'complete');
    assert.equal(rig.mails(NEXT, DONE).length, 1);
  } finally { rig.cleanup(); }
});

test('TODO-924 실제 swap: 편지 전에 후임이 사라지면 abort가 후임 없이 닫고, 안내대로 새 후임에게 다시 넘길 수 있다', options, async () => {
  // 선임이 맡았던 업무와 살아 있는 다른 감독의 업무.
  const {rig, s} = await setup(async ({home}) => {
    for (const key of [WORK, 'qa/other']) new WorkStore(home).create({key, title: '업무', goal: '목표', scope: '범위',
      acceptance: '조건', owner: key === WORK ? OLD : TOP, repoPath: home});
  });
  try {
    rig.held();
    rig.refused('abort', /후임이 살아 있어/);
    rig.kill(NEXT);
    rig.refused('finish', /PID 불일치/);
    const table = fs.readFileSync(rig.graph, 'utf8');
    const closed = rig.json(['swap', 'abort', s.id]);
    assert.equal(closed.phase, 'aborted');
    assert.deepEqual(closed.closedWithoutSuccessor, {sourceAlive: false,
      hierarchy: {successorParent: TOP, children: [WORKER], sourceListed: false}, ownerlessWorks: [WORK]});
    assert.match(closed.warning, /후임 없이 닫음/);
    assert.deepEqual(rig.status().closedWithoutSuccessor, closed.closedWithoutSuccessor, '나중에 status로도 보인다');
    assert.equal(fs.readFileSync(rig.graph, 'utf8'), table);
    assert.deepEqual([rig.alive(OLD), rig.alive(NEXT), rig.mails(NEXT, DONE).length], [false, false, 0]);
    // 안내한 다음 명령: 사라진 후임을 선임으로 삼아 새 후임에게 넘긴다.
    const again = rig.json(['swap', NEXT, '--source-ended', '--manual', '--to', THIRD, '--at-boundary', '--hierarchy', rig.graph,
      '--context', rig.context]);
    assert.deepEqual([again.phase, again.from, again.to], ['prepared', NEXT, THIRD]);
  } finally { rig.cleanup(); }
});

test('TODO-949 실제 swap: 자동 전달 도중 감독을 인계하면 왕복이 이어지고 최종 통지는 후임에게 한 번 간다', options, async () => {
  const REVIEWER = 'qa-검수자';
  const rig = swapRig({parents: {[WORKER]: OLD, [REVIEWER]: OLD, [OLD]: TOP, [TOP]: '@user'}, by: TOP});
  const NOTICE = /자동 전달 결과: qa\/work \/ pass/;
  // 역할이 결과 파일·보고·완료 마커를 남기고, 감독이 다음 한 걸음을 돌린다.
  const answer = async (role, outcome, by) => {
    const {current} = rig.json(['work', 'auto-show', WORK], by);
    assert.equal(current.role, role);
    fs.writeFileSync(rig.card(current.key).resultPath, `${outcome}\n`);
    rig.run(['work', 'auto-report', WORK, '--execution', current.key, '--outcome', outcome], role);
    await rig.screen(role, `${['KADAN:DONE', current.key.split('/')[1], 'ok'].join(' ')}\n❯ \n`);
    return rig.json(['work', 'auto-step', WORK], by);
  };
  try {
    await rig.start(OLD, IDLE, 'conductor');
    await rig.start(WORKER);
    await rig.start(REVIEWER, IDLE, 'reviewer');
    rig.run(['work', 'create', WORK, '--title', '왕복', '--goal', '목표', '--scope', '범위', '--acceptance', '조건', '--owner', OLD,
      '--board', 'qa', '--repo-path', rig.home], OLD);
    for (const id of ['implementation', 'review']) {
      fs.writeFileSync(`${rig.home}/${id}.md`, `# ${id}\n\n## 읽고 시작할 것\n- ${rig.context} — 기준\n`);
      rig.run(['card', 'create', `qa/${id}`, '--source', `${rig.home}/${id}.md`, '--repo-path', rig.home], OLD);
      rig.run(['card', 'update', `qa/${id}`, '--revision', '1', '--status', 'ready', '--scope', '격리 시험', '--note', '승인'], OLD);
    }
    rig.run(['work', 'auto-configure', WORK, '--revision', '1', '--implementation', 'qa/implementation', '--review', 'qa/review',
      '--worker', WORKER, '--reviewer', REVIEWER, '--notify', OLD], OLD);
    assert.equal(rig.json(['work', 'auto-step', WORK], OLD).status, 'waiting');
    const s = await rig.prepareSwap(OLD, NEXT);
    assert.equal(rig.finish(s).phase, 'complete');
    assert.equal(rig.alive(OLD), false);
    // 후임이 업무 차례를 자기 이름으로 옮겨도 왕복은 멈추지 않는다.
    const work = rig.json(['work', 'show', WORK]);
    assert.deepEqual([work.owner, work.effectiveOwner], [OLD, NEXT]);
    rig.run(['work', 'update', WORK, '--revision', String(work.revision), '--turn-owner', NEXT, '--note', '이어받음'], NEXT);
    const review = await answer(WORKER, 'implemented', NEXT);
    assert.deepEqual([review.status, review.phase], ['waiting', 'review'], review.reason);
    const end = await answer(REVIEWER, 'pass', NEXT);
    assert.deepEqual([end.status, end.notification.status], ['pass', 'sent'], JSON.stringify(end.notification));
    rig.json(['work', 'auto-step', WORK], NEXT);
    assert.deepEqual([rig.mails(OLD, NOTICE).length, rig.mails(NEXT, NOTICE).length], [0, 1]);
    assert.equal(rig.received(NEXT).split('자동 전달 결과: qa/work').length - 1, 1);
  } finally { rig.cleanup(); }
});

// ---- 책임을 넘기기 전에 선임이 사라진 인계(TODO-962) ----
const GONE = '--source-gone', CONFIRMED = '--activation-confirmed';
const swapArgs = (rig, from, to, ...more) => ['swap', from, '--manual', '--to', to, '--at-boundary', '--hierarchy', rig.graph,
  '--context', rig.context, ...more];
test('TODO-962 실제 swap: routes-pending에서 선임이 죽으면 abort --source-gone만 관계표를 되돌려 닫고 새 인계를 시작할 수 있다', options, async () => {
  const {rig, s} = await setup();
  try {
    assert.equal(rig.status().phase, 'routes-pending');
    rig.refused('abort', /선임이 살아 있음/, GONE);
    rig.kill(OLD);
    rig.refused('finish', /PID 불일치/); rig.refused('abort', /PID 불일치.*--source-gone/);
    // 값을 붙이거나 두 번 적으면 아무것도 하기 전에 거절한다.
    rig.refused('abort', /--source-gone은 값 없는 옵션/, GONE, '예'); rig.refused('abort', /--source-gone은 값 없는 옵션/, GONE, GONE);
    rig.refused('finish', /사용할 수 없는 옵션: source-gone/, GONE);
    assert.equal(rig.status().phase, 'routes-pending');
    const closed = rig.json(['swap', 'abort', s.id, GONE]);
    assert.equal(closed.phase, 'aborted');
    assert.deepEqual([rig.status().sourceGone.by, rig.status().sourceGone.restarted], [TOP, false]);
    const row = rig.ledger().findLast(e => e.kind === 'handover' && e.phase === 'aborted');
    assert.deepEqual([row.by, row.sourceGone], [TOP, closed.sourceGone], '원장에도 누가 언제 확인했는지 남는다');
    const table = JSON.parse(fs.readFileSync(rig.graph, 'utf8'));
    assert.deepEqual([table[OLD], table[WORKER]], [TOP, OLD]);
    const again = rig.json(swapArgs(rig, OLD, THIRD, '--source-ended'));
    assert.deepEqual([again.phase, again.from, again.to], ['prepared', OLD, THIRD]);
  } finally { rig.cleanup(); }
});

test('TODO-962 실제 swap: routes-pending에서 선임이 새 PID로 다시 떠도 abort --source-gone이 관계표를 되돌려 닫고, 다시 뜬 선임은 그대로 둔다', options, async () => {
  const {rig, s} = await setup();
  try {
    rig.kill(OLD);
    await rig.start(OLD, IDLE, 'conductor');
    rig.refused('finish', /PID 불일치/); rig.refused('abort', /PID 불일치.*--source-gone/);
    assert.equal(rig.status().phase, 'routes-pending');
    const closed = rig.json(['swap', 'abort', s.id, GONE]);
    assert.deepEqual([closed.phase, closed.sourceGone.restarted, rig.alive(OLD)], ['aborted', true, true]);
    const table = JSON.parse(fs.readFileSync(rig.graph, 'utf8'));
    assert.deepEqual([table[OLD], table[WORKER]], [TOP, OLD]);
    const again = rig.json(swapArgs(rig, OLD, THIRD));
    assert.deepEqual([again.phase, again.from, again.to], ['prepared', OLD, THIRD]);
  } finally { rig.cleanup(); }
});

test('TODO-962 실제 swap: 다른 감독이 선임을 다시 띄워 상위가 달라졌으면 거절하고, 원래 상위가 다시 띄우면 닫힌다', options, async () => {
  const {rig, s} = await setup();
  try {
    const start = by => rig.run(['start', OLD, '--cmd', `${path.join(rig.home, 'bin', 'claude')} --model fake-model`, '--cwd', rig.home, '--profile', 'conductor'], by);
    rig.kill(OLD); start(NEXT);
    const table = fs.readFileSync(rig.graph, 'utf8');
    assert.equal(JSON.parse(table)[OLD], NEXT);
    rig.refused('abort', /관계표 충돌\(선임 줄이 다시 생김\): 자동 원복 금지/, GONE);
    assert.deepEqual([rig.status().phase, fs.readFileSync(rig.graph, 'utf8')], ['routes-pending', table]);
    rig.run(['stop', OLD]); start(TOP);
    assert.equal(rig.json(['swap', 'abort', s.id, GONE]).phase, 'aborted');
    const reverted = JSON.parse(fs.readFileSync(rig.graph, 'utf8'));
    assert.deepEqual([reverted[OLD], reverted[WORKER]], [TOP, OLD]);
  } finally { rig.cleanup(); }
});

test('TODO-962 실제 swap: preparing·prepared·accepted에서 선임이 죽거나 다시 떠도 abort --source-gone으로 닫는다', options, async () => {
  const rig = swapRig({parents: {[WORKER]: OLD, [OLD]: TOP, [TOP]: '@user'}, by: TOP});
  const refused = (id, why, ...more) => {
    const r = rig.raw(['swap', 'abort', id, ...more]);
    assert.notEqual(r.status, 0, r.stdout); assert.match(r.stderr, why);
  };
  const kill = role => assert.equal(rig.tmux('kill-session', '-t', `=kadan-${role}`).status, 0);
  const close = (id, restarted) => {
    refused(id, /PID 불일치.*--source-gone/);
    const closed = rig.json(['swap', 'abort', id, GONE]);
    assert.deepEqual([closed.phase, closed.sourceGone.restarted], ['aborted', restarted]);
  };
  try {
    await rig.start(OLD, IDLE, 'conductor');
    // preparing: 후임이 뜨지 못해 준비 도중 멈췄다.
    const failed = rig.raw(swapArgs(rig, OLD, NEXT, '--cmd', path.join(rig.home, 'bin', '없는-실행기')));
    assert.notEqual(failed.status, 0, failed.stdout);
    const id = /인계 ([a-f0-9-]{36}) 중단/.exec(failed.stderr)?.[1];
    assert.equal(rig.json(['swap', 'status', id]).phase, 'preparing', failed.stderr);
    kill(OLD); close(id, false);
    // prepared: 선임이 죽었다가 카단으로 다시 떴다(새 PID).
    await rig.start(OLD, IDLE, 'conductor');
    const prepared = rig.json(swapArgs(rig, OLD, THIRD));
    assert.equal(prepared.phase, 'prepared');
    kill(OLD); await rig.start(OLD, IDLE, 'conductor');
    close(prepared.id, true);
    assert.equal(rig.alive(OLD), true, '다시 뜬 선임은 그대로 둔다');
    // accepted: 다시 뜬 선임으로 새 인계를 시작했고, 인수 확인 뒤 또 죽었다.
    const accepted = rig.json(swapArgs(rig, OLD, 'qa-감독-4'));
    const receipt = path.join(rig.home, 'receipt.json');
    fs.writeFileSync(receipt, JSON.stringify({taskIds: accepted.taskIds, evidencePaths: [rig.context], nextAction: '이어서'}));
    assert.equal(rig.json(['swap', 'accept', accepted.id, '--receipt', receipt], 'qa-감독-4').phase, 'accepted');
    kill(OLD); close(accepted.id, false);
  } finally { rig.cleanup(); }
});

// ---- 전환 완료 편지가 갔는지 모르는 인계(TODO-963) ----
const CHILD_NOTICE = /직속 감독 인계/;
// 선임 이름의 세션이 다시 떠 있고 그 안에서 친 finish. KADAN_ROLE은 밖의 지휘자(TOP)로 두어 실제 세션으로 판단하는지 본다.
const finishInsideSource = async (rig, s) => {
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const out = path.join(rig.home, 'inside.log'), code = path.join(rig.home, 'inside.code');
  const env = ['KADAN_HOME', 'KADAN_SOCKET', 'KADAN_WINDOW', 'KADAN_FLOOR', 'KADAN_ROLE'].flatMap(key => ['-e', `${key}=${rig.env[key]}`]);
  const made = rig.tmux('new-session', '-d', '-s', `kadan-${OLD}`, ...env,
    `'${process.execPath}' '${cli}' swap finish ${s.id} ${CONFIRMED} >'${out}' 2>&1; echo $? >'${code}'`);
  assert.equal(made.status, 0, made.stderr);
  await until(() => fs.existsSync(code) && fs.readFileSync(code, 'utf8').trim(), '선임 세션 안 finish', 20_000);
  rig.tmux('kill-session', '-t', `=kadan-${OLD}`); // 명령이 끝나 이미 닫혔을 수 있다
  return {status: Number(fs.readFileSync(code, 'utf8')), output: fs.readFileSync(out, 'utf8')};
};
const confirmClose = async (rig, s, mails) => {
  assert.equal(rig.status().phase, 'activation-pending');
  assert.deepEqual([rig.alive(OLD), rig.alive(NEXT)], [false, true]);
  rig.refused('finish', /activation-pending.*다시 보내지 않는다.*--activation-confirmed/);
  rig.refused('abort', /후임이 살아 있어/);
  rig.refused('finish', /--activation-confirmed는 값 없는 옵션/, CONFIRMED, '예');
  rig.refused('finish', /--activation-confirmed는 값 없는 옵션/, CONFIRMED, CONFIRMED);
  rig.refused('abort', /사용할 수 없는 옵션: activation-confirmed/, CONFIRMED);
  const self = await finishInsideSource(rig, s);
  assert.notEqual(self.status, 0, self.output); assert.match(self.output, /선임 자기 종료 금지/);
  assert.deepEqual([rig.status().phase, rig.alive(OLD)], ['activation-pending', false]);
  const before = rig.received(NEXT);
  const closed = rig.json(['swap', 'finish', s.id, CONFIRMED]);
  assert.equal(closed.phase, 'complete');
  assert.equal(rig.received(NEXT), before, '후임 화면에 아무것도 다시 넣지 않는다');
  assert.equal(rig.mails(NEXT, DONE).length, mails);
  assert.deepEqual(closed.childNotices, [{role: WORKER, sent: true}]);
  assert.equal(rig.mails(WORKER, CHILD_NOTICE).length, 1);
  const row = rig.ledger().findLast(e => e.kind === 'handover' && e.phase === 'complete');
  assert.equal(closed.activationConfirmed.by, TOP); assert.ok(Number.isFinite(Date.parse(closed.activationConfirmed.at)));
  assert.deepEqual([row.by, row.activationConfirmed], [TOP, closed.activationConfirmed]);
  assert.deepEqual(rig.status().activationConfirmed, closed.activationConfirmed);
};
test('TODO-963 실제 swap: 편지는 갔는데 원장 기록만 실패하면 finish --activation-confirmed가 다시 보내지 않고 닫는다', options, async () => {
  const {rig, s} = await setup(rig => rig.start(WORKER));
  try {
    rig.refused('finish', /activation-pending에서만/, CONFIRMED);
    // 격리 원장에만 거는 고장: 후임에게 보낸 기록이 저장되지 않는다.
    const db = new DatabaseSync(path.join(rig.home, 'kadan.sqlite'));
    const sql = text => { try { db.exec(text); } finally { /* 연결은 아래에서 닫는다 */ } };
    sql(`CREATE TRIGGER qa_send_fails BEFORE INSERT ON events WHEN json_extract(NEW.payload,'$.kind')='send'
      AND json_extract(NEW.payload,'$.role')='${NEXT}' BEGIN SELECT RAISE(ABORT,'시험: 기록 실패'); END;`);
    rig.refused('finish', /시험: 기록 실패/);
    sql('DROP TRIGGER qa_send_fails'); db.close();
    assert.equal(rig.received(NEXT).split('인계 전환 완료').length - 1, 1, '편지는 화면에 한 번 갔다');
    await confirmClose(rig, s, 0);
  } finally { rig.cleanup(); }
});
test('TODO-963 실제 swap: 편지 전송 결과를 모르면(본문은 붙고 Enter 실패) 사람이 확인한 뒤 finish --activation-confirmed로 닫는다', options, async () => {
  const {rig, s} = await setup(rig => rig.start(WORKER));
  const PATH = rig.env.PATH, real = spawnSync('/usr/bin/which', ['tmux'], {encoding: 'utf8'}).stdout.trim();
  try {
    // 후임 창의 Enter만 실패하는 tmux. 격리 소켓의 이 finish 한 번에만 쓴다.
    const bin = path.join(rig.home, 'broken'); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh
case "$*" in *send-keys*${NEXT}*Enter*) echo '시험: Enter 실패' >&2; exit 1;; esac
exec '${real}' "$@"
`, {mode: 0o755});
    rig.env.PATH = `${bin}:${PATH}`;
    rig.refused('finish', /./);
    rig.env.PATH = PATH;
    await confirmClose(rig, s, 0);
  } finally { rig.env.PATH = PATH; rig.cleanup(); }
});
