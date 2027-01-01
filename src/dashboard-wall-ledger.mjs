// Why: 대시보드 화면 수집(트리·카드 센터·계보·감시 개요·상태·업무 우편)이 원장 전체 배열(21만 건, 힙 수백 MB)을
// 프로세스에 들지 않게 한다. 계산 함수는 옛 경로와 같은 것을 그대로 쓰고, 그 함수가 실제로 읽는 사건만 상태표
// (dashboard-state-store.mjs 판 4)에서 골라 작은 배열로 넘긴다.
//
// 캐시 잠금 안(withDashState)에서 모으는 사실(snapshot.ledger):
//  - slim / slimEntries: 슬림 트리 입력(작업·수명·확정 인계·계보 사건 + 세션별 활동 접기). 트리·카드 센터·계보·책임 감독·
//    세대·작업 시간이 읽는다.
//  - watchEntries: 슬림 입력 뒤에 감시 개요가 더 읽는 사건을 원장 순서로 붙인 배열(첫 주기·pid별 마지막 주기·최근 며칠의
//    주기와 감시 호출·pid별 마지막 관계표·역할별 마지막 점검 보고·이름별 최근 경보 3건). 감시 개요의 색인은 종류별로 따로
//    읽으므로 슬림 행과 섞이는 순서는 결과에 닿지 않는다. 답 대기 우편은 rememberMailboxQueries로 넣는다.
//  - alerts: 열린 경보의 id별 마지막 사건(해결된 경보는 들지 않는다).
//  - activity: 최근 1시간 남짓의 {t, role, by}(감시 정기 기록 제외).
//  - sends: send의 연결 칸 목록(업무 우편 고르기 재료). 우편 본문은 상세 요청 때 그 업무의 위치만 다시 읽는다.
//  - hierarchyPath·lastAutopilot·waitingCount.
// 새 사건이 오면 새 배열을 만든다(제자리 수정 금지 — 배열 정체성·길이로 무효화하는 기억들이 있다).
//
// 상태표를 믿을 수 없으면(손상 줄, 문자열 아닌 시각, 우편 상태 조회 실패, 캐시 잠금 실패, 시각이 거꾸로 간 감시 주기)
// 이유를 한 번 적고 {transient: true}를 돌린다. 부르는 쪽은 옛 계산(원장 한 번 읽기, 증분 판독기 없음)으로 내린다.
//
// 데이터가 10배면? 프로세스에 남는 것은 슬림 행(작업·수명 사건 수), send 연결 칸(send 수 × 약 200바이트), 며칠 치 감시
// 주기의 작은 칸, 1시간 활동, 운영 흐름에 쓰는 작업 사건 원문 한 벌이다. 평소 갱신은 새 꼬리를 읽는다.
import {ROW, withDashState, sourceMark, prewarmChunks, addressRows} from './dashboard-state-store.mjs';
import {slimTreeInputs, SLIM_CHUNK, warnFallback} from './dashboard-ledger-inputs.mjs';
import {withLedgerView} from './ledger-view.mjs';
import {mailboxView, mailWaitingLetters} from './mail-view.mjs';
import {mailStateSelect, storedMailLetter} from './mail-view-store.mjs';
import {rememberMailboxQueries} from './mailbox-queries.mjs';
import {createWorkSendSelector, workLetters} from './work-mail.mjs';
import {readLedger} from './ledger.mjs';

const DAY_MS = 86_400_000, KST_MS = 9 * 3_600_000;
const kstDate = ms => new Date(ms + KST_MS).toISOString().slice(0, 10);
// 활동 그래프는 최근 60분(dashboard-band.mjs roleActivity 기본값)만 센다. 여유 5분을 두고 그 앞은 버린다.
const ACTIVITY_KEEP_MS = 65 * 60_000;
export const WALL_CHUNK = 5000;
const CYCLE_FIELDS = ['kind', 't', 'pid'], CALL_FIELDS = ['kind', 't', 'role', 'source', 'reason'];
const pick = (entry, fields) => Object.fromEntries(fields.filter(f => Object.hasOwn(entry, f)).map(f => [f, entry[f]]));
// 창 안의 주기·호출은 시각 계산에만 쓰인다(watch-cycle.mjs cycleStatus의 공백, watch-overview.mjs 24시간 호출 수).
const slimWatch = entry => (entry?.kind === 'watch-cycle' ? pick(entry, CYCLE_FIELDS) : pick(entry, CALL_FIELDS));

