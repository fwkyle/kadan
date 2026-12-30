// Why: 맡긴 검수 카드를 만들고 세 입구(저장소·명령·대시보드 폼)로 고쳐 보는 틀. 검수 담당 잠금(review-role-lock)과
// 담당을 안 바꾸는 옆길(review-side-paths) 시험이 함께 쓴다. 거절 문구는 구현의 상수를 가져오지 않고 여기 다시 적는다.
import './isolated-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Readable} from 'node:stream';
import {DatabaseSync, StatementSync} from 'node:sqlite';
import {createDatabase, writeStorageMarker} from '../../src/storage.mjs';
import {CardStore} from '../../src/card-store.mjs';
import {WorkStore} from '../../src/work-store.mjs';
import {cardCommand} from '../../src/card-command.mjs';
import {workCommand} from '../../src/work-command.mjs';
import {createCenterHandler} from '../../src/center-wall.mjs';
import {buildCardCenter} from '../../src/card-center.mjs';
import {cardForms} from '../../src/dashboard-forms.mjs';
import {appendLedger, readLedger} from '../../src/ledger.mjs';
import {ledgerStreams} from '../../src/ledger-domains.mjs';
import {plantReassign} from './old-reassign.mjs';
import {swapRig} from './swap-rig.mjs';

export const SUP = 'qa-감독', A = 'qa-검수자', B = 'qa-검수자-2', X = 'qa-검수자-9', WORK = 'qa/work';
export const HEAD = 'a'.repeat(40), RALLY = {rallyId: 'r', rallyTitle: '묶음', rallyRound: '1'};
export const exactly = text => error => { assert.equal(error.message, text); return true; };

