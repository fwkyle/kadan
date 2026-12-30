// 자유 세션(solo) PR 1 2라운드: 1차 2인 검수가 재현한 조직 경계 우회를 회귀 시험으로 고정한다.
// 저장소 문(업무·카드), 대시보드 폼 직접 호출, 답장이 물려받은 연결, 자동 전달 통지, 수동 관계표 등록, 끈 뒤 저장 우편 지침.
// 격리 홈만 쓰고 역할 이름은 모두 가짜다. 대시보드는 처리기를 직접 부른다(서버·포트를 열지 않는다).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {Readable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {workCommand} from '../src/work-command.mjs';
import {cardCommand} from '../src/card-command.mjs';
import {createCenterHandler} from '../src/center-wall.mjs';
import {guardedSend} from '../src/cli-guarded-send.mjs';
import {Mailbox} from '../src/mailbox.mjs';
import {registerRoleManually, registerStartedRole, reparentStartedRole} from '../src/hierarchy-register.mjs';
import {hierarchyCommand} from '../src/hierarchy-prune.mjs';
import {SOLO_REFUSED, soloNameRefusal} from '../src/solo-guard.mjs';

const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const tmp = name => fs.mkdtempSync(path.join(os.tmpdir(), `kadan-solo-b-${name}-`));
const SOLO = 'memo-free', LEAD = 'p-lead', KEY = 'r/work-demo';
const session = role => `kadan-${role}`;
const start = (role, roleProfile) => ({kind: 'start', floor: 'tmux', role, session: session(role), panePid: '100',
  cmd: 'codex --model fixture', ...(roleProfile ? {roleProfile} : {})});
const stop = role => ({kind: 'stop', role, session: session(role)});
const refused = pattern => error => error.code === SOLO_REFUSED && error.exitCode === 2 && pattern.test(error.message);
const WORK = {title: 'demo', goal: 'g', scope: 's', acceptance: 'a', board: 'qa'};
const RALLY = {'rally-id': 'sample', 'rally-title': 'qa', 'rally-round': '1', 'rally-step': 'implementation'};

function cardBody(home) {
  const rules = path.join(home, 'rules.md');
  fs.writeFileSync(rules, '# 규칙\n');
  return `# 지시\n\n## 읽고 시작할 것\n- ${rules} — 규칙\n`;
}

test('업무 다시 열기: 닫힌 동안 책임자 이름이 solo가 됐으면 거절하고 업무는 닫힌 그대로다', () => {
  const home = tmp('reopen'), ctx = {home, by: '사람'}, works = new WorkStore(home);
  workCommand(['create', KEY], {...WORK, owner: SOLO, 'repo-path': home}, ctx);
  workCommand(['cancel', KEY], {revision: '1', note: '취소', result: '중단'}, ctx);
  appendLedger(start(SOLO, 'solo'), home);
  const before = [works.get(KEY).revision, works.get(KEY).status, readLedger(home).length];
  assert.throws(() => workCommand(['reopen', KEY], {revision: '2', note: '이어감'}, ctx), refused(/업무 책임\(owner\)을 맡길 수 없다/u));
  assert.deepEqual([works.get(KEY).revision, works.get(KEY).status, readLedger(home).length], before);
  assert.equal(works.get(KEY).turnOwner ?? '', '');
  // 대조: 책임자가 조직 역할이면 지금처럼 다시 열린다.
  workCommand(['create', 'r/work-ok'], {...WORK, owner: LEAD, 'repo-path': home}, ctx);
  workCommand(['cancel', 'r/work-ok'], {revision: '1', note: '취소', result: '중단'}, ctx);
  assert.equal(workCommand(['reopen', 'r/work-ok'], {revision: '2', note: '이어감'}, ctx).status, 'open');
});