// 그 위치들의 우편을 지금 우편 상태로 읽는다(우편함 영역). 요청 처리 중에 부른다 — 원본 snapshot 안에서 부르지 않는다.
// 우편 상태를 만들다 던지면 SAVEPOINT로 되돌리고 그대로 던진다(일부만 커밋되면 다른 창구의 우편함 읽기가 깨진다).
function lettersAt(home, positions) {
  if (!positions.length) return [];
  return withLedgerView(home, (db, info, source) => {
    if (!db) throw new Error('조회 캐시 없음');
    db.exec('SAVEPOINT wall_letters');
    try {
      const {store} = mailboxView(home, db, info, source, 'mailbox', null, null);
      const row = store.prepare(`${mailStateSelect} WHERE m.domain=? AND m.position=?`);
      const letters = positions.map(position => {
        const state = row.get(store.scope, position);
        if (!state) throw new Error('우편 상태에 없는 위치');
        return storedMailLetter(store, state);
      });
      db.exec('RELEASE SAVEPOINT wall_letters');
      return letters;
    } catch (error) {
      db.exec('ROLLBACK TO SAVEPOINT wall_letters');db.exec('RELEASE SAVEPOINT wall_letters');
      throw error;
    }
  });
}

// 업무 하나의 우편(최신이 앞). 고르기는 연결 칸만으로 하고(work-mail.mjs 공용 규칙), 고른 위치의 우편만 읽는다.
// 우편 상태를 못 읽으면 원장을 한 번 읽어 옛 계산으로 낸다(들고 있지 않는다).
// 데이터가 10배면? 그 업무의 우편 수에 비례한다(연결표는 send 목록이 바뀔 때 한 번).
function workLettersOf(home, sends, work, cards, log) {
  const positions = createWorkSendSelector(sends, cards)(work).map(send => send.position);
  try { return lettersAt(home, positions); } catch (error) {
    warnFallback(`우편 상태 조회 실패: ${error.message}`, log);
    return workLetters(work, readLedger(home), cards);
  }
}

