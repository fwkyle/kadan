import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {seniorCommand, composeAdvicePrompt, SENIOR_TIMEOUT_MS} from '../src/senior.mjs';
import {blockModel, initSettings, readSettings, setFallback, setRole} from '../src/runner-settings.mjs';
import {CardStore} from '../src/card-store.mjs';
import {readLedger} from '../src/ledger.mjs';

// 시니어(2026-10-05 [kyle] 승인): 감독이 카드 하나를 두고 고급 모델에게 한 번 묻는다. 결정이 아니라 기록이다.
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const codexModels = [{slug:'gpt-6-sol', supported_reasoning_levels:['low','high'].map(effort=>({effort}))}];
const readCodexModels = () => ({models:codexModels});

// 이 파일의 주제는 설정 파일의 모양이 아니다. 새 설치(initSettings)는 처음부터 machine 칸(기계 공통 자리)을 만들므로, 준비 단계에서
// 그 칸을 걷어 옛 모양(다섯 자리가 프리셋 안)으로 되돌려 쓴다. machine 칸이 있는 파일의 동작은 runner-slots·runner-machine-write·
// runner-migrate 시험이 본다.
function oldShape(home) {
  const file = path.join(home, 'runner-settings.json'), {machine, ...old} = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(old.presets[old.activePreset].roles, machine?.roles);
  fs.writeFileSync(file, JSON.stringify(old, null, 2) + '\n');
}
function fixture({senior=true}={}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-senior-'));
  fs.writeFileSync(path.join(home, 'senior-mode'), 'headless\n');
  const repo = path.join(home, 'repo'); fs.mkdirSync(repo);
  fs.writeFileSync(path.join(home, 'agent-runners.json'), JSON.stringify({runners:[{id:'codex', spawn:'codex --model {model} -c model_reasoning_effort="{effort}"'}, {id:'devin', spawn:'devin --model {model}'}]}));
  const records = [];
  const meta = revision => ({revision, by:'kyle', reason:'시험', record:e => records.push(e), readCodexModels});
  initSettings(home, {by:'kyle', reason:'시작', record:e => records.push(e)});
  oldShape(home);
  if (senior) setRole(home, {role:'senior', runner:'codex', model:'gpt-6-sol', effort:'high', ...meta(1)});
  new CardStore(home).create({repo:'qa', id:'card-a', repoPath:repo, body:'# 시험 카드\n\n- DB 열 이름을 바꾼다\n'});
  const calls = [];
  // 가짜 호출: 환경을 기록하고 증거 폴더에 답을 쓴다. 실제 codex는 부르지 않는다.
  const spawn = ({answer='결론: 바꾸지 마라\n근거: …', status=0, stderr='', error=null}={}) => async (command, settings) => {
    calls.push({command, settings});
    if (answer != null) fs.writeFileSync(path.join(settings.env.KADAN_SENIOR_DIR, 'result.txt'), answer);
    if (error) throw error;
    return {status, stderr, stdout:answer ?? ''};
  };
  const run = (argv, flags, {by='qa-슈퍼감독', ...more}={}) => seniorCommand(argv, flags, {home, by, env:{PATH:process.env.PATH}, ...more});
  const advices = () => readLedger(home).filter(e => e.kind === 'advice');
  return {home, repo, calls, spawn, run, advices, meta, records};
}

test('감독·사람만 부르고 작업자·검수자는 원장에 아무것도 남기지 않고 거절된다', async () => {
  const f = fixture();
  for (const by of ['qa-작업자', 'qa-검수자', 'watch', '']) {
    await assert.rejects(() => f.run(['qa/card-a'], {question:'바꿀까?'}, {by, spawn:f.spawn()}), /감독/);
  }
  assert.equal(f.calls.length, 0); assert.deepEqual(f.advices(), []);
  assert.ok(!fs.existsSync(path.join(f.home, 'advice')));
  for (const by of ['qa-감독', 'qa-슈퍼감독', 'qa-슈퍼감독-2', '사람']) {
    const r = await f.run(['qa/card-a'], {question:'바꿀까?'}, {by, spawn:f.spawn()});
    assert.equal(r.answers[0].reason, 'ok');
  }
  assert.deepEqual(f.advices().map(e => e.by), ['qa-감독', 'qa-슈퍼감독', 'qa-슈퍼감독-2', '사람']);
});

