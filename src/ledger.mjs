import {storageMode,storagePath,storageSnapshot,readStream,SEND_MAIL_ROWS,SYSTEM_ROWS} from './storage.mjs';
import {appendDomainLedger,readLedgerState,projectLedger,domainProjector,ledgerStreams,validateDomainEvent,uniqueDone,legacyCorrupt,
  markLegacy,hasLegacyCorrupt,
  taskSend,dispatchFor,assertDispatchPairs,createCompletionIndex,completionRequest,SLIM_DROPPABLE} from './ledger-domains.mjs';
import {assertTestHome} from './test-home-guard.mjs';
import {hydrateWatchRequest} from './watch-request-context.mjs';
export {classifyLedgerEntry} from './ledger-domains.mjs';
// 원장 — 바닥과 무관한 append-only 사건. 저장 backend는 공통 저장 경계가 선택한다.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function ledgerHome() {
  const home = process.env.KADAN_HOME || process.env.KADAN_LITE_HOME;
  assertTestHome(home); // 시험 중에는 미지정·실사용 경로를 거부한다.
  return home || path.join(os.homedir(), ".kadan");
}

export function ledgerPath() {
  return storagePath(ledgerHome());
}

export function resolveLedgerBy({ source, env = process.env } = {}) {
  if (source === "watch") return "watch";
  return env.KADAN_ROLE || "사람";
}

export function ledgerBy(entry) {
  return typeof entry?.by === "string" && entry.by ? entry.by : "모름";
}

export function appendLedger(entry, home = ledgerHome()) {
  return appendDomainLedger(entry,home);
}

// 본문은 원장이 아니라 옆 파일에 둔다 (2026-09-06 [kyle] 승인).
// 원장은 append-only라 줄을 못 지우는데, 본문에 비밀이 섞이면 지울 방법이 없다.
// 옆 파일은 그 파일 하나만 지우면 되고 원장은 그대로 남는다.
export function mailDir(home = ledgerHome()) {
  return path.join(home, "mail");
}

