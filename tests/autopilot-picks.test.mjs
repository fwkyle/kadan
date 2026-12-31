import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {autopilotCommand} from '../src/commands/autopilot.mjs';
import {CardStore} from '../src/card-store.mjs';
import {buildAutopilotMessage, AUTO_CHECKLIST} from '../src/autopilot.mjs';
import {collectPicks} from '../src/autopilot-picks.mjs';

// 가짜 TODO 파일·격리 홈만 쓴다. 서버·tmux·운영 홈에 닿지 않는다.
const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const TODO = [
  '# TODO', // 1
  '', // 2
  '## 지금 할 일', // 3
  '- [ ] **좋은 일감** [밤 허용] (2026-11-03 [kyle]) — Why: 불편을 줄인다', // 4
  '  - 확인: `npm test` 통과', // 5
  '- [ ] **Why 없음** [밤 허용]', // 6
  '  - 확인: 파일 존재', // 7
  '- [ ] **확인 없음** [밤 허용] — Why: 이유', // 8
  '- [ ] **열린 질문** [밤 허용] — Why: 이유', // 9
  '  - 확인: 명령 결과', // 10
  '  - 확인할 것: 어느 쪽으로 할지', // 11
  '- [ ] **시작 조건** [밤 허용] — Why: 이유', // 12
  '  - 확인: 명령 결과', // 13
  '  - 시작 조건: HW-1 머지 뒤', // 14
  '- [ ] **후보만** [밤 허용 후보] — Why: 이유', // 15
  '- [x] **끝난 것** [밤 허용] — Why: 이유', // 16
  '  - 확인: 끝', // 17
  '- [ ] **태그 없음** — Why: 이유', // 18
  '  - 확인: 끝', // 19
  '- [ ] **본문 중간** 설명 [밤 허용] — Why: 이유', // 20
  '  - 확인: 끝', // 21
  '', // 22
  '## 나중에 검토 · 카드 아님', // 23
  '- [ ] **구역 제외** [밤 허용] — Why: 이유', // 24
  '  - 확인: 끝', // 25
  '', // 26
  '```', // 27
  '- [ ] **예시 울타리** [밤 허용] — Why: 이유', // 28
  '```', // 29
].join('\n');

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-autopilot-picks-'));
  const todo = path.join(home, 'TODO.md');
  fs.writeFileSync(todo, TODO);
  const run = (flags, deps = {}) => autopilotCommand(['picks'], flags, {home, by: '사람', deps});
  return {home, todo, run};
}
const titles = rows => rows.map(r => r.title);

test('1. Why·확인이 있는 [밤 허용] 항목은 후보로 나오고 줄 번호가 맞다', () => {
  const f = fixture();
  const r = f.run({todo: f.todo, json: true});
  assert.deepEqual(r.picks, [{file: f.todo, line: 4, title: '좋은 일감'}]);
});

test('2. 흐린 항목은 건너뜀과 이유가 나온다', () => {
  const f = fixture();
  const {skipped} = f.run({todo: f.todo, json: true});
  const by = t => skipped.find(s => s.title === t);
  assert.match(by('Why 없음').reasons.join(), /Why: 없음/);
  assert.match(by('확인 없음').reasons.join(), /확인: 없음/);
  assert.match(by('열린 질문').reasons.join(), /확인할 것: 열린 질문/);
  assert.doesNotMatch(by('열린 질문').reasons.join(), /확인: 없음/); // "확인할 것:"은 확인 방법이 아니다
  assert.match(by('시작 조건').reasons.join(), /시작 조건 있음, 슈퍼감독이 확인/);
  assert.match(by('구역 제외').reasons.join(), /일감 구역이 아님/);
  assert.equal(by('Why 없음').line, 6);
});

test('3. [밤 허용 후보]는 후보 묶음에만 나온다', () => {
  const f = fixture();
  const r = f.run({todo: f.todo, json: true});
  assert.deepEqual(titles(r.candidates), ['후보만']);
  assert.equal(r.candidates[0].line, 15);
  assert.ok(![...r.picks, ...r.skipped].some(x => x.title === '후보만'));
});