test('업무 저장소: 책임자·차례를 solo로 바꾸는 수정만 거절하고, 다른 수정은 그대로 된다', () => {
  const home = tmp('work-store'), works = new WorkStore(home);
  works.create({key: KEY, ...WORK, owner: LEAD, repoPath: home, by: '사람'});
  appendLedger(start(SOLO, 'solo'), home);
  for (const [fields, pattern] of [[{owner: SOLO}, /업무 책임\(owner\)을 맡길 수 없다/u], [{turnOwner: SOLO}, /업무 차례\(turnOwner\)를 넘길 수 없다/u]]) {
    assert.throws(() => works.change(KEY, 'update', fields, {revision: 1, by: '사람', note: '바꿈'}), refused(pattern));
  }
  assert.throws(() => works.create({key: 'r/work-two', ...WORK, owner: SOLO, repoPath: home, by: '사람'}),
    refused(/업무 책임\(owner\)을 맡길 수 없다/u));
  assert.equal(works.get(KEY).revision, 1);
  assert.equal(works.listLatest().length, 1);
  const changed = works.change(KEY, 'update', {progress: '진행', turnOwner: 'qa-team-w'}, {revision: 1, by: '사람', note: '진행'});
  assert.deepEqual([changed.revision, changed.turnOwner], [2, 'qa-team-w']);
});

test('카드 저장소: 닫힌 카드를 담당을 다시 적지 않고 되살려도 solo 담당은 거절하고, 닫기·메모는 막지 않는다', () => {
  const home = tmp('card-store'), ctx = {home, by: '사람'}, cards = new CardStore(home);
  const card = cards.create({repo: 'r', id: 'card-a', repoPath: home, body: cardBody(home)});
  const edit = args => cardCommand(['update', card.key], {note: '변경', ...args}, ctx);
  edit({revision: '1', role: SOLO, board: 'qa', scope: '범위', status: 'assigned', ...RALLY});
  // solo가 되기 전에 배정돼 있던 카드는 닫을 수 있어야 한다(막으면 정리할 길이 없다).
  appendLedger(start(SOLO, 'solo'), home);
  assert.equal(cardCommand(['note', card.key], {revision: '2', note: '메모'}, ctx).revision, 3);
  assert.equal(edit({revision: '3', status: 'cancelled'}).status, 'cancelled');
  const before = cards.get(card.key).revision;
  assert.throws(() => edit({revision: String(before), status: 'assigned'}), refused(/카드를 배정할 수 없다/u));
  assert.throws(() => edit({revision: String(before), status: 'assigned', role: SOLO}), refused(/카드를 배정할 수 없다/u));
  assert.deepEqual([cards.get(card.key).revision, cards.get(card.key).status], [before, 'cancelled']);
  // 차례 주인으로도 넣지 않는다(대시보드 폼이 쓰는 칸).
  const other = cards.create({repo: 'r', id: 'card-b', repoPath: home, body: cardBody(home)});
  assert.throws(() => cards.update(other.key, {turnOwner: SOLO}, {revision: other.revision, note: '차례'}),
    refused(/카드 차례\(turnOwner\)를 넘길 수 없다/u));
  assert.equal(cards.get(other.key).revision, other.revision);
  // 대조: 조직 역할로 바꿔 되살리는 것은 된다.
  assert.equal(edit({revision: String(before), status: 'assigned', role: 'qa-team-w'}).role, 'qa-team-w');
});

test('카드 저장소: 닫힌 카드를 초안으로 되돌리면 이전 solo 담당만 비우고, 그 이름으로 solo를 다시 띄울 수 있다', () => {
  const home = tmp('draft'), ctx = {home, by: '사람'}, cards = new CardStore(home);
  const edit = (key, args) => cardCommand(['update', key], {revision: String(cards.get(key).revision), note: '변경', ...args}, ctx);
  const nameRefusal = () => soloNameRefusal({role: SOLO, entries: readLedger(home), cards: cards.listSummaries(), env: {}});
  const assigned = (id, role) => {
    const {key} = cards.create({repo: 'r', id, repoPath: home, body: cardBody(home)});
    edit(key, {role, board: 'qa', scope: '범위', status: 'assigned', ...RALLY});
    return key;
  };
  const closing = {cancelled: {}, done: {}, superseded: {'replaced-by-text': '이어받은 일'}};
  const soloCards = Object.keys(closing).map(status => [status, assigned(`card-${status}`, SOLO)]);
  const [plain, open, archived] = [assigned('card-plain', LEAD), assigned('card-open', SOLO), assigned('card-archived', SOLO)];
  appendLedger(start(SOLO, 'solo'), home);
  // 닫힌 적 없는 카드와 보류(archived)는 닫힌 상태가 아니라 지금처럼 담당을 남긴다.
  assert.equal(edit(open, {status: 'draft'}).role, SOLO);
  edit(archived, {status: 'archived'});
  assert.equal(edit(archived, {status: 'draft'}).role, SOLO);
  for (const key of [open, archived]) edit(key, {status: 'cancelled'});
  for (const [status, key] of soloCards) edit(key, {status, ...closing[status]});
  assert.equal(nameRefusal(), null, '모두 닫힌 동안에는 걸리지 않는다');
  for (const [status, key] of soloCards) {
    // 담당을 solo로 명시하면 지금처럼 거절하고 카드는 그대로다.
    assert.throws(() => edit(key, {status: 'draft', role: SOLO}), refused(/카드를 배정할 수 없다/u));
    assert.equal(cards.get(key).status, status);
    const draft = edit(key, {status: 'draft'});
    assert.deepEqual([draft.status, draft.role, draft.board, cards.get(key).role], ['draft', null, 'qa', null], status);
    assert.equal(nameRefusal(), null, status);
  }
  // 대조: solo가 아닌 담당은 남고, 조직 역할을 함께 적으면 그 역할이 담당이 된다.
  edit(plain, {status: 'cancelled'});
  assert.equal(edit(plain, {status: 'draft'}).role, LEAD);
  edit(open, {status: 'draft', role: LEAD});
  assert.equal(cards.get(open).role, LEAD);
});