// 보낸 본문을 지문 이름의 파일로 남긴다. 같은 지문이면 같은 본문이라 덮어써도 같다.
export function saveMailBody(digestValue, message, home = ledgerHome()) {
  if (!digestValue || typeof message !== "string") return null;
  assertTestHome(home);
  const dir = mailDir(home);
  // 새로 만드는 폴더 0700·파일 0600(다른 계정 읽기 차단). 이미 있는 것의 권한은 바꾸지 않는다.
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${digestValue}.txt`);
  fs.writeFileSync(file, message, { mode: 0o600 });
  return file;
}

// 없으면 null이다. 사람이 지웠을 수도 있고 옛 편지일 수도 있다 — 둘 다 정상이다.
export function readMailBody(digestValue, home = ledgerHome()) {
  if (!digestValue) return null;
  const file = path.join(mailDir(home), `${digestValue}.txt`);
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

// 읽기용 호환 투영: 과거 원문 뒤에 새 저장 순서로 이어 붙인다. 시각으로 재정렬하지 않는다.
export function readLedger(home = ledgerHome()) {
  return projectLedger(readLedgerState(home));
}
// 우편 전송 길(send·mail·dispatch)의 통합 조회. readLedger와 똑같이 원장 전체를 읽고 검증한다(손상 감지가 같다).
// 2026-11-27부터 명령은 같은 결과를 내는 좁은 읽기(readSendLedgerNarrow)를 쓰고, 이 함수는 그 비교 기준으로 남는다.
// 다른 점은 결과에서 전송 길이 읽지 않는 감시 사건 여섯 종류를 뺀다는 것 하나다. 나머지 줄의 내용과 순서는 readLedger와 같다.
// 이 여섯 종류가 통합 조회 결과의 절반 가까이를 차지한다(2026-11-13 실측: 91MB 중 약 43MB).
// 우편 재알림(watch-mail-reminder)은 우편함의 세대 판정(mail-rule.mjs)이 읽으므로 빼지 않는다.
// 전송 길의 코드가 아래 종류를 읽게 되면 이 목록에서 빼야 한다(tests/send-ledger-narrow.test.mjs가 소비 모듈을 지킨다).
// 어차피 버릴 줄이므로 감시 사건의 큰 본문(관계표·경로표·순회 시간표)은 SQL에서 먼저 뺀다(영역 조회와 같은 규칙).
// 원장이 10배면 읽는 줄 수와 메모리도 10배다(전체를 읽고 검증하는 구조는 그대로다).
export const SEND_UNUSED_KINDS = Object.freeze(['watch-cycle','watch-ai-request','watch-ai-call','watch-ai-report','watch-scope','watch-ai-retired']);
export function readSendLedger(home = ledgerHome()) {
  const unused = new Set(SEND_UNUSED_KINDS);
  return projectLedger(readLedgerState(home,{slimWatch:true})).filter(entry => !unused.has(entry?.kind));
}
export function readTaskLedger(home = ledgerHome()) {
  return projectLedger(readLedgerState(home,{domain:'tasks'}),'tasks');
}
export function readMailLedger(home = ledgerHome()) {
  return projectLedger(readLedgerState(home,{domain:'mail'}),'mail');
}
// 우편함 계산용: 우편 영역 + 역할 세대(start·stop) 기록. mail-generation.mjs가 같은 이름의 새 세션을 가른다.
// 원장 전체를 읽고 검증한다. 우편함 명령은 같은 결과를 내는 좁은 읽기(readMailboxLedgerNarrow)를 쓰고, 이 함수는 그 비교 기준으로 남는다.
export function readMailboxLedger(home = ledgerHome()) {
  return projectLedger(readLedgerState(home,{domain:'mailbox'}),'mailbox');
}
// 우편 중복 거르기용 좁은 조회: 수신자·sourceKey가 같은 send 사건 하나. 원장 전체를 읽고 검증하지 않는다.
// SQLite는 우편 영역(과거 원문 포함) 줄만 최신부터 훑고, 글자 포함(instr)으로 먼저 걸러 JSON 해석 없이 첫 일치에서 멈춘다.
// 그래서 방금 저장한 우편(재시작 중복)은 사건 수와 상관없이 바로 찾는다. 없다고 확인하는 데는 우편 영역 전체를 한 번 훑는다. 저장소가 없으면 null.
export function findMailBySourceKey(home,role,sourceKey) {
  if (storageMode(home) === 'none') return null;
  const needle = `"sourceKey":${JSON.stringify(sourceKey)}`;
  return storageSnapshot(home,db => {
    const row = db.prepare("SELECT payload FROM events NOT INDEXED WHERE stream IN ('ledger.jsonl','mail/events.jsonl') AND instr(payload,?)>0 AND json_extract(payload,'$.kind')='send' AND json_extract(payload,'$.role')=? ORDER BY rowid DESC LIMIT 1").get(needle, role);
    return row ? JSON.parse(row.payload) : null;
  });
}
// 받는 역할과 상관없이 같은 sourceKey의 우편을 찾는다. 디코 우편은 받는이가 우편마다 달라질 수 있어(비서 또는 레포 슈퍼) 중복 확인에 쓴다.
export function findMailBySourceKeyAny(home,sourceKey) {
  if (storageMode(home) === 'none') return null;
  const needle = `"sourceKey":${JSON.stringify(sourceKey)}`;
  return storageSnapshot(home,db => {
    const row = db.prepare("SELECT payload FROM events NOT INDEXED WHERE stream IN ('ledger.jsonl','mail/events.jsonl') AND instr(payload,?)>0 AND json_extract(payload,'$.kind')='send' ORDER BY rowid DESC LIMIT 1").get(needle);
    return row ? JSON.parse(row.payload) : null;
  });
}
// 우편 하나의 담당·읽음·답 상태를 정하는 줄만 원장에서 읽는다: 그 우편, 그것이 답하는 우편, 그 뒤에 이 우편을 적은 우편 영역 줄, 모든 인계.
// 읽음·취소·닫기가 조회 캐시를 믿지 않고 상태를 정하는 데 쓴다. 세대(start·stop)는 읽지 않으므로 이전 세대 표시는 이 결과로 알 수 없다.
// 이 줄만으로 정할 수 없으면 null이고, 부르는 쪽이 우편함 전체를 읽는다: 없는 우편, 과거 원문의 우편, 본문 지문으로 가리킨 답장
// (같은 지문이 둘이면 무효라 전체를 봐야 한다), 자동 완료 우편의 답(원발령을 다시 계산해야 한다).
// 본문 지문은 창으로 보낸 우편·답장·발령이 12자리(cli-basics.mjs digest), 저장만 한 우편이 64자리다. 다른 모양은 null이다.
// 발령 우편도 이 영역의 send라 같은 길로 정한다. 짝인 작업 영역의 dispatch 줄은 우편 상태에 쓰이지 않는다.
// 원장이 10배면: 우편은 색인으로 찾고, 글자 찾기는 그 우편 뒤의 우편 영역에 비례한다(방금 온 우편은 거의 0, 가장 오래된 우편이 최대).
const BODY_DIGEST = /^(?:[a-f0-9]{12}|[a-f0-9]{64})$/;
export function readOneMailLedger(home, mailId) {
  if (storageMode(home) === 'none') return null;
  return storageSnapshot(home, db => {
    const parse = row => ({stream: row.stream, seq: row.seq, value: JSON.parse(row.payload)});
    const find = id => {
      const rows = db.prepare(`SELECT stream,seq,payload FROM events WHERE ${SEND_MAIL_ROWS}`
        + ` AND json_extract(payload,'$.mailId')=?`).all(id);
      return rows.length === 1 ? parse(rows[0]) : null;
    };
    const mail = find(mailId), {digest, replyTo} = mail?.value ?? {};
    if (mail?.stream !== ledgerStreams.mail || !BODY_DIGEST.test(digest)) return null;
    const parent = replyTo == null ? null : typeof replyTo === 'string' ? find(replyTo) : null;
    if (replyTo != null && !parent) return null;
    const later = db.prepare('SELECT stream,seq,payload FROM events WHERE stream=? AND seq>?'
      + ' AND (instr(payload,?)>0 OR instr(payload,?)>0) ORDER BY seq')
      .all(ledgerStreams.mail, mail.seq, mailId, digest).map(parse)
      // 짧은 지문은 다른 우편의 번호·미리보기 등과 우연히 겹친다. 이 우편을 정확히 가리킨 줄만 남긴다.
      .filter(({value}) => value.mailId === mailId || value.replyTo === mailId || value.replyTo === digest);
    if (later.some(({value}) => value.replyTo === digest
      || value.replyTo === mailId && value.systemGenerated === 'task-completion')) return null;
    const moves = db.prepare(`SELECT stream,seq,payload FROM events WHERE ${SYSTEM_ROWS}`
      + ` AND stream=? AND json_extract(payload,'$.kind')='handover'`);
    const rows = [...['ledger.jsonl', ledgerStreams.system].flatMap(stream => moves.all(stream)).map(parse),
      ...(parent ? [parent] : []), mail, ...later];
    const legacy = rows.filter(row => row.stream === 'ledger.jsonl').sort((a, b) => a.seq - b.seq);
    const ordered = rows.filter(row => row.stream !== 'ledger.jsonl')
      .sort((a, b) => a.value._ledgerOrder - b.value._ledgerOrder);
    const project = domainProjector('mailbox');
    return [...project.legacy(legacy.map(row => row.value)), ...project.rows(ordered.map(row => row.value))];
  });
}
export function readSystemLedger(home = ledgerHome()) {
  return projectLedger(readLedgerState(home,{domain:'system'}),'system');
}
// 복원 조회(recovery inspect)용 좁은 읽기: 시스템 영역 조회 가운데 start·stop·window만 같은 순서·같은 모양으로 낸다.
// Rottie가 15초마다 탭 수만큼 부르므로 원장 네 영역을 다 읽고 검증하지 않는다(2026-11-10 실측: 전체 약 1초).
// 그래서 전체 읽기가 잡던 원장 손상(순번·연결)은 여기서 보고하지 않는다. 복원 실행(restore)은 전체 읽기 그대로다.
// 원장이 10배면: 종류 색인(storage.mjs idx_events_system_kind)으로 고른 종류의 행만 읽으므로 그 행 수에 비례한다.
// 아래 앞머리 읽기(RECOVERY_KIND)는 모든 행을 훑는 좁은 읽기(readNarrow)만 쓴다.
// 사건 종류를 앞머리에서 읽는다: 저장되는 사건은 {"t":"<24자 시각>","kind":"<종류>" 로 시작한다(appendDomainLedger).
// 앞머리가 정확히 그 모양이고 그 구간에 따옴표·역슬래시가 없을 때만 앞머리를 믿고, 아니면 JSON을 해석한다(결과는 같다).
// 이유: 감시AI 호출 기록 약 4천 건이 건당 2만 자라, 종류 하나 보려고 모두 해석하면 조회의 절반 이상이 거기서 든다.
const RECOVERY_HEAD = (() => {
  const plain = part => `instr(${part},'"')=0 AND instr(${part},char(92))=0`;
  const kindEnd = `instr(substr(payload,41,64),'"')`;
  return `substr(payload,1,6)='{"t":"' AND substr(payload,31,10)='","kind":"' AND ${kindEnd}>1`
    + ` AND ${plain('substr(payload,7,24)')} AND instr(substr(payload,41,${kindEnd}-1),char(92))=0`;
})();
const RECOVERY_KIND = (() => {
  const kindEnd = `instr(substr(payload,41,64),'"')`;
  return `CASE WHEN ${RECOVERY_HEAD} THEN substr(payload,41,${kindEnd}-1) ELSE json_extract(payload,'$.kind') END`;
})();
// 종류마다 색인을 한 번씩 찾아 순번으로 합친다. 한 문장의 IN (…)은 종류가 셋이면 SQLite가 색인 대신 영역 전체를
// 훑는다(2026-12-23 실측). 색인이 없는 홈에서도 결과는 같다. 인자는 갈래마다 (영역, 종류, …more의 인자)다.
// 단, 색인이 없고 DB에 직접 넣은 깨진 JSON 줄이 있으면 고르지 않는 종류(watch-cycle 등)의 줄이라도 malformed JSON으로
// 던진다. 줄마다 JSON을 풀어 종류를 보기 때문이며, 앞머리만 보고 건너뛰던 예전보다 일부러 좁다(실패 닫힘).
const kindRows = (count, more = '') => Array.from({length: count}, () => `SELECT seq,payload FROM events`
  + ` WHERE ${SYSTEM_ROWS} AND stream=? AND json_extract(payload,'$.kind')=?${more}`).join(' UNION ALL ');
// kinds: 읽을 사건 종류. 기본은 복원 조회의 start·stop·window다. 다시 띄울 세션 미리 보기는 start·stop·handover를 읽는다.
const RECOVERY_KINDS = Object.freeze(['start','stop','window']);
export function readRecoveryLedger(home = ledgerHome(), kinds = RECOVERY_KINDS) {
  if (storageMode(home) === 'none') return [];
  return storageSnapshot(home,db => {
    const wanted = [...new Set(kinds)]; // 같은 종류를 두 번 적어도 한 번만 읽는다
    if (!wanted.length) return [];
    const read = db.prepare(`${kindRows(wanted.length)} ORDER BY seq`);
    const rows = stream => read.all(...wanted.flatMap(kind => [stream, kind])).map(row => JSON.parse(row.payload));
    const project = domainProjector('system');
    return [...project.legacy(rows('ledger.jsonl')),...project.rows(rows(ledgerStreams.system))];
  });
}
// 압축 뒤 재안내(stop-hook-context.mjs)용: names(역할 이름들)가 적힌 발령·완료·우편 줄과 모든 start·stop·인계 줄만
// readLedger와 같은 순서·같은 모양으로 낸다. 질문을 닫는 줄(mail-cancel·mail-resolve)은 묻는 역할이 안 적힐 수 있어 모두 읽는다.
// 읽은 줄의 모양과 names 앞 발령의 짝(send·dispatch)은 확인하고, 어긋나면 던진다. 나머지는 검증하지 않는다(다른 역할 줄·전체 순번·
// 완료 우편 연결). 남의 done 줄이 빠지므로 완료 통지로만 닫힌 질문은 답 대기로 남는다.
// 원장에 쓰는 판정에는 쓰지 않는다.
// 원장이 10배면: JSON으로 푸는 줄은 그 역할의 줄 수에 비례하고, 글자 찾기만 우편·작업 영역 크기에 비례한다.
export function readRoleLedger(home, names) {
  if (storageMode(home) === 'none') return [];
  return storageSnapshot(home, db => {
    const kinds = ['start','stop','handover'], words = names.map(name => JSON.stringify(name));
    const closing = `json_extract(payload,'$.kind') IN ('mail-cancel','mail-resolve')`;
    const touching = db.prepare(`SELECT payload FROM events WHERE stream=?`
      + ` AND (${words.map(() => 'instr(payload,?)>0 OR ').join('')}${closing}) ORDER BY seq`);
    const parse = (stream, rows) => rows.map(row => {
      const value = JSON.parse(row.payload);
      validateDomainEvent(stream, value);
      return value;
    });
    const rows = [...parse(ledgerStreams.system, db.prepare(kindRows(kinds.length)).all(...kinds.flatMap(kind => [ledgerStreams.system, kind]))),
      ...[ledgerStreams.tasks, ledgerStreams.mail].flatMap(stream => parse(stream, touching.all(stream, ...words)))];
    assertDispatchPairs(rows, names);
    const ordered = rows.sort((a, b) => a._ledgerOrder - b._ledgerOrder);
    return projectLedger({legacy: readStream(home, 'ledger.jsonl', {optional: true}), ordered});
  });
}
// ── 좁은 읽기(2026-11-27 D1): 우편함 명령(inbox·mail·send)이 판정에 쓰는 줄만 JS로 풀어 읽는다 ──
// Why: 역할 수십 개가 명령을 칠 때마다 원장 네 영역 17만 줄을 읽고 검증해 명령 하나가 0.5GB 넘게 썼다(2026-11-21 패닉 2회).
// 결과는 위의 전체 읽기(readMailboxLedger·readSendLedger)와 같은 줄·같은 순서다. 전체 읽기 함수는 비교 기준으로 그대로 둔다
// (tests/ledger-narrow-read.test.mjs가 두 결과를 지문으로 맞춘다).
// 방식: 세 영역의 모든 줄을 한 번씩 훑되, 판정에 쓰는 줄만 본문을 받아 JS로 풀고 나머지는 SQL이 순번·종류만 꺼내 준다.
//  - 본문을 받을 줄은 넓게 고르고(필요한 줄을 빠뜨리지 않게), 정확한 고르기·모양 바꾸기는 전체 읽기와 같은 domainProjector가 한다.
//  - 과거 원문 영역(ledger.jsonl)은 통째로 읽는다. 종류 없는 줄·broken 줄의 판정(legacyCorrupt·.broken)이 전체 읽기와 같아야 해서다.
//  - 고른 줄은 저장 순번(_ledgerOrder)으로 합친다. 시각으로 재정렬하지 않는다.
//  - 시스템 영역은 본문을 받을지를 줄 앞머리의 종류로 정한다(RECOVERY_KIND).
//  - 검사는 모두 투영 전의 원본 줄로 한다. 투영(출력용 다듬기)은 칸을 뺄 수 있어 결과에만 쓴다.
// 무결성 경계: 이 읽기의 결과로 읽음·취소·우편 저장·최종 답장·차례 반환이 원장에 줄을 붙인다. 붙은 줄은 되돌릴 수 없으므로
// 전체 읽기(validateDomainStreams)가 막는 손상은 여기서도 같은 문구로 막는다(tests/ledger-narrow-integrity.test.mjs).
//  - 모든 줄: 줄 모양(종류·영역·순번·broken), 영역 안 순번 역전, 순번 빠짐, 순번 중복, send/dispatch 짝, 우편 ID 중복.
//  - 우편함·전송 길 읽기: 완료 우편과 done의 연결(없는 우편·어긋난 칸·중복·done 없는 완료 우편,
//    완료 우편이 답하는 발령이 인계·별칭 규칙으로 다시 계산한 원발령과 같은지). 순번이 없는 과거 원문의 인계 줄이 빠진 경우가 여기서 잡힌다.
// 일부러 남긴 차이(전체 읽기만 막는다):
//  - 인계 읽기(readHandoverLedger)는 우편·완료 줄을 풀지 않아 완료 우편 연결을 보지 않는다(책임자 계산은 확정 인계만 쓴다.
//    같은 명령이 전송 길 읽기를 먼저 하므로 완료 우편 연결 손상은 거기서 먼저 막힌다).
//  - 한 줄의 JSON에 같은 칸이 두 번 적힌 줄(JSON.stringify로는 만들 수 없다): 본문을 받지 않은 줄에서 SQL은 첫 값을,
//    전체 읽기는 마지막 값을 본다. 이를 SQL로 알아내려면 읽기 한 번에 약 0.3~0.45초가 더 들어 넣지 않았다(2026-11-27 실측).
//  - SQLite는 받고 JSON.parse는 거절하는 글자(글자 안의 탭 같은 제어 글자): 본문을 받지 않은 줄에서는 지나간다.
//  - 본문을 받지 않은 줄에서 전체 읽기 검사가 읽지 않는 칸(결과에도 판정에도 쓰이지 않는다).
// 비용: 본문을 받지 않는 줄도 SQL이 JSON으로 풀어 순번을 꺼낸다(시간이 들고 JS 메모리는 거의 들지 않는다).
//  2026-11-27 실측 16만 줄에 약 0.4~0.7초. 원장이 10배면 이 검사도 10배다(줄 수에 비례).
// 원장이 10배면: 우편함 읽기의 메모리는 우편 영역 줄 수 + 작업 영역 줄 수 + start·stop 수 + 과거 원문 줄 수에 비례한다.
// 전송 길 읽기의 메모리는 여섯 감시 종류를 뺀 줄 수에 비례한다. 둘 다 여전히 원장과 함께 자란다(증분 읽기는 후속 D2).
const NARROW_KINDS = list => list.map(kind => `'${kind}'`).join(',');
// 본문을 받지 않는 줄에서 꺼내는 것: [저장 순번, broken, 종류, 우편 ID, 작업 ID, 실행 주소, 자동 생성 표지].
// 전체 읽기 검사가 "어느 종류의 줄에서든" 읽는 칸 전부다. 종류에 따라서만 읽는 칸(send·dispatch·done·handover의 칸)은
// 그 종류의 줄을 본문째 풀어서 본다. 칸 목록과 근거는 tests/ledger-narrow-integrity.test.mjs의 칸 변형 시험이 지킨다.
const NARROW_META = ['_ledgerOrder', 'broken', 'kind', 'mailId', 'taskId', 'executionKey', 'systemGenerated'];
const metaOf = keys => `json_extract(payload,${keys.map(key => `'$.${key}'`).join(',')})`;
const narrowScan = (wanted, payload = 'payload') => `SELECT CASE WHEN ${wanted} THEN ${payload} END AS payload,`
  + ` CASE WHEN ${wanted} THEN NULL ELSE ${metaOf(NARROW_META)} END AS meta FROM events WHERE stream=? ORDER BY seq`;
const NARROW_ALL = narrowScan('1');
// links: 완료 우편과 done의 연결까지 확인한다(우편 영역의 send와 done을 모두 푸는 읽기만 할 수 있다).
const MAILBOX_NARROW = {links: true, scans: [
  // 작업 영역은 작아서 통째로 푼다. 우편함이 쓰는 것은 done(완료 우편이 없어도)이고, dispatch는 발령 짝 확인에 쓴다.
  [ledgerStreams.tasks, NARROW_ALL],
  [ledgerStreams.mail, NARROW_ALL],
  // 세대(start·stop)·인계(handover)·넣은 알림(watch-mail-reminder). 정확한 조건은 domainProjector('mailbox')가 거른다.
  [ledgerStreams.system, narrowScan(`${RECOVERY_KIND} IN (${NARROW_KINDS(['start','stop','handover','watch-mail-reminder'])})`)],
]};
const SEND_NARROW = {links: true, scans: [
  [ledgerStreams.tasks, NARROW_ALL],
  [ledgerStreams.mail, NARROW_ALL],
  // 남는 감시 줄의 큰 본문은 전체 읽기(slimWatch)와 같은 허용 목록으로 SQL에서 뺀다.
  [ledgerStreams.system, narrowScan(`(${RECOVERY_KIND} IS NULL OR ${RECOVERY_KIND} NOT IN (${NARROW_KINDS(SEND_UNUSED_KINDS)}))`,
    `CASE WHEN substr(${RECOVERY_KIND},1,6)='watch-' THEN json_remove(payload,${SLIM_DROPPABLE.map(key => `'$.${key}'`).join(',')}) ELSE payload END`)],
]};
// 책임자 계산용: 통합 조회의 인계(handover) 줄만 같은 순서로 낸다. 우편 영역은 발령 짝 확인에 필요한 줄(taskId가 적힌 줄)만 푼다.
const HANDOVER_NARROW = {links: false, scans: [
  [ledgerStreams.tasks, NARROW_ALL],
  [ledgerStreams.mail, narrowScan(`instr(payload,'"taskId"')>0`)],
  [ledgerStreams.system, narrowScan(`${RECOVERY_KIND}='handover'`)],
]};
// 업무 후속 상태용(readLinkedLedger): 검사는 전체 읽기와 같고, 본문은 부르는 쪽이 고른 줄(pick)만 받는다.
// 줄마다 검사가 보는 칸만 SQL이 꺼내고, 고른 줄의 본문은 기본키로 따로 읽는다.
// 고르는 조건을 SQL에 넣으면 JSON을 여러 번 풀어 오히려 느렸다(2026-12-22 실측).
// 작업·우편 영역은 발령 짝과 완료 우편 연결이 보는 칸까지 꺼낸다.
// 작업·실행 주소도 완료 표지도 없는 줄은 모양 검사용 앞 칸(short개)만 꺼낸다.
// 앞에 빈칸이 붙은 결과는 값이 null인 칸이 있을 수 있는 줄이다. 칸이 없는 것과 가려야 해서 발령 짝은 본문으로 대조한다.
const LINK_META = [...NARROW_META, 't', 'role', 'rawTaskId', 'workKey', 'board', 'by', 'dispatchId', 'transport',
  'completion', 'replyFinal', 'completionMailId', 'result'];
const UNLINKED = `${metaOf(['taskId', 'executionKey', 'systemGenerated'])}='[null,null,null]'`;
const metaScan = (meta, short) => `SELECT seq, NULL AS payload,`
  + ` CASE WHEN ${UNLINKED} THEN ${metaOf(meta.slice(0, short))}`
  + ` ELSE iif(instr(payload,'null')>0,' ','')||${metaOf(meta)} END AS meta FROM events WHERE stream=? ORDER BY seq`;
const LINKED_NARROW = {links: true, scans: [
  [ledgerStreams.tasks, metaScan(LINK_META, LINK_META.length), LINK_META],
  [ledgerStreams.mail, metaScan(LINK_META, 4), LINK_META],
  [ledgerStreams.system, metaScan(NARROW_META, 3)],
]};
const SHAPE_OTHER = 0, SHAPE_MAIL = 1, SHAPE_TASK_SEND = 2, SHAPE_DISPATCH = 3;
function readNarrow(home, domain, plan) {
  if (storageMode(home) === 'none') return [];
  return storageSnapshot(home, db => {
    const legacy = readStream(home, 'ledger.jsonl', {optional: true});
    const project = domainProjector(domain), kept = [];
    const body = plan.pick && db.prepare('SELECT payload FROM events WHERE stream=? AND seq=?');
    const bodyOf = (stream, seq) => JSON.parse(body.get(stream, seq).payload);
    // 검사는 모두 투영 전의 원본 줄로 한다(본문을 푼 줄은 풀어 낸 객체, 풀지 않은 줄은 SQL로 꺼낸 원본 칸).
    // 투영(domainProjector)은 출력용 줄을 다듬으면서 칸을 뺄 수 있다(예: 넣은 알림의 작업 주소). 투영 결과는 kept(출력)에만 쓴다.
    // mails: 우편 ID → {order, entry}. 완료 우편 연결 확인용(과거 원문의 우편은 순번이 없다).
    const mailIds = new Set(), mails = new Map();
    for (const row of legacy) {
      if (row?.kind !== 'send' || !row.mailId) continue;
      mailIds.add(row.mailId);
      if (plan.links) mails.set(row.mailId, {order: undefined, entry: row});
    }
    // 줄마다 순번과 꼴만 납작한 배열에 남긴다(줄 수만큼의 숫자). pairs는 발령 짝 대조용 지문이다.
    // taskRows: 작업 주소가 적힌 줄과 인계 줄(완료 우편의 원발령을 다시 계산하는 데 쓰는 줄만).
    const orders = [], shapes = [], pairs = new Map(), dones = [], completions = [], taskRows = [];
    for (const [stream, sql, meta = NARROW_META] of plan.scans) {
      let previous = 0;
      for (const row of db.prepare(sql).iterate(stream)) {
        let read = row.payload !== null;
        let value;
        if (read) value = JSON.parse(row.payload);
        else {
          // 본문을 받지 않은 줄: 검증이 보는 칸만으로 같은 모양 검사를 받는다.
          const found = JSON.parse(row.meta);
          value = {};
          for (let i = 0; i < meta.length; i++) if (found[i] != null) value[meta[i]] = found[i];
          if (plan.pick?.(value)) { read = true; value = bodyOf(stream, row.seq); }
        }
        validateDomainEvent(stream, value);
        const order = value._ledgerOrder, at = orders.length;
        if (order <= previous) throw new Error(`도메인 원장 순서 손상: ${stream}`);
        previous = order;
        if (value.kind === 'send') {
          if (mailIds.has(value.mailId)) throw new Error('도메인 원장 중복 mailId');
          mailIds.add(value.mailId);
        }
        const task = taskSend(value);
        orders.push(order);
        shapes.push(value.kind === 'dispatch' ? SHAPE_DISPATCH : value.kind !== 'send' ? SHAPE_OTHER : task ? SHAPE_TASK_SEND : SHAPE_MAIL);
        if (task || value.kind === 'dispatch') {
          const whole = !read && row.meta[0] === ' ' ? bodyOf(stream, row.seq) : value;
          pairs.set(at, JSON.stringify(dispatchFor(task ? whole : {...whole, kind: 'send'})));
        }
        // 출력: 줄마다 바로 투영한다. 검사에 쓰지 않는 원본은 여기서 놓인다(정점 메모리).
        if (read) for (const entry of project.rows([value])) kept.push({order, at, entry});
        if (!plan.links) continue;
        // 완료 우편 연결 확인에 쓰는 원본 줄만 쥔다: 우편(send), 그리고 작업 주소가 적힌 줄·인계·done(원발령 재계산용).
        // 고른 줄만 받는 읽기(pick)는 원발령과 완료 우편만 쥔다. 다른 우편을 가리키는 완료는 찾지 못해도 똑같이 연결 손상이다.
        const held = !plan.pick || task || value.systemGenerated;
        if (value.kind === 'send' && held) mails.set(value.mailId, {order, entry: value});
        if (value.taskId != null || value.kind === 'handover' || value.kind === 'done') {
          taskRows.push({order, at, ref: value});
          if (value.kind === 'done' && value.completionMailId) dones.push({order, ref: value});
        }
        // 완료 우편 표지는 본문을 풀지 않는 줄에 붙어 있어도 본다(전체 읽기는 모든 줄에서 본다).
        if (value.systemGenerated === 'task-completion') completions.push({kind: value.kind, mailId: value.mailId});
      }
    }
    assertNarrowOrders(orders, shapes, pairs);
    if (plan.links) assertNarrowCompletions(dones, completions, mails, legacy, taskRows);
    // 과거 원문 손상은 전체 읽기처럼 새 영역 검증 뒤(투영 때)에 본다. 둘 다 손상이면 같은 문구가 먼저 나온다.
    const corrupt = legacyCorrupt(legacy);
    if (domain && corrupt) throw new Error('과거 원장 손상: 도메인 조회 불가');
    kept.sort((a, b) => a.order - b.order || a.at - b.at);
    if (plan.pick) return {legacy, kept}; // 저장 순번이 필요한 읽기. 중복 완료를 접지 않는다
    return markLegacy(uniqueDone([...project.legacy(legacy), ...kept.map(item => item.entry)]), corrupt);
  });
}
// 순번이 1부터 빠짐없이 이어지고, 한 순번에는 줄 하나 또는 발령 짝(send + dispatch, 연결 칸 일치)만 있는지 본다.
// 전체 읽기(createDomainValidator)와 같은 차례로 본다: 낮은 순번부터, 빠짐을 먼저, 그다음 그 순번의 꼴.
function assertNarrowOrders(orders, shapes, pairs) {
  const total = orders.length, first = new Int32Array(total + 2).fill(-1), second = new Int32Array(total + 2).fill(-1);
  const crowded = new Map(); // 한 순번에 셋째부터의 줄(손상일 때만 생긴다)
  for (let at = 0; at < total; at++) {
    const order = orders[at];
    if (order > total) continue; // 줄 수보다 큰 순번이 있으면 그 앞 어딘가가 비어 아래에서 빠짐으로 잡힌다
    if (first[order] < 0) first[order] = at;
    else if (second[order] < 0) second[order] = at;
    else crowded.set(order, [...(crowded.get(order) ?? []), at]);
  }
  for (let order = 1, seen = 0; seen < total; order++) {
    if (order > total || first[order] < 0) throw new Error('도메인 원장 순번 누락');
    const group = [first[order], ...(second[order] < 0 ? [] : [second[order]]), ...(crowded.get(order) ?? [])];
    seen += group.length;
    const send = group.find(at => shapes[at] === SHAPE_MAIL || shapes[at] === SHAPE_TASK_SEND);
    const dispatch = group.find(at => shapes[at] === SHAPE_DISPATCH);
    if (dispatch !== undefined || shapes[send] === SHAPE_TASK_SEND) {
      if (send === undefined || dispatch === undefined || group.length !== 2 || shapes[send] !== SHAPE_TASK_SEND
        || pairs.get(send) !== pairs.get(dispatch)) throw new Error('도메인 원장 send/dispatch 연결 손상');
    } else if (group.length !== 1) throw new Error('도메인 원장 순번 중복');
  }
}
// 완료 우편과 done의 연결. 전체 읽기(src/ledger-domains.mjs createDomainValidator)와 같은 조건이다.
// 원발령 재계산은 같은 함수(createCompletionIndex·completionRequest)에 과거 원문 전부와 작업 주소가 적힌 줄을 저장 순서로 넣어 한다.
// 그 가운데 발령·우편·완료·확정 인계만 세는 것은 completionRequest가 저장과 같은 기준으로 한다.
function assertNarrowCompletions(dones, completions, mails, legacy, taskRows) {
  const lookup = createCompletionIndex();
  for (const row of legacy) lookup.add(row);
  for (const row of taskRows.sort((a, b) => a.order - b.order || a.at - b.at)) lookup.add(row.ref);
  const linked = new Set();
  for (const {order, ref: done} of dones) {
    const found = mails.get(done.completionMailId), mail = found?.entry, request = mail && mails.get(mail.replyTo)?.entry;
    if (!mail || mail.systemGenerated !== 'task-completion' || !mail.completion || !mail.replyFinal || mail.transport !== 'mailbox'
      || Object.hasOwn(mail, 'taskId') || found.order !== order + 1 || mail.by !== done.role
      || mail.completionTaskId !== done.taskId || mail.result !== done.result
      || !request || request !== completionRequest(done, lookup.before(done))
      || request.by !== mail.role || !request.by || request.by === '모름') throw new Error('도메인 원장 완료 우편 연결 손상');
    if (linked.has(mail.mailId)) throw new Error('도메인 원장 완료 우편 중복');
    linked.add(mail.mailId);
  }
  for (const row of completions) {
    if (row.kind !== 'send' || !linked.has(row.mailId)) throw new Error('도메인 원장 완료 사건 없는 우편');
  }
}
// readMailboxLedger와 같은 결과(우편 영역 + 세대·인계·완료 근거)를 필요한 줄만 읽어 낸다.
export function readMailboxLedgerNarrow(home = ledgerHome()) {
  return readNarrow(home, 'mailbox', MAILBOX_NARROW);
}
// readSendLedger와 같은 결과(통합 조회에서 감시 사건 여섯 종류를 뺀 것)를 그 줄을 읽지 않고 낸다.
export function readSendLedgerNarrow(home = ledgerHome()) {
  const unused = new Set(SEND_UNUSED_KINDS);
  const entries = readNarrow(home, null, SEND_NARROW);
  // 버리는 종류의 과거 줄이 손상된 것도 잊지 않는다.
  return markLegacy(entries.filter(entry => !unused.has(entry?.kind)), hasLegacyCorrupt(entries));
}
// readLedger 결과에서 인계(handover) 줄만 고른 것과 같다. 업무 책임자 계산(effectiveWorkOwner)은 확정 인계만 보므로
// 우편의 차례 반환 판정이 원장 전체 대신 이것을 읽는다(운영 원장에 인계 줄은 수십 건이다).
export function readHandoverLedger(home = ledgerHome()) {
  return readNarrow(home, null, HANDOVER_NARROW).filter(entry => entry?.kind === 'handover');
}
// 원장 전체를 검사하고 wanted가 고른 줄만 본문째 준다. 과거 원문은 통째로, 새 영역은 저장 순번과 함께
// {legacy,kept:[{order,entry}]}로 준다. wanted는 NARROW_META의 칸만 보고 판단해야 한다.
export function readLinkedLedger(home, wanted) {
  if (storageMode(home) === 'none') return {legacy: [], kept: []};
  // 완료 우편도 받는다: 연결 검사가 칸의 유무까지 본다. 인계도 받는다: 완료 우편의 원발령을 다시 찾는 데 쓴다.
  // 부르는 쪽이 고르지 않은 줄은 아래에서 뺀다.
  const pick = value => value.systemGenerated !== undefined || value.kind === 'handover' || wanted(value);
  const {legacy, kept} = readNarrow(home, null, {...LINKED_NARROW, pick});
  return {legacy, kept: kept.filter(({entry}) => wanted(entry))};
}
// 마지막 autopilot 사건 한 건(on·off·expired 무엇이든). 없으면 null. readLedger 결과의 마지막 autopilot 줄과 같다.
// phase로 거르지 않는다: 끈 기록을 건너뛰면 꺼진 Autopilot이 켜진 것으로 보인다.
// 새 영역이 과거 원문보다 늘 뒤라, 새 영역에 하나도 없을 때만 과거 원문을 본다.
// 원장 전체를 검증하지 않는다(순번·발령 짝·완료 우편 연결). 꺼낸 줄이 깨졌으면 앞 줄로 넘어가지 않고 던진다.
// 원장이 10배여도 종류 색인(idx_events_system_kind)의 끝 한 줄만 읽는다.
export function readLastAutopilotEvent(home = ledgerHome()) {
  if (storageMode(home) === 'none') return null;
  return storageSnapshot(home, db => {
    const last = db.prepare(`${kindRows(1)} ORDER BY seq DESC LIMIT 1`);
    for (const stream of [ledgerStreams.system, 'ledger.jsonl']) {
      const row = last.get(stream, 'autopilot');
      if (!row) continue;
      const value = JSON.parse(row.payload);
      validateDomainEvent(stream, value);
      if (value?.kind !== 'autopilot' || value.broken) throw new Error('과거 원장 손상: 마지막 autopilot 기록');
      return domainProjector('system').rows([value])[0];
    }
    return null;
  });
}
const LIFECYCLE_KINDS = new Set(['start', 'stop', 'window']);
// 한 세션의 현재 세대 수명 사건(마지막 start부터의 start·stop·window)만 최신 쪽부터 거꾸로 읽는다(up --auto의 has-tab 빠른 길).
// 로티 탭 판정(currentRottieWindow·inheritsOnlyOldTab)은 그 세션의 마지막 start 이후 사건에만 달려 있어 결과가 전체 읽기와 같다.
// 이 읽기는 원장 전체를 검증하지 않는다. 판단할 수 없으면(저장소 없음·start 없음·해석 실패·broken) null을 돌려
// 호출한 쪽이 readSystemLedger 전체 검증으로 넘어가게 한다. 탭을 열거나 기록하기 전에는 반드시 그 전체 검증을 거친다.
// 색인이 없는 홈에서 마지막 start 뒤에 깨진 JSON 줄이 있으면 다른 종류의 줄이라도 해석 실패로 보고 null이다(kindRows 참고).
// 마지막 start를 먼저 찾고 그 순번부터의 수명 사건만 읽는다(둘 다 종류 색인).
// 원장이 10배면: SQL은 마지막 start 이후 구간의 start·stop·window 행 수에 비례하고,
// JS 파싱·힙은 그 구간의 이 세션 수명 사건 수에만 비례한다.
export function readSessionLatestLifecycle(home = ledgerHome(), session) {
  if (storageMode(home) === 'none' || typeof session !== 'string') return null;
  try {
    return storageSnapshot(home, db => {
      const ofSession = " AND json_extract(payload,'$.session')=?", kinds = [...LIFECYCLE_KINDS];
      const last = db.prepare(`${kindRows(1, ofSession)} ORDER BY seq DESC LIMIT 1`);
      const read = db.prepare(`${kindRows(kinds.length, `${ofSession} AND seq>=?`)} ORDER BY seq DESC`);
      const found = {system: [], legacy: []};
      for (const [name, stream] of [['system', ledgerStreams.system], ['legacy', 'ledger.jsonl']]) {
        const from = last.get(stream, 'start', session)?.seq ?? 0;
        for (const row of read.iterate(...kinds.flatMap(kind => [stream, kind, session, from]))) {
          const value = JSON.parse(row.payload);
          if (!value || typeof value !== 'object' || value.broken || value.session !== session
            || !LIFECYCLE_KINDS.has(value.kind)) return null;
          found[name].push(value);
          if (value.kind === 'start') {
            const project = domainProjector('system');
            return [...project.legacy(found.legacy.reverse()), ...project.rows(found.system.reverse())];
          }
        }
      }
      return null;
    });
  } catch { return null; }
}
// 감시AI 호출 기록 한 건의 원본(관계표 parents·경로표 routes 포함). 일반 조회는 이 큰 필드를 뺀다.
// 찾는 것은 대개 방금 만든 요청이라 종류 색인(idx_events_system_kind)을 최신 쪽부터 타고 첫 일치에서 멈춘다.
// requestId 글자 포함(instr)으로 먼저 걸러 해당 줄만 해석한다(색인이 없으면 종류를 보느라, 찾을 때까지 지나는 시스템 줄을 모두 해석한다).
// 저장소가 없으면 null.
// 원장이 10배면: 방금 만든 요청은 그대로 몇 줄이고, 없는 번호를 확인할 때만 호출 기록 수에 비례한다.
export function readWatchRequest(home,requestId) {
  if (storageMode(home) === 'none') return null;
  return storageSnapshot(home,db => {
    const same = " AND instr(payload,?)>0 AND json_extract(payload,'$.requestId')=?";
    const row = db.prepare(`${kindRows(1,same)} ORDER BY seq DESC LIMIT 1`)
      .get(ledgerStreams.system,'watch-ai-request',requestId,requestId);
    return row ? hydrateWatchRequest(db,JSON.parse(row.payload)) : null;
  });
}
