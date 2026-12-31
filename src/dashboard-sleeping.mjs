// Why: 로티(잠든 역할 서랍)와 사람이 "지금 잠든 역할이 누구이고 깨울 수 있는가"를 한 번에 읽는다.
// 읽기 창구 GET /api/dashboard/sleeping과 `kadan sleep --list`가 이 판독기 하나를 같이 쓴다(본문 모양이 같다).
// 계약: docs/role-sleep-api.md. 잠든 역할 = 그 세션의 마지막 수명 사건이 잠재움 stop(lifecycle-tail.mjs isSleepStop).
//
// 읽기만 한다. 원장에 아무것도 쓰지 않고, 재우기·깨우기의 판정과 출력을 바꾸지 않는다.
// 본문에는 "지금"에 따라 변하는 칸이 없다(collectedAt만 예외이고 ETag에서 빠진다) — 같은 상태면 304가 난다.
//
// 데이터가 10배면? 대시보드 서버 기본 경로(SQLite)는 조회 캐시의 대시보드 상태표를 읽는다(아래 dashRead 주석).
//  변화 없는 요청은 캐시 잠금 1번 + O(1) 표식 비교, 수명 사건이 바뀐 요청만 수명 사건 수에 비례, 우편 수는 색인으로 고른
//  안 읽은 우편·답 대기 행 수에 비례한다. 원장 배열을 들지 않는다.
//  다른 프로세스가 조회 캐시를 잠그고 있으면 기다리지 않고 앞 값 뒤의 원본 꼬리만 본다(source-tail.mjs, 상한 5,000행).
// 옛 원장 배열 경로(readEntries 주입 — kadan sleep --list, 저장소 없는 홈)는 다음과 같다.
//  - 바뀐 것이 없으면: 사건 번호 확인과 지문 확인(기본키 조회 SQL 몇 번 — 끝 사건 1줄 + 원장 흐름 머리 줄)뿐이다.
//  - 감시 주기 줄·우편 수와 무관한 줄(MAIL_NEUTRAL)만 붙었으면: 붙은 줄만 훑고 우편 상태는 그대로 쓴다.
//  - 그 밖의 줄이 붙었고 잠든 역할이 있으면: 우편 상태 1번(원장 길이에 비례, 그 줄이 붙은 뒤 첫 요청에).
//  - 증분 읽기가 새 원장 줄을 처음 반영할 때 공용 판독기가 배열을 복사한다(concat, 원장 길이 비례).
//  - 처음·저장소 파일 교체·사건 번호 감소·지문 변화: 전체 훑기 1번. 그대로면 시간이 지나도 다시 훑지 않는다.
// 요청마다 하는 일(잠든 역할이 있을 때만): 실행 모델 설정 읽기 1번, 관계표 파일 확인 1번(지문이 같으면 다시 해석하지 않는다),
// 세션 목록 조회 1번,
// 잠든 역할의 실행기마다 모델 목록 1번, 역할마다 작업 폴더 확인 1번 + 대화 파일 확인 1번.
// 대화 파일 확인은 찾은 경로를 기억해 그 경로만 다시 본다. 기억이 없거나 그 파일이 사라졌을 때만 글롭으로 다시 찾는다
// (claude의 저장 틀은 `~/.claude/projects/*/<대화>.jsonl`이라 글롭 1번이 프로젝트 폴더 수만큼의 파일 확인이다).
import fs from 'node:fs';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {storageMode, storageSnapshot, databaseIdentity} from './storage.mjs';
import {readLedgerIncremental} from './ledger-incremental.mjs';
import {ledgerBy} from './ledger.mjs';
import {mailboxView, mailReminderCandidates, mailWaitingLetters} from './mail-view.mjs';
import {withDashState, ROW} from './dashboard-state-store.mjs';
import {isBusy, sourceAnchor, readSourceTail, retryWhileBusy, RETRY_MS} from './source-tail.mjs';
import {legacyCorrupt} from './ledger-domains.mjs';
import {LEDGER_STREAMS, WATCH_ROUTINE} from './dashboard-today.mjs';
import {emptySleepScan, scanSleeping, sleepingRolesOf, answerWaitingLetters, isSleepingQuestion}
  from './sleeping-questions.mjs';
