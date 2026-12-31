// kadan solo mail — 살아 있는 자유 세션(solo) 여럿에게 같은 본문을 한 번에 보낸다(설계 K3 (A)+(가)).
// Why: kyle이 여러 자유 세션에 같은 지시·안내를 하나씩 치지 않고 한 번에 보내고 싶다. 받는 사람을 타자로 치지 않으므로
// "그때의 solo들"에게만 가야 한다: 목록을 뽑은 뒤 꺼졌거나 같은 이름의 다른 세션으로 바뀐 창에는 보내지도 보관하지도 않는다.
// - 레포 경계는 이름이 아니라 경로다(주 저장소의 git 공용 폴더 실제 경로). 같은 저장소의 worktree는 들고, 이름만 같은 다른 저장소는 빠진다.
// - 수신자마다 네 값(역할 이름·그 세대를 띄운 시작 기록의 지문·pane PID·프로필 solo)을 적어 두고, 바로 넣기 직전(guardedSend 안)과
//   보관 직전(우편함 쓰기 잠금 안)에 다시 맞춘다. 보관은 사람 입력 보호로 미뤄진 경우에만 한다.
// - 단건 우편(kadan mail·send·dispatch)의 길은 쓰지 않는다: 발령 추론·차례 반환·슈퍼 간 우편·업무 연결이 없어 전송 함수와 우편함을 직접 부른다.
// 이 데이터가 10배면? 원장(전송 길 좁은 읽기)은 한 번만 읽고, 수신자마다 그 배열을 다시 훑는다 — 시간은 최악 M×N(M은 20명 상한),
// 들고 있는 자료는 N. 내가 쓴 줄은 행 번호로 건너뛰어 다시 읽지 않고, 남의 관련 줄이 끼면 그때만 전체를 다시 읽는다(send-snapshot.mjs).
// git 명령은 서로 다른 시작 폴더마다 한 번이다.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {floor as currentFloor} from './floor.mjs';
import {appendLedger, ledgerHome, resolveLedgerBy, saveMailBody} from './ledger.mjs';
import {assertWritable} from './storage.mjs';
import {createSendSnapshot} from './send-snapshot.mjs';
import {guardedSend} from './cli-guarded-send.mjs';
import {Mailbox} from './mailbox.mjs';
import {recordedPid} from './cli-basics.mjs';
import {launchStart} from './role-conversation.mjs';
import {isNotificationHold, ROLE_LOCK_BUSY} from './notification-guard.mjs';
import {isSleepStop, startDigest, withoutLateStops} from './lifecycle-tail.mjs';
import {stdinBodyConflict} from './stdin-body.mjs';
import {SOLO_PROFILE} from './solo-profile.mjs';

export const SOLO_MAIL_MAX = 20;
export const SOLO_MAIL_TARGET_CHANGED = 'KADAN_SOLO_MAIL_TARGET_CHANGED';
export const SOLO_MAIL_USAGE = '사용: kadan solo mail [--all] [--dry-run] <본문...> | kadan solo mail [--all] < 파일 | '
  + 'kadan solo mail -- "--로 시작하는 본문" — 살아 있는 자유 세션(solo) 전부에게 같은 본문을 한 번에 보낸다. '
  + '기본은 지금 폴더 저장소(worktree 포함)의 자유 세션, --all이면 이 기계 전체다. 보내는 자신과 꺼진·잠든 세션은 뺀다. '
  + '기본 범위에서는 시작 폴더를 확인할 수 없는 세션을 소속 모름으로 빼고, --all은 저장소를 가리지 않으므로 그런 세션도 받는다'
  + '(시작 기록이나 PID로 세션을 확인할 수 없으면 --all에서도 뺀다). '
  + '--dry-run은 받는 목록만 보여 주고 보내지 않는다. 받는 목록을 먼저 보여 준 뒤 수신자마다 결과를 한 줄씩 낸다'
  + '(전달 / 보관 / 대상 바뀜 / 미전송 / 전달 불명 / 전달됨 · 기록 실패). 실패한 수신자는 건너뛰고 계속하며 자동으로 다시 보내지 않는다. '
  + `받는 사람이 없거나 ${SOLO_MAIL_MAX}명을 넘으면 보내지 않는다(종료 코드 1). 일부만 골라 보내려면 kadan mail <이름>을 쓴다. `
  + '--work·--execution·--task·--raw·--expect-reply·--reply-to·--reply-final은 받지 않는다.';

