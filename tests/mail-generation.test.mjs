import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {Mailbox,inboxCommand,mailboxLetters} from '../src/mailbox.mjs';
import {isUnreadLetter} from '../src/mailbox-state.mjs';
import {isPreviousGenerationUnread,resumesSameConversation} from '../src/mail-generation.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {MailWatch} from '../src/watch-mail.mjs';
import {filterMail,mailStatus} from '../src/dashboard-inbox.mjs';
import {repoNameFor,roleNameWarning} from '../src/role-name.mjs';
import {conversationOf} from '../src/conversation-ref.mjs';
import {adoptCommand} from '../src/adopt.mjs';
import {buildStartLedgerEntry} from '../src/cli-start-support.mjs';

const at = n => new Date(n).toISOString();
const start = (pid, more = {}) => ({kind:'start',role:'R',session:'kadan-R',panePid:pid,t:at(0),...more});
const stop = {kind:'stop',role:'R',session:'kadan-R'};
const letter = (mailId, more = {}) => ({kind:'send',mailId,role:'R',by:'boss',t:at(0),...more});
const unreadFor = (entries, role = 'R') => mailboxLetters(entries, role).filter(isUnreadLetter).map(e => e.mailId);
const previousFor = (entries, role = 'R') => mailboxLetters(entries, role).filter(isPreviousGenerationUnread).map(e => e.mailId);
const threeLetters = () => [start(1), letter('a'), letter('b'), letter('c'), stop];

test('같은 이름으로 새 세대가 시작되면 이전 세대 미확인은 현재 미확인·재알림에서 빠지고 따로 보인다', () => {
  const entries = [...threeLetters(), start(2)];
  assert.deepEqual(unreadFor(entries), []);
  assert.deepEqual(previousFor(entries), ['a', 'b', 'c']);
  assert.equal(entries.length, 6, '원장은 바꾸지 않는다');
  const sent = [], records = [];
  const watch = new MailWatch({record: e => records.push(e), send: (...args) => sent.push(args)});
  watch.tick({entries, cards: [], works: [], now: 600000, floor: {list: () => [{session: 'kadan-R', alive: true, pid: 2}]},
    readEntries: () => entries, readCards: () => [], readWorks: () => []});
  assert.equal(sent.length, 0);
  assert.equal(records.length, 0);
  // 새 세대가 시작되기 전이면 같은 편지가 재알림 대상이다.
  const before = threeLetters().slice(0, 4), sentBefore = [];
  new MailWatch({record: () => {}, send: (...args) => sentBefore.push(args)}).tick({entries: before, cards: [], works: [], now: 600000,
    floor: {list: () => [{session: 'kadan-R', alive: true, pid: 1}]}, readEntries: () => before, readCards: () => [], readWorks: () => []});
  assert.equal(sentBefore.length, 1);
});

test('--inherit-mail start는 바로 앞 세대 하나만 이어받고 그 앞 세대는 끊긴 채 남는다', () => {
  const entries = [start(1), letter('old'), stop, start(2), letter('prev'), stop, start(3, {inheritMail: true, inheritedUnread: 1})];
  assert.deepEqual(unreadFor(entries), ['prev']);
  assert.deepEqual(previousFor(entries), ['old']);
  // 이어받은 뒤 새 대화가 시작되면 다시 이전 세대가 된다.
  assert.deepEqual(unreadFor([...entries, stop, start(4)]), []);
  // 한 세대뿐이면 그 세대를 이어받는다.
  assert.deepEqual(unreadFor([...threeLetters(), start(2, {inheritMail: true})]), ['a', 'b', 'c']);
});

const claudeFork = 'claude --resume 6eb95e6b --fork-session --model opus';
const claudeResume = 'claude --resume 7af9ccdd --dangerously-skip-permissions --model opus';