import {mailboxLetters} from './mailbox-state.mjs';
import {wakeChecks, sort5, defaultStatCwd} from './sleep-check.mjs';
import {launchIdentityOf} from './ai-identity.mjs';
import {readSettings, runnerChoices} from './runner-settings.mjs';
import {globPaths, storedPattern} from './runner-table.mjs';
import {parseHierarchy, USER_RECIPIENT} from './hierarchy.mjs';

const SESSION_PREFIX = 'kadan-';
// 이름 비교는 JS 기본 문자열 비교(UTF-16 코드 단위 순)다. 다른 화면 목록의 비교 함수와 같은 순서를 낸다.
const byText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
// 대화 파일 찾기: "없음이 확정"일 때만 빈 배열이고, 권한 오류처럼 확인하지 못했으면 던진다.
const findStrict = pattern => globPaths(pattern, {strict: true});

// 안 읽은 보관 우편·답할 질문 수를 바꾸지 않는 사건 종류. 여기 없는 종류(처음 보는 종류 포함)·손상 줄은 다시 센다(실패 닫힘).
// 우편 투영(mailbox-state.mjs projectLetters)이 읽는 종류는 send·mail-read·mail-cancel·mail-resolve·handover(인계)·start/stop(세대)·
// watch-mail-reminder(세대 면제)·done(완료 우편 검사)이고, 완료 우편 검사의 작업 주소는 그 done 앞의 줄만 본다.
// 그래서 아래 종류가 붙어도 이미 있는 우편의 셈은 같다. 뒤에 우편 관련 줄이 붙으면 그때 전체를 다시 센다.
const MAIL_NEUTRAL = new Set([...WATCH_ROUTINE,
  'watch-ai-request', 'watch-ai-call', 'watch-ai-report', 'watch-ai-retired', 'watch-ai-context', 'watch-ai-delivery',
  'alert', 'plan', 'hierarchy-loaded', 'autopilot-note', 'advice', 'runner-settings', 'account-copy', 'hierarchy-prune',
  'compare-pick', 'progress-judgment', 'watch-judgment']);
const mailNeutral = entry => MAIL_NEUTRAL.has(entry?.kind) && !entry.broken;

// 제자리 복원(같은 파일·같은 끝 사건 번호인 채 다른 내용으로 덮어씀)을 잡는 지문: 끝 사건 1줄과 원장 흐름마다 머리 줄 1줄.
// 모두 기본키 조회라 원장 길이와 무관하다. 사건 번호·파일 식별값만 보면 이 경우를 놓친다(2026-12-11 검수 exec-595b9e30 지적 1).
// heads는 따로 돌려준다: 사건이 붙은 조회에서 원장 흐름 사건이 안 붙었는데 머리 줄이 바뀌었으면 그것도 제자리 덮어쓰기다.
function ledgerPrint(db, rowid) {
  const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const last = rowid ? db.prepare('SELECT stream,seq,payload FROM events WHERE rowid=?').get(rowid) : null;
  const head = db.prepare('SELECT seq,payload FROM heads WHERE stream=?');
  const heads = [...LEDGER_STREAMS].map(stream => {
    const row = head.get(stream);
    return row ? [stream, row.seq, row.payload] : [stream];
  });
  return {last: sha(last ? [last.stream, last.seq, last.payload] : null), heads: sha(heads)};
}
const samePrint = (a, b) => a?.last === b?.last && a?.heads === b?.heads;