export function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-role-lock-'));
  createDatabase(home); writeStorageMarker(home, 'sqlite');
  const cards = new CardStore(home), works = new WorkStore(home), handler = createCenterHandler(home);
  works.create({key: WORK, title: '업무', goal: '목표', scope: '범위', acceptance: '조건', owner: SUP, repoPath: home,
    board: 'qa'});
  const change = (action, fields) =>
    works.change(WORK, action, fields, {revision: works.get(WORK).revision, by: SUP, note: '시험'});
  const create = (id, repo = 'qa') => cards.create({repo, id, repoPath: home, body: '# ' + id, by: SUP}).key;
  const set = (key, fields) => cards.update(key, fields, {revision: cards.get(key).revision, by: SUP, note: '시험'});
  const ledger = (key, entry) =>
    appendLedger({by: SUP, role: A, taskId: key.split('/')[1], executionKey: key, ...entry}, home);
  const submit = async (pathname, values) => {
    const body = new URLSearchParams({...values, token: handler.token});
    const req = Readable.from([Buffer.from(body.toString())]);
    req.method = 'POST';
    req.headers = {accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded'};
    const out = {status: null, body: ''};
    await handler.handle(req, {writeHead(status) { out.status = status; }, end(text = '') { out.body += text; }},
      new URL('http://127.0.0.1' + pathname));
    return out;
  };
  const f = {
    home, cards, works, change, create, set, ledger,
    assign: (key, {step = 'review', role = A} = {}) => set(key, {status: 'assigned', scope: '범위', board: 'qa', role,
      rallyId: 'r-' + key.split('/')[1], rallyTitle: '묶음', rallyRound: '1', rallyStep: step}),
    link: (key, phase = 'review', round = 1) => change('link', {execution: key, phase, round}),
    send: (key, extra = {}) => ledger(key, {kind: 'send', digest: 'd', board: 'qa', ...extra}),
    done: key => ledger(key, {kind: 'done', result: 'ok'}),
    hand: (key, from, to) => appendLedger({kind: 'handover', phase: 'transferred', handoverId: `${from}-${to}`,
      from, to, taskIds: [key], by: SUP}, home),
    report(key, outcome = 'pass') {
      fs.writeFileSync(cards.get(key).resultPath, '# 결과');
      return cards.report(key, {revision: cards.get(key).revision, outcome, sha: HEAD, by: A});
    },
    // 배정한 검수 카드. at: 발령(sent)·결과까지(reported)·발령 전(assigned). work: 업무에 검수로 연결한다.
    review(id, {at = 'sent', work = true, step = 'review', outcome = 'pass'} = {}) {
      const key = create(id);
      f.assign(key, {step});
      if (work) f.link(key);
      if (at !== 'assigned') f.send(key);
      if (at === 'reported') f.report(key, outcome);
      return key;
    },
    cli: (key, flags, command = 'update') =>
      cardCommand([command, key], {revision: String(cards.get(key).revision), note: '명령', ...flags}, {home, by: SUP}),
    // 화면이 실제로 채우는 폼 값(담당은 확정 인계를 반영한 지금 담당이다)에서 고친 칸만 바꿔 보낸다.
    async post(key, fields) {
      const entries = readLedger(home), stored = cards.get(key);
      // 원장이 깨지면 화면은 실행 상태를 계산하지 못한다. 그때는 그 전에 열어 둔 화면(저장된 담당)에서 보낸 것으로 본다.
      const card = entries.some(e => e.broken) ? stored
        : buildCardCenter({cards: cards.list(), entries, tree: [], runtimeKnown: false}).cards.find(c => c.key === key);
      const form = cardForms(card).find(item => item.action === '/cards/update');
      const values = Object.fromEntries(form.fields.map(field => [field.name, String(field.value ?? '')]));
      return submit('/cards/update', {...values, key, revision: String(stored.revision), note: '화면 저장', ...fields});
    },
    // 업무 입구: 명령과 대시보드 폼. 화면은 업무 주소에 work:를 붙여 보낸다.
    workCli: (action, flags) =>
      workCommand([action, WORK], {revision: String(works.get(WORK).revision), note: '명령', ...flags}, {home, by: SUP}),
    postWork: (action, fields) =>
      submit('/works/' + action,
        {key: 'work:' + WORK, revision: String(works.get(WORK).revision), note: '화면 저장', ...fields}),
    // 지금은 거절되는 변경이 이미 들어 있는 옛 카드.
    old: (key, fields) => plantReassign(home, key, fields, {by: SUP}),
    // 업무에 연결된 카드의 거절 문구.
    linkedText(key, holder = A, round = 1) {
      return `이미 맡겼거나 결과가 있는 검수라 담당을 바꿀 수 없다 (${key}, 담당 ${holder ?? '없음'}). `
        + '다른 검수자에게 맡기려면 새로 발령하고 이 카드는 대체로 닫아라: '
        + `kadan work execute ${WORK} --revision ${works.get(WORK).revision} --phase review --round ${round} `
        + '--title <제목> --body-file <파일> --assign <새 검수자> --dispatch <지시> --note <이유>' + swapText(holder);
    },
    // 업무 밖 카드의 거절 문구. 이미 끝난 카드에는 --supersedes를 붙이지 않는다.
    aloneText: (key, holder = A, {closed = false} = {}) =>
      `이미 맡겼거나 결과가 있는 검수라 담당을 바꿀 수 없다 (${key}, 담당 ${holder ?? '없음'}). 새 카드로 맡겨라: `
        + `kadan card create qa/<새ID> --repo-path '${home}' --source <파일>${closed ? '' : ` --supersedes ${key}`}`
        + swapText(holder),
    // 세 입구(저장소·명령·대시보드 폼)가 같은 글자로 거절하고 카드는 그대로다. fields의 null은 명령·폼에서 빈 글자다.
    async refuses(key, fields, text, label = JSON.stringify(fields)) {
      const before = cards.get(key);
      const typed = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v ?? '']));
      assert.throws(() => set(key, fields), exactly(text), label);
      const flags = Object.fromEntries(Object.entries(typed)
        .map(([k, v]) => [k.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase()), v]));
      assert.throws(() => f.cli(key, flags), exactly(text), label);
      const page = await f.post(key, typed);
      assert.deepEqual([page.status, page.body], [409, text], label);
      assert.deepEqual(cards.get(key), before, label);
    },
  };
  return f;
}
export const swapText = holder => (holder
  ? ` 담당 세션을 넘기려면 kadan swap ${holder} --to <후임> --at-boundary --hierarchy <관계표> --context <문서>` : '');