test('fork(adopt) → stop → resume(같은 이름) 사이 편지는 미확인으로 남고, 그 앞 세대는 끊긴다', () => {
  const entries = [start(1, {cmd: 'claude --model opus'}), letter('sept'), stop, start(2, {cmd: claudeFork}), letter('human'), stop,
    start(3, {cmd: claudeResume})];
  assert.deepEqual(unreadFor(entries), ['human']);
  assert.deepEqual(previousFor(entries), ['sept']);
  // 새 대화(fork·new)를 여는 start는 경계다.
  assert.deepEqual(unreadFor([...entries, stop, start(4, {cmd: claudeFork})]), []);
  assert.deepEqual(unreadFor([...entries, stop, start(4, {cmd: 'claude --model opus'})]), []);
});

test('codex resume/fork 문법과 옛 start(cmd만 있음)도 같은 판정을 받는다', () => {
  const codex = cmd => [start(1, {cmd: 'codex --model x'}), letter('a'), stop, start(2, {cmd})];
  assert.deepEqual(unreadFor(codex('codex resume 019a-uuid --model gpt-6-astra')), ['a']);
  assert.deepEqual(unreadFor(codex('codex fork 019a-uuid --model gpt-6-astra -c model_reasoning_effort=high')), []);
  assert.deepEqual(unreadFor(codex('codex --model x')), []);
  assert.deepEqual(unreadFor(codex('mystery-cli --resume abc')), [], '판단할 수 없는 명령은 new');
  // 기록 필드가 있으면 그것을 따른다(원장에 conversationMode를 적어 둔 start).
  assert.deepEqual(unreadFor([start(1), letter('a'), stop, start(2, {cmd: 'x', conversationMode: 'resume'})]), ['a']);
});

test('conversationOf: 셸 인자 경계와 옵션 자리를 지켜 방식과 대화 ID를 읽는다(재검수 parser-checks 사례)', () => {
  const cases = [
    ['claude --resume=old-id --model claude-opus-5-5', 'resume', 'old-id'],
    ['claude -r old-id --model claude-opus-5-5', 'resume', 'old-id'],
    ["claude --resume 'old-id' --model claude-opus-5-5", 'resume', 'old-id'],
    ['claude --resume old-id --fork-session --model claude-opus-5-5', 'fork', 'old-id'],
    ['claude -r old-id --fork-session', 'fork', 'old-id'],
    ['codex resume old-id --model gpt-6.1-sol', 'resume', 'old-id'],
    ['codex -p lite resume old-id --model gpt-6.1-sol', 'resume', 'old-id'],
    ['codex --model gpt-6.1-sol resume old-id', 'resume', 'old-id'],
    ['codex --model=gpt-6.1-sol resume old-id', 'resume', 'old-id'],
    ['codex -c model_reasoning_effort=high resume old-id', 'resume', 'old-id'],
    ['codex -p lite fork old-id', 'fork', 'old-id'],
    ['codex fork old-id --model gpt-6.1-sol', 'fork', 'old-id'],
    ['codex resume old-id -p lite --model gpt-6.1-sol -c model_reasoning_effort=high', 'resume', 'old-id'],
    ["claude --model claude-opus-5-5 'Explain --resume old-id syntax'", 'new'],
    ["claude --model 'alias --resume old-id'", 'new'],
    ["claude --resume old-id --model claude-opus-5-5 'Explain --fork-session syntax'", 'resume', 'old-id'],
    ['claude --continue --model claude-opus-5-5', 'resume'],
    ['claude --continue --fork-session --model claude-opus-5-5', 'fork'],
    ["FOO=1 /usr/bin/claude -r abc --model 'x[1m]'", 'resume', 'abc'],
    ["claude --append-system-prompt '--continue'", 'new'],
    ["claude --resume old-id --model claude-opus-5-5 --append-system-prompt '--fork-session'", 'resume', 'old-id'],
    ["claude --system-prompt '--resume=old-id'", 'new'],
    ["claude --system-prompt=--resume=old-id --model opus", 'new'],
    ["claude --model opus --effort high --resume old-id", 'resume', 'old-id'],
    ['claude --model opus', 'new'],
    ['codex resume', 'new'],
    ['codex --unknown-flag resume old-id', 'new'], // 값을 받는지 모르는 옵션은 판단하지 않는다
    ['codex -i a.png resume old-id', 'new'],
    ['claude --resume old-id; echo x', 'new'], // 셸 연산은 판단하지 않는다
    [undefined, 'new'],
  ];
  for (const [cmd, mode, ref] of cases) {
    assert.deepEqual(conversationOf(cmd), {conversationMode: mode, ...(ref ? {conversationRef: ref} : {})}, String(cmd));
  }
});