test('4. 끝난 항목·태그 없음·본문 중간 글자·코드 울타리 안 예시는 나오지 않는다', () => {
  const f = fixture();
  const r = f.run({todo: f.todo, json: true});
  const all = titles([...r.picks, ...r.skipped, ...r.candidates]);
  for (const t of ['끝난 것', '태그 없음', '본문 중간', '예시 울타리']) assert.ok(!all.includes(t), t);
});

test('5. ready·미배정 카드만 나오고 assigned·draft는 나오지 않는다', () => {
  const f = fixture();
  const store = new CardStore(f.home);
  const mk = (id, title) => store.create({repo: 'r', id, repoPath: f.home, title, body: `# ${title}`, by: '사람'});
  const ready = mk('c-ready', '준비됨'), assigned = mk('c-assigned', '배정됨'); mk('c-draft', '초안');
  const r1 = store.update(ready.key, {status: 'ready', scope: '로컬만'}, {revision: 1, note: '승인'});
  assert.ok(r1);
  const r2 = store.update(assigned.key, {status: 'ready', scope: '로컬만'}, {revision: 1, note: '승인'});
  store.update(assigned.key, {status: 'assigned', role: 'x', board: 'b', rallyId: 'r1', rallyTitle: 't', rallyRound: '1', rallyStep: 'implementation'}, {revision: r2.revision, note: '배정'});
  const r = f.run({todo: f.todo, json: true});
  assert.deepEqual(r.readyCards, [{key: 'r/c-ready', title: '준비됨', repo: 'r'}]);
});

test('6. --todo 없음·상대경로는 종료 코드 2, 없는 파일은 읽지 못함으로 나오고 나머지는 계속 읽는다', () => {
  const f = fixture();
  assert.throws(() => f.run({}), e => e.exitCode === 2 && /--todo가 필요/.test(e.message));
  assert.throws(() => f.run({todo: true}), e => e.exitCode === 2);
  assert.throws(() => f.run({todo: 'TODO.md'}), e => e.exitCode === 2 && /절대경로/.test(e.message));
  const missing = path.join(f.home, 'none.md');
  const r = f.run({todo: [missing, f.todo], json: true});
  assert.equal(r.unreadable.length, 1);
  assert.equal(r.unreadable[0].file, missing);
  assert.equal(r.picks.length, 1);
  assert.match(f.run({todo: [missing, f.todo]}), /읽지 못함 1건/);
});

test('7. 명령 전후로 TODO 내용·수정 시각과 홈 파일 목록이 그대로다(읽기 전용)', () => {
  const f = fixture();
  const before = {text: fs.readFileSync(f.todo, 'utf8'), mtime: fs.statSync(f.todo).mtimeMs, files: fs.readdirSync(f.home).sort()};
  const text = f.run({todo: f.todo});
  assert.match(text, /읽기 전용, 쓰지 않음/);
  assert.match(text, /슈퍼감독이 판단/);
  assert.equal(fs.readFileSync(f.todo, 'utf8'), before.text);
  assert.equal(fs.statSync(f.todo).mtimeMs, before.mtime);
  assert.deepEqual(fs.readdirSync(f.home).sort(), before.files);
});