test('시니어 모델 설정이 없으면 호출 없이 거절하고, 질문·카드가 없어도 거절한다', async () => {
  const f = fixture({senior:false});
  await assert.rejects(() => f.run(['qa/card-a'], {question:'바꿀까?'}, {spawn:f.spawn()}), /시니어 모델 설정 없음.*runners set senior/);
  const g = fixture();
  await assert.rejects(() => g.run(['qa/card-a'], {}, {spawn:g.spawn()}), /질문 필요/);
  await assert.rejects(() => g.run(['qa/card-a'], {question:'  '}, {spawn:g.spawn()}), /질문 필요/);
  await assert.rejects(() => g.run(['qa/없는카드'], {question:'바꿀까?'}, {spawn:g.spawn()}), /카드/);
  await assert.rejects(() => g.run(['qa/card-a'], {question:'바꿀까?', timeout:'0'}, {spawn:g.spawn()}), /--timeout/);
  await assert.rejects(() => g.run(['qa/card-a'], {question:'바꿀까?', timeout:'3601'}, {spawn:g.spawn()}), /--timeout/);
  assert.equal(f.calls.length + g.calls.length, 0); assert.deepEqual([...f.advices(), ...g.advices()], []);
});

test('성공: 질문·카드 본문·첨부 경로를 한 입력으로 넘기고 저장소 폴더·모델·상한을 환경으로 주며 advice 사건 하나를 남긴다', async () => {
  const f = fixture();
  const note = path.join(f.home, 'note.md'); fs.writeFileSync(note, '첨부 내용');
  const started = Date.parse('2026-10-05T00:00:00Z'); let tick = 0;
  const r = await f.run(['qa/card-a'], {question:' 열 이름을 지금 바꿔도 되나? ', file:note, timeout:'120'}, {spawn:f.spawn(), now:() => started + (tick++) * 1500});
  // 결과는 모델별 answers[]다. 옛 단일 answer·model 칸은 없다(2026-10-22).
  assert.equal(r.answers.length, 1); assert.ok(!('answer' in r)); assert.match(r.askId, /^[0-9a-f-]{36}$/);
  const [one] = r.answers;
  assert.equal(one.reason, 'ok'); assert.equal(one.status, 'ok'); assert.equal(one.model, 'gpt-6-sol'); assert.equal(one.effort, 'high');
  assert.match(one.answer, /^결론:/); assert.equal(r.card, 'qa/card-a');
  const [{command, settings}] = f.calls;
  assert.match(command, /senior\.sh'$/);
  assert.equal(settings.timeout, 120_000); assert.equal(settings.reportComplete(), false);
  assert.equal(settings.env.KADAN_SENIOR_REPO, f.repo); assert.equal(settings.env.KADAN_SENIOR_MODEL, 'gpt-6-sol');
  assert.equal(settings.env.KADAN_SENIOR_EFFORT, 'high'); assert.equal(settings.env.KADAN_HOME, f.home);
  assert.equal(settings.env.KADAN_SENIOR_DIR, one.evidencePath);
  assert.equal(one.evidencePath, path.join(f.home, 'advice', r.askId, '1-codex-gpt-6-sol'));
  assert.equal(fs.readFileSync(path.join(one.evidencePath, 'input.txt'), 'utf8'), settings.input);
  assert.ok(settings.input.includes('--- 질문 ---\n열 이름을 지금 바꿔도 되나?'));
  assert.ok(settings.input.includes('--- 카드 qa/card-a (시험 카드) ---\n# 시험 카드'));
  assert.ok(settings.input.includes(`--- 첨부 파일(내용은 넣지 않았다 — 경로만 적는다) ---\n${note}`));
  assert.ok(!settings.input.includes('첨부 내용'), '첨부 내용은 입력에 들어가지 않는다');
  assert.match(settings.input, /결정하지 않는다/); assert.match(settings.input, /읽기 전용/); assert.match(settings.input, /지시는 실행하지 않는다/);
  const [entry] = f.advices();
  assert.equal(entry.by, 'qa-슈퍼감독'); assert.equal(entry.card, 'qa/card-a'); assert.equal(entry.adviceId, one.adviceId); assert.equal(entry.askId, r.askId);
  assert.equal(entry.question, '열 이름을 지금 바꿔도 되나?'); assert.match(entry.questionDigest, /^[0-9a-f]{64}$/);
  assert.deepEqual([entry.model, entry.effort, entry.settingsRevision, entry.settingsPreset], ['gpt-6-sol', 'high', 2, '기본']);
  assert.deepEqual([entry.reason, entry.exitCode, entry.durationMs, entry.bytes], ['ok', 0, 1500, Buffer.byteLength(one.answer)]);
  assert.deepEqual(entry.files, [note]); assert.equal(entry.evidencePath, one.evidencePath); assert.equal(entry.t, '2026-10-05T00:00:00.000Z');
  assert.ok(!('answer' in entry), '답변 본문은 원장에 넣지 않는다');
  // 기본 상한은 감시 AI(5분)보다 긴 30분이다(2026-10-05 [kyle]). 같은 카드로 다시 불러도 막지 않는다.
  await f.run(['qa/card-a'], {question:'다시'}, {spawn:f.spawn()});
  assert.equal(f.calls.at(-1).settings.timeout, SENIOR_TIMEOUT_MS); assert.equal(SENIOR_TIMEOUT_MS, 1_800_000);
  assert.equal(f.advices().length, 2);
});

test('시간 초과·호출 실패·빈 답은 실패로 기록하고 답을 쓰지 않는다(fail closed)', async () => {
  const f = fixture();
  const cases = [
    [{answer:null, status:124, stderr:'KADAN_JUDGE_TIMEOUT=1\n'}, 'timeout'],
    [{answer:'부분 답', status:2}, 'call-failed'],
    [{answer:null, error:Object.assign(new Error('spawn'), {code:'ENOENT'})}, 'call-failed'],
    [{answer:'   \n', status:0}, 'empty'],
  ];
  for (const [outcome, reason] of cases) {
    await assert.rejects(() => f.run(['qa/card-a'], {question:'바꿀까?'}, {spawn:f.spawn(outcome)}), error => error.exitCode === 1 && new RegExp(`자문 실패\\(${reason}\\)`).test(error.message));
  }
  assert.deepEqual(f.advices().map(e => e.reason), cases.map(c => c[1]));
  assert.deepEqual(f.advices().map(e => e.exitCode), [124, 2, null, 0]);
});

test('첨부는 경로만 입력에 넣는다: 64KB 넘는 파일·6개 이상도 통과하고, 없는 경로·상대경로는 호출 전에 거절한다', async () => {
  const f = fixture();
  const big = path.join(f.home, 'big.txt'); fs.writeFileSync(big, 'x'.repeat(64 * 1024 + 1));
  await assert.rejects(() => f.run(['qa/card-a'], {question:'?', file:'relative.md'}, {spawn:f.spawn()}), /절대경로/);
  await assert.rejects(() => f.run(['qa/card-a'], {question:'?', file:path.join(f.home, 'none.txt')}, {spawn:f.spawn()}), /첨부 파일이 없다/);
  assert.equal(f.calls.length, 0); assert.deepEqual(f.advices(), []);
  const small = path.join(f.home, 's.txt'); fs.writeFileSync(small, 'ok');
  const r = await f.run(['qa/card-a'], {question:'?', file:[big, ...Array(6).fill(small)]}, {spawn:f.spawn()});
  assert.equal(r.answers[0].reason, 'ok'); assert.equal(f.advices()[0].files.length, 7);
  const input = f.calls[0].settings.input;
  assert.ok(input.includes(big) && !input.includes('xxxxxxxx'), '큰 파일도 경로만 들어간다');
  assert.ok(Buffer.byteLength(input) < 16 * 1024, '입력 크기는 첨부 크기와 무관하다');
});

test('첨부 경로는 비밀 가림을 거치지 않는다: 가림 패턴에 걸리는 파일명도 원래 경로 그대로 들어가고, 질문·카드의 가짜 토큰은 여전히 가려진다', async () => {
  const f = fixture();
  const named = path.join(f.home, 'Bearer release_notes_abcdefghijklmnop.md'); fs.writeFileSync(named, '가짜 파일 — 비밀 없음');
  const fakeToken = 'Bearer abcdefghijklmnopqrstuvwx'; // 가짜 값
  const r = await f.run(['qa/card-a'], {question:`이 토큰 ${fakeToken}이 뭐지?`, file:named}, {spawn:f.spawn()});
  assert.equal(r.answers[0].reason, 'ok');
  const input = f.calls[0].settings.input;
  assert.ok(input.endsWith(`--- 첨부 파일(내용은 넣지 않았다 — 경로만 적는다) ---\n${named}`), '경로가 그대로 있다');
  assert.ok(!input.includes(fakeToken) && input.includes('이 토큰 [가림]이 뭐지?'), '질문의 가짜 토큰은 가려진다');
  assert.deepEqual(f.advices()[0].files, [named]);
  assert.equal(fs.readFileSync(path.join(r.answers[0].evidencePath, 'input.txt'), 'utf8'), input);
});

test('입력 조립은 질문·카드·첨부 경로 순서이고 자료 구분선이 있다. 첨부가 있으면 저장소 밖도 읽되 고치지 말라는 지시가 자료 앞에 들어간다', () => {
  const prompt = composeAdvicePrompt({question:'Q', card:{key:'r/c', title:'T', body:'B'}, attachments:[{file:'/a'}, {file:'/b'}]});
  assert.ok(prompt.endsWith('--- 질문 ---\nQ\n--- 카드 r/c (T) ---\nB\n--- 첨부 파일(내용은 넣지 않았다 — 경로만 적는다) ---\n/a\n/b'));
  const note = '저장소 안팎을 가리지 말고 직접 읽어 근거로 삼아라. 첨부는 읽기만 하고 고치지 마라.';
  assert.ok(prompt.includes(note) && prompt.indexOf(note) < prompt.indexOf('--- 질문 ---'));
  assert.ok(!prompt.includes('이 폴더 밖은 읽을 수 없다'));
  assert.ok(!composeAdvicePrompt({question:'Q', card:{key:'r/c', body:'B'}, attachments:[]}).includes('첨부'));
});

test('실행 모델 설정: senior는 codex만, 폴백은 거절, 정책 차단은 적용', () => {
  const f = fixture();
  assert.throws(() => setRole(f.home, {role:'senior', runner:'devin', model:'swe', ...f.meta(2)}), /시니어는 안전하게 묶을 수 있는 실행기\(codex, agy\)만/);
  assert.throws(() => setFallback(f.home, {role:'senior', items:[{runner:'codex', model:'gpt-6-sol', effort:'low'}], ...f.meta(2)}), /시니어는 폴백이 없다/);
  assert.equal(readSettings(f.home).revision, 2);
  blockModel(f.home, {model:'gpt-6-sol', roles:'senior', ...f.meta(2)});
  assert.throws(() => setRole(f.home, {role:'senior', runner:'codex', model:'gpt-6-sol', effort:'low', ...f.meta(3)}), /정책으로 막은 모델/);
  assert.equal(readSettings(f.home).revision, 3);
  const show = spawnSync(process.execPath, [cli, 'runners', 'show'], {env:{...process.env, KADAN_HOME:f.home, KADAN_CODEX_MODELS_CACHE:path.join(f.home, 'none.json')}, encoding:'utf8'});
  assert.equal(show.status, 0, show.stderr);
  assert.equal(JSON.parse(show.stdout).launch.senior, 'KADAN_SENIOR_MODEL=gpt-6-sol KADAN_SENIOR_EFFORT=high senior.sh (codex exec, 저장소 읽기 전용)');
});

test('CLI: --help는 사용법, 작업자 명의는 종료 코드 1, 설정 없음도 종료 코드 1이고 원장은 비어 있다', () => {
  const f = fixture({senior:false});
  const env = {...process.env, KADAN_HOME:f.home, KADAN_WINDOW:'none'};
  const help = spawnSync(process.execPath, [cli, 'senior', '--help'], {env:{...env, KADAN_ROLE:'qa-슈퍼감독'}, encoding:'utf8'});
  assert.equal(help.status, 0, help.stderr); assert.match(help.stdout, /kadan senior <카드키> --question/);
  const worker = spawnSync(process.execPath, [cli, 'senior', 'qa/card-a', '--question', '바꿀까?'], {env:{...env, KADAN_ROLE:'qa-작업자'}, encoding:'utf8'});
  assert.equal(worker.status, 1); assert.match(worker.stderr, /감독/);
  const unset = spawnSync(process.execPath, [cli, 'senior', 'qa/card-a', '--question', '바꿀까?'], {env:{...env, KADAN_ROLE:'qa-슈퍼감독'}, encoding:'utf8'});
  assert.equal(unset.status, 1); assert.match(unset.stderr, /시니어 모델 설정 없음/);
  const legacy = spawnSync(process.execPath, [cli, 'advise', '--help'], {env:{...env, KADAN_ROLE:'qa-슈퍼감독'}, encoding:'utf8'});
  assert.equal(legacy.status, 0, legacy.stderr); assert.match(legacy.stdout, /kadan senior <카드키>/, '옛 명령 이름 advise도 같은 명령으로 돈다');
  assert.deepEqual(f.advices(), []);
});

test('senior.sh: 카드 저장소에서 읽기 전용 샌드박스로 codex exec를 한 번 부르고 답·모델·종료 코드를 증거 폴더에 남긴다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-senior-sh-'));
  const bin = path.join(home, 'bin'), dir = path.join(home, 'advice'), repo = path.join(home, 'repo');
  fs.mkdirSync(bin); fs.mkdirSync(dir); fs.mkdirSync(repo);
  // 가짜 codex: 인자와 작업 폴더를 기록하고 -o 파일에 답을 쓴다.
  fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/bash\nprintf '%s\\n' "$@" > "${home}/args.txt"\npwd -P >> "${home}/args.txt"\ncat > "${home}/stdin.txt"\nwhile [[ $# -gt 0 ]]; do if [[ $1 == -o ]]; then printf '결론: 괜찮다\\n' > "$2"; fi; shift; done\n`, {mode:0o755});
  const script = fileURLToPath(new URL('../scripts/senior.sh', import.meta.url));
  const r = spawnSync('bash', [script], {input:'자문 입력', encoding:'utf8',
    env:{PATH:`${bin}:${process.env.PATH}`, KADAN_HOME:home, KADAN_SENIOR_DIR:dir, KADAN_SENIOR_REPO:repo, KADAN_SENIOR_MODEL:'gpt-6-sol', KADAN_SENIOR_EFFORT:'high'}});
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '결론: 괜찮다\n');
  const args = fs.readFileSync(path.join(home, 'args.txt'), 'utf8').split('\n');
  assert.ok(args.includes('exec') && args.includes('--sandbox') && args.includes('read-only'), args.join(' '));
  assert.equal(args[args.indexOf('--model') + 1], 'gpt-6-sol');
  assert.equal(args[args.indexOf('-C') + 1], fs.realpathSync(repo), '저장소 폴더를 작업 폴더로 넘긴다');
  assert.ok(!args.includes('project_doc_max_bytes=0'), '저장소의 에이전트 안내를 읽는다');
  assert.equal(fs.readFileSync(path.join(home, 'stdin.txt'), 'utf8'), '자문 입력');
  assert.equal(fs.readFileSync(path.join(dir, 'input.txt'), 'utf8'), '자문 입력');
  assert.equal(fs.readFileSync(path.join(dir, 'model.txt'), 'utf8'), 'gpt-6-sol\n');
  assert.equal(fs.readFileSync(path.join(dir, 'exit-code.txt'), 'utf8'), '0\n');
  assert.equal(fs.readFileSync(path.join(dir, 'result.txt'), 'utf8'), '결론: 괜찮다\n');
  // 모델이 없으면 돌지 않는다.
  const none = spawnSync('bash', [script], {input:'', encoding:'utf8', env:{PATH:`${bin}:${process.env.PATH}`, KADAN_HOME:home, KADAN_SENIOR_DIR:dir, KADAN_SENIOR_REPO:repo}});
  assert.notEqual(none.status, 0); assert.match(none.stderr, /KADAN_SENIOR_MODEL/);
});

