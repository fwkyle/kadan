// 시니어 따라 보기 탭 — 로티에 읽기 전용 탭을 띄워 진행 출력을 보여 준다(2026-10-16 [kyle]).
// 헤드리스 호출의 탭은 호출이 끝나면 닫는다. 대화형 호출의 탭은 세션과 함께 남겨 두고(2026-11-19 [kyle]) 그 세션을 끌 때
// (정리 명령·남긴 세션 내보내기) 닫는다(closeKeptTab).
// 탭은 꾸밈이다: 어떤 실패도 던지지 않고 건너뜀 사유로 돌려준다. 역할이 아니므로 KADAN_ROLE·kadan-* 이름·start 원장 사건을 쓰지 않는다.
// 로티 호출은 rottie-cli의 runRottie 길목(운영 로티 보호 포함)을 그대로 쓴다.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {effectiveWindow} from './window-setting.mjs';
import {scrubForAI} from './explain-input.mjs';
import {assertNotLiveRottie} from './live-floor-guard.mjs';
import {parseRottieCreateEvidence, runRottie} from './rottie-cli.mjs';

// 'on'이면 켜고 'off'면 끈다. 없으면 SENIOR_TAB_DEFAULT_ON을 따른다.
// 로티 terminal create에는 포커스를 끄는 옵션이 없다. 2026-10-16 실측(docs/senior.md)에서 로티가 맨 앞으로 오지 않아 기본은 켬이다.
// 로티가 앞으로 오는 것이 확인되면 false로 바꿔 실패 닫힘(자동 열기 끔)으로 돌린다.
// 로티에 포커스 없는 create 옵션이 생기면 buildSeniorTabCreateArgv에 그 옵션을 붙인다.
export const SENIOR_TAB_ENV = 'KADAN_SENIOR_TAB';
export const SENIOR_TAB_DEFAULT_ON = true;

const shellWord = value => /^[A-Za-z0-9_@%+:,./-]+$/.test(value) ? value : `'${String(value).replace(/'/g, "'\\''")}'`;
// 작은 JSON 파일을 링크를 따라가지 않고 읽는다. 정규 파일일 때만 읽고(링크·폴더 거절), 못 읽은 까닭을 가려 돌려준다 —
// '읽지 못함'과 '없음'과 '읽었더니 닫힘'은 서로 다른 일이다. 반환: {ok: true, value} | {ok: false, why}.
// why: missing(없음) · not-regular(링크·폴더 등) · too-big · unreadable · bad-json
const SMALL_FILE_LIMIT = 64 * 1024;
export function readRegularJson(file) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) { return {ok: false, why: error.code === 'ENOENT' ? 'missing' : 'unreadable'}; }
  if (!stat.isFile()) return {ok: false, why: 'not-regular'};
  if (stat.size > SMALL_FILE_LIMIT) return {ok: false, why: 'too-big'};
  let text;
  try {
    // lstat과 읽기 사이에 링크로 바뀌어도 따라가지 않는다.
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { if (!fs.fstatSync(fd).isFile()) return {ok: false, why: 'not-regular'}; text = fs.readFileSync(fd, 'utf8'); }
    finally { fs.closeSync(fd); }
  } catch (error) { return {ok: false, why: error.code === 'ELOOP' ? 'not-regular' : 'unreadable'}; }
  try { return {ok: true, value: JSON.parse(text)}; } catch { return {ok: false, why: 'bad-json'}; }
}
// 그 자리에 써도 되는가: 아무것도 없거나 정규 파일일 때만이다. 링크·폴더가 있으면 쓰지 않는다(거절).
function writableSpot(file) {
  const stat = fs.lstatSync(file, {throwIfNoEntry: false});
  return !stat || stat.isFile();
}
// 임시 파일에 쓴 뒤 옮긴다: 다른 프로세스가 읽는 순간에 반쯤 쓴 파일이 보이지 않는다. 부르는 쪽이 먼저 writableSpot으로 자리를 본다.
// 임시 파일도 새로 만들 때만 쓴다(이미 있는 이름·링크 위에 쓰지 않는다). 옮기지 못하면 임시 파일을 남기지 않는다.
function writeAtomic(file, text) {
  const temp = `${file}.${process.pid}.tmp`;
  try { fs.unlinkSync(temp); } catch { /* 없으면 지울 것이 없다 */ }
  fs.writeFileSync(temp, text, {mode: 0o600, flag: 'wx'});
  try { fs.renameSync(temp, file); }
  catch (error) { try { fs.unlinkSync(temp); } catch { /* 이미 없다 */ } throw error; }
}