// 관계표 파일은 감시기가 가끔 다시 쓴다. 파일 지문(장치·inode·크기·수정·변경 시각)이 같으면 앞서 해석한 표를 그대로 쓴다.
// 실패는 기억하지 않는다(다음 요청이 다시 읽는다). 판독기마다 하나다.
function cachedHierarchyReader() {
  let memo = null;
  return file => {
    const stat = fs.statSync(file);
    const signature = [file, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
    if (memo?.signature === signature) return memo.value;
    memo = null;
    const value = Object.fromEntries(parseHierarchy(JSON.parse(fs.readFileSync(file, 'utf8'))));
    memo = {signature, value};
    return value;
  };
}

// 그 역할에 기록된 로티 탭과 정리 결과(재우기 응답의 tab과 같은 칸). 탭 기록이 없던 역할이면 null.
export function sleepTabOf(entry) {
  if (!entry?.rottieTerminalId) return null;
  const closed = entry.rottieWindowClosed === true;
  return {rottieTerminalId: entry.rottieTerminalId, closed,
    removed: closed ? entry.rottieWindowRemoved === true : null,
    error: entry.rottieWindowError ?? entry.rottieRemoveError ?? null,
    message: entry.rottieWindowMessage ?? entry.rottieRemoveMessage ?? null};
}
// 재울 때 탭 정리가 끝나지 않았을 때만 싣는다(재우기가 종료 코드 1을 내는 조건과 같다 — role-stop.mjs).
const leftoverTabOf = stop => (stop.rottieWindowClosed === false || stop.rottieWindowRemoved === false
  ? sleepTabOf(stop) : null);

// 목록용 문장. 재우기 판정의 문장("--force로 재울 수 있다", "끄려면 kadan stop")은 이미 잠든 역할에 맞지 않아 쓰지 않는다.
// 문구는 바뀔 수 있다. 받는 쪽은 code로 가른다.
function blockMessage(code, details) {
  if (code === 'conversation-file-missing') return '대화 저장 파일이 없어 깨울 수 없다(실행기의 보존 기간이 지났을 수 있다)';
  if (code === 'cwd-missing') return `역할 작업 폴더가 없어 깨울 수 없다: ${details.cwd}`;
  if (code === 'model-unregistered') {
    return `모델 ${details.model}이 지금 설정의 ${details.runner} 모델 목록에 없어 깨울 수 없다`;
  }
  if (code === 'runner-no-resume') {
    if (details.reason === 'as-not-allowed') return '직접 지정(--as)으로 띄운 값이 지금 설정에서 막혀 깨울 수 없다';
    if (details.reason === 'resume-unbuildable') return '시작 명령을 이어 열기 명령으로 다시 만들 수 없어 깨울 수 없다';
    return `실행기 ${details.runner}의 설정에 이어 열기(resume) 명령이 없어 깨울 수 없다`;
  }
  if (code === 'no-conversation') {
    return details.reason === 'start-missing' ? '이 역할을 띄운 시작 기록(실행 명령)을 찾지 못해 깨울 수 없다'
      : '잠재움 기록에 대화 번호가 없어 깨울 수 없다';
  }
  return `깨울 수 있는지 확인하지 못했다(${details.check}: ${details.error})`;
}
// 재우기 판정(sleep-check.mjs wakeChecks)의 거절 하나를 깨우기가 내는 이름으로 옮긴다. forceable은 늘 false다(깨우기에는 --force가 없다).
function blockOf(item) {
  const from = item.details ?? {};
  let code = item.code, details = from;
  if (code === 'wake-check-failed') code = 'unknown';
  else if (code === 'runner-no-resume' && from.reason === 'model-missing') {
    code = 'model-unregistered';
    details = {runner: from.runner, model: from.model, reason: 'model-missing'};
  } else if (code === 'no-conversation' && from.reason === 'file-missing') code = 'conversation-file-missing';
  return {code, message: blockMessage(code, details), forceable: false, details};
}

// 정렬: 잠든 시각 최신 먼저, 같으면 역할 이름 오름차순. 시각이 없거나 읽히지 않는 항목은 맨 뒤.
function byRecent(left, right) {
  const a = Date.parse(left.sleptAt), b = Date.parse(right.sleptAt);
  const known = [Number.isFinite(a), Number.isFinite(b)];
  if (known[0] !== known[1]) return known[0] ? -1 : 1;
  if (known[0] && a !== b) return b - a;
  return byText(left.role, right.role);
}

// readEntries: 원장 배열(대시보드 서버는 증분 읽기, `kadan sleep --list`는 한 번 전체 읽기).
// listSessions: 살아 있는 세션 목록(값 또는 Promise). 읽지 못하면 던지거나 거절해야 한다(빈 목록은 "세션 없음"으로
// 확인된 것이다). Promise면 판독기도 Promise를 돌려준다. 잠든 역할이 없으면 부르지 않는다.
// settings·modelChoices·readHierarchy·statCwd·exists·findPaths: 시험이 바꿔 끼우는 바깥 읽기.
export function createDashboardSleepingReader(home, {
  // 주입하지 않으면(대시보드 서버 기본) 저장소가 SQLite일 때 원장 배열 대신 조회 캐시의 대시보드 상태표를 읽는다.
  readEntries = null,
  listSessions = () => { throw new Error('세션 목록 조회 없음'); },
  settings = () => readSettings(home),
  modelChoices = (value, runner) => runnerChoices(value, runner),
  readHierarchy = cachedHierarchyReader(),
  statCwd = defaultStatCwd, exists = fs.existsSync, findPaths = findStrict, homeDir = os.homedir(), now = Date.now,
} = {}) {
  // base: 원장 배열과 그것을 읽은 사건 번호. scan: 그 배열을 어디까지 훑었는지와 훑어 얻은 값. 읽기에 실패하면 둘 다 버린다.
  let base = null, scan = null;
  // paths: 세션 → 지난번에 찾은 대화 파일 경로. 지금 잠든 역할 것만 둔다.
  const paths = new Map();
  // gate: 사건 번호 확인, events: 새 사건을 찾으며 읽은 줄, full: 원장 배열을 다시 받아 처음부터 훑은 횟수,
  // ledger: 원장 판독기를 부른 횟수(대시보드 서버의 판독기는 증분이라 full이어도 SQLite를 처음부터 읽지는 않는다),
  // scanned: 훑은 원장 줄, mail: 우편 상태를 만든 횟수, settings·hierarchy·sessions·models·cwd: 그 읽기를 한 횟수,
  // stored: 대화 파일 확인, globs: 그 가운데 글롭으로 다시 찾은 횟수. 응답에는 싣지 않는다.
  const stats = {gate: 0, events: 0, full: 0, ledger: 0, scanned: 0, mail: 0, settings: 0, hierarchy: 0, sessions: 0,
    models: 0, cwd: 0, stored: 0, globs: 0};

  const entriesOf = readEntries ?? (() => readLedgerIncremental(home));
  // 상태표 경로: 수명 사건(start·stop·질문 알림)만 원장 순서대로 받아 같은 scanSleeping으로 훑고, 잠든 역할이 있으면
  // 우편 수를 같은 캐시 잠금·같은 원본 시점의 우편 현재 상태 표(mail_current)에서 센다(수명과 우편을 한 시점에서 읽음).
  // 데이터가 10배면? 변화 없는 조회는 캐시 잠금 1번 + O(1) 표식 비교. 수명 사건이 바뀐 조회만 수명 사건 수에 비례(수만 건).
  // 우편 수는 mail_read·mail_reply 색인으로 고른 안 읽은 우편·답 대기 행 수에 비례하고, 우편함 영역이 바뀐 조회에서만 센다.
  let dash = null;
  function dashRead(withMail) {
    return withDashState(home, (view, {db, info, source}) => {
      if (view.corrupt) return {corrupt: true};
      const life = view.stamp(ROW.lifecycle), mail = view.stamp(ROW.mailbox);
      let next = dash;
      if (next?.life !== life) {
        const rows = view.rows(ROW.lifecycle);
        stats.full++;stats.scanned += rows.length;
        const state = scanSleeping(rows, emptySleepScan());
        next = {life, mailStamp: null, state, sleepers: sleepingRolesOf(state).map(({entry}) => entry), mail: null};
      }
      if (!next.sleepers.length) next = {...next, mail: null, mailStamp: null};
      else if (next.mailStamp !== mail || !next.mail) {
        let counted = null;
        if (withMail) {
          try { counted = viewMailCounts(mailboxView(home, db, info, source, 'mailbox', null, null).store); }
          catch (error) { throw Object.assign(error, {mailFailure: true}); }
        }
        next = {...next, mail: counted, mailStamp: counted ? mail : null};
      }
      return {next, hierarchyPath: view.lastHierarchyPath(), anchor: sourceAnchor(home, source)};
    }, {busyMs: 0});
  }
  function dashSync() {
    let got;
    // 우편 상태를 만들지 못하면(옛 경로의 mailCounts 실패와 같이) 우편 수만 모름(null)으로 두고 수명은 그대로 쓴다.
    try {
      try { got = dashRead(true); } catch (error) { if (!error?.mailFailure) throw error;got = dashRead(false); }
    } catch (error) {
      if (!isBusy(error) || !scan?.anchor) throw error;
      if (followTail()) return;
      throw new Error('조회 캐시가 잠긴 동안 원장을 이어 읽지 못했습니다(파일 교체·복원, 새 줄 과다, 우편 확인 실패)',
        {cause: error});
    }
    if (got.corrupt) throw new Error('원장 손상: 손상된 줄이 있어 잠든 역할을 계산할 수 없습니다');
    stats.gate++;
    dash = got.next;
    scan = {state: dash.state, hierarchyPath: got.hierarchyPath, sleepers: dash.sleepers, mail: dash.mail,
      anchor: got.anchor, stale: false};
  }
  // 잠겨 있을 때: 앞 값을 그대로 쓰되 뒤에 붙은 원본 줄을 확인한다. 우편·수명과 무관한 줄뿐이면 앞 값이 지금도 맞고,
  // 하나라도 아니면 stale이다(잠금이 풀린 조회가 되돌린다). 기준점은 늘 앞으로 옮겨 같은 꼬리를 다시 훑지 않는다.
  // 이어 갈 수 없으면(source-tail.mjs readSourceTail의 null) false — 부르는 쪽이 503을 던지고 앞 값을 버린다.
  function followTail() {
    const tail = readSourceTail(home, scan.anchor);
    if (!tail) return false;
    if (tail.corrupt) throw new Error('원장 손상: 손상된 줄이 있어 잠든 역할을 계산할 수 없습니다');
    // 관계표 등록은 우편과 무관한 줄이지만 상위·하위 칸을 바꾼다.
    const loaded = tail.entries.findLast(entry => entry.kind === 'hierarchy-loaded'
      && typeof entry.path === 'string' && entry.path);
    scan = {...scan, anchor: tail.next, hierarchyPath: loaded?.path ?? scan.hierarchyPath,
      stale: scan.stale || tail.entries.some(entry => !mailNeutral(entry))};
    return true;
  }

  // 반환: {next, full}. full이면 훑은 기억을 버리고 처음부터 다시 훑는다.
  function sync() {
    const all = (identity, rowid, print = null) => {
      stats.full++;stats.ledger++;
      return {next: {identity, rowid, print, entries: entriesOf()}, full: true};
    };
    if (storageMode(home) === 'none') return all('none', 0);
    return storageSnapshot(home, db => {
      const identity = databaseIdentity(home);
      stats.gate++;
      const rowid = db.prepare('SELECT max(rowid) AS v FROM events').get().v ?? 0;
      const print = ledgerPrint(db, rowid);
      let out;
      const rewritten = base && rowid === base.rowid && !samePrint(print, base.print);
      if (!base || base.identity !== identity || rowid < base.rowid || rewritten) {
        // 지문이 바뀐 제자리 복원은 원장 판독기도 끝 줄 지문으로 어긋남을 알아채 처음부터 다시 읽는다(ledger-incremental advance).
        out = all(identity, rowid, print);
      } else if (rowid === base.rowid) out = {next: base, full: false};
      else {
        // 새 사건이 원장 흐름의 것일 때만 원장을 읽는다(카드·업무 사건만 붙었으면 읽지 않는다).
        let touched = false;
        for (const row of db.prepare('SELECT stream FROM events WHERE rowid>?').iterate(base.rowid)) {
          stats.events++;
          if (LEDGER_STREAMS.has(row.stream)) touched = true;
        }
        // 원장 흐름 사건이 안 붙었는데 머리 줄이 바뀌었으면 제자리 덮어쓰기다: 원장 판독기가 어긋남을 확인하게 읽는다.
        if (print.heads !== base.print?.heads) touched = true;
        out = {next: {...base, rowid, print}, full: false};
        if (touched) { stats.ledger++;out.next.entries = entriesOf(); }
      }
      if (databaseIdentity(home) !== identity) throw new Error('조회 중 저장소 파일 교체: 다시 읽어야 합니다');
      return out;
    });
  }

  // 안 읽은 보관 우편 수와 답할 질문 수(역할별). 우편 상태를 만들다 던지면 둘 다 모름(null)이다.
  //  - 안 읽은 보관 우편: 재우기 경고 unread-mail·쉬는 역할 판정과 같은 식(이전 세대 것 제외, 보관만).
  //  - 답할 질문: 오늘 패널·맥 알림과 같은 식(isSleepingQuestion — 답을 요청한 발령은 세지 않는다).
  // mailCounts와 같은 뜻을 우편 현재 상태 표에서 센다: 안 읽은 보관 우편(이전 세대·알림 전용 제외 — 기존
  // mailReminderCandidates가 mail_read 색인으로 고르는 행)과 잠든 역할이 답할 질문(mailWaitingLetters, mail_reply 색인).
  function viewMailCounts(store) {
    if (!store) return null;
    stats.mail++;
    const count = letters => {
      const found = new Map();
      for (const letter of letters) found.set(letter.currentRecipient, (found.get(letter.currentRecipient) ?? 0) + 1);
      return found;
    };
    return {unread: count(mailReminderCandidates(store).filter(letter => letter.transport === 'mailbox')),
      waiting: count(mailWaitingLetters(store).filter(isSleepingQuestion))};
  }

  function mailCounts(entries) {
    stats.mail++;
    const count = letters => {
      const found = new Map();
      for (const letter of letters) found.set(letter.currentRecipient, (found.get(letter.currentRecipient) ?? 0) + 1);
      return found;
    };
    try {
      return {
        unread: count(mailboxLetters(entries, undefined, {unread: true, previousGenerations: 'exclude'})
          .filter(letter => letter.transport === 'mailbox')),
        waiting: count(answerWaitingLetters(entries))};
    } catch { return null; }
  }

  // 원장 배열에 이어 붙은 줄만 훑는다. 이어 붙은 것이 아니면(교체·복구·전체 읽기) 처음부터 다시 훑는다.
  function syncScan(entries, full) {
    const appended = !full && scan && entries.length >= scan.length
      && (!scan.length || entries[scan.length - 1] === scan.last);
    if (!appended) {
      scan = {state: emptySleepScan(), length: 0, last: undefined, broken: false, hierarchyPath: null,
        sleepers: [], mail: null};
    }
    let changed = !appended, mailTouched = !appended;
    for (let i = scan.length; i < entries.length; i++) {
      const entry = entries[i];
      stats.scanned++;
      // 손상 판정은 도메인 조회와 같은 기준 하나다(ledger-domains.mjs legacyCorrupt): 종류(kind) 없는 줄·broken 줄.
      if (legacyCorrupt([entry])) scan.broken = true;
      // 감시기가 실제로 읽는 관계표 경로: 마지막 hierarchy-loaded(hierarchy-register.mjs activeHierarchyPath와 같은 값).
      if (entry?.kind === 'hierarchy-loaded' && typeof entry.path === 'string' && entry.path) {
        scan.hierarchyPath = entry.path;
      }
      // 감시기가 주기마다 남기는 줄만 붙었으면 우편도 수명도 바뀌지 않았다: 앞 값을 그대로 둔다.
      if (!WATCH_ROUTINE.has(entry?.kind)) changed = true;
      if (!mailNeutral(entry)) mailTouched = true;
    }
    scanSleeping(entries, scan.state);
    scan.length = entries.length;scan.last = entries.at(-1);
    if (scan.broken) throw new Error('원장 손상: 손상된 줄이 있어 잠든 역할을 계산할 수 없습니다');
    if (!changed) return;
    scan.sleepers = sleepingRolesOf(scan.state).map(({entry}) => entry);
    // 잠든 역할이 없으면 우편 상태를 만들지 않는다. 우편과 무관한 줄만 붙었으면 앞 값을 그대로 쓴다
    // (셈은 모든 받는 역할 몫이라 새로 잠든 역할도 맞다. 앞 값이 없거나 실패(null)였으면 다시 센다).
    if (!scan.sleepers.length) scan.mail = null;
    else if (mailTouched || !scan.mail) scan.mail = mailCounts(entries);
  }

  // 대화 저장 파일이 남아 있는가. 확인할 수단이 없는 실행기(표에 stored 칸 없음)는 null.
  // false는 "없음이 확정"일 때만이다. 찾다가 권한 오류 등으로 확인하지 못하면 던지고(wakeChecks가 "확인 필요"로 가른다),
  // 그때 기억한 경로는 지우지 않는다 — 권한이 돌아오면 그 경로만 다시 본다.
  function storedOf(session, spec, conversation) {
    const pattern = storedPattern(spec, conversation, homeDir);
    if (pattern === null) return null;
    stats.stored++;
    const known = paths.get(session);
    if (known?.pattern === pattern && exists(known.path)) return true;
    stats.globs++;
    const [found] = findPaths(pattern);
    if (found) paths.set(session, {pattern, path: found});
    else paths.delete(session);
    return Boolean(found);
  }

  // 지금 깨울 수 있는가: 재울 때 본 그 확인(wakeChecks)을 다시 돌린다. 확정 거절이 있으면 false, 없고 확인 오류가 있으면 null.
  // 보지 않는 것: 역할 잠금(in-progress)·이미 살아 있음·창 점검·세대 지문 — wakeable: true는 성공 보증이 아니다.
  function wakeOf(stop, start, config, choices) {
    const conversation = stop.conversation || null;
    let storedChecked = false;
    const checks = wakeChecks({role: stop.role, start, conversation, settings: config.value,
      settingsError: config.error,
      deps: {modelChoices: choices,
        statCwd: folder => { stats.cwd++;return statCwd(folder); },
        stored: (spec, id) => {
          const found = storedOf(stop.session, spec, id);
          storedChecked = found !== null;
          return found;
        }}});
    const confirmed = [...checks.confirmed];
    if (!conversation) confirmed.push({code: 'no-conversation', details: {reason: 'not-recorded'}});
    else if (!start) confirmed.push({code: 'no-conversation', details: {reason: 'start-missing'}});
    const first = sort5(confirmed)[0] ?? checks.unsure[0] ?? null;
    return {wakeable: confirmed.length ? false : checks.unsure.length ? null : true, storedChecked,
      wakeBlock: first ? blockOf(first) : null};
  }

  // 관계표에서 잠든 역할마다 모든 하위의 수·살아 있는 수·잠든 수. 관계표를 읽지 못하면 셋 다 null, 등록된 적 없으면 0.
  // 세션 목록을 못 읽어도 셀 하위가 없으면(total 0) 살아 있는 수는 0으로 확정이다(KDN-TODO-045).
  function childCounts(sleepers, parents, tableKnown, live) {
    const asleep = new Set(sleepers.map(stop => stop.role));
    const counts = new Map(sleepers.map(stop => [stop.role, {total: 0, live: 0, sleeping: 0}]));
    for (const role of parents?.keys() ?? []) {
      for (let up = parents.get(role); up && up !== USER_RECIPIENT; up = parents.get(up)) {
        const count = counts.get(up);
        if (!count) continue;
        count.total++;
        if (live?.has(`${SESSION_PREFIX}${role}`)) count.live++;
        if (asleep.has(role)) count.sleeping++;
      }
    }
    return role => {
      if (!tableKnown) return {total: null, live: null, sleeping: null};
      const count = counts.get(role);
      return live === null && count.total > 0 ? {...count, live: null} : count;
    };
  }

  function currentScan() {
    try {
      if (!readEntries && storageMode(home) !== 'none') dashSync();
      else {
        const {next, full} = sync();
        base = next;
        syncScan(base.entries, full);
      }
    } catch (error) {
      base = null;scan = null;dash = null;
      // 잠금이 아닌 실패는 원장을 믿고 읽지 못한 것이다. 표식을 붙여 역할 창구가 일반 실패로 삼키지 않게 한다.
      if (!isBusy(error)) Object.assign(error, {status: 503, ledgerCorrupt: true});
      throw error;
    }
    return scan;
  }

  // 쓸 앞 값이 없는데 조회 캐시가 잠겨 있을 때만 Promise로 짧게 다시 해 본다(이벤트 루프를 막지 않음).
  // retryMs: 다시 해 볼 한도(0이면 바로 던진다). 세션 목록에는 이 요청이 이미 쓴 시간(ms)을 넘겨 대기 한도를 같이 쓰게 한다.
  function readWith(sessionsOf, {retryMs = RETRY_MS} = {}) {
    const from = performance.now(), listed = () => sessionsOf(performance.now() - from);
    let current;
    try { current = currentScan(); }
    catch (error) {
      if (!isBusy(error) || retryMs <= 0) throw error;
      return retryWhileBusy(currentScan, {totalMs: retryMs}).then(found => respond(found, listed));
    }
    return respond(current, listed);
  }

  // 세션 목록이 Promise면 기다린 뒤 조립한다. 기다리는 동안 다른 요청이 scan을 바꿔도 이 요청은 붙잡은 값으로 조립한다.
  function respond(current, sessionsOf) {
    const sessions = new Set(current.sleepers.map(stop => stop.session));
    for (const session of [...paths.keys()]) if (!sessions.has(session)) paths.delete(session);
    // 잠든 역할이 없으면 설정·관계표·세션 목록·파일을 보지 않는다.
    if (!current.sleepers.length) return body(current, []);
    const liveOf = list => new Set(list.filter(item => item.alive !== false).map(item => item.session));
    stats.sessions++;
    const finish = live => body(current, assemble(current, live));
    let live = null;
    try {
      const listed = sessionsOf();
      if (typeof listed?.then === 'function') return listed.then(liveOf).catch(() => null).then(finish);
      live = liveOf(listed);
    } catch { live = null; }
    return finish(live);
  }
  const body = (current, sleeping) => ({collectedAt: new Date(now()).toISOString(), sleeping,
    ...(current.stale ? {stale: true} : {})});

  function assemble(scan, live) {
    const sleepers = scan.sleepers;
    const config = {value: null, error: null};
    stats.settings++;
    try { config.value = settings(); } catch (error) { config.error = error?.message ?? String(error); }
    // 모델 목록은 실행기마다 한 번만 읽는다(codex는 모델 목록 파일을 읽는다). 던진 것도 같이 기억한다.
    const models = new Map();
    const choices = (value, runner) => {
      if (!models.has(runner)) {
        stats.models++;
        try { models.set(runner, {value: modelChoices(value, runner)}); }
        catch (error) { models.set(runner, {error}); }
      }
      const hit = models.get(runner);
      if (hit.error) throw hit.error;
      return hit.value;
    };
    let parents = null, tableKnown = true;
    if (scan.hierarchyPath) {
      stats.hierarchy++;
      try { parents = new Map(Object.entries(readHierarchy(scan.hierarchyPath))); } catch { tableKnown = false; }
    }
    const childrenOf = childCounts(sleepers, parents, tableKnown, live);
    const sleeping = sleepers.map(stop => {
      const start = scan.state.launch.get(stop.session) ?? null;
      const identity = start ? launchIdentityOf(start.cmd) : {ok: false};
      return {role: stop.role, session: stop.session, profile: start?.roleProfile ?? null,
        parent: parents?.get(stop.role) ?? null, sleptAt: stop.t ?? null, sleptBy: ledgerBy(stop),
        runner: identity.ok ? identity.harness : null, model: identity.ok ? identity.model : null,
        cwd: start?.cwd ?? null, repoRoot: stop.repoRoot ?? null, hasConversation: Boolean(stop.conversation),
        ...wakeOf(stop, start, config, choices),
        forced: Array.isArray(stop.sleepForced) ? stop.sleepForced : [], children: childrenOf(stop.role),
        unreadMail: scan.mail ? scan.mail.unread.get(stop.role) ?? 0 : null,
        waitingQuestions: scan.mail ? scan.mail.waiting.get(stop.role) ?? 0 : null,
        heldWorks: Array.isArray(stop.sleepHeldWorks) ? stop.sleepHeldWorks : [], leftoverTab: leftoverTabOf(stop)};
    });
    return sleeping.sort(byRecent);
  }
  const read = () => readWith(listSessions);
  // 역할 창구용: 이미 받은 세션 결과({ok, value, error})로 조립한다(세션 목록을 다시 조회하지 않는다).
  // retryMs는 그 역할 요청에 남은 시간이다.
  read.withSessions = (result, {retryMs} = {}) => readWith(() => {
    if (!result.ok) throw result.error ?? new Error('세션 목록 조회 실패: 생존 상태 모름');
    return result.value;
  }, {retryMs});
  read.info = () => ({...stats, paths: paths.size});
  return read;
}