test('8. Autopilot 단계 지침 (6)은 늘 autopilot picks 일감 고르기 줄이다', () => {
  const args = {text: '밤', quote: '', viaChat: false, by: '사람', untilMs: Date.parse('2026-11-04T22:00:00Z'), level: 'autopilot'};
  const auto = buildAutopilotMessage(args);
  assert.match(auto, /\(6\) 새 일감은 `kadan autopilot picks --todo/);
  assert.match(auto, /`\[밤 허용\]` 후보\(가\)와 미배정 ready 카드\(라\)에서만/);
  assert.match(auto, /건너뜀\(나\)·후보\(다\) 항목은 시작하지 않습니다/);
  assert.match(AUTO_CHECKLIST.join('\n'), /\(가\) 후보가 되고, 미배정 ready 카드는 \(라\)/);
  // 태그 자리는 새 형식의 `- 태그:` 줄이 먼저고, 옛 체크박스형도 읽힌다고 함께 적는다(TODO-719).
  assert.match(AUTO_CHECKLIST.join('\n'), /`- 태그: \[밤 허용\]` 줄/);
  assert.match(AUTO_CHECKLIST.join('\n'), /옛 체크박스형/);
  assert.doesNotMatch(AUTO_CHECKLIST.join('\n'), /제목 뒤에/);
  // 없앤 onlyRunning을 넘겨도 (6)은 일감 고르기 줄이다.
  assert.equal(buildAutopilotMessage({...args, onlyRunning: true}), auto);
  assert.doesNotMatch(auto, /새 일감을 시작하지 않습니다|진행 중인 업무만/);
  // Cruise에는 일감 고르기 줄이 없다
  assert.doesNotMatch(buildAutopilotMessage({...args, level: 'cruise'}), /\(6\)|kadan autopilot picks/);
});

test('9. CommonMark 코드 블록: 긴 울타리 안의 짧은 울타리·물결 안의 백틱·닫히지 않은 블록은 예시다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'picks-fence-'));
  const good = name => `- [ ] **${name}** [밤 허용] — Why: 이유\n  - 확인: 끝`;
  const titles = text => collectPicks({todos: ['/f.md'], home, readFile: () => text}).picks.map(x => x.title);
  assert.deepEqual(titles(['````md', '```', good('안쪽'), '```', good('아직 블록'), '````', good('밖')].join('\n')), ['밖']);
  assert.deepEqual(titles(['~~~', '```', good('물결 안'), '```', '~~~', good('밖')].join('\n')), ['밖']);
  assert.deepEqual(titles(['```', good('안'), '```x', good('안2'), '```  ', good('밖')].join('\n')), ['밖']);
  assert.deepEqual(titles(['   ```', good('들여쓴 블록'), '   ```', good('밖')].join('\n')), ['밖']);
  assert.deepEqual(titles(['```', good('닫히지 않음'), good('끝까지 블록')].join('\n')), []);
  assert.deepEqual(titles([good('앞'), '````', good('안'), '```', good('안2')].join('\n')), ['앞']);
  assert.deepEqual(titles(['    ```', good('네 칸 들여쓰기는 블록이 아님')].join('\n')), ['네 칸 들여쓰기는 블록이 아님']);
  assert.deepEqual(titles(['``` a`b', good('백틱 든 안내 글은 여는 줄이 아님')].join('\n')), ['백틱 든 안내 글은 여는 줄이 아님']);
});

test('10. 줄바꿈 섞임(CRLF·LF·CR): 펜스·항목 어느 쪽이 CRLF여도 예시는 후보가 아니고 줄 번호는 실제 줄 기준이다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'picks-eol-'));
  const good = (name, eol) => `- [ ] **${name}** [밤 허용] — Why: 이유${eol}  - 확인: 끝`;
  const run = text => collectPicks({todos: ['/f.md'], home, readFile: () => text}).picks;
  const names = text => run(text).map(x => x.title);
  const mix = (fenceEol, itemEol) => ['```' + fenceEol + good('안', itemEol) + itemEol + '```' + fenceEol + good('밖', itemEol)].join('');
  assert.deepEqual(names(mix('\r\n', '\n')), ['밖']);
  assert.deepEqual(names(mix('\n', '\r\n')), ['밖']);
  assert.deepEqual(names(mix('\r\n', '\r\n')), ['밖']);
  assert.deepEqual(names(mix('\r', '\r')), ['밖']);
  assert.deepEqual(names(['````md', '```', good('안쪽', '\n'), '```', '````', good('밖', '\n')].join('\r\n')), ['밖']);
  assert.deepEqual(names(['~~~', '```', good('물결 안', '\n'), '```', '~~~', good('밖', '\n')].join('\r\n')), ['밖']);
  assert.equal(run(['# T', '', good('셋째 줄', '\r\n'), good('다섯째 줄', '\r\n')].join('\r\n'))[1].line, 5);
  assert.equal(run('# T\r\n' + good('둘째 줄', '\r\n')).at(0).line, 2);
});