// 복구 근거: 호출 폴더의 tab.json. create 전에 키를 먼저 쓰고 결과가 나올 때마다 갱신한다(동기). 쓰기 실패는 삼킨다.
// 사람은 이 key로 로티에서 그 탭을 직접 닫는다. 제목·키로 목록을 뒤져 자동으로 지우지는 않는다.
// 그 자리에 정규 파일이 아닌 것(링크·폴더)이 있으면 쓰지 않는다. 깨진 글이면 새로 쓴다.
export function writeTabState(dir, state) {
  try {
    const file = path.join(dir, 'tab.json');
    if (!writableSpot(file)) return;
    const read = readRegularJson(file);
    if (!read.ok && (read.why === 'not-regular' || read.why === 'too-big')) return;
    const prev = read.ok && read.value && typeof read.value === 'object' && !Array.isArray(read.value) ? read.value : {};
    writeAtomic(file, JSON.stringify({...prev, ...state, at: new Date().toISOString()}));
  } catch { /* 꾸밈이다 */ }
}

const reasonOf = error => error?.code || error?.message || String(error);
// 닫기 실패의 이유: 코드만으로는 로티 서버의 실패인지 CLI 응답 없음·끊김인지 가를 수 없어 문구도 남긴다(KDN-TODO-013).
// 문구에 섞인 비밀값은 자르기 전에 가리고, 정리 줄에 들어가게 한 줄로 줄인다. RottieFloorError의 문구는 이미 코드로 시작한다.
const CLOSE_REASON_MAX = 300;
function closeReasonOf(error) {
  const code = error?.code, message = String(error?.message ?? '');
  const text = code && message && !message.startsWith(`${code}:`) ? `${code}: ${message}` : message || reasonOf(error);
  const line = scrubForAI(text).replace(/\s+/gu, ' ').trim();
  return line.length > CLOSE_REASON_MAX ? line.slice(0, CLOSE_REASON_MAX) + '…' : line;
}

export function seniorTabEnabled(env) {
  const value = env[SENIOR_TAB_ENV];
  return value === 'on' ? true : value === 'off' ? false : SENIOR_TAB_DEFAULT_ON;
}

export function buildSeniorTabCreateArgv({card, adviceId, command, suffix}) {
  return ['terminal', 'create', '--workspace', card.repoPath, '--title', `시니어 · ${card.key}${suffix ? ` · ${suffix}` : ''}`,
    '--command', command, '--idempotency-key', `kadan-senior-${adviceId}`, '--json'];
}

export function seniorAttachCommand(seat) {
  return `tmux -L ${shellWord(seat.socket)} attach -r -t ${shellWord('=' + seat.session)}`;
}