test('카드 저장소: 닫힌 카드를 hold로 되돌려도 이전 solo 담당만 비우고, 그 이름으로 solo를 다시 띄울 수 있다', () => {
  const home = tmp('hold'), ctx = {home, by: '사람'}, cards = new CardStore(home);
  const edit = (key, args) => cardCommand(['update', key], {revision: String(cards.get(key).revision), note: '변경', ...args}, ctx);
  const nameRefusal = () => soloNameRefusal({role: SOLO, entries: readLedger(home), cards: cards.listSummaries(), env: {}});
  const assigned = (id, role) => {
    const {key} = cards.create({repo: 'r', id, repoPath: home, body: cardBody(home)});
    edit(key, {role, board: 'qa', scope: '범위', status: 'assigned', ...RALLY});
    return key;
  };
  const closing = {cancelled: {}, done: {}, superseded: {'replaced-by-text': '이어받은 일'}};
  const soloCards = Object.keys(closing).map(status => [status, assigned(`card-${status}`, SOLO)]);
  const [plain, open] = [assigned('card-plain', LEAD), assigned('card-open', SOLO)];
  appendLedger(start(SOLO, 'solo'), home);
  // 닫힌 적 없는 카드를 hold로 멈추는 것은 지금처럼 담당을 남긴다.
  assert.equal(edit(open, {status: 'hold'}).role, SOLO);
  edit(open, {status: 'cancelled'});
  for (const [status, key] of soloCards) edit(key, {status, ...closing[status]});
  assert.equal(nameRefusal(), null, '모두 닫힌 동안에는 걸리지 않는다');
  for (const [status, key] of soloCards) {
    assert.throws(() => edit(key, {status: 'hold', role: SOLO}), refused(/카드를 배정할 수 없다/u));
    assert.equal(cards.get(key).status, status);
    const held = edit(key, {status: 'hold'});
    assert.deepEqual([held.status, held.role, held.board, cards.get(key).role], ['hold', null, 'qa', null], status);
    assert.equal(nameRefusal(), null, status);
  }
  // 대조: solo가 아닌 담당은 남고, 조직 역할을 함께 적으면 그 역할이 담당이 된다.
  edit(plain, {status: 'cancelled'});
  assert.equal(edit(plain, {status: 'hold'}).role, LEAD);
  assert.equal(edit(open, {status: 'hold', role: LEAD}).role, LEAD);
});