test('adopt가 만드는 명령과 실행 모델 설정의 launch 명령 모양', () => {
  assert.equal(conversationOf(adoptCommand({harness: 'claude', id: 'abc', model: 'claude-opus-5-5[1m]', effort: 'high'})).conversationMode, 'fork');
  assert.equal(conversationOf(adoptCommand({harness: 'codex', id: 'abc', model: 'gpt-6-astra', effort: 'high'})).conversationMode, 'fork');
  for (const cmd of ['codex -p lite --model "kimi/k3[1m]" -c model_reasoning_effort="max"', 'claude --model opus --effort high',
    'KADAN_JUDGE_MODEL=zai/glm-5.3-flash KADAN_JUDGE_EFFORT=max watch-judge.sh (codex exec)'])
    assert.equal(conversationOf(cmd).conversationMode, 'new', cmd);
});

test('같은 정체로 이어가는 start(복원·살아 있는 세션 재사용·비서 복원)는 우편을 유지한다', () => {
  for (const next of [start(1), start(2, {restoredFrom: 'terminal-1'}), start(2, {secretaryResumeSource: 'digest'})]) {
    const entries = [start(1), letter('a'), next];
    assert.deepEqual(unreadFor(entries), ['a'], JSON.stringify(next));
  }
  // 재사용은 stop 사이에 없을 때만이다. 같은 PID라도 stop 뒤의 start는 새 세대다.
  assert.deepEqual(unreadFor([start(1), letter('a'), stop, start(1)]), []);
});

test('세션이 없는 동안 저장된 우편은 직전 세대 몫이고, 새 세대 start 뒤 우편은 현재 몫이다', () => {
  const entries = [letter('first'), start(1), letter('mine'), stop, letter('offline'), start(2), letter('fresh')];
  assert.deepEqual(unreadFor(entries), ['fresh']);
  assert.deepEqual(previousFor(entries), ['first', 'mine', 'offline']);
  assert.deepEqual(unreadFor([letter('first'), start(1)]), ['first'], '첫 start 전 우편은 첫 세대 몫이다');
  // 복원이면 offline 우편을 그대로 잇는다.
  assert.deepEqual(unreadFor([start(1), stop, letter('offline'), start(2, {restoredFrom: 't'})]), ['offline']);
});

test('확정 인계 이후 현재 담당 이름의 새 세대만 기준이다', () => {
  const handover = {kind: 'handover', phase: 'transferred', handoverId: 'h', from: 'A', to: 'B'};
  const a = (pid, more = {}) => ({kind: 'start', role: 'A', session: 'kadan-A', panePid: pid, ...more});
  const b = (pid) => ({kind: 'start', role: 'B', session: 'kadan-B', panePid: pid});
  const mail = {kind: 'send', mailId: 'x', role: 'A', by: 'boss', t: at(0)};
  assert.deepEqual(unreadFor([a(1), b(2), mail, {kind: 'stop', role: 'B', session: 'kadan-B'}, b(3), handover], 'B'), ['x'],
    '인계가 B의 새 세대 뒤에 확정되면 B가 받는다');
  assert.deepEqual(unreadFor([a(1), b(2), mail, handover, {kind: 'stop', role: 'B', session: 'kadan-B'}, b(3)], 'B'), [],
    '인계 뒤 B의 새 세대가 시작되면 이전 세대다');
});

