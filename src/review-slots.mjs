// 검수 자리(review slot): 저장소마다 다시 쓰는 검수용 worktree 몇 개(기본 4).
// 왜: 검수마다 새 worktree와 node_modules(약 0.9GB, 파일 수만 개)를 만들고 지워 파일 감시 프로세스가 CPU 82%·
// 메모리 11GB를 쓰고 스왑이 가득 찼다. 자리를 빌려 쓰고 돌려주면 설치는 잠금 파일이 바뀔 때만 한다 (2026-10-02 [kyle]).
// 임차 기록은 카단 폴더의 파일 하나이고, 'wx' 생성이 곧 잠금이다. 데몬·서비스는 없다.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {CardStore} from './card-store.mjs';
import {canonicalRoleName} from './cli-basics.mjs';
import {createExclusive, readResourceConfig, reclaim, runLimitedResult, sleep} from './heavy-limit.mjs';
import {MEMORY_WAIT_EXIT} from './memory-check.mjs';
import {readRecoveryLedger} from './ledger.mjs';
import {advanceStart, recoveryLockFile, startDigest} from './lifecycle-tail.mjs';
import {shellQuote} from './mail-instructions.mjs';
import {repoToplevel} from './repo-toplevel.mjs';

export const SLOT_USAGE = 'kadan slot acquire <저장소 경로|저장소 이름> --for <카드|역할> [--ref <SHA|브랜치>] [--no-wait] [--wait-timeout 1800] [--temporary --reason <이유>] | deps <자리경로> [--cmd "<설치 명령>"] | release <자리경로> | release --for <카드|역할> | status [<저장소 경로|저장소 이름>]. `/`가 없고 `.`·`~`로 시작하지 않는 인자는 항상 카드 원장의 저장소 이름이다(경로는 ./이름). 저장소·worktree 꼭대기만 받는다. 위치 인자를 옵션보다 앞에 둔다. 상세: docs/review-slots.md';
const BUSY_EXIT = 3;
// 잠금 파일 → 설치 명령. 잠금 파일을 그대로 따르게 고정 설치를 쓴다.
const INSTALLERS = [
  ['pnpm-lock.yaml', ['pnpm', 'install', '--frozen-lockfile']],
  ['yarn.lock', ['yarn', 'install', '--frozen-lockfile']],
  ['package-lock.json', ['npm', 'ci']],
];

const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value) + '\n', {mode: 0o600});
const real = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

