import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('시험 실행기는 파일별 상한으로 실행한다', () => {
  const source = fs.readFileSync(new URL('./run.mjs', import.meta.url), 'utf8');
  assert.match(source, /runTestFile\(/);
  assert.match(source, /FILE_TIMEOUT_MS/);
});

test('시험 홈에는 고정 tmp 경로를 쓰지 않는다', () => {
  const violations = [];
  for (const name of fs.readdirSync(new URL('./', import.meta.url))) {
    if (!name.endsWith('.test.mjs')) continue;
    const source = fs.readFileSync(new URL(name, import.meta.url), 'utf8');
    source.split('\n').forEach((line, i) => {
      if (/(?:KADAN_(?:LITE_)?HOME|\bhome)\s*[:=]\s*['"`]\/tmp\//i.test(line)) {
        violations.push(`${name}:${i + 1}`);
      }
    });
  }
  assert.deepEqual(violations, [], 'mkdtemp와 실행기의 TMPDIR를 사용한다');
});

// ---- 자식 환경을 새로 짜며 홈을 빠뜨린 자리(TODO:KDN-TODO-970) ----
// KADAN_HOME도 가짜 HOME도 없는 환경으로 띄운 자식은 계정의 ~/.kadan(운영 원장)으로 풀린다.
// 자식 프로세스 호출에 준 env 객체(그 자리에 적은 것과, 앞에서 const·let·var로 만든 것)만 본다. 펼침(...)이 있으면 물려받은 홈이 있다고 보고
// 넘어간다. 함수에 끼워 넣는 env, 다른 함수가 만들어 준 env, 이름을 바꾼 spawn은 보지 못한다.
const SPAWN = /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\(/g;
const CLOSE = {'(': ')', '{': '}', '[': ']'};
// at의 여는 괄호부터 짝이 맞는 닫는 괄호까지. 따옴표 글 안의 괄호는 세지 않는다.
function balanced(text, at) {
  const stack = [];
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || c === '"') {
      for (i++; i < text.length && text[i] !== c && text[i] !== '\n'; i++) if (text[i] === '\\') i++;
    } else if (CLOSE[c]) stack.push(CLOSE[c]);
    else if (c === stack.at(-1) && stack.pop() && !stack.length) return text.slice(at, i + 1);
  }
  return text.slice(at);
}
function envLiteral(source, start, call) {
  const inline = /\benv\s*:\s*\{/.exec(call);
  if (inline) return balanced(call, inline.index + inline[0].length - 1);
  const name = /\benv\s*:\s*([A-Za-z_$][\w$]*)\s*[,}]/.exec(call)?.[1] ?? (/[{,]\s*env\s*[,}]/.test(call) ? 'env' : null);
  if (!name) return null;
  const made = [...source.slice(0, start).matchAll(new RegExp(`\\b(?:const|let|var)\\s+${name.replaceAll('$', '\\$')}\\s*=\\s*\\{`, 'g'))].at(-1);
  return made ? balanced(source, made.index + made[0].length - 1) : null;
}
const hasHome = env => env.includes('...') || /\bKADAN_HOME\b/.test(env)
  || /\bHOME\b/.test(env.replace(/\bHOME\s*:\s*process\.env\.HOME\b/g, ''));
const homelessLines = source => [...source.matchAll(SPAWN)].flatMap(m => {
  const env = envLiteral(source, m.index, balanced(source, m.index + m[0].length - 1));
  return env === null || hasHome(env) ? [] : [source.slice(0, m.index).split('\n').length];
});

// 카단을 부르지 않아 홈이 필요 없는 자리만 파일 이름으로 적는다.
const HOMELESS_OK = {
  'helpers/run-guardian.mjs': '실행 폴더만 치우는 도우미다. 원장 모듈을 부르지 않고, 이 실행의 표지를 물려받지 않게 PATH만 준다',
};

test('자식 환경 검사: 홈을 빠뜨린 꼴만 잡는다', () => {
  const bad = ["spawnSync('x', [], {env: {PATH: process.env.PATH}})", "spawn('x', {env: {}})",
    "execFile('x', [f('(')], {cwd, env: {PATH, HOME: process.env.HOME}})",
    "const env = {PATH: '/bin'};\nspawnSync('x', [], {env, encoding: 'utf8'})",
    "const mine = {PATH: '/bin'};\nfork('x', {env: mine})"];
  const good = ["spawnSync('x', [], {env: {PATH, HOME: user}})", "spawnSync('x', [], {env: {PATH, KADAN_HOME: home}})",
    "spawnSync('x', [], {env: {...process.env, A: '1'}})", "spawnSync('x', [])", "spawnSync('x', [], {env: make()})",
    "const env = {PATH, HOME: user};\nspawnSync('x', [], {env})", "run({env: {}})",
    "function run(env = {}) { spawnSync('x', [], {env}); }"];
  for (const source of bad) assert.equal(homelessLines(source).length, 1, source);
  for (const source of good) assert.deepEqual(homelessLines(source), [], source);
});

test('시험이 새로 짠 자식 환경에는 KADAN_HOME이나 가짜 HOME이 있다', () => {
  const violations = [], unused = new Set(Object.keys(HOMELESS_OK));
  for (const name of fs.readdirSync(new URL('./', import.meta.url), {recursive: true}).map(String).sort()) {
    if (!name.endsWith('.mjs') || name === 'test-infrastructure.test.mjs') continue;
    const lines = homelessLines(fs.readFileSync(new URL(name, import.meta.url), 'utf8'));
    if (lines.length && Object.hasOwn(HOMELESS_OK, name)) unused.delete(name);
    else violations.push(...lines.map(line => `${name}:${line}`));
  }
  assert.deepEqual(violations, [], '자식 환경에 KADAN_HOME(임시 홈)이나 가짜 HOME을 준다');
  assert.deepEqual([...unused], [], '더는 걸리지 않는 예외는 지운다');
});