test('카드 저장소: 닫힌 카드를 보관(archived)으로 바꿔도 이전 solo 담당만 비우고, 그 이름으로 solo를 다시 띄울 수 있다', () => {
  const home = tmp('archived'), ctx = {home, by: '사람'}, cards = new CardStore(home);
  const edit = (key, args) => cardCommand(['update', key], {revision: String(cards.get(key).revision), note: '변경', ...args}, ctx);
  const nameRefusal = () => soloNameRefusal({role: SOLO, entries: readLedger(home), cards: cards.listSummaries(), env: {}});
  const assigned = (id, role) => {
    const {key} = cards.create({repo: 'r', id, repoPath: home, body: cardBody(home)});
    edit(key, {role, board: 'qa', scope: '범위', status: 'assigned', ...RALLY});
    return key;
  };
  const closing = {cancelled: {}, done: {}, superseded: {'replaced-by-text': '이어받은 일'}};
  const soloCards = Object.keys(closing).map(status => [status, assigned(`card-${status}`, SOLO)]);
  const [plain, open] = [assigned('card-plain', LEAD), assigned('card-open', SOLO)];
  appendLedger(start(SOLO, 'solo'), home);
  for (const [status, key] of soloCards) edit(key, {status, ...closing[status]});
  // 닫힌 적 없는 카드를 보관하는 것은 지금처럼 담당을 남기고, 그 이름은 여전히 막힌다(보관은 끝남이 아니다).
  assert.equal(edit(open, {status: 'archived'}).role, SOLO);
  assert.match(nameRefusal(), /끝나지 않은 카드 r\/card-open의 담당자/u);
  edit(open, {status: 'cancelled'});
  assert.equal(nameRefusal(), null, '모두 닫힌 동안에는 걸리지 않는다');
  for (const [status, key] of soloCards) {
    assert.throws(() => edit(key, {status: 'archived', role: SOLO}), refused(/카드를 배정할 수 없다/u));
    assert.equal(cards.get(key).status, status);
    const kept = edit(key, {status: 'archived'});
    assert.deepEqual([kept.status, kept.role, kept.board, cards.get(key).role], ['archived', null, 'qa', null], status);
    assert.equal(nameRefusal(), null, status);
  }
  // 대조: solo가 아닌 담당은 남고, 조직 역할을 함께 적으면 그 역할이 담당이 된다.
  edit(plain, {status: 'done'});
  assert.equal(edit(plain, {status: 'archived'}).role, LEAD);
  assert.equal(edit(open, {status: 'archived', role: LEAD}).role, LEAD);
  // 대조: 위 카드는 모두 배정만 하고 보내지 않은 카드다. 실제로 발령한 닫힌 카드는 담당과 상관없이 보관으로 바꿀 수 없다.
  for (const [id, role] of [['card-sent-solo', SOLO], ['card-sent-lead', LEAD]]) {
    const {key} = cards.create({repo: 'r', id, repoPath: home, body: cardBody(home)});
    appendLedger({kind: 'send', role, taskId: id, executionKey: key, digest: 'd', by: '사람'}, home);
    edit(key, {status: 'cancelled'});
    const before = cards.get(key).revision;
    assert.throws(() => edit(key, {status: 'archived'}), /^Error: 발령한 카드는 보류\(archived\)로 바꿀 수 없다/);
    assert.deepEqual([cards.get(key).status, cards.get(key).revision], ['cancelled', before]);
  }
});