function git(cwd, args, {allowFail = false} = {}) {
  const result = spawnSync('git', ['-C', cwd, ...args], {encoding: 'utf8'});
  if (result.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')} 실패: ${(result.stderr || result.stdout || '').trim()}`);
  return result.status === 0 ? result.stdout.trim() : null;
}

// worktree 경로를 줘도 같은 자리 묶음을 쓰도록 원본 저장소로 되돌린다.
export function mainRepo(input) {
  const dir = path.resolve(input);
  const common = git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'], {allowFail: true});
  if (common === null) throw new Error(`저장소 경로가 아닙니다: ${dir}. 저장소 절대경로나 카드의 저장소 이름을 주세요`);
  // git은 상위 폴더의 .git까지 찾아 올라간다. 저장소(또는 worktree) 꼭대기가 아니면 받지 않는다.
  const {top, isTop} = repoToplevel(dir);
  if (!isTop) throw new Error(`저장소 꼭대기가 아닙니다: ${dir} (꼭대기: ${top ?? '없음'}). 저장소 절대경로나 카드의 저장소 이름을 주세요`);
  if (path.basename(common) !== '.git') throw new Error(`일반 저장소만 지원(bare 저장소 아님): ${dir}. 일반 저장소 경로를 주세요`);
  return real(path.dirname(common));
}

// `/`를 포함하거나 `.`·`~`로 시작하면 경로, 그 밖의 순수 이름은 항상 카드 원장의 repo → repoPath(원본 저장소)로 찾는다.
// 어느 쪽이든 저장소 꼭대기만 받는다. 원장은 읽기만 한다.
function resolveRepo(input, home) {
  if (/^[.~]/.test(input) || input.includes('/')) return mainRepo(input);
  const found = new Set();
  // 카드 수가 아니라 서로 다른 경로 수만큼만 git을 부른다.
  const cards = new CardStore(home).listSummaries().filter(card => card.repo === input && card.repoPath);
  const paths = new Set(cards.map(card => card.repoPath));
  for (const repoPath of paths) {
    try { found.add(mainRepo(repoPath)); } catch { /* 옮겨졌거나 저장소가 아닌 등록은 후보에서 뺀다 */ }
  }
  if (found.size === 1) return [...found][0];
  if (!found.size) {
    const hint = isDir(input) ? ` 경로로 쓰려면 ./${input}` : '';
    throw new Error(`이 이름의 저장소를 찾지 못했습니다: ${input}. 저장소 경로를 주세요(예: kadan slot acquire /절대/경로 --for …).${hint}`);
  }
  throw new Error(`이 이름의 저장소가 둘 이상입니다: ${input} → ${[...found].sort().join(', ')}. 경로를 주세요(예: kadan slot acquire /절대/경로 --for …)`);
}
const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

const poolsDir = home => path.join(home, 'review-slots');
function poolOf(home, repo) {
  const key = `${path.basename(repo)}-${createHash('sha1').update(repo).digest('hex').slice(0, 8)}`;
  const dir = path.join(poolsDir(home), key);
  const pool = {dir, repo, root: path.join(path.dirname(repo), `${path.basename(repo)}-review-slots`)};
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  if (!fs.existsSync(path.join(dir, 'repo.json'))) writeJson(path.join(dir, 'repo.json'), {repo: pool.repo, root: pool.root});
  return pool;
}
function allPools(home) {
  if (!fs.existsSync(poolsDir(home))) return [];
  return fs.readdirSync(poolsDir(home)).map(name => ({dir: path.join(poolsDir(home), name), ...readJson(path.join(poolsDir(home), name, 'repo.json'))}))
    .filter(p => p.repo);
}
const leaseFile = (pool, name) => path.join(pool.dir, `${name}.lease.json`);
const metaFile = (pool, name) => path.join(pool.dir, `${name}.meta.json`);
const leasesOf = pool => fs.readdirSync(pool.dir).filter(n => n.endsWith('.lease.json'))
  .map(n => ({file: path.join(pool.dir, n), lease: readJson(path.join(pool.dir, n))})).filter(x => x.lease);

// 한 바퀴(acquire 순회 한 번, status·release 한 번)가 같이 쓰는 세대 원장. PID가 바뀐 임차를 처음 만났을 때 한 번만 읽고, 읽지
// 못한 것도 기억한다. 읽기 직전에 나머지 임차의 PID를 먼저 적어 둔다: 읽은 뒤 restart를 마친 역할을 옛 원장으로 보면 이어진
// 임차를 버려진 것으로 잘못 회수한다. 이 데이터가 10배면? 임차 수와 상관없이 start·stop 줄을 한 번 읽는다.
function onePass(ctx, leases) {
  let seen = null;
  const locks = session => fs.existsSync(recoveryLockFile(ctx.home, session));
  const read = () => {
    const pids = new Map(), locked = new Set();
    for (const {lease} of leases()) {
      if (!lease.session) continue;
      try { pids.set(lease.session, ctx.floor.pid(lease.session)); } catch {}
      // PID를 적은 뒤에 본다: 이때 풀려 있으면 그 PID의 start는 이미 기록됐고, 아래에서 읽는 원장에 들어 있다.
      if (locks(lease.session)) locked.add(lease.session);
    }
    try { return {pids, locked, entries: ctx.readGenerations(ctx.home)}; }
    catch { return {pids, locked, entries: null}; }
  };
  return {...ctx, generations: () => (seen ??= read()).entries,
    restoring: session => Boolean(seen?.locked.has(session)) || locks(session),
    pidOf: session => seen?.pids.has(session) ? seen.pids.get(session) : ctx.floor.pid(session)};
}

// 임차한 카드(또는 빌린 역할 자신)가 그 재시작의 미완료 카드인가. 임차의 `-before`(비교용 자리)는 떼고 본다.
// 임차에 저장소까지 적혀 있으면 정확히 같을 때만, 짧은 id면 `저장소/id`의 id와도 맞춘다.
function sameWork(lease, stop) {
  const name = canonicalRoleName(lease.role ?? '');
  if (lease.role && (lease.for === lease.role || name !== '' && canonicalRoleName(lease.for) === name)) return true;
  const base = lease.for.replace(/-before$/, '');
  return (stop.pendingTasks ?? stop.forcedTasks ?? [])
    .some(card => card === base || !base.includes('/') && card.split('/').pop() === base);
}

// 재시작이 옛 세션을 끄고 새 세션을 못 만든 뒤 kadan wake로 같은 대화를 다시 열었는가(감독 결정 2026-12-30).
// 바로 앞 기록이 restart의 stop이고, 가리키는 start·stop·대화·카드가 모두 맞을 때만 잇는다. 일반 stop 뒤의 wake는 잇지 않는다.
function reopenedAfterRestart(entry, before, stop, lease) {
  if (stop?.restart !== true || !before || !entry.reopenOf || entry.reopenOf !== startDigest(before.last)) return false;
  if (entry.reopenStopAt != null && entry.reopenStopAt !== stop.t) return false;
  const launched = before.launch && startDigest(before.launch);
  if (stop.conversationStart != null && stop.conversationStart !== launched) return false;
  return Boolean(stop.conversation) && entry.reopenConversation === stop.conversation && sameWork(lease, stop);
}

// 빌린 세대부터 지금 세대(pid)까지 같은 세션이 kadan restart로(실패했으면 그 뒤의 wake까지) 이어졌는가. restart는 같은 대화와 카드를 잇지만 PID가 바뀐다.
// 세대는 lifecycle-tail.mjs advanceStart로 가르고(살아 있는 세션에 다시 친 start는 같은 세대), 새 세대는 restartOf가
// 바로 앞 start의 지문일 때만 잇는다. 빌린 세대는 PID가 같고 빌리기 전에 시작한 것이다(나중에 같은 PID가 다시 쓰여도 남이다).
// 원장이 없거나 읽지 못하거나 지금 PID의 start가 아직 없으면 이어졌다고 하지 않는다: 예전처럼 회수한다.
// 이 데이터가 10배면? PID가 다를 때만 부르고, 한 바퀴에 한 번 읽은 start·stop 줄 수에 비례한다.
// 세대 지문(startDigest)은 lifecycle-tail.mjs에서만 불러온다. 바닥까지 이어지는 모듈에서 불러오면 card-store → review-sha → 이 파일의
// 순환에 바닥(floor) 모듈이 끌려 들어와, 감시 모듈을 단독으로 불러올 때 초기화 순서가 깨진다(2026-12-28 실측).
function restartedSince(lease, pid, entries) {
  if (!entries) return false;
  let state = null, held = false, lastStop = null;
  for (const entry of entries) {
    if (entry.session !== lease.session) continue;
    const before = state, stop = lastStop;
    state = advanceStart(before, entry);
    lastStop = entry.kind === 'stop' ? entry : null;
    if (entry.kind !== 'start') continue;
    const sameGeneration = state.launch !== null && state.launch === before?.launch;
    const restarted = Boolean(entry.restartOf && before) && startDigest(before.last) === entry.restartOf
      || held && reopenedAfterRestart(entry, before, stop, lease);
    if (!sameGeneration && !restarted) held = false;
    if (state.pid === String(lease.panePid) && Date.parse(entry.t) <= Date.parse(lease.at)) held = true;
  }
  return held && !state.stopped && state.pid === String(pid);
}

// 빌린 역할 세션이 사라졌거나 다른 세대가 됐으면 그 이유. 이어져 있거나 알 수 없으면 null.
function sessionGone(lease, {floor, pidOf, generations}) {
  if (!floor.alive(lease.session)) return `세션 없음(${lease.session})`;
  const pid = pidOf(lease.session);
  const pidChanged = lease.panePid != null && String(pid) !== String(lease.panePid);
  return pidChanged && !restartedSince(lease, pid, generations()) ? `세션 PID 바뀜(${lease.session})` : null;
}

// 임차가 버려졌는지: 빌린 역할 세션이 사라졌거나 PID가 바뀌었거나(restart로 이어진 세대는 제외), 너무 오래됐다. slot 명령은
// 바로 끝나므로 자기 PID 대신 카단 역할 세션(KADAN_ROLE)의 생존을 본다. 역할 밖에서 빌렸으면 나이만 본다.
function staleReason(lease, ctx) {
  const {floor, home, now, restoring} = ctx;
  if (lease.session && floor) {
    try {
      // 재시작·복원이 잠금을 쥔 동안은 세션이 잠깐 없거나 start 기록 전일 수 있어 세션을 이유로 회수하지 않는다(아래 시간 상한은 본다).
      // 판정 앞뒤로 본다: 앞은 판정하는 사이 잠금이 풀리는 경우, 뒤는 그 사이 시작된 경우다.
      const before = restoring(lease.session), reason = before ? null : sessionGone(lease, ctx);
      if (reason && !restoring(lease.session)) return reason;
    } catch {}
  }
  const hours = Number(readResourceConfig(home).leaseMaxHours);
  if (now() - Date.parse(lease.at) > hours * 3600_000) return `${hours}시간 초과`;
  return null;
}

const ageMin = (lease, now) => Math.round((now() - Date.parse(lease.at)) / 60000);
const holderText = (lease, now) => `${lease.slot}: ${lease.for}${lease.role ? ` (${lease.role})` : ''} ${ageMin(lease, now)}분`;

function resolveRef(repo, ref) {
  if (!ref) return null;
  const local = git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {allowFail: true});
  if (local) return local;
  // 없을 때만 그 참조 하나만 가져온다. 같은 저장소에서 전체 fetch가 겹치면 참조 잠금 오류가 난다.
  git(repo, ['fetch', '--quiet', 'origin', ref]);
  // FETCH_HEAD는 저장소에 하나라 동시에 빌리는 다른 검수자의 fetch와 섞일 수 있다. 원격 추적 참조를 먼저 본다.
  return git(repo, ['rev-parse', '--verify', '--quiet', `origin/${ref}^{commit}`], {allowFail: true})
    ?? git(repo, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']);
}

function dirtyError(dir, porcelain) {
  const error = new Error(`자리에 커밋 안 된 변경이 있어 다시 쓰지 않음: ${dir}\n${porcelain.split('\n').slice(0, 5).join('\n')}\n검수자는 코드를 고치지 않는다. 변경을 확인해 치운 뒤 다시 빌린다(node_modules가 .gitignore에 없으면 설치 뒤 항상 이렇게 보인다).`);
  error.code = 'SLOT_DIRTY';
  return error;
}

// 자리 폴더를 처음 쓸 때 만들고(분리된 HEAD), 깨끗한지 본 뒤 요청한 커밋으로 옮긴다.
function prepareSlot(pool, name, sha) {
  const dir = path.join(pool.root, name);
  if (!fs.existsSync(dir)) {
    git(pool.repo, ['worktree', 'prune']);
    fs.mkdirSync(pool.root, {recursive: true});
    git(pool.repo, ['worktree', 'add', '--detach', '--quiet', dir, sha ?? 'HEAD']);
    return {path: dir, sha: git(dir, ['rev-parse', 'HEAD']), created: true};
  }
  const porcelain = git(dir, ['status', '--porcelain']);
  if (porcelain) throw dirtyError(dir, porcelain);
  if (sha) git(dir, ['checkout', '--detach', '--quiet', sha]);
  return {path: dir, sha: git(dir, ['rev-parse', 'HEAD']), created: false};
}

// 세션 이름이 같으면 같은 역할이다. sessionName은 부적합한 이름에서 프로그램을 끝내므로 부르지 않고 그 정규화만 비교한다.
function sameRole(a, b) {
  const name = canonicalRoleName(b ?? '');
  return a === b || name !== '' && canonicalRoleName(a) === name;
}

// 부른 역할: 비었거나 공백뿐인 값은 없는 것으로 본다. 빈 --role이 KADAN_ROLE을 가려 소유자 확인을 비켜 가지 않게 한다.
const callerRole = (flags, env) => [flags.role, env.KADAN_ROLE]
  .map(value => typeof value === 'string' ? value.trim() : '').find(Boolean) ?? null;

function holderFor(flags, {env, floor, sessionName}) {
  const role = callerRole(flags, env);
  let session = null, panePid = null;
  if (role && floor && sessionName) {
    try { const name = sessionName(role); if (floor.alive(name)) { session = name; panePid = floor.pid(name) ?? null; } } catch {}
  }
  return {for: flags.for, role, session, panePid, at: new Date().toISOString()};
}

// 역할이 빌린 임차를 회수했으면 그 역할의 우편함에 한 통 남긴다(KDN-TODO-070): 살아 있거나 나중에 다시 열린 검수자가 커밋이 바뀐
// 자리에서 검증을 이어 가지 않게. 세션에 키를 넣지 않는다. 저장은 부르는 쪽이 준 storeMail로 한다: 이 파일이 우편함을 불러오면
// card-store → review-sha → 이 파일의 순환에 끌려 들어온다. 저장이 실패해도 회수와 대여는 그대로 끝낸다.
function tellReclaimed(pool, old, reason, holder, {storeMail, log}) {
  if (!storeMail || !old.role || sameRole(old.role, holder.role)) return;
  const again = `kadan slot acquire ${shellQuote(pool.repo)} --for ${shellQuote(old.for)}`
    + (old.sha ? ` --ref ${old.sha}` : '');
  try {
    storeMail({role: old.role, message: [
      `검수 자리 회수 알림: 빌렸던 ${old.slot}(${old.for})을 카단이 회수했습니다. 이유: ${reason}`,
      `자리: ${old.path ?? path.join(pool.root, old.slot)}${old.sha ? ` · 빌린 커밋: ${old.sha}` : ''}`,
      '이제 다른 검수가 쓰는 자리라 커밋이 바뀔 수 있습니다. 이 자리에서 검증을 이어 가지 마세요.',
      `검수가 남았으면 다시 빌립니다: ${again}`,
      '이미 끝난 검수면 할 일이 없습니다.',
    ].join('\n')});
  } catch (error) { log(`회수 알림을 ${old.role} 우편함에 저장하지 못함(자리는 그대로 빌림): ${error.message}`); }
}

// 빈 자리 하나를 잡는다. 버려진 임차는 회수하고, 더러운 자리는 건너뛴다. 못 잡으면 slot 없이 사정만 돌려준다.
function tryAcquire(pool, holder, sha, ctx) {
  const cap = Number(readResourceConfig(ctx.home).reviewSlots);
  const dirty = [], reclaimed = [], pass = onePass(ctx, () => leasesOf(pool));
  for (let n = 1; n <= cap; n++) {
    const slot = `slot-${n}`, file = leaseFile(pool, slot), lease = {...holder, slot};
    if (!createExclusive(file, lease)) {
      const old = readJson(file), reason = old && staleReason(old, pass);
      if (!reason || !reclaim(file)) continue;
      const taken = createExclusive(file, lease);
      tellReclaimed(pool, old, reason, holder, ctx);
      if (!taken) continue;
      reclaimed.push({slot, holder: old.for, role: old.role, reason});
    }
    try {
      const ready = prepareSlot(pool, slot, sha);
      writeJson(file, {...lease, path: ready.path, sha: ready.sha});
      return {slot: {...ready, slot}, reclaimed, dirty};
    } catch (error) {
      fs.rmSync(file, {force: true});
      if (error.code !== 'SLOT_DIRTY') throw error;
      dirty.push({slot, message: error.message});
    }
  }
  return {slot: null, reclaimed, dirty};
}

function busyError(pool, ctx, dirty) {
  const holders = leasesOf(pool).map(x => holderText(x.lease, ctx.now));
  const error = new Error(`검수 자리 모두 사용 중(${pool.repo}): ${holders.join('; ') || '없음'}${dirty.length ? `\n${dirty.map(d => d.message).join('\n')}` : ''}`);
  error.exitCode = BUSY_EXIT;
  return error;
}

async function acquire(target, flags, ctx) {
  if (!target || typeof flags.for !== 'string') throw new Error(SLOT_USAGE);
  if (flags.temporary && typeof flags.reason !== 'string') throw new Error('임시 자리는 --reason "<이유>" 필요');
  const pool = poolOf(ctx.home, resolveRepo(target, ctx.home));
  // --ref가 없으면 원본 저장소의 HEAD. 이전 검수의 커밋이 남아 그대로 검수되는 일을 막는다.
  const sha = resolveRef(pool.repo, typeof flags.ref === 'string' ? flags.ref : 'HEAD');
  const holder = holderFor(flags, ctx);
  const waitMs = (flags['wait-timeout'] == null ? 1800 : Number(flags['wait-timeout'])) * 1000;
  const started = ctx.now();
  let shown = '';
  for (;;) {
    const got = tryAcquire(pool, holder, sha, ctx);
    if (got.slot) return {path: got.slot.path, slot: got.slot.slot, sha: got.slot.sha, repo: pool.repo, for: holder.for, created: got.slot.created,
      ...(got.reclaimed.length ? {reclaimed: got.reclaimed} : {}), ...(got.dirty.length ? {skippedDirty: got.dirty.map(d => d.slot)} : {})};
    if (flags.temporary) return temporary(pool, holder, sha, flags.reason);
    if (flags['no-wait'] || ctx.now() - started >= waitMs) throw busyError(pool, ctx, got.dirty);
    const now = leasesOf(pool).map(x => holderText(x.lease, ctx.now)).join('; ');
    if (now !== shown) { ctx.log(`대기: 검수 자리 모두 사용 중 — ${now}`); shown = now; }
    await sleep(ctx.pollMs);
  }
}

// 자리가 모두 찼을 때 이유를 남기고 한 번 쓰는 자리. 돌려줄 때 지운다.
function temporary(pool, holder, sha, reason) {
  const slot = `temp-${randomUUID().slice(0, 8)}`, file = leaseFile(pool, slot);
  createExclusive(file, {...holder, slot, temporary: true, reason});
  try {
    const ready = prepareSlot(pool, slot, sha);
    writeJson(file, {...holder, slot, temporary: true, reason, path: ready.path, sha: ready.sha});
    return {path: ready.path, slot, sha: ready.sha, repo: pool.repo, for: holder.for, temporary: true, reason};
  } catch (error) { fs.rmSync(file, {force: true}); throw error; }
}

function findLeases(home, {target, forKey}) {
  const want = target ? real(target) : null;
  return allPools(home).flatMap(pool => leasesOf(pool).map(x => ({...x, pool})))
    // 경로로 찾을 때 path가 없는(자리를 준비하는 중인) 임차는 뺀다. real('')가 현재 폴더가 되어 모두 일치하기 때문이다.
    .filter(x => want ? typeof x.lease.path === 'string' && x.lease.path !== '' && real(x.lease.path) === want : x.lease.for === forKey);
}

// 경로로 반납할 때 다른 역할이 빌려 쓰는 중인 자리는 풀지 않는다: 회수돼 넘어간 자리를 앞 검수자가 옛 경로로 풀면 새 검수자가
// 모르는 사이 그 자리가 다른 커밋으로 옮겨진다(2026-12-28 [kyle]). 역할 밖 호출·역할 없이 빌린 임차·버려진 임차는 막지 않는다.
function refuseOthers(found, flags, ctx) {
  const role = callerRole(flags, ctx.env);
  if (!role) return;
  const pass = onePass(ctx, () => found);
  for (const {lease} of found) {
    if (!lease.role || sameRole(lease.role, role) || staleReason(lease, pass)) continue;
    throw new Error(`다른 역할이 빌린 자리라 반납하지 않음: ${holderText(lease, ctx.now)}. 앞서 빌렸던 자리면 이미 회수된 것이니 그대로 둔다(확인: kadan slot status). 감독이 대신 돌려줄 때는 kadan slot release --for <카드|역할>`);
  }
}

function release(target, flags, ctx) {
  const forKey = typeof flags.for === 'string' ? flags.for : null;
  if (!target && !forKey) throw new Error(SLOT_USAGE);
  const found = findLeases(ctx.home, {target, forKey});
  if (!found.length) throw new Error(`빌린 자리 없음: ${target ?? `--for ${forKey}`}`);
  if (target) refuseOthers(found, flags, ctx);
  return {released: found.map(({file, lease, pool}) => {
    const dirty = lease.path && fs.existsSync(lease.path) ? git(lease.path, ['status', '--porcelain'], {allowFail: true}) : '';
    if (lease.temporary && lease.path && fs.existsSync(lease.path)) {
      // --force 없이 지운다. 변경이 남아 거부되면 임차를 남기고 알린다.
      const removed = git(pool.repo, ['worktree', 'remove', lease.path], {allowFail: true});
      if (removed === null) return {path: lease.path, slot: lease.slot, kept: true, reason: '임시 자리에 변경이 남아 지우지 못함 — 확인 뒤 다시 release'};
      fs.rmSync(metaFile(pool, lease.slot), {force: true});
    }
    fs.rmSync(file, {force: true});
    return {path: lease.path, slot: lease.slot, for: lease.for, ...(lease.temporary ? {removed: true} : {}),
      ...(dirty ? {warning: '커밋 안 된 변경이 남아 다음 사람이 빌리지 못한다'} : {})};
  })};
}

async function deps(target, flags, ctx) {
  if (!target) throw new Error(SLOT_USAGE);
  const [found] = findLeases(ctx.home, {target});
  if (!found) throw new Error(`빌린 자리가 아님: ${target} (먼저 kadan slot acquire)`);
  const {pool, lease} = found, dir = lease.path;
  const installer = INSTALLERS.find(([lock]) => fs.existsSync(path.join(dir, lock)));
  if (!installer) return {path: dir, installed: false, reason: '잠금 파일 없음'};
  const [lockfile, defaultCommand] = installer;
  const hash = createHash('sha256').update(fs.readFileSync(path.join(dir, lockfile))).digest('hex');
  const meta = readJson(metaFile(pool, lease.slot));
  // 잠금 파일이 같고 node_modules가 남아 있으면 설치하지 않는다(캐시 정리로 지워졌으면 다시 설치).
  if (meta?.lockfile === lockfile && meta.hash === hash && fs.existsSync(path.join(dir, 'node_modules')))
    return {path: dir, installed: false, reason: '잠금 파일 그대로', lockfile};
  const command = typeof flags.cmd === 'string' ? ['/bin/sh', '-c', flags.cmd] : defaultCommand;
  // 설치 기록 지우기와 성공 기록 쓰기는 둘 다 무거운 명령의 자리를 쥔 동안 한다: 지우기는 관문을 통과한 뒤 설치 명령을 띄우기 직전,
  // 쓰기는 명령이 끝난 뒤 자리를 풀기 전. 기록이 맞는 채로 다시 설치하다 끊기면(메모리 보호 76·강제 종료) 반쯤 깔린 node_modules와
  // 맞는 기록이 남아 다음 deps가 건너뛰기 때문에 지운다. 자리 밖에서 지우거나 쓰면 같은 자리의 deps가 겹칠 때 앞 설치의 성공 기록이
  // 뒤 설치의 중단을 가린다(2026-11-22 검수). 75로 시작하지 못하면 설치 명령을 띄우지 않았으므로 기존 기록을 그대로 둔다.
  const record = metaFile(pool, lease.slot);
  // 설치 출력은 표준 오류로 보낸다. 표준 출력은 이 명령의 JSON 결과만 둔다.
  const {code, started, memoryStop} = await runLimitedResult(ctx.home, 'install', command, {
    cwd: dir, env: ctx.env, log: ctx.log, stdio: ['ignore', 2, 2], memory: ctx.memory,
    beforeStart: () => fs.rmSync(record, {force: true}),
    afterExit: result => {
      if (result.started && result.code === 0 && !result.memoryStop) {
        writeJson(record, {lockfile, hash, command, installedAt: new Date().toISOString()});
      }
    },
  });
  // 시작 못 함(75)·메모리 보호 중단(76)과 명령이 스스로 75·76으로 끝남은 종료 코드가 아니라 started·memoryStop으로 구분한다.
  if (!started && code === MEMORY_WAIT_EXIT) throw Object.assign(new Error(`메모리 보호로 설치를 시작하지 않음(종료 ${code}): 설치 명령은 돌리지 않았다. 메모리가 풀린 뒤 다시 한다`), {exitCode: code});
  if (memoryStop) throw Object.assign(new Error(`메모리 보호로 설치를 중단(종료 ${code}): 다음 deps가 다시 설치한다. 바로 다시 돌리지 않는다`), {exitCode: code});
  if (code !== 0) throw Object.assign(new Error(`설치 실패(종료 ${code}): ${command.join(' ')}`), {exitCode: code});
  return {path: dir, installed: true, reason: meta ? '잠금 파일 바뀜 또는 node_modules 없음' : '첫 설치', lockfile};
}

function status(target, ctx) {
  const want = target ? resolveRepo(target, ctx.home) : null;
  const pools = allPools(ctx.home).filter(p => !want || p.repo === want);
  const pass = onePass(ctx, () => pools.flatMap(leasesOf));
  return {pools: pools.map(pool => {
    const cap = Number(readResourceConfig(ctx.home).reviewSlots);
    const leases = new Map(leasesOf(pool).map(x => [x.lease.slot, x.lease]));
    const names = [...Array.from({length: cap}, (_, i) => `slot-${i + 1}`), ...[...leases.keys()].filter(n => n.startsWith('temp-'))];
    return {repo: pool.repo, root: pool.root, slots: names.map(slot => {
      const lease = leases.get(slot), dir = path.join(pool.root, slot);
      if (!lease) return {slot, path: dir, exists: fs.existsSync(dir), free: true};
      const stale = staleReason(lease, pass);
      return {slot, path: dir, exists: fs.existsSync(dir), free: false, for: lease.for, role: lease.role, sha: lease.sha, ageMin: ageMin(lease, ctx.now),
        ...(lease.temporary ? {temporary: true, reason: lease.reason} : {}), ...(stale ? {reclaimable: stale} : {})};
    })};
  })};
}

// 공용 옵션 해석기는 값 없는 옵션 뒤의 위치 인자를 값으로 삼킨다. 여기서 되돌린다(handover --manual과 같은 방식).
function normalize(args, flags) {
  const out = {...flags}, rest = [...args];
  for (const name of ['no-wait', 'temporary']) if (typeof out[name] === 'string') { rest.push(out[name]); out[name] = true; }
  return {args: rest, flags: out};
}

export async function slotCommand(rawArgs, rawFlags, {home, floor = null, sessionName = null, env = process.env, now = () => Date.now(), pollMs = 5000, log = m => console.error(m), memory = {},
  storeMail = null, readGenerations = dir => readRecoveryLedger(dir, ['start', 'stop'])}) {
  const {args, flags} = normalize(rawArgs, rawFlags);
  const [action, target] = args;
  if (flags.help || !action) return SLOT_USAGE;
  const ctx = {home, floor, sessionName, env, now, pollMs, log, memory, storeMail, readGenerations};
  if (action === 'acquire') return acquire(target, flags, ctx);
  if (action === 'release') return release(target, flags, ctx);
  if (action === 'deps') return deps(target, flags, ctx);
  if (action === 'status' || action === 'list') return status(target, ctx);
  throw new Error(SLOT_USAGE);
}