test('CLI: 꺼진 상태에서도 동작하고 --json은 네 묶음 키를 낸다, --todo 없으면 종료 2', () => {
  const f = fixture();
  const env = {...process.env, KADAN_HOME: f.home, KADAN_WINDOW: 'none'};
  delete env.TMUX;
  const ok = spawnSync(process.execPath, [CLI, 'autopilot', 'picks', '--todo', f.todo, '--json'], {env, encoding: 'utf8'});
  assert.equal(ok.status, 0, ok.stderr);
  const json = JSON.parse(ok.stdout);
  assert.deepEqual(Object.keys(json).sort(), ['candidates', 'picks', 'readyCards', 'skipped', 'unreadable']);
  assert.equal(json.picks.length, 1);
  const bad = spawnSync(process.execPath, [CLI, 'autopilot', 'picks'], {env, encoding: 'utf8'});
  assert.equal(bad.status, 2);
});

// 제목+상태줄형(### <ID> - 제목 + - 상태: + - 태그:). 줄 번호는 주석, ID 접두는 중립 값.
const HEADED = [
  '# TODO', // 1
  '', // 2
  '## 열린 항목', // 3
  '### XYZ-TODO-001 - 좋은 새 일감', // 4
  '- 상태: TODO', // 5
  '- 태그: [밤 허용]', // 6
  '- 배경: **좋은 새 일감** — Why: 불편을 줄인다', // 7
  '- 다음 액션: 확인: `npm test` 통과', // 8
  '- 옛 위치: `TODO.md:1` · 구역: 나중에 검토', // 9
  '### MY-APP-TODO-12 – 괄호 메모 상태', // 10
  '- 상태: TODO (kyle 답 뒤 바로)', // 11
  '- 태그: [밤 허용]', // 12
  '- 배경: Why: 이유', // 13
  '- 다음 액션: 확인 방법: 파일 존재', // 14
  '### XYZ-TODO-002 - Why 없음', // 15
  '- 상태: TODO', // 16
  '- 태그: [밤 허용]', // 17
  '- 다음 액션: 확인: 끝', // 18
  '### XYZ-TODO-003 - 시작 조건', // 19
  '- 상태: TODO', // 20
  '- 태그: [밤 허용]', // 21
  '- 배경: Why: 이유', // 22
  '- 다음 액션: 확인: 끝', // 23
  '- 세부: 시작 조건: 앞 PR 머지 뒤', // 24
  '### XYZ-TODO-004 - 새 후보', // 25
  '- 상태: TODO', // 26
  '- 태그: [밤 허용 후보]', // 27
  '- 배경: Why: 이유', // 28
  '### XYZ-TODO-005 - 두 표지면 후보', // 29
  '- 상태: TODO', // 30
  '- 태그: [밤 허용], [밤 허용 후보]', // 31
  '- 배경: Why: 이유', // 32
  '- 다음 액션: 확인: 끝', // 33
  '### 아이디 없는 제목', // 34
  '- 상태: TODO', // 35
  '- 태그: [밤 허용]', // 36
  '- 배경: Why: 이유', // 37
  '- 다음 액션: 확인: 끝', // 38
  '### XYZ-TODO-006 - 끝난 것', // 39
  '- 상태: DONE', // 40
  '- 태그: [밤 허용]', // 41
  '- 배경: Why: 이유', // 42
  '- 다음 액션: 확인: 끝', // 43
  '### XYZ-TODO-007 - 막힌 것', // 44
  '- 상태: BLOCKED (사정)', // 45
  '- 태그: [밤 허용]', // 46
  '- 배경: Why: 이유 · 확인: 끝', // 47
  '### XYZ-TODO-008 - 진행 중', // 48
  '- 상태: IN_PROGRESS', // 49
  '- 태그: [밤 허용]', // 50
  '- 배경: Why: 이유 · 확인: 끝', // 51
  '### XYZ-TODO-009 - 상태 없음', // 52
  '- 태그: [밤 허용]', // 53
  '- 배경: Why: 이유 · 확인: 끝', // 54
  '### XYZ-TODO-010 - 모르는 상태', // 55
  '- 상태: TODOS', // 56
  '- 태그: [밤 허용]', // 57
  '- 배경: Why: 이유 · 확인: 끝', // 58
  '### XYZ-TODO-011 - 본문 중간 [밤 허용] 글자', // 59
  '- 상태: TODO', // 60
  '- 배경: [밤 허용] Why: 이유 · 확인: 끝', // 61
  '### XYZ-TODO-012 - 백틱 예시', // 62
  '- 상태: TODO', // 63
  '- 태그: `[밤 허용]`', // 64
  '- 배경: Why: 이유 · 확인: 끝', // 65
  '### XYZ-TODO-013 - 들여쓴 상태는 칸이 아님', // 66
  '  - 상태: TODO', // 67
  '  - 태그: [밤 허용]', // 68
  '', // 69
  '## 나중에 검토 · 카드 아님', // 70
  '### XYZ-TODO-014 - 구역 제외', // 71
  '- 상태: TODO', // 72
  '- 태그: [밤 허용]', // 73
  '- 배경: Why: 이유', // 74
  '- 다음 액션: 확인: 끝', // 75
].join('\n');

