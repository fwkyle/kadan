// Why: 서버 손실 뒤 옛 첫 프롬프트를 재전송하지 않고, 확인된 같은 대화만 이어 연다.
import fs from 'node:fs';
import path from 'node:path';
import {commandWords, splitEnvPrefix} from './ai-identity.mjs';
import {dedupeResumeCommand, quoteEnvPrefix, quoteWord, serializeWords} from './codex-option-merge.mjs';

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const CONFIG_DIR = 'CLAUDE_CONFIG_DIR=';
const WEEK = 7 * 24 * 60 * 60 * 1000;
// 값 개수가 확실한 옵션만 보존한다. 가변 개수·선택 값·실행 방식 변경 옵션은 자동 복원하지 않는다.
const OPTIONS = {
  claude: {
    value: new Set(['--model', '--effort', '--agent', '--name', '-n', '--permission-mode',
      '--append-system-prompt', '--system-prompt', '--settings', '--setting-sources']),
    flag: new Set(['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions',
      '--verbose', '--strict-mcp-config']),
  },
  codex: {
    value: new Set(['--model', '-m', '-c', '--config', '--profile', '-p', '--sandbox', '-s',
      '--ask-for-approval', '-a', '--enable', '--disable']),
    flag: new Set(['--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust',
      '--no-alt-screen', '--search', '--strict-config']),
  },
};

// env: 맨 앞 환경 변수 대입을 값만 인용해 다시 쓴 글(없으면 빈 글). 안전하게 읽지 못하면 명령 전체를 거절한다.
export function parseRestoreCommand(command) {
  const {prefix, rest} = splitEnvPrefix(command);
  const env = quoteEnvPrefix(prefix), words = commandWords(rest);
  const harness = words?.[0]?.split('/').pop()?.replace(/^kadan-/, '');
  const spec = OPTIONS[harness];
  if (!env || !spec) throw new Error('복원 명령의 실행기·인자 경계 불명');
  let args = words.slice(1), id = null;
  if (harness === 'codex') {
    if (args[0] !== 'resume' || !UUID.test(args[1] ?? '')) {
      throw new Error('codex 명령에 명시적인 resume ID 없음');
    }
    id = args[1];
    args = args.slice(2);
  }
  const options = [];
  let prompts = 0;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--') {
      if (prompts || args.length - i - 1 > 1) throw new Error('첫 프롬프트 경계 불명');
      break;
    }
    if (!token.startsWith('-')) {
      if (++prompts > 1) throw new Error('첫 프롬프트 경계 불명');
      continue;
    }
    const eq = token.startsWith('--') ? token.indexOf('=') : -1;
    const name = eq > 0 ? token.slice(0, eq) : token;
    if (harness === 'claude' && ['--resume', '-r'].includes(name)) {
      const ref = eq > 0 ? token.slice(eq + 1) : args[++i];
      if (id || !UUID.test(ref ?? '')) throw new Error('Claude resume ID 불명 또는 중복');
      id = ref;
    } else if (spec.value.has(name)) {
      const value = eq > 0 ? token.slice(eq + 1) : args[++i];
      if (!value || value.startsWith('-')) throw new Error('옵션 값 불명');
      options.push(name, value);
    } else if (eq < 0 && spec.flag.has(name)) options.push(name);
    else throw new Error('값 개수를 확인하지 못한 옵션');
  }
  // 셸처럼 같은 이름은 뒤의 값이 이긴다. 대화 폴더를 찾는 데만 쓰고 어디에도 알리지 않는다.
  const configDir = harness === 'claude'
    ? commandWords(prefix).findLast(word => word.startsWith(CONFIG_DIR))?.slice(CONFIG_DIR.length) : undefined;
  return {executable: words[0], harness, options, id, env: env.map(item => item.text).join(' '),
    ...(configDir === undefined ? {} : {configDir})};
}

// 파일 전체를 메모리에 올리지 않는다. 표시는 청크 경계를 넘어도 찾는다. 원문은 반환·기록하지 않는다.
function containsMarker(file, marker) {
  const fd = fs.openSync(file, 'r');
  const bytes = Buffer.alloc(64 * 1024), needle = Buffer.from(marker);
  let tail = Buffer.alloc(0);
  try {
    for (;;) {
      const length = fs.readSync(fd, bytes, 0, bytes.length, null);
      if (!length) return false;
      const chunk = Buffer.concat([tail, bytes.subarray(0, length)]);
      if (chunk.includes(needle)) return true;
      tail = Buffer.from(chunk.subarray(Math.max(0, chunk.length - needle.length + 1)));
    }
  } finally { fs.closeSync(fd); }
}

const NO_MATCH = '역할 표시가 있는 Claude 대화 없음', UNREADABLE = 'Claude 대화 폴더 조회 실패';
const absent = error => ['ENOENT', 'ENOTDIR'].includes(error.code);

