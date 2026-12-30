import {watchLedgerHandle, watchEntries} from './watch-ledger-handle.mjs';
import {createHash} from 'node:crypto';
import {DONE_LINE} from './done-marker.mjs';
import {taskIdentity} from './task-identity.mjs';

// 실행기 입력 큐의 명시 배너만 감지한다. 일반 프롬프트·승인 질문·진행 중·완료 마커 뒤 화면은 대상이 아니다.
export const QUEUE_BANNER = 'Press Enter to send queued messages now';
const progressMark = /Thinking|Working|esc to interrupt|Running tool|Executing|⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏/u;
const approvalPrompt = /\[Y\/n\]|\[y\/N\]|\(y\/n\)|\(Y\/n\)|\bAllow\b|\bApprove\b|Do you want to|승인|허용하시겠|계속할까요/iu;
const placeholder = /Ask (Devin|Codex|Claude|me)|Ask anything|무엇이든/iu;

// 화면을 못 읽었는가. 빈 화면도 못 읽은 것으로 본다(배너가 사라졌다는 근거가 아니다).
export const unreadableScreen = screen => typeof screen !== 'string' || screen.trim() === '';

// 큐 배너가 있으면 배너~화면 끝의 지문과 안전 차단 이유를 돌려준다. unsafe가 있으면 Enter를 보내지 않는다.
export function queuedInputBanner(screen) {
  if (typeof screen !== 'string') return null;
  const lines = screen.split('\n');
  const index = lines.findLastIndex(line => line.includes(QUEUE_BANNER));
  if (index < 0) return null;
  const tail = lines.slice(index + 1).join('\n');
  // 지문은 화면 전체를 해시한다. 같은 화면의 반복 전송만 막고, 위쪽 내용이 바뀐 새 배너는 새 사건으로 본다.
  const fingerprint = createHash('sha256').update(screen.trim()).digest('hex');
  if (tail.split('\n').some(line => DONE_LINE.test(line)) || progressMark.test(tail)) return null;
  if (approvalPrompt.test(tail)) return {fingerprint, unsafe: '승인 질문이 함께 표시됨'};
  const partial = lines.slice(index + 1).find(line => /^\s*[›>❯]\s*\S/u.test(line) && !placeholder.test(line));
  if (partial) return {fingerprint, unsafe: '입력창에 미완성 텍스트가 있음'};
  return {fingerprint, unsafe: null};
}

// 전송 직전 확인이 이만큼 이어서 실패하면 경보를 연다.
const CHECK_FAILS = 3;
const CHECK_FAILED = '큐 전송 직전 확인이 3회 연속 실패 — 자동 Enter를 보내지 않음';
// 감시기 화면에는 오류 이름만 적는다. 이름 꼴이 아니면 값이 섞였을 수 있어 싣지 않는다.
const errorName = name => typeof name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,39}$/u.test(name) ? name : '이름 모름';

// 안전 조건이 모두 맞을 때 같은 세션에 빈 Enter를 지문당 1회만 보낸다.
// 실패·불안전은 재시도하지 않고 이유를 구분해 감독 경보를 1회 만든다.
// 원장이 10배여도 세션별 마지막 전송을 바로 읽고, 배너가 있을 때만 그 세션의 지문을 확인한다.
export class QueueResume {
  constructor({record, sendEnter = null, readScreen = null, print = () => {}, probeCount = 3, probeIntervalMs = 800,
    sleep = ms => new Promise(r => setTimeout(r, ms))}) {
    this.record = record; this.sendEnter = sendEnter; this.readScreen = readScreen;
    this.probeCount = probeCount; this.probeIntervalMs = probeIntervalMs; this.sleep = sleep; this.print = print;
    this.alerts = [];
    // 전송 직전 확인이 이어서 실패 중인 세션 → {key, count, name}. 메모리에만 두고 원장에 쓰지 않는다.
    // 순회마다 새로 만들어 이번에도 실패했거나 화면을 못 읽은 세션만 옮기므로, 지금 실패 중인 세션 수를 넘지 않는다.
    this.failures = new Map();
  }