// 열린 탭은 같은 call(argv)로 닫는다. 생성 여부를 모르면 복구용 키만 남긴다.
export function openSeniorTab({home, env, card, adviceId, dir, seat, followScript,
  parentPid = process.pid, rottie, suffix}) {
  try {
    if (!seniorTabEnabled(env)) return {tab: 'skipped', tabReason: 'tab-off'};
    const setting = effectiveWindow(env, home);
    if (setting.window.value !== 'rottie') return {tab: 'skipped', tabReason: 'window-none'};
    const bin = setting.rottieBin.value;
    if (!bin) return {tab: 'skipped', tabReason: 'rottie-bin-missing'};
    // 가드는 KADAN_HOME으로 기본 홈 여부를 가린다. 호출자가 env에 안 넣었어도 이번 호출의 홈으로 판정한다.
    const runEnv = {...env, KADAN_ROTTIE_BIN: bin, KADAN_HOME: home};
    assertNotLiveRottie(runEnv);
    const call = rottie ?? (argv => runRottie(argv, spawnSync, runEnv));
    const command = seat ? seniorAttachCommand(seat) : `/bin/bash ${shellWord(followScript)} ${shellWord(dir)} ${parentPid}`;
    // workspace가 로티에 열려 있지 않으면(ROTTIE_WORKSPACE_NOT_OPEN) 새로 추가하지 않고 건너뛴다.
    const argv = buildSeniorTabCreateArgv({card, adviceId, command, suffix});
    const key = argv[argv.indexOf('--idempotency-key') + 1];
    writeTabState(dir, {key, state: 'creating'});
    let envelope;
    try { envelope = call(argv); } catch (error) {
      // skipped는 생성이 없었다고 확실할 때만(typed 오류이면서 effect none)이다. JSON 응답 없이 끝난 경우는
      // 종료 코드·신호와 무관하게 탭이 생겼을 수 있으므로 unknown이다. 제목으로 뒤져 지우지 않고 키만 남긴다.
      if (error?.effect === 'none' && error?.code !== 'ROTTIE_JSON_PARSE') {
        writeTabState(dir, {state: 'skipped', reason: reasonOf(error)});
        return {tab: 'skipped', tabReason: reasonOf(error)};
      }
      writeTabState(dir, {state: 'unknown', reason: reasonOf(error)});
      return {tab: 'unknown', tabReason: reasonOf(error), tabKey: key};
    }
    try {
      const id = parseRottieCreateEvidence(envelope).rottieTerminalId;
      writeTabState(dir, {state: 'opened', rottieTerminalId: id});
      return {tab: 'opened', rottieTerminalId: id, call, tabKey: key};
    } catch (error) {
      writeTabState(dir, {state: 'unknown', reason: reasonOf(error)});
      return {tab: 'unknown', tabReason: reasonOf(error), tabKey: key};
    }
  } catch (error) {
    return {tab: 'skipped', tabReason: reasonOf(error)};
  }
}

// 닫고, 닫힌 탭이 목록에 남아 있으면 자기가 만든 탭만 remove한다. 실패해도 던지지 않는다.
export function closeSeniorTab(opened) {
  const {call, rottieTerminalId: id} = opened;
  const target = ['--terminal', id, '--json'];
  try {
    call(['terminal', 'close', ...target]);
  } catch (error) {
    return {tab: 'close-failed', tabReason: closeReasonOf(error)};
  }
  // show가 NOT_FOUND일 때만 사라진 것이다. 다른 오류는 남았는지 모르므로 자기 id를 remove해 본다(재시도는 없다).
  let reason = 'removed-after-close';
  try { call(['terminal', 'show', ...target]); } catch (error) {
    if (error?.code === 'ROTTIE_TERMINAL_NOT_FOUND') return {tab: 'closed'};
    reason = `removed-after-show-error: ${reasonOf(error)}`;
  }
  try {
    call(['terminal', 'remove', ...target]);
    return {tab: 'closed', tabReason: reason};
  } catch (error) {
    return {tab: 'close-failed', tabReason: `remove: ${closeReasonOf(error)}`};
  }
}

// ---- 닫을 탭 표지 ----
// 남겨 둔 탭은 연 호출이 끝난 뒤에 닫는다. 그 세션이 이미 없어도(내보낼 때 닫지 못함·재부팅) 다음 정리 명령이 탭을 찾을 수 있게,
// 홈의 작은 폴더(`senior-open-tabs/`)에 탭마다 표지 파일 하나를 둔다. 원장·advice 폴더 전체를 훑지 않는다.
//  - 만든다: 대화형 호출이 탭을 열었을 때, 그리고 닫으려다 닫지 못했을 때(건너뜀·실패).
//  - 지운다: 확실할 때만 — 닫기가 확인됐거나(닫힘·로티가 '그런 탭 없음'으로 답함), 탭 기록(tab.json)을 정상으로 읽었더니 이미 닫힘일 때.
//    탭 기록을 읽지 못했거나 깨졌거나 모양이 다르면 '모름'이다: 표지를 그대로 두고 이유를 보인다(2026-11-19 재검수 발견 2).
//  - 파일 하나가 탭 하나라 여러 호출이 동시에 써도 서로 덮어쓰지 않는다(목록 파일 하나를 읽고-고쳐-쓰지 않는다).
// 표지는 찾는 실마리일 뿐이다: 닫는 탭 id는 그 호출 폴더의 tab.json에서 읽고, 표지의 id와 같을 때만 닫는다.
// 표지와 tab.json은 정규 파일일 때만 읽고 쓴다(링크·폴더 거절). 호출 폴더가 이 홈의 것인지는 실제 경로로 본다.
export const OPEN_TABS_DIR = 'senior-open-tabs';
// 정리 명령 한 번이 보는 표지 수. 표지마다 tmux·로티를 부르고 그동안 자리 잠금을 쥐므로 상한을 둔다(KDN-TODO-474).
export const OPEN_TABS_PER_SWEEP = 20;
// 다시 닫아 볼 수 있는 탭 상태: 열려 있거나, 닫으려다 실패했다.
const RETRYABLE = new Set(['opened', 'close-failed']);
const markerFile = (home, dir) => path.join(home, OPEN_TABS_DIR, `${path.basename(path.dirname(dir))}--${path.basename(dir)}.json`);
// 표지 폴더가 진짜 폴더인가: 'dir' | 'absent' | 'not-directory'(링크이거나 폴더가 아니다 — 읽지도 쓰지도 않는다).
function markerFolderKind(home) {
  const stat = fs.lstatSync(path.join(home, OPEN_TABS_DIR), {throwIfNoEntry: false});
  return !stat ? 'absent' : stat.isDirectory() ? 'dir' : 'not-directory';
}