function headedRun(text) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'picks-headed-'));
  return collectPicks({todos: ['/f.md'], home, readFile: () => text});
}

test('11. 제목+상태줄형: 상태 TODO + 태그 칸 표지만 읽고 ID를 싣는다', () => {
  const r = headedRun(HEADED);
  assert.deepEqual(r.picks, [
    {file: '/f.md', line: 4, id: 'XYZ-TODO-001', title: '좋은 새 일감'},
    {file: '/f.md', line: 10, id: 'MY-APP-TODO-12', title: '괄호 메모 상태'},
    {file: '/f.md', line: 34, title: '아이디 없는 제목'},
  ]);
  assert.ok(!('id' in r.picks[2])); // ID 없는 제목은 옛 모양 {file, line, title}
  const by = t => r.skipped.find(s => s.title === t);
  assert.match(by('Why 없음').reasons.join(), /Why: 없음/);
  assert.equal(by('Why 없음').id, 'XYZ-TODO-002');
  assert.match(by('시작 조건').reasons.join(), /시작 조건 있음/);
  assert.match(by('구역 제외').reasons.join(), /일감 구역이 아님/);
  assert.equal(r.skipped.length, 3);
  assert.deepEqual(r.candidates.map(x => x.id), ['XYZ-TODO-004', 'XYZ-TODO-005']);
  const all = [...r.picks, ...r.skipped, ...r.candidates].map(x => x.title);
  for (const t of ['끝난 것', '막힌 것', '진행 중', '상태 없음', '모르는 상태', '본문 중간 [밤 허용] 글자', '백틱 예시', '들여쓴 상태는 칸이 아님']) {
    assert.ok(!all.includes(t), t);
  }
});

test('12. 제목+상태줄형 텍스트 출력은 file:line ID 제목, ID 없으면 옛 모양', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'picks-headed-cli-'));
  const todo = path.join(home, 'TODO.md');
  fs.writeFileSync(todo, HEADED);
  const text = autopilotCommand(['picks'], {todo}, {home, by: '사람', deps: {}});
  assert.match(text, new RegExp(`^  ${todo}:4 XYZ-TODO-001 좋은 새 일감$`, 'm'));
  assert.match(text, new RegExp(`^  ${todo}:34 아이디 없는 제목$`, 'm'));
  assert.match(text, new RegExp(`^  ${todo}:25 XYZ-TODO-004 새 후보$`, 'm'));
  assert.match(text, /\(가\) 일감 후보 3건/);
});