// 띄울 때 CLAUDE_CONFIG_DIR을 준 역할의 대화는 그 폴더의 projects에 있다. 함께 찾아볼 대화 폴더를 돌려준다(읽기만 한다).
// 절대 경로이고, 값 폴더부터 대화 폴더까지 링크가 아닌 실제 폴더이며 모두 지금 사용자 소유여야 한다. 하나라도 아니면 거절한다:
// 기본 폴더의 대화만 보고 이으면 다른 계정의 대화를 고를 수 있다. 기본 폴더와 같은 곳이거나 아직 대화가 없으면 null이다.
// 확인을 모두 마친 뒤에 기본 폴더와 같은 곳인지 본다: 먼저 보면 기본 폴더로 가는 링크·타인 소유 폴더가 확인을 건너뛴다.
// 오류 글에 값(경로)을 싣지 않는다.
function configProjectDir({configDir, projectsDir, slug, uid}) {
  // 끝에 `/`나 `/.`이 붙은 경로는 lstat이 링크를 따라간다. 점 조각은 거절하고, 끝·겹친 슬래시는 정리한 경로로 본다.
  const dotted = configDir.split('/').some(part => part === '.' || part === '..');
  if (!path.isAbsolute(configDir) || dotted) throw new Error(NO_MATCH);
  const top = path.resolve(configDir), projects = path.join(top, 'projects');
  for (const dir of [top, projects, path.join(projects, slug)]) {
    let st;
    try { st = fs.lstatSync(dir); }
    catch (error) {
      if (absent(error) && dir !== top) return null;
      throw new Error(absent(error) ? NO_MATCH : UNREADABLE);
    }
    if (!st.isDirectory() || st.uid !== uid) throw new Error(NO_MATCH);
  }
  const real = dir => { try { return fs.realpathSync(dir); } catch { return null; } };
  return real(projects) === real(projectsDir) ? null : path.join(projects, slug);
}

function matchesIn(dir, {start, now, since}) {
  let names;
  try { names = fs.readdirSync(dir); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new Error(UNREADABLE);
  }
  const matches = [];
  for (const name of names) {
    if (!name.endsWith('.jsonl') || !UUID.test(name.slice(0, -6))) continue;
    const file = path.join(dir, name), st = fs.lstatSync(file);
    if (!st.isFile() || st.mtimeMs < Math.max(now - WEEK, since) || st.mtimeMs > now) continue;
    if (containsMarker(file, `수신 역할: ${start.role};`)) {
      matches.push({id: name.slice(0, -6), path: file, mtime: st.mtimeMs});
    }
  }
  return matches;
}

export function findClaudeRestore({start, projectsDir, now, configDir, uid = process.getuid()}) {
  const since = Date.parse(start.t);
  if (!Number.isFinite(since)) throw new Error('마지막 시작 시각 불명');
  const slug = start.cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const extra = configDir === undefined ? null : configProjectDir({configDir, projectsDir, slug, uid});
  const matches = matchesIn(path.join(projectsDir, slug), {start, now, since});
  if (extra) {
    // 파일 오류의 원문에는 경로(값)가 들어 있다. 정해진 문구로만 던진다.
    try { matches.push(...matchesIn(extra, {start, now, since})); } catch { throw new Error(UNREADABLE); }
  }
  if (matches.length !== 1) throw new Error(matches.length ? 'Claude 일치 대화 둘 이상' : NO_MATCH);
  return matches[0];
}

export function restoreCommand({start, projectsDir, now = Date.now(), uid}) {
  try {
    if (!start.cwd || !fs.statSync(start.cwd).isDirectory()) throw new Error('작업 폴더 없음');
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw new Error('작업 폴더 없음');
    throw error;
  }
  const parsed = parseRestoreCommand(start.cmd);
  const transcript = !parsed.id ? findClaudeRestore({start, projectsDir, now, configDir: parsed.configDir, uid}) : null;
  const id = parsed.id ?? transcript.id;
  const head = parsed.harness === 'codex' ? ['resume', id] : ['--resume', id];
  const command = serializeWords([parsed.executable, ...head, ...parsed.options]);
  if (!command) throw new Error('복원 명령 직렬화 실패');
  // start의 실행기·모델 표시도 읽을 수 있게 평범한 낱말은 인용 없이 둔다. 맨 앞이 `=이름`인 낱말은 zsh가 명령 경로로 풀어 감싼다.
  const normalized = commandWords(dedupeResumeCommand(command));
  const readable = normalized.map(word => /^(?!=.)[\w./:@=-]+$/.test(word) ? word : quoteWord(word)).join(' ');
  // 앞붙임은 중복 걷기가 끝난 뒤 붙인다(dedupeResumeCommand는 둘째 낱말이 resume인 명령만 걷는다).
  // transcript는 원장에 경로로 남는다. CLAUDE_CONFIG_DIR을 준 명령이면 그 경로에 값이 들어 있을 수 있어 싣지 않는다.
  // hasEnv: 값이 든 명령이라 알림·원장의 수동 안내에는 싣지 않는다(finishServerRestore).
  return {command: parsed.env ? `${parsed.env} ${readable}` : readable, ...(parsed.env ? {hasEnv: true} : {}),
    ...(transcript && parsed.configDir === undefined ? {transcript} : {})};
}
