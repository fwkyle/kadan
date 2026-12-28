#!/usr/bin/env node
// 재부팅·세션 유실 뒤 역할을 기억째 되살리기 위한 조사 도구.
// 읽기 전용이다. 아무것도 실행하지 않고 복구 명령만 출력한다.
//   사용: node scripts/recover-sessions.mjs [--since 2026-09-09] [--all] [--show-commands]
//   기본 출력은 요약(실행기·모델·강도·대화 ID·상태)뿐이다. 시작 명령 원문에는 토큰·프롬프트가 실릴 수 있어
//   `원래 <명령>`과 `복구>` 줄은 --show-commands를 줬을 때만 낸다.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {launchIdentityOf} from '../src/ai-identity.mjs';
import {conversationOf} from '../src/conversation-ref.mjs';
import {shellQuote} from '../src/mail-instructions.mjs';
import {describeCommand} from '../src/command-summary.mjs';
import {launchStart} from '../src/role-conversation.mjs';

const HOME = process.env.KADAN_HOME || path.join(os.homedir(), '.kadan');
const SESSIONS = path.join(os.homedir(), '.codex', 'sessions');
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf('--' + name); return i < 0 ? null : (args[i + 1] || true); };
const since = typeof flag('since') === 'string' ? flag('since') : '2000-01-01';
const showAll = args.includes('--all');
const showCommands = args.includes('--show-commands');

function die(message) { console.error('오류: ' + message); process.exit(1); }

// ── 원장 읽기: 원장 파일도 원장 폴더도 바꾸지 않는다 ──
// 보조 파일(-wal·-shm)이 남은 모양에 따라 여는 방법이 다르다. 어느 하나로 모두 열 수는 없다(tests/recover-sessions-wal.test.mjs).
//  - -wal 없음(정상 종료): macOS 기본 sqlite3 -readonly는 열지 못하고, node:sqlite의 readOnly는 -wal·-shm을 새로 만든다. immutable로 연다.
//  - 둘 다 있음(쓰는 중·강제 종료): immutable은 -wal에만 있는 줄을 놓친다. sqlite3 -readonly로 연다.
//  - -wal만 있음: sqlite3 -readonly도 -shm을 새로 만든다. 임시 사본을 떠서 읽는다.
const ROLE_EVENTS_SQL = `SELECT payload FROM events WHERE instr(payload, '"kind":"start"') > 0 ` +
  `OR instr(payload, '"kind":"stop"') > 0 ORDER BY rowid`;
const READ_ATTEMPTS = 3;

function keepRoleEvent(out, payload) {
  try { const e = JSON.parse(payload); if (e.kind === 'start' || e.kind === 'stop') out.push(e); } catch {}
}

// 읽는 사이 다른 프로세스가 원장을 바꿨는지 가리는 지문. 본 파일은 SQLite 헤더의 변경 횟수(changeCounter, 24~27번째 바이트)도 본다.
// 변경 횟수는 DELETE 저널용이다(쓰기·스키마 변경·VACUUM마다 는다). WAL 모드에서는 쓰기·체크포인트는 물론 스키마 변경·VACUUM에도
// 그대로일 수 있어, 그때의 변경은 파일 정보(size·mtimeNs·ctimeNs)로만 알아챈다.
function ledgerState(db) {
  const mark = (file) => {
    const s = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    return s ? [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':') : '';
  };
  const counter = Buffer.alloc(4);
  const fd = fs.openSync(db, 'r');
  try { fs.readSync(fd, counter, 0, 4, 24); } finally { fs.closeSync(fd); }
  // -shm은 읽기만 해도 내용이 바뀌므로 있는지만 본다.
  return { main: mark(db) + ':' + counter.toString('hex'), wal: mark(db + '-wal'), shm: fs.existsSync(db + '-shm') };
}

function readWithNode(location) {
  const out = [];
  const conn = new DatabaseSync(location, { readOnly: true });
  try { for (const row of conn.prepare(ROLE_EVENTS_SQL).iterate()) keepRoleEvent(out, row.payload); }
  finally { conn.close(); }
  return out;
}