const ALLOWED = ['all', 'dry-run', 'help'];
const FORBIDDEN = ['work', 'execution', 'task', 'raw', 'expect-reply', 'reply-to', 'reply-final'];
const BODY_LIMIT = 64 * 1024;
// 바로 넣기가 "받는 세션이 그때의 그 세션이 아니다"로 멈춘 경우. 단건 우편은 보관으로 돌리지만 일괄 우편은 보관하지 않는다.
const CHANGED_CODES = new Set([SOLO_MAIL_TARGET_CHANGED, 'KADAN_SESSION_MISSING', 'KADAN_PID_MISMATCH', 'KADAN_PID_MISSING']);

const refuse = (message, exitCode = 2) => Object.assign(new Error(message), {exitCode});
const changedError = () => Object.assign(new Error('받는 자유 세션이 목록을 뽑은 뒤 바뀌었다'),
  {code: SOLO_MAIL_TARGET_CHANGED, delivery: 'not-sent'});
const isLifecycle = e => (e?.kind === 'start' || e?.kind === 'stop') && typeof e.session === 'string';
const roleOf = e => e.role ?? e.session.replace(/^kadan-/, '');

// 지금 폴더가 속한 저장소를 가리는 값: 주 저장소의 git 공용 폴더(.git) 실제 경로. git 밖이면 그 폴더의 실제 경로.
// 없거나 읽을 수 없는 폴더는 null(소속 모름). git 환경변수는 지우고 묻는다(commands/super.mjs gitRootOf와 같은 태도).
export function repoKeyOf(dir, {spawn = spawnSync} = {}) {
  if (typeof dir !== 'string' || !dir || !path.isAbsolute(dir)) return null;
  let real;
  try {
    real = fs.realpathSync(dir);
    if (!fs.statSync(real).isDirectory()) return null;
  } catch { return null; }
  const env = {...process.env};
  delete env.GIT_DIR; delete env.GIT_WORK_TREE; delete env.GIT_COMMON_DIR;
  const result = spawn('git', ['-C', real, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {encoding: 'utf8', env});
  const common = result.status === 0 ? String(result.stdout).trim() : '';
  if (!common) return real;
  try { return fs.realpathSync(common); } catch { return null; }
}

// 그 세션의 지금 세대. 마지막 수명 사건이 stop이면 꺼졌거나(off) 잠든(asleep) 것이다.
// 켜져 있으면 그 세대를 실제로 띄운 시작 기록(다시 붙은 기록은 건너뛴다)으로 네 값을 만든다. 만들 수 없으면 pin이 null이다.
export function soloGeneration(entries, session) {
  const events = withoutLateStops(entries.filter(e => isLifecycle(e) && e.session === session));
  const last = events.at(-1);
  if (!last) return {state: 'none', pin: null};
  if (last.kind === 'stop') return {state: isSleepStop(last) ? 'asleep' : 'off', pin: null};
  const launch = launchStart(events), panePid = recordedPid(launch);
  const solo = last.roleProfile === SOLO_PROFILE && launch?.roleProfile === SOLO_PROFILE;
  if (!launch || !solo || panePid == null) return {state: 'on', solo: last.roleProfile === SOLO_PROFILE, pin: null};
  return {state: 'on', solo: true, pin: {role: roleOf(launch), session, startDigest: startDigest(launch),
    panePid: String(panePid), roleProfile: SOLO_PROFILE, cwd: launch.cwd ?? null}};
}

// 적어 둔 네 값이 이 원장 읽기에서도 그대로인가(바로 넣기 직전·보관 직전 재대조).
export function matchesPin(entries, pin) {
  const now = soloGeneration(entries, pin.session).pin;
  return Boolean(now) && now.role === pin.role && now.startDigest === pin.startDigest
    && now.panePid === String(pin.panePid) && now.roleProfile === SOLO_PROFILE;
}

// 받는 목록과 제외 건수. 마지막 시작 기록이 solo인 세션만 본다(꺼진 뒤에도 그 이름은 solo다).
export function listSoloRecipients({entries, floor, all, baseKey, self, repoKey}) {
  const sessions = new Map();
  for (const e of entries) {
    if (isLifecycle(e) && e.kind === 'start') sessions.set(e.session, e);
  }
  const recipients = [], excluded = {off: 0, asleep: 0, unknown: 0, self: 0, other: 0};
  for (const [session, lastStart] of sessions) {
    if (lastStart.roleProfile !== SOLO_PROFILE) continue;
    if (self && roleOf(lastStart) === self) { excluded.self++; continue; }
    const now = soloGeneration(entries, session);
    if (now.state === 'asleep') { excluded.asleep++; continue; }
    if (now.state !== 'on' || !floor.alive(session)) { excluded.off++; continue; }
    // 시작 기록으로 세대를 정할 수 없거나 지금 pane이 그 기록의 프로세스가 아니면 누구인지 확인할 수 없다.
    if (!now.pin || String(floor.pid(session)) !== now.pin.panePid) { excluded.unknown++; continue; }
    if (!all) {
      const key = repoKey(now.pin.cwd);
      if (key === null) { excluded.unknown++; continue; }
      if (key !== baseKey) { excluded.other++; continue; }
    }
    recipients.push(now.pin);
  }
  recipients.sort((a, b) => (a.role < b.role ? -1 : a.role > b.role ? 1 : 0));
  return {recipients, excluded};
}

function readBody(args, {conflict, readStdin}) {
  // `--` 뒤는 옵션으로 읽지 않고 그대로 넘어온다(cli-basics.mjs parseFlags). 맨 앞의 `--`만 떼고 나머지가 본문이다.
  const words = args[0] === '--' ? args.slice(1) : args;
  const argText = words.join(' ');
  if (argText && conflict()) {
    throw refuse('본문이 두 곳에 있다: 위치 인자와 표준 입력(파일). 위치 인자만 쓰거나, 위치 인자 없이 `< 파일`로 보내라. '
      + '파일을 준 적이 없다면 물려받은 표준 입력이다 — 명령 끝에 `</dev/null`을 붙여 다시 보내라');
  }
  const message = argText || readStdin().replace(/\n+$/, '');
  if (!message.trim()) throw refuse('보낼 본문이 비어 있다');
  if (Buffer.byteLength(message) > BODY_LIMIT) throw refuse('본문은 64KiB 이내로 적어라(우편함에 보관할 수 있는 크기)');
  return message;
}

function checkFlags(flags) {
  const names = Object.keys(flags);
  const forbidden = names.filter(name => FORBIDDEN.includes(name));
  if (forbidden.length) {
    throw refuse(`kadan solo mail은 ${forbidden.map(name => `--${name}`).join(', ')}을(를) 받지 않는다 — `
      + '일괄 우편은 업무·실행 연결, 카드 발령, 원문 그대로 넣기, 질문·답장을 하지 않는다. 그런 우편은 kadan mail <이름>으로 한 명씩 보내라');
  }
  const unknown = names.filter(name => !ALLOWED.includes(name));
  if (unknown.length) {
    throw refuse(`kadan solo mail이 받지 않는 옵션: ${unknown.map(name => `--${name}`).join(', ')}\n${SOLO_MAIL_USAGE}`);
  }
}

const LABEL = {delivered: '전달', stored: '보관', changed: '대상 바뀜', 'not-sent': '미전송', unknown: '전달 불명',
  'sent-unrecorded': '전달됨 · 기록 실패'};
const reasonTail = reason => (reason ? `: ${reason}` : '');
function resultLine({role, outcome, reason}) {
  const head = `${LABEL[outcome]}: ${role}`;
  if (outcome === 'delivered') return head;
  if (outcome === 'stored') {
    if (reason) return `${head} — ${reason} 우편함에 넣었다. 감시기가 알린다`;
    return `${head} — 입력 보호로 바로 넣지 못해 우편함에 넣었다(사람이 그 창에 입력 중이거나 창이 입력을 받을 수 없는 상태). `
      + '입력이 안전해지면 감시기가 알린다';
  }
  if (outcome === 'changed') {
    return `${head} — 목록을 뽑은 뒤 꺼졌거나 다른 세션으로 바뀌었다. 보내지도 보관하지도 않았다(다시 보내려면 목록부터 다시 뽑아라)`;
  }
  if (outcome === 'not-sent') return `${head} — 넣기 전에 멈췄다${reasonTail(reason)}`;
  if (outcome === 'unknown') {
    return `${head} — 창에 들어갔는지 확인하지 못했다. 자동으로 다시 보내지 않는다(중복 위험)${reasonTail(reason)}`;
  }
  return `${head} — 창에는 들어갔지만 원장 기록이 실패했다. 다시 보내지 마라${reasonTail(reason)}`;
}

// 한 명에게 보내고 여섯 결과 중 하나를 돌려준다. 던지지 않는다(나머지 수신자에게 계속 보내야 한다). 다시 시도하지 않는다.
function sendOne(pin, ctx) {
  const {home, env, floor, message, batchId, snapshot, send} = ctx;
  try {
    send({floor, session: pin.session, role: pin.role, message, recordedPid: pin.panePid, busyMail: true,
      snapshot, env, batchId,
      // 전송 함수가 읽은 그 원장으로 세대를 다시 맞춘다. PID는 전송 함수가 고정 PID(recordedPid)와 바닥의 지금 PID를 맞춘다.
      targetCheck: entries => { if (!matchesPin(entries, pin)) throw changedError(); },
      record: entry => appendLedger(entry, home),
      saveBody: (digest, body) => saveMailBody(digest, body, home)});
    return {outcome: 'delivered'};
  } catch (error) {
    if (error.delivery === 'sent') return {outcome: 'sent-unrecorded', reason: error.message};
    if (error.delivery === 'unknown') return {outcome: 'unknown', reason: error.message};
    if (CHANGED_CODES.has(error.code)) return {outcome: 'changed'};
    // 입력 보호 보류(사람 입력 중·복사 모드·확인 창처럼 붙이기 전에 멈춘 경우, notification-guard.mjs)이거나
    // 다른 작업이 역할 잠금을 쥐어 넣지 못했을 때만 보관한다. 뒤의 것은 이유를 따로 적는다.
    if (!isNotificationHold(error)) return {outcome: 'not-sent', reason: error.message};
    const kept = storeOne(pin, ctx);
    return kept.outcome === 'stored' && error.code === ROLE_LOCK_BUSY
      ? {...kept, reason: '다른 작업(재우기·깨우기·재시작·끄기나 다른 전송)이 이 역할을 쓰는 중이라'} : kept;
  }
}

function storeOne(pin, {home, floor, message, batchId, snapshot, by, mailboxOf}) {
  try {
    // 잠금 밖: 보관 직전에 바닥의 살아 있음·PID를 한 번 더 본다(쓰기 잠금 안에서는 tmux를 부르지 않는다).
    if (!floor.alive(pin.session) || String(floor.pid(pin.session)) !== String(pin.panePid)) return {outcome: 'changed'};
    // targetStartDigest: 같은 이름으로 새 대화가 뜨면 이 보관 우편은 이전 세대 우편이 된다(mail-rule.mjs isPinnedBatchMail).
    mailboxOf(home, pin.role).send({by, message, category: 'report', batchId, targetStartDigest: pin.startDigest,
      sessionState: 'present'}, {snapshot,
      // 잠금 안: 보관 줄을 쓰기 바로 앞에서 원장 기준으로 세대를 다시 맞춘다. 잠금을 쥐고 있어 확인과 쓰기 사이에 시작·종료 줄이 낄 수 없다.
      beforeStore: () => {
        snapshot.refresh();
        if (!matchesPin(snapshot.entries, pin)) throw changedError();
      }});
    return {outcome: 'stored'};
  } catch (error) {
    if (error.code === SOLO_MAIL_TARGET_CHANGED) return {outcome: 'changed'};
    return {outcome: 'not-sent', reason: `우편함 보관 실패 — ${error.message}`};
  }
}

// args: `kadan solo mail` 뒤의 위치 인자. 결과 {exitCode, batchId, recipients, excluded, results}. 사용법·0명·상한 초과는 던진다(exitCode 2·1·1).
export function cmdSoloMail(args, flags, deps = {}) {
  const {home = ledgerHome(), cwd = process.cwd(), env = process.env, floor = currentFloor, out = line => console.log(line),
    repoKey = repoKeyOf, send = guardedSend, conflict = stdinBodyConflict, readStdin = () => fs.readFileSync(0, 'utf8'),
    snapshotOf = (at, options) => createSendSnapshot(at, options), mailboxOf = (at, role) => new Mailbox(at, role),
    newBatchId = randomUUID} = deps;
  // 옵션 거절은 본문·표준 입력을 읽기 전에 한다.
  checkFlags(flags);
  if (flags.help) { out(SOLO_MAIL_USAGE); return {exitCode: 0}; }
  const all = flags.all === true, dryRun = flags['dry-run'] === true;
  const message = readBody(args, {conflict, readStdin});

  // 같은 시작 폴더는 git에 한 번만 묻는다(이번 실행 안에서만 기억한다).
  const keys = new Map();
  const keyOf = dir => { if (!keys.has(dir)) keys.set(dir, repoKey(dir)); return keys.get(dir); };
  const baseKey = all ? null : keyOf(cwd);
  if (!all && baseKey === null) throw refuse(`지금 폴더(${cwd})를 읽을 수 없어 저장소를 가릴 수 없다 — 기계 전체에 보내려면 --all`, 1);

  const ownRows = new Set(), snapshot = snapshotOf(home, {ownRows});
  const sendEnv = {...env, KADAN_HOME: home};
  const {recipients, excluded} = listSoloRecipients({entries: snapshot.entries, floor, all, baseKey, self: env.KADAN_ROLE, repoKey: keyOf});

  const scope = all ? '이 기계 전체' : '지금 폴더 저장소';
  const left = [`꺼짐 ${excluded.off}`, `잠듦 ${excluded.asleep}`, `소속 모름 ${excluded.unknown}`, `자기 자신 ${excluded.self}`,
    ...(all ? [] : [`다른 저장소 ${excluded.other}`])].join(' · ');
  out(`받는 자유 세션 ${recipients.length}명 (${scope}):`);
  for (const pin of recipients) out(`  ${pin.role}${pin.cwd ? `  ${pin.cwd}` : ''}`);
  out(`제외: ${left}${!all && excluded.other ? ' — 다른 저장소까지 보내려면 --all' : ''}`);

  if (!recipients.length) throw refuse(`받는 자유 세션이 없다 — 보내지 않았다(제외: ${left})`, 1);
  if (recipients.length > SOLO_MAIL_MAX) {
    throw refuse(`받는 자유 세션이 ${recipients.length}명으로 ${SOLO_MAIL_MAX}명을 넘는다 — 보내지 않았다. `
      + '위 목록에서 골라 kadan mail <이름> <본문>으로 한 명씩 보내라', 1);
  }
  if (dryRun) {
    out('보내지 않았다(--dry-run). 전송·기록 0건');
    return {exitCode: 0, recipients, excluded, results: []};
  }

  assertWritable(home);
  const batchId = newBatchId(), by = resolveLedgerBy({env});
  const ctx = {home, env: sendEnv, floor, message, batchId, snapshot, send, by, mailboxOf};
  const results = [];
  for (const pin of recipients) {
    const result = {role: pin.role, ...sendOne(pin, ctx)};
    results.push(result);
    out(resultLine(result));
  }
  const tally = Object.keys(LABEL).map(key => [LABEL[key], results.filter(r => r.outcome === key).length]).filter(([, n]) => n);
  const ok = results.every(r => r.outcome === 'delivered' || r.outcome === 'stored');
  out(`묶음 ${batchId} — ${tally.map(([name, n]) => `${name} ${n}명`).join(', ')}`
    + (ok ? '' : ' — 전달·보관이 아닌 수신자가 있다(종료 코드 1). 자동으로 다시 보내지 않는다'));
  return {exitCode: ok ? 0 : 1, batchId, recipients, excluded, results};
}
