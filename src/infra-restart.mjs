// `kadan restart watch|대시보드`: 기반 프로세스 둘을 끄고 같은 명령 안에서 다시 띄워 살아났는지 확인한다.
// 맨 `kadan stop`과 다르다: "사람이 끔" 표시(markStopped)를 남기지 않으므로 중간에 죽어도 launchd 주기 `kadan up --auto`가 평소대로 되살린다.
// 시작은 되살리기와 같은 함수(deps.start)를 쓰고, `up --auto`와 같은 잠금 안에서 돈다(겹쳐 두 번 뜨지 않는다).
// 디코 다리·비서는 대상이 아니다(디코 '일어남'이 Autopilot을 끄는 길이라 재시작 실패가 곧 원격 끄기 상실이다).
import { readReviveState, writeReviveState, recoverCorruptState, acquireReviveLock, lockWaitMs, reclaimLog, legacyLog,
  REVIVE_LABELS, REVIVE_WINDOW_MS } from './revive.mjs';

export const INFRA_RESTART_TARGETS = ['watch', '대시보드'];
// 역할 세션이 부른 재시작은 대상마다 1시간에 이만큼까지. 되살리기의 1시간 3번 상한(history)과 따로 센다(restarts).
export const ROLE_RESTART_CAP = 3;
export const RESTART_VERIFY_MS = 30_000;
// 살아남은 것을 본 뒤 이만큼 기다려 같은 프로세스가 아직 살아 있어야 성공이다(성공 보고 직후 죽는 경합을 잡는다).
export const RESTART_STABLE_MS = 3_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// deps: stop(target) · start(target) → 'started'|'restored'|'reused'|… · verify(target, sinceMs) → 표식|null · notify(message, opts) · record(entry) · lock(opts)
//   verify가 돌려주는 값: 살아 있는 프로세스의 표식, 살아 있지 않으면 null. 아직 모르면(답이 늦음) 던진다.
//   leftovers(target)(선택) → 띄우지 못하게 막은 같은 이름 프로세스의 PID 목록. 있으면 실패 글에 싣고, 알림에 "자동으로 살아난다"를 붙이지 않는다.
//   running(target)(선택) → 지금 떠 있는 같은 이름 프로세스의 PID 목록. 둘 이상이면 끄기 전에 거절한다. 못 읽으면 던진다.
// byRole: 부른 역할 이름(역할 세션이면) 또는 null(사람). now: 시각 함수.
// 반환 {ok, code, result, message}. 던지지 않는다. 재시도하지 않는다.
export async function restartInfra({ home, target, byRole = null, deps, now = Date.now, waitMs = RESTART_VERIFY_MS, pollMs = 500, stableMs = RESTART_STABLE_MS }) {
  const label = REVIVE_LABELS[target];
  if (!INFRA_RESTART_TARGETS.includes(target)) return { ok: false, code: 2, result: 'refused', message: `재시작은 감시기(watch)와 대시보드만 합니다(받은 대상: ${target})` };
  // 이 명령을 부른 프로세스가 대상 세션 안에서 돌면 끄는 순간 명령도 같이 죽는다: 끄기 전에 거절한다(판정 불가면 거절하지 않는다).
  if (deps.insideTarget?.(target) === true) return { ok: false, code: 1, result: 'refused', message: `${label} 세션 안에서 부른 명령이라 거절합니다 — 끄면 이 명령도 같이 죽습니다. 다른 터미널에서 kadan restart ${target}를 치세요` };
  const release = (deps.lock ?? acquireReviveLock)(home, { waitMs: lockWaitMs(), onReclaim: reclaimLog, onLegacy: legacyLog });
  if (!release) return { ok: false, code: 1, result: 'refused', message: `자동 되살리기(kadan up --auto)가 실행 중이라 재시작하지 않았습니다. 잠시 뒤 다시 kadan restart ${target}를 치세요` };
  try {
    const refuse = (message) => ({ ok: false, code: 1, result: 'refused', message });
    // 같은 이름이 둘 이상이면 어느 쪽이 운영인지 모른다. 하나를 꺼도 다른 하나 때문에 새로 띄우지 못해 감시가 비므로 끄기 전에 멈춘다.
    let running;
    try { running = deps.running?.(target) ?? []; }
    catch (error) { return refuse(`${label}가 몇 개 떠 있는지 확인하지 못해 아무것도 끄지 않았습니다(${error.message}). 잠시 뒤 다시 kadan restart ${target}를 치세요`); }
    if (running.length > 1) return refuse(`${label} 프로세스가 ${running.length}개 떠 있어 아무것도 끄지 않았습니다: PID ${running.join(', ')} — 어느 것이 운영 ${label}인지 확인해 나머지를 끈 뒤 다시 kadan restart ${target}를 치세요(자동으로 끄지 않습니다)`);
    // 사람이 친 명령: 깨진 상태 파일은 휴지통으로 옮기고 새로 시작(up과 같다). 옮기지 못하면 원본 그대로 두고 거절한다(던지지 않는다).
    if (!byRole) {
      try { recoverCorruptState(home, now()); }
      catch (error) { return refuse(`깨진 상태 파일(revive-state.json)을 휴지통으로 옮기지 못해 ${label}를 재시작하지 않았습니다(파일 그대로): ${error.message}`); }
    }
    const state = readReviveState(home);
    if (state.corrupt) return refuse(`자동 되살리기 상태 파일(revive-state.json)이 손상돼 ${label}를 재시작하지 않았습니다. kyle이 kadan up으로 확인하세요`);
    const mark = state.targets[target];
    if (byRole) {
      if (mark) return refuse(`${label}는 ${mark.state === 'stopped' ? '사람이 끈' : '1시간 상한에 걸려 멈춘'} 상태라 역할 세션이 다시 띄울 수 없습니다. kyle이 kadan up으로 푼 뒤에 하세요`);
      const recent = (state.restarts[target] ?? []).filter((t) => now() - t < REVIVE_WINDOW_MS);
      if (recent.length >= ROLE_RESTART_CAP) return refuse(`${label} 재시작은 역할 세션에서 1시간에 ${ROLE_RESTART_CAP}번까지입니다(이미 ${recent.length}번). 원인을 먼저 확인하세요`);
      state.restarts[target] = [...recent, now()];   // 실패해도 센다
    } else if (mark) {
      delete state.targets[target];                  // 사람이 친 재시작은 up처럼 그 대상의 멈춤을 푼다
    }
    delete state.blocked[target];
    writeReviveState(home, state);

    const by = byRole ?? '사람';
    const entry = (result, extra = {}) => ({ kind: 'revive', target, reason: 'restart', result, by, ...extra, t: new Date(now()).toISOString() });
    // tail: 알림 끝에 붙는 안내. 기본은 "자동 되살리기가 살린다"이고, 같은 이름 프로세스가 남은 실패만 다른 글을 넘긴다.
    const fail = (result, message, tail = '다음 자동 되살리기 주기(약 1분)가 살립니다. 안 살아나면 kadan up.') => {
      let alerted = true;
      try { deps.notify(`${label} 재시작이 ${result === 'unverified' ? '살아났는지 확인하지 못했습니다' : '실패했습니다'}(${message}). ${tail}`, { ring: true, key: `infra-restart:${target}` }); }
      catch { alerted = false; }
      try { deps.record(entry(result, { message: String(message).slice(0, 200), ...(alerted ? {} : { notified: false }) })); } catch { /* 기록 실패는 결과를 바꾸지 않는다 */ }
      return { ok: false, code: 1, result, message: `${label} 재시작 ${result === 'unverified' ? '확인 시간 초과(모름)' : '실패'}: ${message}` };
    };

    try { deps.stop(target); } catch (error) { return fail('failed', `끄지 못함: ${error.message}`); }
    const sinceMs = now();
    let started;
    try { started = deps.start(target); } catch (error) { return fail('failed', `시작 실패: ${error.message}`); }
    if (!['started', 'restored'].includes(started)) {
      // 같은 이름 프로세스가 남아 띄우지 못했으면 그 PID와 풀리는 방법을 싣는다. 이 경우 자동 되살리기(kadan up --auto)와 kadan up도
      // 이름을 보고 띄우지 않으므로 "자동으로 살아난다"는 안내를 붙이지 않는다 — 사람이 기다리기만 하지 않게.
      let left = [];
      try { left = deps.leftovers?.(target) ?? []; } catch { left = []; }
      if (left.length) {
        return fail('failed', `이전 ${label} 프로세스가 아직 남아 있음: PID ${left.join(', ')} — 운영 ${label}인지 확인 뒤 끄고 다시 kadan restart ${target}`,
          `남아 있는 동안은 자동 되살리기도 kadan up도 ${label}를 띄우지 않습니다.`);
      }
      return fail('failed', `이전 프로세스가 아직 남아 있거나 시작하지 못함(${started})`);
    }
    const deadline = Date.now() + waitMs;
    let alive = false;
    for (;;) {
      let first = null;
      try { first = await deps.verify(target, sinceMs); } catch { first = null; }
      if (first) {
        await sleep(stableMs);
        // 같은 프로세스가 안정 구간 뒤에도 살아 있어야 한다. 던진 것(예열로 답이 늦음)은 죽음이 아니라 아직 모름이라
        // 남은 시간 동안 다시 본다. 없음(null)이나 다른 표식은 바로 실패다.
        for (;;) {
          let second = null, unknown = false;
          try { second = await deps.verify(target, sinceMs); } catch { unknown = true; }
          alive = Boolean(second) && String(first) === String(second);
          if (!unknown || Date.now() >= deadline) break;
          await sleep(pollMs);
        }
        break;
      }
      if (Date.now() >= deadline) break;
      await sleep(pollMs);
    }
    if (!alive) return fail('unverified', `${Math.round(waitMs / 1000)}초 안에 살아난 것을 보지 못함`);
    try { deps.record(entry('started')); } catch (error) { return { ok: true, code: 0, result: 'started', message: `${label} 다시 띄움(원장 기록 실패: ${error.message})` }; }
    return { ok: true, code: 0, result: 'started', message: `${label} 다시 띄움` };
  } finally { release(); }
}