test('inbox: 기본 목록에서 빠지고 --previous-generations에서 보이며 ack된다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-gen-'));
  appendLedger(start(1), home);
  // 표지 없는 옛 보관 우편 3통(새 코드의 Mailbox.send는 표지를 붙여 한 번도 못 넣은 동안은 이전 세대로 세지 않는다).
  const ids = ['a', 'b', 'c'].map(message => {
    const digest = createHash('sha256').update(message).digest('hex'), mailId = randomUUID();
    fs.mkdirSync(path.join(home, 'mail'), {recursive: true});
    fs.writeFileSync(path.join(home, 'mail', `${digest}.txt`), message);
    appendLedger({kind: 'send', transport: 'mailbox', role: 'R', by: 'boss', mailId, mailKind: 'report', digest, bytes: message.length}, home);
    return mailId;
  });
  appendLedger(stop, home);
  appendLedger(start(2), home);
  const list = flags => inboxCommand(['list'], flags, {home, by: 'R'}).map(e => e.mailId);
  assert.deepEqual(list({role: 'R'}), []);
  assert.deepEqual(list({role: 'R', unread: true}), []);
  assert.deepEqual(list({role: 'R', 'previous-generations': true}).sort(), [...ids].sort());
  assert.deepEqual(list({role: 'R', unread: true, 'previous-generations': true}).sort(), [...ids].sort(), '--unread를 같이 써도 같은 결과');
  assert.equal(list({role: 'R', all: true}).length, 3, '--all 기록 조회에는 남아 있다');
  inboxCommand(['ack', ids[0]], {role: 'R'}, {home, by: 'R'});
  assert.deepEqual(list({role: 'R', 'previous-generations': true}).sort(), ids.slice(1).sort());
  assert.equal(inboxCommand(['read', ids[1]], {role: 'R'}, {home, by: 'R'}).read, false, '이전 세대 편지도 본문을 읽을 수 있다');
});

test('대시보드 거르기와 상태 표기', () => {
  const entries = [...threeLetters(), start(2), letter('new', {t: at(1)})];
  const letters = mailboxLetters(entries);
  const ids = query => filterMail(letters, new URL('http://x/?' + query)).map(e => e.mailId);
  assert.deepEqual(ids('mailUnread=1'), ['new']);
  assert.deepEqual(ids('mailUnread=previous'), ['a', 'b', 'c']);
  assert.match(mailStatus(letters[0]), /이전 세대 미확인/);
  assert.doesNotMatch(mailStatus(letters[3]), /이전 세대/);
});

test('이름 규칙 경고: 레포 접두 없음만 한 번, 있으면·git 밖이면·비서면 없음', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-name-'));
  const repo = path.join(root, 'myrepo'), tree = path.join(root, 'myrepo-feature'), outside = path.join(root, 'plain');
  fs.mkdirSync(repo); fs.mkdirSync(outside);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {cwd: repo, stdio: 'ignore'});
  git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'init'); git('worktree', 'add', '-q', '-b', 'feature', tree);
  const real = p => fs.realpathSync(p);
  assert.equal(repoNameFor(real(repo)), 'myrepo');
  assert.equal(repoNameFor(real(tree)), 'myrepo', 'worktree는 주 저장소 이름');
  assert.equal(repoNameFor(real(outside)), null);
  assert.match(roleNameWarning({role: '슈퍼감독', cwd: real(tree)}), /'myrepo-'로 시작하지 않는다/);
  assert.equal(roleNameWarning({role: 'myrepo-슈퍼감독', cwd: real(tree)}), null);
  assert.equal(roleNameWarning({role: 'myrepo-주제-작업자', cwd: real(repo)}), null);
  assert.equal(roleNameWarning({role: '슈퍼감독', cwd: real(outside)}), null);
  assert.equal(roleNameWarning({role: '비서', profile: 'secretary', cwd: real(repo)}), null);
});