test('대시보드 폼 직접 호출: 업무 만들기·업무 수정·카드 수정이 solo 배정을 409로 거절하고 저장소는 그대로다', async () => {
  const home = tmp('dashboard'), handler = createCenterHandler(home), works = new WorkStore(home), cards = new CardStore(home);
  appendLedger(start(SOLO, 'solo'), home);
  const post = async (uri, fields) => {
    const req = Readable.from([Buffer.from(new URLSearchParams({...fields, token: handler.token}).toString())]);
    req.method = 'POST';
    req.headers = {accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded'};
    const out = {status: null, body: ''};
    await handler.handle(req, {writeHead(status) { out.status = status; }, end(text = '') { out.body += text; }}, new URL(`http://127.0.0.1${uri}`));
    return out;
  };
  const made = await post('/works/create', {...WORK, owner: SOLO, key: KEY, repoPath: home});
  assert.equal(made.status, 409, made.body);
  assert.match(made.body, /자유 세션\(solo\) memo-free에게는 업무 책임\(owner\)을 맡길 수 없다/u);
  assert.equal(works.listLatest().length, 0);
  works.create({key: KEY, ...WORK, owner: LEAD, repoPath: home, by: '사람'});
  for (const fields of [{owner: SOLO}, {turnOwner: SOLO}]) {
    const changed = await post('/works/update', {key: `work:${KEY}`, revision: '1', note: '바꿈', ...fields});
    assert.equal(changed.status, 409, changed.body);
    assert.match(changed.body, /자유 세션\(solo\) memo-free에게는/u);
  }
  assert.deepEqual([works.get(KEY).revision, works.get(KEY).owner], [1, LEAD]);
  const card = cards.create({repo: 'r', id: 'card-a', repoPath: home, body: cardBody(home)});
  const assigned = await post('/cards/update', {key: card.key, revision: '1', role: SOLO, board: 'qa', scope: '범위', title: 'qa',
    status: 'assigned', rallyId: 'sample', rallyTitle: 'qa', rallyRound: '1', rallyStep: 'implementation', note: '배정'});
  assert.equal(assigned.status, 409, assigned.body);
  assert.match(assigned.body, /자유 세션\(solo\) memo-free에게는 카드를 배정할 수 없다/u);
  assert.deepEqual([cards.get(card.key).revision, cards.get(card.key).status, cards.get(card.key).role ?? null], [1, 'draft', null]);
  // 대조: 조직 역할 배정은 폼으로 그대로 된다.
  const ok = await post('/cards/update', {key: card.key, revision: '1', role: 'qa-team-w', board: 'qa', scope: '범위', title: 'qa',
    status: 'assigned', rallyId: 'sample', rallyTitle: 'qa', rallyRound: '1', rallyStep: 'implementation', note: '배정'});
  assert.notEqual(ok.status, 409, ok.body);
  assert.equal(cards.get(card.key).role, 'qa-team-w');
});

test('전송 직전: 발령이 아닌 우편도 부르는 쪽이 실은 업무 연결이 있으면 solo에게 보내지 않는다(자동 전달 통지 꼴)', () => {
  const home = tmp('linked');
  appendLedger(start(SOLO, 'solo'), home);
  const sent = [];
  const floor = {name: 'tmux', alive: () => true, pid: () => '100', read: () => '› ', send: (name, message) => { sent.push(message); return {}; }};
  const send = mailContext => guardedSend({floor, session: session(SOLO), role: SOLO, message: '통지', mailContext, recordedPid: '100',
    env: {KADAN_HOME: home, KADAN_ROLE: LEAD}, readEntries: () => readLedger(home), record: entry => appendLedger(entry, home)});
  const before = readLedger(home).length;
  assert.throws(() => send({workKey: KEY}), refused(/업무·실행에 연결한 우편/u));
  assert.throws(() => send({executionKey: 'r/exec-1'}), refused(/업무·실행에 연결한 우편/u));
  assert.deepEqual(sent, []);
  assert.equal(readLedger(home).length, before, '원장에 아무것도 더하지 않는다');
  // 연결 없는 우편은 그대로 간다.
  send(undefined);
  assert.equal(sent.length, 1);
});

const cliAt = home => (by, ...args) => spawnSync(process.execPath, [cliPath, ...args], {
  env: {...process.env, HOME: home, KADAN_ROLE: by, KADAN_HOME: home, KADAN_FLOOR: 'tmux', KADAN_WINDOW: 'none', KADAN_WINDOW_FORCE: '1',
    KADAN_NOTIFY: 'off'}, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe']});
const sends = home => readLedger(home).filter(e => e.kind === 'send');

test('답장이 물려받은 업무 연결: 그 이름이 solo가 되기 전에 남은 연결 질문에 --reply-to로 답해도 solo 앞으로 저장하지 않는다', () => {
  const home = tmp('reply'), cli = cliAt(home);
  workCommand(['create', KEY], {...WORK, owner: LEAD, 'repo-path': home}, {home, by: '사람'});
  for (const event of [start(LEAD, 'conductor'), stop(LEAD)]) appendLedger(event, home);
  // solo가 보내는 연결 질문은 이제 거절된다(아래 시험). 물려받는 길은 그 이름의 시작 기록이 생기기 전에 남은 질문으로 만든다.
  const ask = cli(SOLO, 'mail', LEAD, '--work', KEY, '--expect-reply', '질문');
  assert.equal(ask.status, 0, ask.stderr);
  for (const event of [start(SOLO, 'solo'), stop(SOLO)]) appendLedger(event, home);
  const question = readLedger(home).find(e => e.kind === 'send');
  assert.equal(question.workKey, KEY);
  const before = readLedger(home).length;
  const answer = cli(LEAD, 'mail', SOLO, '--reply-to', question.mailId, '--reply-final', '답');
  assert.equal(answer.status, 2, answer.stderr);
  assert.match(answer.stderr, /자유 세션\(solo\) memo-free에게는 업무·실행에 연결한 우편\(--work·--execution\)을 보낼 수 없다/u);
  assert.equal(readLedger(home).length, before, '답장을 저장하지 않는다');
  assert.equal(readLedger(home).some(e => e.replyTo === question.mailId), false);
});

test('solo가 보내는 업무·실행 연결 우편: 일반 역할·사용자·비서 어디로든 거절하고 저장도 답 대기도 남기지 않는다', () => {
  const home = tmp('solo-sends'), cli = cliAt(home);
  workCommand(['create', KEY], {...WORK, owner: LEAD, 'repo-path': home}, {home, by: '사람'});
  for (const event of [start(SOLO, 'solo'), stop(SOLO), start(LEAD, 'conductor'), stop(LEAD)]) appendLedger(event, home);
  const before = readLedger(home).length;
  for (const args of [[LEAD, '--work', KEY, '--expect-reply', '질문'], [LEAD, '--work', KEY, '보고'], [LEAD, '--execution', 'r/exec-1', '보고'],
    ['@user', '--work', KEY, '--expect-reply', '질문'], ['@user', '--work', KEY, '보고'], ['비서', '--work', KEY, '--expect-reply', '질문']]) {
    const result = cli(SOLO, 'mail', ...args);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /자유 세션\(solo\) memo-free는 업무·실행에 연결한 우편\(--work·--execution\)을 보낼 수 없다 — 연결 없이 kadan mail /u, args.join(' '));
  }
  assert.equal(readLedger(home).length, before, '원장에 아무것도 더하지 않는다');
  assert.deepEqual(sends(home), []);
  for (const role of [SOLO, LEAD, '@user', '비서']) assert.equal(new Mailbox(home, role).list({view: 'waiting'}).length, 0, role);
  // 저장소 직접 호출(대시보드·다른 명령이 쓰는 길)도 같다.
  assert.throws(() => new Mailbox(home, '@user').send({by: SOLO, message: '질문', workKey: KEY, expectReply: true}), refused(/memo-free는 업무·실행에 연결한 우편/u));
  assert.deepEqual(sends(home), []);
  // 대조: 조직 역할이 보내는 연결 우편은 지금처럼 저장된다.
  assert.equal(cli(LEAD, 'mail', '@user', '--work', KEY, '보고').status, 0);
  assert.equal(sends(home).length, 1);
});

test('solo의 연결 없는 질문 → 최종 답장 왕복은 그대로 된다(답 대기가 answered로 끝난다)', () => {
  const home = tmp('solo-roundtrip'), cli = cliAt(home);
  for (const event of [start(SOLO, 'solo'), stop(SOLO), start(LEAD, 'conductor'), stop(LEAD)]) appendLedger(event, home);
  const ask = cli(SOLO, 'mail', LEAD, '--expect-reply', '질문');
  assert.equal(ask.status, 0, ask.stderr);
  const question = sends(home)[0];
  assert.equal(new Mailbox(home, SOLO).list({view: 'waiting'}).length, 1);
  const answer = cli(LEAD, 'mail', SOLO, '--reply-to', question.mailId, '--reply-final', '답');
  assert.equal(answer.status, 0, answer.stderr);
  assert.equal(new Mailbox(home, LEAD).read(question.mailId).replyStatus, 'answered');
  assert.equal(new Mailbox(home, SOLO).list({view: 'waiting'}).length, 0);
  // 사용자·비서 앞 연결 없는 우편도 그대로 저장된다.
  assert.equal(cli(SOLO, 'mail', '@user', '메모').status, 0);
});

test('차례(turnOwner)로 먼저 적힌 이름: 열린 업무·끝나지 않은 카드의 차례 이름으로는 solo를 시작하지 못한다', () => {
  const home = tmp('turn-first'), cli = cliAt(home), ctx = {home, by: '사람'};
  workCommand(['create', KEY], {...WORK, owner: LEAD, 'repo-path': home}, ctx);
  new WorkStore(home).change(KEY, 'update', {turnOwner: SOLO}, {revision: 1, by: '사람', note: '차례 먼저 지정'});
  const begin = name => cli('사람', 'start', name, '--hidden', '--profile', 'solo', '--cmd', 'codex --model fixture');
  const byWork = begin(SOLO);
  assert.equal(byWork.status, 2, byWork.stderr);
  assert.match(byWork.stderr, /자유 세션\(solo\) 이름으로 쓸 수 없다: 'memo-free' — 열린 업무 r\/work-demo의 차례\(turnOwner\)로 적힌 이름이다/u);
  const cards = new CardStore(home), card = cards.create({repo: 'r', id: 'card-t', repoPath: home, body: cardBody(home)});
  cardCommand(['update', card.key], {revision: '1', note: '배정', board: 'qa', scope: '범위', role: LEAD, status: 'assigned', 'turn-owner': 'note-free', ...RALLY}, ctx);
  assert.equal(cards.get(card.key).turnOwner, 'note-free');
  const byCard = begin('note-free');
  assert.equal(byCard.status, 2, byCard.stderr);
  assert.match(byCard.stderr, /'note-free' — 끝나지 않은 카드 r\/card-t의 차례\(turnOwner\)로 적힌 이름이다/u);
  assert.equal(readLedger(home).some(e => e.kind === 'start'), false, '시작 기록을 남기지 않는다');
});

test('끈 뒤 저장 우편 읽기: 설정 roles에 같은 이름이 있어도 solo에는 역할 지침을 붙이지 않고, 읽음 확인 안내는 그대로다', () => {
  const home = tmp('mailread'), box = new Mailbox(home, SOLO);
  fs.writeFileSync(path.join(home, 'role-instructions.json'), JSON.stringify({version: 1, roles: {[SOLO]: 'worker', 'qa-team-w': 'worker'}}));
  appendLedger(start(SOLO, 'solo'), home);
  const letter = box.send({by: LEAD, message: 'hello'});
  const show = () => {
    const mail = box.read(letter.mailId);
    return [mail.roleInstructions.status, mail.receiverInstructionsProfile ?? null, mail.receiverInstructions.includes('inbox ack')];
  };
  assert.deepEqual(show(), ['not-applied', null, true], '살아 있을 때');
  appendLedger(stop(SOLO), home);
  assert.deepEqual(show(), ['not-applied', null, true], '끈 뒤에도 같다');
  // 대조: 시작 기록이 없는 조직 이름은 지금처럼 설정 roles의 프로필을 쓴다.
  const orgBox = new Mailbox(home, 'qa-team-w');
  const orgMail = orgBox.read(orgBox.send({by: LEAD, message: 'hello'}).mailId);
  assert.deepEqual([orgMail.roleInstructions.status, orgMail.receiverInstructionsProfile], ['applied', 'worker']);
});

test('수동 관계표 등록(kadan hierarchy add): 역할 자리든 상위 자리든 solo는 올리지 않고 이유를 돌려준다', () => {
  const home = tmp('hierarchy'), file = path.join(home, 'parents.json');
  fs.writeFileSync(file, JSON.stringify({[LEAD]: '@user'}));
  appendLedger({kind: 'hierarchy-loaded', path: file, hash: createHash('sha256').update(fs.readFileSync(file)).digest('hex'), pid: 100}, home);
  appendLedger(start(SOLO, 'solo'), home);
  appendLedger(stop(SOLO), home);
  const table = () => fs.readFileSync(file, 'utf8');
  const before = table();
  assert.deepEqual(hierarchyCommand(['add', SOLO, LEAD], {}, {home}),
    {registered: false, reason: '자유 세션(solo) memo-free은(는) 관계표에 올리지 않음'});
  assert.deepEqual(registerRoleManually({role: 'qa-team-w', parent: SOLO, home}),
    {registered: false, reason: '자유 세션(solo) memo-free은(는) 관계표에 올리지 않음'});
  // 자동 등록·상위 바꾸기도 같다: solo 창 안에서 띄운 역할을 그 solo 아래로 적지 않는다.
  assert.deepEqual(registerStartedRole({role: 'qa-team-w', creator: SOLO, cmd: 'codex --model fixture', home}),
    {registered: false, reason: '자유 세션(solo) memo-free은(는) 관계표에 올리지 않음'});
  assert.deepEqual(reparentStartedRole({role: LEAD, parent: SOLO, home}),
    {changed: false, reason: '자유 세션(solo) memo-free은(는) 관계표에 올리지 않음'});
  assert.equal(table(), before, '관계표 파일을 고치지 않는다');
  // 대조: 조직 역할은 지금처럼 등록된다.
  assert.equal(hierarchyCommand(['add', 'qa-team-w', LEAD], {}, {home}).registered, true);
  assert.equal(JSON.parse(table())['qa-team-w'], LEAD);
});