function readWithCli(db) {
  const res = spawnSync('sqlite3', ['-readonly', '-cmd', '.timeout 5000', db, ROLE_EVENTS_SQL],
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error((res.stderr || '').trim() || 'sqlite3 종료 코드 ' + res.status);
  const out = [];
  for (const line of res.stdout.split('\n')) keepRoleEvent(out, line);
  return out;
}

// 사본을 쓰는 중 SIGINT·SIGTERM을 받으면 Node는 finally 없이 바로 죽어 사본이 남는다. 듣는 함수가 있으면 바로 죽지 않고,
// 읽기는 모두 동기라 finally가 사본을 지운 다음에야 그 함수가 불린다. 그때 같은 신호를 다시 보내 원래대로 끝난다.
// 직접 실행한 때(main)만 건다. import해 쓰는 쪽에는 듣는 함수를 남기지 않는다.
const SIGNALS = ['SIGINT', 'SIGTERM'];
const resend = (signal) => process.kill(process.pid, signal);
function holdSignals() {
  for (const signal of SIGNALS) if (!process.listeners(signal).includes(resend)) process.once(signal, resend);
}
async function releaseSignals() {
  // 신호는 이벤트 루프가 돌아야 전달된다. 두 번 넘겨야 그 사이에 신호를 확인하는 단계가 반드시 한 번 들어간다.
  await new Promise((done) => setImmediate(() => setImmediate(done)));
  for (const signal of SIGNALS) process.off(signal, resend);
}

// 원장 사본에는 시작 명령·우편 기록이 들어 있다. 본인만 읽는 폴더에 두고 어떻게 끝나든 지운다.
function readFromCopy(db, assertUnchanged) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-recover-'));
  try {
    const copy = path.join(dir, 'kadan.sqlite');
    for (const suffix of ['', '-wal']) {
      fs.copyFileSync(db + suffix, copy + suffix, fs.constants.COPYFILE_FICLONE); // 복제가 안 되는 디스크면 일반 복사
      fs.chmodSync(copy + suffix, 0o600);
    }
    assertUnchanged();
    return readWithNode(copy);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// start·stop 사건을 저장 순서대로 모두 돌려준다. 읽는 사이 원장이 바뀌었으면 버리고 다시 판정하고, 안 바뀐 실패는 그대로 던진다.
// beforeCopy는 임시 사본을 뜨기 직전에 부른다.
export function readRoleEvents(file, beforeCopy = () => {}) {
  const db = fs.realpathSync(file); // -wal·-shm은 링크가 아니라 실제 파일 옆에 있다
  let failure;
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt += 1) {
    const before = ledgerState(db);
    const changed = () => JSON.stringify(ledgerState(db)) !== JSON.stringify(before);
    const moved = new Error('읽는 사이 원장이 바뀜');
    const assertUnchanged = () => { if (changed()) throw moved; };
    try {
      if (before.wal && before.shm) return readWithCli(db);
      if (before.wal) { beforeCopy(); return readFromCopy(db, assertUnchanged); }
      const out = readWithNode(pathToFileURL(db).href + '?mode=ro&immutable=1');
      assertUnchanged();
      return out;
    } catch (error) {
      if (error !== moved && !changed()) throw error; // 잠깐 생겼다 사라진 보조 파일도 바뀐 것으로 친다
      failure = error;
    }
  }
  throw new Error('원장이 계속 바뀌어 ' + READ_ATTEMPTS + '번 만에 멈춤. 마지막 원인: ' + reasonOf(failure));
}

// 파일 오류의 원문에는 임시 사본의 경로가 실리므로 종류만 낸다.
function reasonOf(error) { return error.syscall ? error.code + ' (' + error.syscall + ')' : error.message; }

// 역할마다 지금 세대를 실제로 띄운 start를 낸다. 살아 있는 역할에 kadan start를 다시 친 기록에는 명령이 없고 폴더·시각도 다르다.
// 띄운 기록이 없는 세대(stop 뒤나 PID가 바뀐 뒤의 명령 없는 start)는 마지막 start 그대로다. --since는 마지막 start의 시각으로 거른다.
function startRecords() {
  let out = [];
  const db = path.join(HOME, 'kadan.sqlite');
  if (fs.existsSync(db)) {
    try { out = readRoleEvents(db, holdSignals); } catch (error) { die('원장 읽기 실패: ' + reasonOf(error)); }
  }
  if (!out.some((e) => e.kind === 'start')) die('start 기록을 찾지 못했다(kadan.sqlite 없음 또는 start 없음). KADAN_HOME 을 확인하라: ' + HOME);
  const byRole = new Map();
  // 원장에 저장된 순서를 그대로 쓴다. 시각으로 정렬하면 시계가 되돌아간 때 stop이 뒤 start보다 늦어져, 끈 세대의 명령을 빌린다.
  for (const e of out) {
    if (!byRole.has(e.role)) byRole.set(e.role, []);
    byRole.get(e.role).push(e);
  }
  return [...byRole.values()].flatMap((events) => {
    const last = events.findLast((e) => e.kind === 'start');
    return last && String(last.t) >= since ? [launchStart(events) ?? last] : [];
  });
}

export function conversationMetas(root = SESSIONS) {
  const metas = [];
  const walk = (dir) => {
    let names = [];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of names) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.name.endsWith('.jsonl')) continue;
      // 첫 줄(session_meta)은 시스템 지시문을 담아 수 MB까지 간다. 줄바꿈이 나올 때까지 읽는다.
      let head = '';
      try {
        const fd = fs.openSync(full, 'r');
        const chunk = Buffer.alloc(65536);
        let offset = 0, collected = '';
        while (offset < 8 * 1024 * 1024) {
          const n = fs.readSync(fd, chunk, 0, chunk.length, offset);
          if (n <= 0) break;
          collected += chunk.subarray(0, n).toString('utf8');
          offset += n;
          const nl = collected.indexOf('\n');
          if (nl >= 0) { collected = collected.slice(0, nl); break; }
        }
        fs.closeSync(fd);
        head = collected;
      } catch { continue; }
      try {
        const m = JSON.parse(head);
        if (m.type !== 'session_meta') continue;
        metas.push({ id: m.payload?.id ?? m.payload?.session_id, cwd: m.payload?.cwd,
          ts: m.payload?.timestamp, file: full });
      } catch {}
    }
  };
  walk(root);
  return metas;
}