// 2026-12-23 (solo PR 5 3라운드): 같은 이름으로 명시적으로 다른 대화를 재개하면 앞 세션의 우편을 받지 않는다.
const convA = 'claude --resume conv-a --model opus', convB = 'claude --resume conv-b --model opus';
const stopWith = id => ({...stop, conversation: id});

test('다른 대화 번호로 재개한 start는 새 세대다 — 같은 번호·명시적 이어받기는 그대로 이어간다', () => {
  const base = [start(1, {cmd: convA}), letter('m'), stop];
  assert.deepEqual([unreadFor([...base, start(2, {cmd: convB})]), previousFor([...base, start(2, {cmd: convB})])], [[], ['m']]);
  assert.deepEqual(unreadFor([...base, start(2, {cmd: convA})]), ['m'], '같은 번호');
  assert.deepEqual(unreadFor([...base, start(2, {cmd: convB, inheritMail: true})]), ['m'], '--inherit-mail');
  assert.deepEqual(unreadFor([...base, start(2, {cmd: convB, restartOf: 'x'})]), ['m'], 'restartOf');
  assert.deepEqual(unreadFor([...base, start(2, {cmd: convB, restoredFrom: 'x'})]), ['m'], '복원');
  assert.deepEqual(unreadFor([...base, start(2, {cmd: 'claude --continue'})]), ['m'], '번호 없는 이어 열기');
  // 기록 필드(conversationMode·conversationRef)로 적힌 start도 같은 판정이다.
  const recorded = (pid, ref) => start(pid, {cmd: 'x', conversationMode: 'resume', conversationRef: ref, harness: 'codex'});
  assert.deepEqual(unreadFor([recorded(1, 'conv-a'), letter('m'), stop, recorded(2, 'conv-b')]), []);
  assert.deepEqual(unreadFor([recorded(1, 'conv-a'), letter('m'), stop, recorded(2, 'conv-a')]), ['m']);
});

test('같은 대화 번호라도 실행기가 다르면 새 세대다', () => {
  const entries = [start(1, {cmd: 'claude --resume id-1'}), letter('m'), stop, start(2, {cmd: 'codex resume id-1'})];
  assert.deepEqual([unreadFor(entries), previousFor(entries)], [[], ['m']]);
});

test('살아 있는 세션에 다시 붙은 start(같은 PID, 명령 없음)는 대화 기억을 지우지 않는다', () => {
  const entries = [start(1, {cmd: convA}), start(1), letter('m'), stop, start(2, {cmd: convB})];
  assert.deepEqual([unreadFor(entries), previousFor(entries)], [[], ['m']]);
});

test('끌 때 찾은 대화 번호(stop)가 가장 최근 대화다 — 그 번호로 다시 열면 이어가고 다른 번호면 새 세대다', () => {
  // 세션 도중 번호가 바뀐 경우: conv-a로 열었지만 끌 때는 conv-b였다. reopen은 conv-b로 다시 연다.
  const moved = [start(1, {cmd: convA}), letter('m'), stopWith('conv-b')];
  assert.deepEqual(unreadFor([...moved, start(2, {cmd: convB})]), ['m']);
  // 끌 때 찾은 번호가 달라도, 처음 친 번호로 같은 명령을 다시 치면 같은 대화다. 둘 다 아닌 번호만 새 세대다.
  assert.deepEqual(unreadFor([...moved, start(2, {cmd: convA})]), ['m']);
  assert.deepEqual(unreadFor([...moved, start(2, {cmd: 'claude --resume conv-c'})]), []);
  assert.deepEqual(unreadFor([...moved, start(2, {cmd: 'codex resume conv-a'})]), [], '다른 실행기');
  // 새 대화로 시작해 끌 때 번호를 알게 된 경우.
  const fresh = [start(1, {cmd: 'claude --model opus'}), letter('m'), stopWith('conv-a')];
  assert.deepEqual(unreadFor([...fresh, start(2, {cmd: convA})]), ['m']);
  assert.deepEqual(unreadFor([...fresh, start(2, {cmd: convB})]), []);
  // 끌 때 번호를 못 찾았으면 앞선 번호를 모르므로 예전처럼 이어간다.
  assert.deepEqual(unreadFor([start(1, {cmd: 'claude --model opus'}), letter('m'), stop, start(2, {cmd: convB})]), ['m']);
});