// 탭 기록 읽기. 반환: {ok: true, state, id, idWhy?} | {ok: false, why}. why는 tab-record-<못 읽은 까닭> 또는 tab-record-bad-shape.
// id는 탭 id가 정상 형식(빈 글이 아닌 글)일 때만 그 값이고, 아니면 null이며 idWhy에 까닭이 있다(tab-id-missing: 칸이 없음 · tab-id-bad-shape: 글이 아님·빈 글).
function readTabState(dir) {
  const read = readRegularJson(path.join(dir, 'tab.json'));
  if (!read.ok) return {ok: false, why: `tab-record-${read.why}`};
  const value = read.value;
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.state !== 'string') return {ok: false, why: 'tab-record-bad-shape'};
  const raw = value.rottieTerminalId;
  if (typeof raw === 'string' && raw) return {ok: true, state: value.state, id: raw};
  return {ok: true, state: value.state, id: null, idWhy: raw == null ? 'tab-id-missing' : 'tab-id-bad-shape'};
}

// 그 호출 폴더의 표지에 적힌 탭 id. 반환: {kind: 'absent'} | {kind: 'id', id} | {kind: 'unknown', why}(읽지 못함·링크·id 없음).
function markerId(home, dir) {
  const kind = markerFolderKind(home);
  if (kind === 'absent') return {kind: 'absent'};
  if (kind !== 'dir') return {kind: 'unknown', why: 'marker-folder-not-directory'};
  const read = readRegularJson(markerFile(home, dir));
  if (!read.ok) return read.why === 'missing' ? {kind: 'absent'} : {kind: 'unknown', why: read.why === 'not-regular' ? 'marker-not-regular' : 'marker-unreadable'};
  const id = read.value?.rottieTerminalId;
  return typeof id === 'string' && id ? {kind: 'id', id} : {kind: 'unknown', why: 'marker-unreadable'};
}
// 탭 id의 닫힘이 확인됐을 때 그 표지를 지운다 — 표지가 '바로 그 탭'의 것일 때만이다(표지의 id와 정확히 같다).
// 다른 탭의 닫힘으로 표지를 지우면 아직 열린 탭을 다시는 찾지 못한다(2026-11-19 재검수 2).
// 반환: null(지웠거나 표지가 없다) | 표지를 남긴 까닭.
function forgetClosedTab(home, dir, id) {
  const marker = markerId(home, dir);
  if (marker.kind === 'absent') return null;
  if (marker.kind === 'unknown') return marker.why;
  if (marker.id !== id) return 'tab-id-differs';
  forgetOpenTab(home, dir);
  return null;
}