test('13. 두 형식 섞임: ### 소제목 아래 체크박스·묶음 안 울타리·CRLF', () => {
  const good = name => `- [ ] **${name}** [밤 허용] — Why: 이유\n  - 확인: 끝`;
  // 옛 꼴: ### 소제목 아래 0칸 체크박스는 그대로 읽는다(소제목은 상태 줄이 없어 항목 아님).
  assert.deepEqual(headedRun(['## 지금', '### 소제목', good('옛 항목'), '### 다른 소제목', '', good('옛 항목2')].join('\n')).picks,
    [{file: '/f.md', line: 3, title: '옛 항목'}, {file: '/f.md', line: 7, title: '옛 항목2'}]);
  // 묶음 안 울타리: 안쪽 상태·태그는 무시하고, 닫힌 뒤의 칸은 같은 묶음으로 읽는다.
  const fenced = ['### XYZ-TODO-020 - 울타리 묶음', '```', '- 상태: DONE', '- 태그: [밤 허용 후보]', '```',
    '- 상태: TODO', '- 태그: [밤 허용]', '- 배경: Why: 이유', '- 다음 액션: 확인: 끝'];
  assert.deepEqual(headedRun(fenced.join('\n')).picks.map(x => x.id), ['XYZ-TODO-020']);
  // 울타리 밖 예시 묶음 전체는 항목이 아니다.
  assert.deepEqual(headedRun(['```', ...fenced, '```'].join('\n')).picks, []);
  // 여러 상태 줄 중 하나라도 TODO가 아니면 뺀다.
  assert.deepEqual(headedRun([...fenced, '- 상태: DONE'].join('\n')).picks, []);
  for (const eol of ['\r\n', '\r']) {
    const r = headedRun(HEADED.split('\n').join(eol));
    assert.deepEqual(r.picks.map(x => x.line), [4, 10, 34], JSON.stringify(eol));
    assert.equal(r.candidates.length, 2);
  }
  // 옛 시험 글과 새 글을 한 파일에 이어도 각각 그대로다.
  const both = headedRun(TODO + '\n' + HEADED.replace('## 열린 항목', '## 지금 할 일'));
  assert.deepEqual(both.picks.map(x => x.id ?? x.title), ['좋은 일감', 'XYZ-TODO-001', 'MY-APP-TODO-12', '아이디 없는 제목']);
});

test('14. CLI: --todo 뒤 나열·--todo 반복 모두 두 파일을 읽고, --todo 없음·상대경로는 종료 2', () => {
  const f = fixture();
  const second = path.join(f.home, 'TODO-backlog.md');
  fs.writeFileSync(second, HEADED);
  const env = {...process.env, KADAN_HOME: f.home, KADAN_WINDOW: 'none'};
  delete env.TMUX;
  const cli = args => spawnSync(process.execPath, [CLI, 'autopilot', 'picks', ...args], {env, encoding: 'utf8'});
  const count = res => { assert.equal(res.status, 0, res.stderr); return JSON.parse(res.stdout).picks.length; };
  assert.equal(count(cli(['--todo', f.todo, second, '--json'])), 4);
  assert.equal(count(cli(['--todo', f.todo, '--todo', second, '--json'])), 4);
  assert.equal(count(cli(['--json', '--todo', f.todo, second])), 4);
  assert.equal(cli(['--todo', f.todo, 'TODO-backlog.md']).status, 2);
  assert.equal(cli([f.todo, second]).status, 2);
  assert.equal(cli(['--todo', f.todo, '']).status, 2); // 빈 나열 인자도 절대경로 아님
  assert.deepEqual(f.run({todo: f.todo, json: true}).picks.length, 1); // rest 없이 부르는 옛 경로
});

test('15. 태그 칸의 인라인 코드 스팬 안 표지는 예시라서 세지 않는다(양방향·긴 백틱·짝 없는 백틱)', () => {
  const item = tag => ['### XYZ-TODO-030 - 태그 칸 시험', '- 상태: TODO', `- 태그: ${tag}`,
    '- 배경: Why: 이유', '- 다음 액션: 확인: 끝'].join('\n');
  const where = tag => {
    const r = headedRun(item(tag));
    return r.picks.length ? '가' : r.candidates.length ? '다' : r.skipped.length ? '나' : '제외';
  };
  assert.equal(where('`예시 [밤 허용] 표시`'), '제외');
  assert.equal(where('[밤 허용] · `예시 [밤 허용 후보] 표시`'), '가');
  assert.equal(where('`[밤 허용]`'), '제외');
  assert.equal(where('[밤 허용] [밤 허용 후보]'), '다');
  assert.equal(where('``예시 `[밤 허용]` 표시``'), '제외'); // 두 백틱 스팬 안의 한 백틱도 스팬 안
  assert.equal(where('``예시 [밤 허용 후보]`` [밤 허용]'), '가');
  assert.equal(where('`짝 없는 백틱 [밤 허용]'), '가'); // 닫히지 않은 백틱은 뒤 실제 표지를 삼키지 않는다
  assert.equal(where('`a` [밤 허용 후보] `b`'), '다'); // 스팬 사이의 실제 표지
});