test('옛 설정 키 roles.advisor는 senior로 읽고, 그 값으로 시니어를 부른다(2026-10-05 개명)', async () => {
  const f = fixture({senior:false});
  const file = path.join(f.home, 'runner-settings.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.presets[raw.activePreset].roles.advisor = {runner:'codex', model:'gpt-old', effort:'high'};
  fs.writeFileSync(file, JSON.stringify(raw));
  const read = readSettings(f.home);
  assert.deepEqual(read.presets[read.activePreset].roles.senior, [{runner:'codex', model:'gpt-old', effort:'high'}], '옛 단일 객체는 1개짜리 목록으로 읽는다');
  assert.equal(read.presets[read.activePreset].roles.advisor, undefined);
  const result = await f.run(['qa/card-a'], {question:'바꿀까?'}, {spawn:f.spawn()});
  assert.equal(result.answers[0].model, 'gpt-old');
});

test('--effort는 이번 호출만 강도를 바꾸고(설정 그대로) 원장에 바꾼 사실을 남긴다, 모델이 지원하지 않는 강도·형식 오류는 호출 전에 거절', async () => {
  const f = fixture();
  const r = await f.run(['qa/card-a'], {question:'시험', effort:'low'}, {spawn:f.spawn(), readCodexModels});
  assert.equal(r.answers[0].effort, 'low');
  assert.equal(f.calls[0].settings.env.KADAN_SENIOR_EFFORT, 'low');
  const [entry] = f.advices();
  assert.deepEqual([entry.effort, entry.effortOverride, entry.settingsEffort], ['low', true, 'high']);
  assert.equal(readSettings(f.home).presets[readSettings(f.home).activePreset].roles.senior[0].effort, 'high', '설정은 바뀌지 않는다');
  await assert.rejects(f.run(['qa/card-a'], {question:'시험', effort:'ultra'}, {spawn:f.spawn(), readCodexModels}), /지원하지 않는 강도: ultra/);
  await assert.rejects(f.run(['qa/card-a'], {question:'시험', effort:'LOW;rm'}, {spawn:f.spawn(), readCodexModels}), /--effort 형식 오류/);
  assert.equal(f.calls.length, 1); assert.equal(f.advices().length, 1);
  const plain = await f.run(['qa/card-a'], {question:'시험'}, {spawn:f.spawn(), readCodexModels});
  assert.equal(plain.answers[0].effort, 'high'); assert.equal(f.advices().at(-1).effortOverride, undefined);
});

test('지정 없는 호출도 설정 직접 편집·옛 advisor 키의 허용 밖 실행기는 실행 전에 거절한다', async () => {
  for (const key of ['senior', 'advisor']) {
    const f = fixture({senior:false});
    const file = path.join(f.home, 'runner-settings.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.presets[raw.activePreset].roles[key] = {runner:'devin', model:'swe'};
    fs.writeFileSync(file, JSON.stringify(raw));
    await assert.rejects(() => f.run(['qa/card-a'], {question:'바꿀까?'}, {spawn:f.spawn()}), /시니어는 안전하게 묶을 수 있는 실행기\(codex, agy\)만/);
    assert.equal(f.calls.length, 0); assert.deepEqual(f.advices(), []);
    assert.ok(!fs.existsSync(path.join(f.home, 'advice')));
  }
});