// 표지 쓰기. 표지 폴더가 진짜 폴더이고 표지 자리에 아무것도 없거나 정규 파일일 때만 쓴다(링크·폴더가 있으면 쓰지 않는다).
export function rememberOpenTab(home, dir, id) {
  try {
    if (markerFolderKind(home) === 'absent') {
      // 두 호출이 동시에 처음 만들면 늦은 쪽은 '이미 있음'을 받는다. 그것은 실패가 아니다 — 아래에서 폴더 종류를 다시 본다.
      try { fs.mkdirSync(path.join(home, OPEN_TABS_DIR), {mode: 0o700}); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    if (markerFolderKind(home) !== 'dir') return;
    const file = markerFile(home, dir);
    if (!writableSpot(file)) return;
    writeAtomic(file, JSON.stringify({dir, rottieTerminalId: id, at: new Date().toISOString()}) + '\n');
  } catch { /* 꾸밈이다: 표지를 못 써도 호출·정리는 그대로 간다 */ }
}
export function forgetOpenTab(home, dir) {
  try { if (markerFolderKind(home) === 'dir') fs.unlinkSync(markerFile(home, dir)); } catch { /* 없으면 지울 것이 없다 */ }
}

// 그 경로가 이 홈의 advice/ 아래인가 — 실제 경로(링크를 푼 경로)로 본다. 반환: true | false | null(실제 경로를 얻지 못함).
// 그 경로는 있는데 이 홈에 advice/가 아직 없으면 이 홈의 것이 아니다(false).
export function insideAdvice(home, dir) {
  let real, root;
  try { real = fs.realpathSync(dir); } catch { return null; }
  try { root = fs.realpathSync(path.join(home, 'advice')); } catch (error) { return error.code === 'ENOENT' ? false : null; }
  const rel = path.relative(root, real);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// 표지 목록(읽기만 한다). 줄마다 {file, dir, id, status, why?}.
//  pending — 닫아 볼 탭이다: 호출 폴더가 이 홈의 advice/ 아래이고, 표지 이름이 그 폴더에서 나온 이름이며, tab.json의 탭 id가 표지와 같다
//  stale   — 탭 기록을 정상으로 읽었고, 그 기록의 탭 id가 표지의 id와 정확히 같으며, 이미 닫힘이다(표지만 남음). 지워도 되는 것은 이것뿐이다
//  invalid — 닫을 수 없는 표지: 믿을 수 없거나(깨진 글·링크·다른 홈·이름 불일치·탭 id 불일치) 탭 기록을 읽지 못해 모른다. 닫지도 지우지도 않는다
// files를 주면 그 표지만 읽는다(정리 명령이 한 번에 볼 묶음).
export function listOpenTabs(home, files = markerFiles(home)) {
  if (markerFolderKind(home) === 'not-directory') {
    return [{file: path.join(home, OPEN_TABS_DIR), dir: null, id: null, status: 'invalid', why: 'marker-folder-not-directory'}];
  }
  return files.map(file => judgeMarker(home, file));
}
// 표지 파일 경로 목록(이름 순). 표지를 읽지 않는다.
function markerFiles(home) {
  if (markerFolderKind(home) !== 'dir') return [];
  const folder = path.join(home, OPEN_TABS_DIR);
  try { return fs.readdirSync(folder).filter(name => name.endsWith('.json')).sort().map(name => path.join(folder, name)); } catch { return []; }
}
function judgeMarker(home, file) {
  const marker = readRegularJson(file);
  if (!marker.ok) return {file, dir: null, id: null, status: 'invalid', why: marker.why === 'not-regular' ? 'marker-not-regular' : 'marker-unreadable'};
  const value = marker.value;
  const dir = typeof value?.dir === 'string' ? value.dir : null, id = typeof value?.rottieTerminalId === 'string' ? value.rottieTerminalId : null;
  const bad = why => ({file, dir, id, status: 'invalid', why});
  if (!dir || !path.isAbsolute(dir)) return bad('marker-outside-home');
  const inside = insideAdvice(home, dir);
  if (inside === null) return bad('call-dir-missing');
  if (!inside) return bad('marker-outside-home');
  if (markerFile(home, dir) !== file) return bad('marker-name-differs');
  const tab = readTabState(dir);
  if (!tab.ok) return bad(tab.why);
  // 상태를 보기 전에 '바로 그 탭'의 기록인지 본다: 기록의 탭 id가 정상 형식이고 표지의 id와 정확히 같다.
  // 닫힘이라고 적혀 있어도 id가 없거나 형식이 틀리거나 표지와 다르면 다른 탭의 일일 수 있다 — 표지를 지우지 않는다.
  if (!id) return bad('marker-unreadable');
  if (!tab.id) return bad(tab.idWhy);
  if (tab.id !== id) return bad('tab-id-differs');
  if (tab.state === 'closed') return {file, dir, id, status: 'stale'};
  if (!RETRYABLE.has(tab.state)) return bad('tab-state-not-open');
  return {file, dir, id, status: 'pending'};
}
// 닫지 못한 탭을 다음 정리가 다시 닫아 보는가 — 다음 정리와 같은 판정으로 지금 표지를 본다. 반환: null(다시 닫는다) | 다시 닫지 않는 까닭.
function whyNotRetried(home, dir) {
  if (markerFolderKind(home) === 'not-directory') return 'marker-folder-not-directory';
  if (markerId(home, dir).kind === 'absent') return 'marker-not-written';
  const entry = judgeMarker(home, markerFile(home, dir));
  return entry.status === 'pending' ? null : entry.why ?? 'tab-state-not-open';
}

// 남겨 둔 탭 닫기(정리 명령·남긴 세션 내보내기). 탭을 연 호출은 이미 끝났으므로 호출 폴더의 tab.json에 적힌 자기 탭 id로 닫는다.
// 탭을 여는 스위치(KADAN_SENIOR_TAB)·창 설정과 무관하다: 그 값은 '새 탭을 열지'이고, 전에 연 자기 탭을 치우는 일과는 다르다
// (카단 pane 안의 감독은 KADAN_WINDOW=none을 물려받는다). 필요한 것은 로티 실행 파일과 운영 로티 보호(기본이 아닌 홈은 거절)뿐이다.
// 반환: 닫을 탭이 없으면 null, 닫았으면 {tab: 'closed'}, 못 닫았으면 {tab: 'close-skipped'|'close-failed', tabReason}. 던지지 않는다.
// 닫히면 표지를 지우고, 닫지 못하면 표지를 남겨(없으면 만들어) 다음 정리 명령이 다시 찾게 한다. 제목·키로 목록을 뒤져 지우지 않는다.
// 표지를 남길 수 없어(다른 탭의 표지·깨진 표지·링크·쓰기 실패) 다음 정리가 이 탭을 다시 닫지 않으면 manualClose에 까닭과 직접 닫을 탭을 싣는다.
// 탭 기록이 있는데 읽지 못하면(깨짐·링크) 닫지 않고 그 이유를 돌려준다 — 표지는 건드리지 않는다.
export function closeKeptTab({home, env, dir, rottie}) {
  const tab = readTabState(dir);
  if (!tab.ok) return tab.why === 'tab-record-missing' ? null : {tab: 'close-skipped', tabReason: tab.why};
  // 정상으로 읽었고 이미 닫힘이면 로티를 부르지 않고 표지를 지운다 — 그 기록이 표지가 가리키는 바로 그 탭의 것일 때만이다
  // (기록의 탭 id가 정상 형식이고 표지의 id와 정확히 같다). 아니면 표지를 남기고 까닭을 돌려준다.
  // 그 밖에 닫을 탭이 없는 상태(열지 않음 등)는 표지를 건드리지 않는다.
  if (tab.state === 'closed') {
    if (markerId(home, dir).kind === 'absent') return null;
    const kept = tab.id ? forgetClosedTab(home, dir, tab.id) : tab.idWhy;
    return kept ? {tab: 'close-skipped', tabReason: kept} : null;
  }
  const id = RETRYABLE.has(tab.state) ? tab.id : null;
  if (!id) return null;
  let result;
  try {
    const bin = effectiveWindow(env, home).rottieBin.value;
    if (!bin) result = {tab: 'close-skipped', tabReason: 'rottie-bin-missing'};
    else {
      const runEnv = {...env, KADAN_ROTTIE_BIN: bin, KADAN_HOME: home};
      assertNotLiveRottie(runEnv);
      // 닫으려는 탭이 로티에 이미 없으면(사람이 남겨 둔 탭을 보고 직접 닫았거나, 세션이 꺼져 로티가 치웠다) 닫힌 것이다.
      // 실패로 두면 표지가 영영 남아 정리 때마다 다시 시도한다. 가짜 로티의 답(ROTTIE_TERMINAL_NOT_FOUND)을 기준으로 했다.
      let gone = false;
      const inner = rottie ?? (argv => runRottie(argv, spawnSync, runEnv));
      const call = argv => {
        try { return inner(argv); }
        catch (error) { if (argv[1] === 'close' && error?.code === 'ROTTIE_TERMINAL_NOT_FOUND') gone = true; throw error; }
      };
      result = closeSeniorTab({call, rottieTerminalId: id});
      if (gone) result = {tab: 'closed', tabReason: 'already-gone'};
      // 실패해도 탭 id는 tab.json에 그대로 남는다(상태만 close-failed) — 다음에 다시 닫아 본다.
      writeTabState(dir, {state: result.tab, reason: result.tabReason});
    }
  } catch (error) {
    result = {tab: 'close-skipped', tabReason: reasonOf(error)};
  }
  // 닫은 것은 tab.json의 그 탭(id)이다. 표지가 그 탭의 것일 때만 지우고, 다른 탭 id의 표지는 건드리지 않는다(덮어쓰지도 않는다).
  // 닫지 못했을 때 그 탭의 표지가 이미 있으면 다시 쓰지 않는다: 쓸 때마다 가장 새 표지가 되어 정리의 차례(nextMarkers)가 처음으로 돌아오지 못한다.
  if (result.tab === 'closed') forgetClosedTab(home, dir, id);
  else if (markerId(home, dir).kind === 'absent') rememberOpenTab(home, dir, id);
  const why = result.tab === 'closed' ? null : whyNotRetried(home, dir);
  return why ? {...result, manualClose: {why, rottieTerminalId: id, dir}} : result;
}

// 정리 명령의 탭 훑기: 표지가 가리키는 탭 가운데 세션 없이 남은 것을 닫는다. seen은 이번 정리가 본 세션들의 호출 폴더다
// (그 탭은 세션 줄에서 이미 다뤘다 — 껐으면 닫아 봤고, 뒀으면 그 세션의 탭이라 그대로 둔다).
// 나머지 탭은 presence(호출 폴더)로 그 세션이 있는지 묻는다(부른 쪽이 준다 — 기록에 적힌 세션 이름으로 같은 소켓에 직접 조회한다).
//  gone    — 세션이 없다는 것이 확정됐다. 이때만 닫는다
//  present — 그 이름의 세션이 있다(호출 폴더 칸이 비었거나 기록과 달라도). 탭을 두고 진행 중으로 본다
//  unknown — 모른다(조회 실패·다른 소켓의 호출·세션 기록 없음). 탭을 두고 이유를 보인다
// 세션 목록에 그 호출 폴더가 보이지 않는다는 것만으로는 세션이 없다고 보지 않는다(2026-11-19 재검수 발견 1: 목록의 경로 칸이 빈 살아 있는 세션).
// 오래된 표지부터, 한 번에 limit개까지만 본다(nextMarkers). 못 본 표지가 있으면 끝에 {action: 'tab-rest', count, limit} 한 줄을 붙인다.
// dryRun이면 무엇을 닫을지만 돌려주고 표지·탭 기록·차례 기록을 바꾸지 않는다. 반환: 줄마다 {dir, id, action: tab-closed|tab-would-close|tab-left, why?, tab?}.
export function sweepOpenTabs({home, env, rottie, seen, presence, dryRun = false, limit = OPEN_TABS_PER_SWEEP}) {
  const sweepOne = entry => {
    const {dir, id} = entry;
    if (entry.status === 'stale') { if (!dryRun) forgetOpenTab(home, dir); return null; }
    if (entry.status === 'invalid') return {dir, id, action: 'tab-left', why: entry.why};
    if (handled.has(entry.file)) return null;
    let session;
    try { session = presence(dir); } catch { session = {state: 'unknown', why: 'query-failed'}; }
    if (session?.state !== 'gone') {
      return {dir, id, action: 'tab-left', why: session?.state === 'present' ? 'session-present' : session?.why ?? 'query-failed'};
    }
    if (dryRun) return {dir, id, action: 'tab-would-close'};
    const tab = closeKeptTab({home, env, dir, rottie});
    return tab?.tab === 'closed' ? {dir, id, action: 'tab-closed', tab}
      : {dir, id, action: 'tab-left', why: tab ? `${tab.tab}: ${tab.tabReason}` : 'no-open-tab', ...(tab ? {tab} : {})};
  };
  // 세션 줄에서 이미 다룬 표지는 조회가 들지 않으므로 상한에 세지 않는다. 세면 본 실행(세션을 끄며 표지를 먼저 지운다)과 미리보기의 묶음이 어긋난다.
  // 상한에서 빼는 것과 조회를 건너뛰는 것은 같은 판정(handled)을 쓴다: 이름이 맞는 표지만 읽어 호출 폴더의 실제 경로를 견준다
  // (홈을 링크 경로로 부른 세션이 섞여 있을 수 있고, 다른 홈의 세션이 같은 표지 이름을 낼 수 있다).
  const names = new Set([...seen].map(dir => path.basename(markerFile(home, dir)))), reals = new Set([...seen].map(realOf));
  const markers = markersByAge(home);
  const handled = new Set(markers.filter(({name}) => names.has(name)).map(({file}) => judgeMarker(home, file))
    .filter(({dir}) => dir && reals.has(realOf(dir))).map(({file}) => file));
  const others = markers.filter(({file}) => !handled.has(file));
  const chosen = nextMarkers(others, limit, readCursor(home)), rest = others.length - chosen.length;
  const rows = listOpenTabs(home, [...handled, ...chosen.map(({file}) => file)]).map(sweepOne).filter(Boolean);
  if (!dryRun) writeCursor(home, rest ? chosen.at(-1) : null);
  return rest ? [...rows, {dir: null, id: null, action: 'tab-rest', count: rest, limit}] : rows;
}
const realOf = dir => { try { return fs.realpathSync(dir); } catch { return dir; } };
const olderFirst = (a, b) => a.at - b.at || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
// 표지를 오래된 순(수정 시각, 같으면 이름)으로. 표지를 읽지 않으므로 깨진 표지·링크(링크 자신의 시각)도 같은 줄에 선다.
function markersByAge(home) {
  // 시각을 읽지 못한 표지는 가장 오래된 것으로 본다(그 이유는 표지를 읽을 때 줄로 보인다).
  const timeOf = file => { try { return fs.lstatSync(file).mtimeMs; } catch { return 0; } };
  return markerFiles(home).map(file => ({file, name: path.basename(file), at: timeOf(file)})).sort(olderFirst);
}
// 이번에 볼 표지: 지난번에 마지막으로 본 자리(cursor) 뒤부터 limit개이고, 끝에 닿으면 처음으로 돌아간다. 상한 이하이면 전부다.
// 풀리지 않는 옛 표지가 많아도 뒤의 표지까지 차례가 온다.
function nextMarkers(markers, limit, cursor) {
  if (markers.length <= limit) return markers;
  const start = cursor ? Math.max(0, markers.findIndex(marker => olderFirst(marker, cursor) > 0)) : 0;
  return [...markers.slice(start), ...markers.slice(0, start)].slice(0, limit);
}
// 차례 기록: 마지막으로 본 표지의 (수정 시각, 이름). 표지는 고치지 않고 이 파일 하나에만 적는다. 부르는 쪽(정리 명령)이 자리 잠금을 쥐고 있다.
// 못 본 표지가 없으면 치운다(null). 읽지 못하거나 모양이 다르면 처음부터 본다. 링크·폴더면 읽지도 쓰지도 지우지도 않는다.
const cursorFile = home => path.join(home, 'senior-open-tabs-cursor.json');
function readCursor(home) {
  const {value} = readRegularJson(cursorFile(home));
  return Number.isFinite(value?.at) && typeof value.name === 'string' ? value : null;
}
function writeCursor(home, last) {
  const file = cursorFile(home);
  try {
    if (!writableSpot(file)) return;
    if (last) writeAtomic(file, JSON.stringify({at: last.at, name: last.name}) + '\n');
    else fs.unlinkSync(file);
  } catch { /* 치울 것이 없거나 쓰지 못했다: 다음 정리는 적힌 자리(없으면 처음)부터 본다 */ }
}

// 호출 도중(탭 생성 중 포함) TERM/INT를 받으면 탭을 닫고 신호 관례 코드로 나간다. 해제 함수를 돌려준다.
// onSignal은 닫은 뒤 상태·원장을 남기는 자리다. 어느 쪽이 실패해도 원래 신호 종료 코드는 지킨다.
export function closeOnSignal(close, exit = code => process.exit(code), onSignal = () => {}) {
  const handle = (signal, code) => () => {
    try { close(); } catch { /* 종료 코드를 지킨다 */ }
    try { onSignal(signal); } catch { /* 종료 코드를 지킨다 */ }
    exit(code);
  };
  const handlers = {SIGTERM: handle('SIGTERM', 143), SIGINT: handle('SIGINT', 130)};
  for (const [signal, handler] of Object.entries(handlers)) process.once(signal, handler);
  return () => { for (const [signal, handler] of Object.entries(handlers)) process.removeListener(signal, handler); };
}