  // openAlerts: 지금 열려 있는 경보. 화면을 못 읽거나 전송 직전 확인이 실패한 순회에 열린 입력큐 경보를 그대로 잇는 데만 쓴다.
  async tick({observations, tasks, cards, entries, now, fresh, openAlerts = []}) {
    this.alerts = [];
    const handled = new Set();
    if (!this.sendEnter) return handled;
    const failures = this.failures;
    this.failures = new Map();
    const handle = watchLedgerHandle(entries), queues = handle?.fold('queue');
    // 접힌 상태가 없는 입력의 폴백: 손잡이면 큐 재개 기록만 읽는다. 원장이 10배면 그 기록 수가 10배다.
    if (!queues) entries = watchEntries(entries, ['queue-resume']);
    for (const [session, seen] of observations) {
      const banner = queuedInputBanner(seen.screen);
      const assigned = tasks.filter(t => t.role === seen.role);
      // 열쇠는 실행 키로 만든다. taskId는 표시용이라 다른 저장소에 같은 짧은 ID가 생기면 표기가 바뀌고, 그러면 보낸 이력을 놓친다.
      const keyOf = name => `${session}:${seen.startedAt}:${seen.pid}:${assigned.map(name).join(',') || '-'}`;
      const historyOf = k => {
        const history = queues ? null : entries.filter(e => e.kind === 'queue-resume' && e.key === k);
        const last = queues ? queues.get(k)?.last : history.at(-1);
        // Enter를 보낸 뒤 배너가 사라지거나 진행으로 바뀐 적이 없으면 그 Enter는 아직 해소되지 않았다.
        let pendingSent = queues?.get(k)?.pending;
        if (history) {
          const lastSent = history.findLastIndex(e => e.action === 'sent');
          if (lastSent >= 0 && !history.slice(lastSent + 1).some(e => e.action === 'transition' &&
              ['cleared','progress'].includes(e.transition))) pendingSent = history[lastSent];
        }
        // 지금 배너와 같은 지문을 이미 처리한 기록.
        const handledNow = () => (history ?? handle.kind(['queue-resume'], {key:k})).findLast(e =>
          e.fingerprint === banner.fingerprint && ['sent','not-sent','delivery-failed'].includes(e.action));
        return {key:k, last, pendingSent, handledNow};
      };
      const exact = keyOf(t => t.executionKey ?? t.taskId), legacy = keyOf(t => t.taskId);
      let found = historyOf(exact);
      // 옛 판이 taskId로 남긴 열쇠는 그 Enter가 아직 열려 있거나 지금 배너를 이미 처리했을 때만 이어 쓴다(감시기를 바꾼 직후
      // 같은 배너에 Enter를 또 보내지 않게). 끝난 이력까지 이어 쓰면 새 배너도 짧은 ID로 남아 겹칠 때 이력을 놓친다.
      if (exact !== legacy && !found.pendingSent) {
        const old = historyOf(legacy);
        if (old.pendingSent || (banner && old.last && old.handledNow())) found = old;
      }
      const {key, last, pendingSent, handledNow} = found;
      const emit = (action, more = {}) => this.record({kind:'queue-resume', by:'watch', key, role:seen.role, session, pid:seen.pid, at:now, action, ...more});
      // 배너가 떠 있는 동안은 경보 하나다. 지문을 id에 넣으면 배너가 남은 채 화면만 바뀌어도 새 경보 + 옛 경보 해소가
      // 주기마다 나갔다(2026-10-05 실측: 40초에 경보·해소 4쌍). 배너가 실제로 사라질 때 한 번 해소된다.
      // 전송 직전 확인 실패만 id 끝에 ':check'를 붙인다. 확인이 되면 그 경보가 닫히고, 그래도 배너가 남은 이유는 새 경보로 간다.
      const alertOnce = (reason, tail = '') => this.alerts.push({id:`queue-resume:${key}${tail}`, kind:'입력큐', level:'AMBER', role:seen.role, session, line:reason});
      // 배너가 사라진 것을 확인하지 못했으면 같은 세대·같은 실행의 열린 경보를 그대로 둔다. 빼면 해소로 닫혔다가 다음 순회에
      // 같은 경보가 감독에게 또 간다. 원장이 아니라 열린 경보로 본다: 보내지 않음·전달 실패는 배너가 사라진 기록이 없다.
      // 반환: 이어 둔 경보가 있는가.
      const keepOpen = () => {
        const ids = [exact, legacy].flatMap(k => [`queue-resume:${k}`, `queue-resume:${k}:check`]);
        const kept = openAlerts.filter(a => a.kind === '입력큐' && ids.includes(a.id));
        this.alerts.push(...kept);
        return kept.length > 0;
      };
      if (!banner) {
        // 직전 Enter 뒤 배너가 사라졌으면 관찰 전환을 별도로 남긴다. 이후 새로 뜬 배너는 새 사건이다.
        // 화면을 못 읽은 순회는 사라진 근거가 아니다: 적으면 그대로 있던 배너를
        // 새 사건으로 보고 Enter를 또 보낸다.
        if (unreadableScreen(seen.screen)) {
          if (seen.alive) {
            keepOpen();
            if (failures.has(session)) this.failures.set(session, failures.get(session));
          }
        } else if (pendingSent) emit('transition', {fingerprint:pendingSent.fingerprint, transition:'cleared'});
        continue;
      }
      if (last?.action === 'sent' && last.fingerprint !== banner.fingerprint) emit('transition', {fingerprint:last.fingerprint, transition:'screen-changed'});
      if (pendingSent) {
        // Enter 뒤 배너가 그대로면 화면 다른 곳이 바뀌어도(Enter에 대한 출력 등) 다시 보내지 않는다. 지문마다 다시 보내면
        // 같은 배너에 Enter가 약 13초마다 반복됐다(2026-10-05 실측).
        alertOnce('Enter 전달 뒤 큐 배너 유지 — 자동 재시도하지 않음');
        continue;
      }
      const handledFingerprint = handledNow();
      if (handledFingerprint) {
        // 같은 배너가 떠 있는 동안은 같은 id의 경보를 계속 올린다(dedup이 중복 발송을 막는다). 보내지 않은 경우만 빼면
        // 다음 주기에 경보가 사라져 '입력 큐 대기 - 해소됨'이 1분 만에 헛되이 나갔다(2026-10-05 점검 보고서 시뮬레이션 2).
        alertOnce(handledFingerprint.action === 'sent' ? 'Enter 전달 뒤 큐 배너 유지 — 자동 재시도하지 않음'
          : `${handledFingerprint.reason ?? '보내지 않음'} — 자동 재시도하지 않음`);
        continue;
      }
      if (banner.unsafe) { emit('not-sent', {reason:banner.unsafe, fingerprint:banner.fingerprint}); alertOnce(banner.unsafe); continue; }
      if (assigned.length === 0) { emit('not-sent', {reason:'카드 완료 또는 미발령', fingerprint:banner.fingerprint}); alertOnce('큐 배너가 보이지만 미완료 발령 카드가 없음'); continue; }
      if (assigned.length > 1) { emit('not-sent', {reason:'실행 대상 불명확', fingerprint:banner.fingerprint}); alertOnce('담당 실행이 여러 개라 자동 Enter를 보내지 않음'); continue; }
      // 짧은 ID는 저장소끼리 겹칠 수 있다. 실행 키(없으면 정식 키·유일한 짧은 ID)로 그 실행의 카드만 찾는다.
      const card = taskIdentity(cards).resolve(assigned[0].taskId, assigned[0].executionKey).card;
      if (card?.activity !== 'running') continue; // 보고 대기·미보고 상태는 조용히 둔다
      if (!seen.alive) { emit('not-sent', {reason:'죽은 pane', fingerprint:banner.fingerprint}); alertOnce('세션 없음 또는 죽은 pane'); continue; }
      if (String(seen.pid) !== String(seen.expectedPid)) { emit('not-sent', {reason:'PID 불일치', fingerprint:banner.fingerprint}); alertOnce('PID 불일치 — 사람 확인 필요'); continue; }
      // 확인 결과: true(그대로)·false(바뀜)·'error'(화면을 못 읽음)·{error: 오류 이름}(확인 코드가 던짐).
      let ready;
      try { ready = fresh ? fresh(session, seen, assigned[0], banner.fingerprint) : true; }
      catch (error) { ready = {error: error?.name}; }
      // 확인하다 난 오류(화면·원장 읽기 실패)는 상태가 바뀐 것이 아니다: 보내지도 적지도 않고 다음 순회에 다시 본다.
      // 3번 이어지면 경보를 열어 둔다. 이 배너에 이미 열린 입력큐 경보가 있으면 그것을 그대로 둔다(배너 하나에 경보 하나).
      const thrown = ready !== null && typeof ready === 'object';
      if (ready === 'error' || thrown) {
        const before = failures.get(session), same = before?.key === key;
        const failed = {key, count: same ? before.count + 1 : 1, name: same ? before.name : null};
        if (thrown) {
          const name = errorName(ready.error);
          // 같은 오류가 이어지는 동안은 한 번만 적는다.
          if (name !== failed.name) this.print(`[감시sh] 큐 전송 직전 확인 오류 ${session}: ${name}`);
          failed.name = name;
        }
        this.failures.set(session, failed);
        if (!keepOpen() && failed.count >= CHECK_FAILS) alertOnce(CHECK_FAILED, ':check');
        continue;
      }
      if (!ready) {
        emit('not-sent', {reason:'전송 직전 상태 변경', fingerprint:banner.fingerprint});
        alertOnce('전송 직전 카드·세션·화면이 바뀜');
        continue;
      }
      // 짧은 ID로 남기면 다른 저장소에 같은 ID가 생겼을 때 주소 해석이 이 줄을 모호하다고 빼, 보낸 이력이 사라진다.
      const taskId = assigned[0].executionKey ?? assigned[0].taskId;
      emit('attempt', {taskId, fingerprint:banner.fingerprint});
      let receipt;
      try { receipt = this.sendEnter(seen.role, seen.pid) || {}; }
      catch (error) {
        const reason = error.code === 'KADAN_PANE_IN_MODE' ? 'copy mode(기록보기) 중'
          : error.code === 'KADAN_PANE_MODE_UNKNOWN' ? 'pane 모드 조회 실패' : 'Enter 전달 실패';
        emit('delivery-failed', {taskId, fingerprint:banner.fingerprint, reason});
        alertOnce(`${reason} — 재시도하지 않음`);
        continue;
      }
      emit('sent', {taskId, fingerprint:banner.fingerprint,
        keyDelivery:receipt.keyDelivery ?? 'sent', inputAcceptance:receipt.inputAcceptance ?? 'unconfirmed'});
      handled.add(session);
      // Enter 뒤 짧고 제한된 확인: 배너 소거·진행 전환만 기록하고 작업 성공으로 확대하지 않는다.
      let transition = 'none';
      for (let i = 0; i < this.probeCount && transition === 'none'; i++) {
        await this.sleep(this.probeIntervalMs);
        let screen = null;
        try { screen = this.readScreen?.(session) ?? null; } catch { screen = null; }
        if (unreadableScreen(screen)) continue;
        const next = queuedInputBanner(screen);
        if (!next) { transition = progressMark.test(screen) ? 'progress' : 'cleared'; }
        else if (next.fingerprint !== banner.fingerprint) transition = 'banner-held';
      }
      emit('transition', {taskId, fingerprint:banner.fingerprint, transition});
      if (transition === 'none' || transition === 'banner-held') alertOnce('Enter 전달 뒤 진행 전환을 확인하지 못함 — 자동 재시도하지 않음');
    }
    return handled;
  }
}