function aliveSessions() {
  const res = spawnSync('tmux', ['-u', '-L', 'kadan', 'ls', '-F', '#{session_name}'], { encoding: 'utf8' });
  if (res.status !== 0) return new Set();
  return new Set((res.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean));
}

export function recoveryLine({role, cwd, cmd, id}) {
  if (!id) throw new Error('복구할 대화 ID가 확정되지 않음');
  const identity = launchIdentityOf(cmd);
  if (!identity.ok) throw new Error('원래 실행기·명시 모델·안전한 단일 명령을 확인할 수 없음');
  let command = cmd;
  if (identity.harness !== 'codex' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error('이 조사 도구에서 확인한 Codex 대화 ID가 아님');
  }
  const previous = conversationOf(cmd);
  if (previous.conversationMode === 'new') command = `${cmd.trim()} resume ${shellQuote(id)}`;
  const next = conversationOf(command);
  if (next.conversationMode !== 'resume' || next.conversationRef !== id) {
    throw new Error('원래 옵션을 보존한 채 같은 대화로 복구할 수 없음');
  }
  return `cd ${shellQuote(cwd || '.')} && kadan start ${shellQuote(role)} --cmd ${shellQuote(command)}`;
}

async function main() {
  const starts = startRecords();
  await releaseSignals();
  const metas = conversationMetas();
  const alive = aliveSessions();
  console.log('역할 ' + starts.length + '개 / 대화파일 ' + metas.length + '개 / 살아있는 세션 ' + alive.size + '개');
  console.log('원장 ' + HOME + '  ·  대화 ' + SESSIONS);
  console.log('');
  const found = [], owners = new Map();
  let ready = 0, ambiguous = 0, missing = 0, skipped = 0, blocked = 0;
  for (const e of starts.sort((a, b) => String(a.t).localeCompare(String(b.t)))) {
    const session = e.session || ('kadan-' + e.role);
    const live = alive.has(session) ? '살아있음' : '죽음';
    const direct = conversationOf(e.cmd || '');
    let id = direct.conversationMode === 'resume' ? direct.conversationRef : null;
    let how = id ? '명령에 있음' : null;
    let others = [], seen = id ? [id] : [];
    if (!id && e.cwd && e.t) {
      const st = Date.parse(e.t);
      const near = metas
        .filter((m) => m.cwd === e.cwd && m.ts)
        .map((m) => Object.assign({}, m, { d: (Date.parse(m.ts) - st) / 1000 }))
        .filter((m) => m.d >= -5 && m.d <= 120)
        .sort((a, b) => Math.abs(a.d) - Math.abs(b.d));
      const known = near.filter((m) => m.id); // 번호 없는 깨진 파일은 겹침으로 세지도 후보로 보이지도 않는다
      seen = known.map((m) => m.id);
      if (near.length === 1) { id = near[0].id; how = '폴더+시각 유일'; }
      else if (near.length > 1) { others = known.slice(0, 3); how = '후보 ' + near.length + '개 — 사람이 골라야 함'; }
      else how = '대화파일 못 찾음';
    }
    // 후보가 여럿이라 고르지 못한 역할의 후보도 모두 센다(화면에 보이는 3개로 자르기 전). 그중 하나가 그 역할의 대화일 수 있다.
    for (const one of new Set(seen)) owners.set(one, [...(owners.get(one) ?? []), e.role]);
    found.push({role: e.role, t: e.t, live, cwd: e.cwd, cmd: e.cmd, id, how, others, hidden: alive.has(session) && !showAll});
  }
  // 역할마다 따로 고르면 두 역할이 같은 대화의 복구 명령을 받는다. 모두 모은 뒤 겹친 대화는 어느 쪽 것인지 추측하지 않고
  // 모두 보류한다(후보로만 보인다). 살아 있어 건너뛰는 역할이 연 대화도 겹침으로 센다.
  const lines = [];
  for (const row of found) {
    if (row.hidden) { skipped += 1; continue; }
    const rivals = (owners.get(row.id) ?? []).filter((role) => role !== row.role);
    if (rivals.length) {
      row.others = [{id: row.id}];
      row.how = '같은 대화를 다른 역할도 가리킴(' + rivals.join(', ') + ') — 사람이 골라야 함';
      row.id = null;
    }
    const {id, others} = row;
    try { row.recovery = recoveryLine(row); }
    catch (error) { row.error = error.message; blocked += 1; }
    if (id && row.recovery) ready += 1;
    else if (others.length) ambiguous += 1;
    else if (!id) missing += 1;
    lines.push(row);
  }
  for (const r of lines) {
    console.log('[' + r.live + '] ' + r.role + '  (' + String(r.t).slice(0, 19).replace('T', ' ') + ' UTC)');
    console.log('    폴더 ' + (r.cwd || '모름'));
    if (showCommands) console.log('    원래 ' + (r.cmd || '모름'));
    else console.log('    요약 ' + (r.cmd ? describeCommand(r.cmd) : '모름'));
    console.log('    대화 ' + (r.id || '모름') + '  [' + r.how + ']');
    for (const o of r.others) console.log('      후보 ' + o.id + (o.d === undefined ? '' : ' (' + o.d.toFixed(1) + '초)'));
    if (r.recovery && showCommands) console.log('    복구> ' + r.recovery);
    else if (r.recovery) console.log('    복구 명령 있음(원문은 --show-commands를 붙여 다시 실행하면 보임)');
    else console.log('    복구 명령 보류: ' + r.error);
    console.log('');
  }
  console.log('되살릴 수 있음 ' + ready + ' / 후보 여럿 ' + ambiguous + ' / 대화 못 찾음 ' + missing +
    ' / 명령 보류 ' + blocked + (skipped ? ' / 살아있어 건너뜀 ' + skipped : ''));
  console.log(showCommands
    ? '이 도구는 아무것도 실행하지 않는다. 위 복구 줄을 사람이 확인하고 직접 친다. 복구 줄에는 시작 명령 원문이 들어 있으니 남에게 보이는 곳에 붙이지 않는다.'
    : '이 도구는 아무것도 실행하지 않는다. 시작 명령 원문과 복구 줄은 --show-commands를 붙이면 보인다(토큰·프롬프트가 실릴 수 있어 기본은 숨김).');
  console.log('주의: 같은 폴더에서 몇 초 간격으로 띄운 역할은 구분되지 않는다. 그때는 ' + path.join(HOME, 'out') + ' 의 화면 기록으로 대조하라.');
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) main();