// 준비(잠금 밖 읽기)를 마치고 쓰기 잠금을 잡기 직전에 다른 프로세스가 적는 경우를 만든다.
export const raced = (f, key, write, fields = {role: X}) => {
  const store = new CardStore(f.home), {revision} = f.cards.get(key);
  store.locked = fn => { write(); return CardStore.prototype.locked.call(store, fn); };
  return store.update(key, fields, {revision, by: SUP, note: '경합'});
};

// 저장 한 번이 만드는 SQL 문장(sql), 원장 작업 영역을 처음부터 읽은 횟수(ledger), 업무 저장소를 부른 횟수(works)를 센다.
export function countReads(t, act) {
  const {prepare} = DatabaseSync.prototype, {iterate} = StatementSync.prototype, out = {sql: [], ledger: 0, works: 0};
  const spies = [t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    out.sql.push(sql);
    return prepare.call(this, sql);
  }),
    t.mock.method(StatementSync.prototype, 'iterate', function (...args) {
      if (args[0] === ledgerStreams.tasks) out.ledger++;
      return iterate.apply(this, args);
    })];
  const store = ['list', 'listLatest', 'listMatching'].map(name => t.mock.method(WorkStore.prototype, name));
  try { act(); } finally { for (const spy of [...spies, ...store]) spy.mock.restore(); }
  out.works = store.reduce((sum, spy) => sum + spy.mock.callCount(), 0);
  return out;
}

// 문구에서 명령 하나를 떼어 자리표시자만 채운 인자로 만든다. 못 채운 자리표시자가 남으면 실패한다.
export function typed(text, start, end, values) {
  const from = text.indexOf(`kadan ${start}`), to = end ? text.indexOf(end, from) + end.length : text.length;
  assert.ok(from >= 0 && to > from, `${start}: ${text}`);
  const filled = (_, name) => { assert.ok(Object.hasOwn(values, name), `모르는 자리: ${name}`); return values[name]; };
  return text.slice(from + 'kadan '.length, to).match(/'[^']*'|(?:[^\s<]|<[^>]*>)+/g)
    .map(token => token.replace(/^'(.*)'$/, '$1').replace(/<([^>]*)>/g, filled));
}
export function cliRig(parents) {
  const rig = swapRig({parents, by: SUP}), body = path.join(rig.home, 'body.md');
  fs.writeFileSync(body, `# 검수\n\n## 읽고 시작할 것\n- ${rig.context} — 기준\n`);
  rig.body = body;
  // 감시기가 새 관계표를 읽었다는 기록(swap-rig.mjs prepareSwap과 같은 줄).
  rig.loaded = () => appendLedger({kind: 'hierarchy-loaded', path: rig.graph,
    hash: createHash('sha256').update(fs.readFileSync(rig.graph)).digest('hex'), pid: process.pid}, rig.home);
  rig.update = (key, ...flags) =>
    ['card', 'update', key, '--revision', String(rig.card(key).revision), '--note', '시험', ...flags];
  // 거절된 명령의 오류 문구. 카드가 그대로인지도 본다.
  rig.refused = (key, ...flags) => {
    const before = rig.card(key), out = rig.raw(rig.update(key, ...flags));
    assert.notEqual(out.status, 0, out.stdout);
    assert.deepEqual(rig.card(key), before);
    return out.stderr.split('\n').find(line => line.includes('이미 맡겼거나'));
  };
  rig.fill = {제목: '재검수', 파일: body, '새 검수자': B, 지시: '새로 맡기는 검수', 이유: '검수자 교체', 후임: B,
    관계표: rig.graph, 문서: rig.context, 새ID: 'card-next'};
  return rig;
}