test('시작 안내용 판정(resumesSameConversation)은 세대 판정과 같은 답을 낸다', () => {
  const base = [start(1, {cmd: convA}), letter('m'), stop];
  assert.equal(resumesSameConversation(base, 'R', convA), true);
  assert.equal(resumesSameConversation(base, 'R', convB), false);
  assert.equal(resumesSameConversation(base, 'R', 'codex resume conv-a'), false);
  assert.equal(resumesSameConversation(base, 'R', 'claude --model opus'), false, '재개가 아니다');
  assert.equal(resumesSameConversation([start(1, {cmd: 'claude --model opus'}), stop], 'R', convB), true, '앞선 번호를 모른다');
});

// 4라운드(0b2a3d73-1·2): 실제 start 기록(kadan start가 남기는 기록용 harness 칸 포함)으로 실행기 판정을 고정한다.
const launched = (pid, cmd) => ({...buildStartLedgerEntry({floorName: 'tmux', role: 'R', session: 'kadan-R',
  evidence: {panePid: pid}, window: 'hidden', cmd, cwd: '/tmp', env: {}}), t: at(0)});

test('실행기는 명령에서 정규화해 읽는다 — env 앞붙임·kadan- 래퍼로 기록용 harness 칸이 달라도 판정이 같다', () => {
  // 기록용 칸은 껍데기 이름을 그대로 적는다. 이것을 믿으면 env로 감싼 서로 다른 실행기가 같아진다.
  assert.equal(launched(1, 'env FOO=1 codex resume conv-a').harness, 'env');
  assert.equal(launched(1, 'kadan-codex resume conv-a').harness, 'kadan-codex');
  const pair = (first, second) => {
    const base = [launched(1, first), letter('m'), stop], unread = unreadFor([...base, launched(2, second)]);
    assert.equal(resumesSameConversation(base, 'R', second), unread.length === 1, `시작 안내와 세대 판정이 같다: ${second}`);
    return unread;
  };
  assert.deepEqual(pair('env FOO=1 codex resume conv-a', 'env FOO=1 claude --resume conv-a'), [], 'env 교차');
  assert.deepEqual(pair('codex resume conv-a', 'env FOO=1 codex resume conv-a'), ['m'], 'env 추가');
  assert.deepEqual(pair('env FOO=1 codex resume conv-a', 'env BAR=2 codex resume conv-a'), ['m'], '양쪽 env');
  assert.deepEqual(pair('kadan-codex resume conv-a', 'codex resume conv-a'), ['m'], 'kadan- 래퍼');
  assert.deepEqual(pair('kadan-codex resume conv-a', 'claude --resume conv-a'), [], '래퍼 교차');
});

test('같은 PID로 다시 붙은 start(명령 없음)는 실행기를 앞 기록에서 넘겨받는다 — 끌 때 찾은 번호를 다른 실행기로 재개하면 새 세대다', () => {
  const again = launched(1, undefined);
  assert.equal(again.harness ?? again.cmd ?? null, null, '다시 붙은 start에는 명령도 실행기도 없다');
  for (const reuse of [[], [again], [again, again]]) {
    const base = [launched(1, 'codex --model x'), letter('m'), ...reuse, stopWith('conv-a')];
    assert.deepEqual(unreadFor([...base, launched(2, 'claude --resume conv-a')]), [], `다른 실행기 · 재사용 ${reuse.length}번`);
    assert.equal(resumesSameConversation(base, 'R', 'claude --resume conv-a'), false);
    assert.deepEqual(unreadFor([...base, launched(2, 'codex resume conv-a')]), ['m'], `같은 실행기 · 재사용 ${reuse.length}번`);
    assert.equal(resumesSameConversation(base, 'R', 'codex resume conv-a'), true);
  }
});