export function createWallLedger(home, {now = () => Date.now(), log = console.error} = {}) {
  let alertMemo = null, sendMemo = null, watchMemo = null, activityMemo = null, mailMemo = null, workMemo = null;
  const stale = (memo, view) => memo?.build !== view.build || view.position < memo.position;

  // send 연결 칸: 새 꼬리만 이어 붙인다(새 send가 있으면 새 배열). 처음에는 WALL_CHUNK개씩 나눠 읽는다.
  function sendsStep(view) {
    if (stale(sendMemo, view)) sendMemo = {build: view.build, position: -1, cursor: 0, list: [], pending: []};
    if (sendMemo.position === view.position) return true;
    const rows = view.sendLinksAfter(sendMemo.cursor, WALL_CHUNK + 1), take = rows.slice(0, WALL_CHUNK);
    sendMemo.pending.push(...take);
    if (take.length) sendMemo.cursor = take.at(-1).position;
    if (rows.length > take.length) return false;
    if (sendMemo.pending.length) sendMemo.list = [...sendMemo.list, ...sendMemo.pending];
    sendMemo.pending = [];
    sendMemo.position = view.position;
    return true;
  }

  // 최근 활동: 처음(또는 날짜가 바뀌면) 어제·오늘·내일(KST) 사건의 첫 위치부터, 그 뒤로는 새 꼬리만 읽는다.
  // 최근 60분 안의 사건은 그 날짜들에만 있다(문자열 아닌 시각은 timeOdd로 이 경로에 오지 않는다).
  function activityStep(view, at) {
    const dates = [kstDate(at - DAY_MS), kstDate(at), kstDate(at + DAY_MS)], key = dates.join();
    if (stale(activityMemo, view) || activityMemo.key !== key) {
      const from = view.firstPositionOf(dates);
      activityMemo = {build: view.build, key, position: -1, cursor: from === null ? view.position : from - 1,
        rows: [], pending: []};
    }
    if (activityMemo.position === view.position) return true;
    const positions = view.visibleAfter(activityMemo.cursor, WALL_CHUNK + 1), take = positions.slice(0, WALL_CHUNK);
    const floor = at - ACTIVITY_KEEP_MS;
    for (const entry of view.load(take)) {
      const t = Date.parse(entry?.t);
      if (Number.isFinite(t) && t >= floor) activityMemo.pending.push({t: entry.t, role: entry.role, by: entry.by});
    }
    if (take.length) activityMemo.cursor = take.at(-1);
    if (positions.length > take.length) return false;
    const kept = activityMemo.rows.filter(row => Date.parse(row.t) >= floor);
    if (activityMemo.pending.length || kept.length !== activityMemo.rows.length) {
      activityMemo.rows = [...kept, ...activityMemo.pending];
    }
    activityMemo.pending = [];
    activityMemo.position = view.position;
    return true;
  }

  function alertsStep(view) {
    if (stale(alertMemo, view)) alertMemo = {build: view.build, position: -1, map: new Map(), list: []};
    if (alertMemo.position === view.position) return;
    const changed = view.alertsAfter(alertMemo.position);
    // 처음 본 id 순서(Map 삽입 순서)를 지키고 마지막 사건으로 바꾼다. 해결된 경보는 뺀다(다시 열리면 맨 뒤에 들어온다).
    // 바뀐 경보가 있으면 해결뿐이어도 새 배열이라, 그 배열을 열쇠로 쓰는 화면 기억이 바로 다시 계산된다.
    // 데이터가 10배면? 남는 것은 열린 경보 수뿐이다(지난 경보 수와 무관). 처음 읽을 때만 id별 마지막 사건을 한 번 훑는다.
    if (changed.length) {
      const map = new Map(alertMemo.map);
      for (const [id, entry] of changed) {
        if (entry?.resolved === true) map.delete(id);
        else map.set(id, entry);
      }
      alertMemo = {...alertMemo, map, list: [...map.values()]};
    }
    alertMemo.position = view.position;
  }

  // 감시 개요 사건. 반환: 원장 순서 사건 배열, false(덜 읽음), 또는 {reason}(이 경로로 같은 값을 낼 수 없음).
  function watchStep(view, at) {
    const dates = [-2, -1, 0, 1].map(day => kstDate(at + day * DAY_MS));
    if (watchMemo?.build !== view.build) watchMemo = {build: view.build, rows: new Map(), key: null, entries: null};
    const {pinned, window, firstCycle, pidCyclePins, pruneStreakEnd} = view.watchPositions(view.firstPositionOf(dates));
    const rows = watchMemo.rows, pins = new Set(pinned);
    // 고정 위치는 원문 전체, 창 위치는 작은 칸만 든다. 창에 있다가 고정이 된 위치(작은 칸)는 다시 읽는다.
    const missing = [...pinned.filter(p => !rows.has(p) || !rows.get(p).full), ...window.filter(p => !rows.has(p))];
    const take = missing.slice(0, WALL_CHUNK);
    for (const [index, entry] of view.load(take).entries()) {
      const full = pins.has(take[index]);
      rows.set(take[index], {full, entry: full ? entry : slimWatch(entry)});
    }
    if (missing.length > take.length) return false;
    const positions = [...pinned, ...window].sort((a, b) => a - b);
    if (rows.size > positions.length) {
      const keep = new Set(positions);
      for (const position of rows.keys()) if (!keep.has(position)) rows.delete(position);
    }
    // 마지막 주기였다가 다음 주기에 밀려 창으로 내려온 줄은 원문을 놓고 작은 칸만 남긴다.
    for (const position of window) {
      const row = rows.get(position);
      if (row.full) rows.set(position, {full: false, entry: slimWatch(row.entry)});
    }
    // 고정한 주기(첫 주기·pid별 마지막)가 지금보다 미래거나, 같은 pid의 창 안 주기보다 이르면(시계가 거꾸로 감) 옛 계산은
    // 다른 주기를 고를 수 있다. 그때는 이 경로를 쓰지 않는다.
    const latest = new Map();
    if (firstCycle !== null) {
      const {entry} = rows.get(firstCycle), t = Date.parse(entry.t);
      if (t > at) return {reason: '미래 시각의 감시 주기'};
      if (Number.isFinite(t)) latest.set(Number(entry.pid), t);
    }
    for (const position of window) {
      const {entry} = rows.get(position);
      if (entry.kind !== 'watch-cycle') continue;
      const t = Date.parse(entry.t), pid = Number(entry.pid);
      if (Number.isFinite(t) && t > (latest.get(pid) ?? -Infinity)) latest.set(pid, t);
    }
    for (const position of pidCyclePins) {
      const {entry} = rows.get(position), t = Date.parse(entry.t);
      if (t > at) return {reason: '미래 시각의 감시 주기'};
      if (t < (latest.get(Number(entry.pid)) ?? -Infinity)) return {reason: '시각이 거꾸로 간 감시 주기'};
    }
    // 상태표가 이어진 실패로 정한 구간의 끝에 표시를 붙인다(watch-cycle.mjs advancePruneFacts).
    return {positions, entries: positions.map(position => (position === pruneStreakEnd
      ? {...rows.get(position).entry, sameStreak: true} : rows.get(position).entry))};
  }

  // 답 대기 우편: 우편함 영역 표식이 그대로면 다시 읽지 않는다. 우편 상태를 만들다 던지면 SAVEPOINT로 되돌린다.
  function mailStep(view, {db, info, source}) {
    const stamp = view.stamp(ROW.mailbox);
    if (mailMemo?.stamp === stamp) return null;
    db.exec('SAVEPOINT wall_mail');
    try {
      const waiting = mailWaitingLetters(mailboxView(home, db, info, source, 'mailbox', null, null).store);
      db.exec('RELEASE SAVEPOINT wall_mail');
      mailMemo = {stamp, waiting};
      return null;
    } catch (error) {
      db.exec('ROLLBACK TO SAVEPOINT wall_mail');db.exec('RELEASE SAVEPOINT wall_mail');
      return `우편 상태 조회 실패: ${error.message}`;
    }
  }

  // withDashState 안에서 부른다. {more}: 덜 읽었다(잠금을 놓고 다시), {reason}: 이 경로를 쓸 수 없다,
  // {facts, workRows, mark}: 다 모았다.
  function collect(view, context, {limit = SLIM_CHUNK} = {}) {
    if (view.corrupt || view.activityOdd || view.timeOdd || view.operationsCorrupt) {
      return {reason: view.corrupt ? '원장 손상 줄' : view.operationsCorrupt ? '종류 없는 사건' : '문자열이 아닌 시각'};
    }
    const slim = slimTreeInputs(home, view, {limit}), at = now();
    if (!slim || !sendsStep(view) || !activityStep(view, at)) return {more: true};
    const watch = watchStep(view, at);
    if (!watch) return {more: true};
    if (watch.reason) return watch;
    const firstAlerts = stale(alertMemo, view);
    alertsStep(view);
    if (firstAlerts) return {more: true};
    const firstMail = !mailMemo;
    const mailError = mailStep(view, context);
    if (mailError) return {reason: mailError};
    if (firstMail) return {more: true};
    // 감시 개요 배열은 내용(슬림 revision·감시 사건 위치·우편함 표식)이 바뀔 때만 새로 만든다(같으면 같은 배열 — 감시 범위 기억).
    const sum = watch.positions.reduce((total, position) => total + position, 0);
    const watchKey = [slim.revision, watch.positions.length, sum, mailMemo.stamp].join(':');
    if (watchMemo.key !== watchKey) {
      const entries = [...slim.entries, ...watch.entries];
      rememberMailboxQueries(entries, {waiting: mailMemo.waiting, recent: new Map()});
      watchMemo.key = watchKey;watchMemo.entries = entries;
    }
    // 운영 흐름 후속 판정 재료: 그 묶음 표식(상태표 build·마지막 위치·개수)과 옛 원문 줄 수가 그대로면 원문 주소도, 그 주소로
    // 읽은 본문 행도 다시 읽지 않는다(사건은 덧붙기만 하므로 같은 주소의 본문은 같다). 본문은 부르는 쪽이 표식을 확인한 원본
    // snapshot(db)을 넘겨 처음 한 번만 읽는다. 2026-12-22 811MB 실측: 수집마다 5.2만 행을 다시 읽어 0.4~1초가 들었다.
    // 데이터가 10배면? 작업 사건 수에 비례하는 행을 한 벌 든다(현황·목록 수집이 같은 배열을 같이 쓴다).
    const workStamp = `${view.stamp(ROW.work)}:${view.legacyCount}`;
    if (workMemo?.stamp !== workStamp) {
      workMemo = {stamp: workStamp, refs: view.workRefs(), legacyCount: view.legacyCount, rows: null};
    }
    const work = workMemo;
    const sends = sendMemo.list;
    return {facts: {slim, slimEntries: slim.entries, watchEntries: watchMemo.entries, alerts: alertMemo.list,
      activity: activityMemo.rows, sends, hierarchyPath: view.lastHierarchyPath(),
      lastAutopilot: view.lastAutopilot(), waitingCount: mailMemo.waiting.length, lines: view.lines(),
      workSends: (work, cards) => createWorkSendSelector(sends, cards)(work),
      workLetters: (work, cards) => workLettersOf(home, sends, work, cards, log)},
    workRows: db => (work.rows ??= addressRows(db, work.refs, work.legacyCount)),
    mark: sourceMark(home, context.source)};
  }

  return {
    collect,
    // 캐시 잠금만 쥐고(원본 snapshot 밖) 사실을 모은다. 처음·예열 중에는 청크마다 잠금을 따로 쥔다.
    // 반환 {facts, workRows, mark} 또는 {transient: true}.
    prepare() {
      try {
        for (;;) {
          const got = withDashState(home, (view, context) => collect(view, context));
          if (!got) break; // 저장소 없는 홈
          if (got.more) continue;
          if (!got.reason) return got;
          warnFallback(got.reason, log);
          break;
        }
      } catch (error) { warnFallback(`조회 캐시를 쓸 수 없음: ${error.message}`, log); }
      return {transient: true};
    },
    // 서버 시작 예열: 처음 적재(슬림 행·send 연결 칸·며칠 치 감시 사건·하루 치 활동)를 청크마다 잠금을 따로 쥐고 양보하며 읽는다.
    // 데이터가 10배면? 청크 수만 늘고 청크당 잠금 시간은 같다. 쓸 수 없는 상태표면 바로 끝낸다(첫 요청이 폴백한다).
    prewarm: options => prewarmChunks(() =>
      withDashState(home, (view, context) => collect(view, context), {busyMs: 0})?.more, options),
    // 표식이 거듭 어긋날 때: 캐시 잠금 안에서 사실을 끝까지 모으고 그 안에서 read(prepared)를 부른다(잠금 순서 캐시 → 원본,
    // 한 시점 읽기라 표식 대조가 필요 없다 — mark는 null로 넘긴다). read가 던진 오류는 그대로 던지고, 캐시 쪽 실패·
    // 쓸 수 없는 상태표는 read({transient: true})로 내린다(잠금 밖).
    locked(read) {
      let readError = null, out = null;
      try {
        out = withDashState(home, (view, context) => {
          let got;
          do { got = collect(view, context, {limit: Infinity}); } while (got.more);
          if (got.reason) return {reason: got.reason};
          try { return {value: read({...got, mark: null})}; } catch (error) { readError = error;throw error; }
        });
      } catch (error) {
        if (readError) throw readError;
        warnFallback(`조회 캐시를 쓸 수 없음: ${error.message}`, log);
      }
      if (out && !out.reason) return out.value;
      if (out?.reason) warnFallback(out.reason, log);
      return read({transient: true});
    },
  };
}
