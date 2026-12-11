import fs from "node:fs";
import path from "node:path";

// 감시기가 다음 주기를 기다리지 않고 관계표 파일이 바뀐 것을 알아차리는 신호(2026-12-11 세션바 지연).
// 관계표를 쓰는 곳은 모두 임시 파일을 쓰고 이름을 바꿔 끼우므로(hierarchy-register·hierarchy-prune·handover)
// 파일이 아니라 폴더를 본다. 바뀐 이름이 관계표 이름(또는 그 이름으로 시작하는 임시 파일)일 때만 디바운스를 다시 건다.
// 감시를 걸지 못하면 null을 돌려준다 — 그때는 지금처럼 다음 주기 읽기만 한다.
// 핸들과 타이머는 이벤트 루프를 붙잡지 않는다(persistent:false·unref). close()로 바로 닫힌다.
// 10배 데이터: 이 감시 자체는 이름 비교뿐이다. 바뀐 뒤 한 번 하는 읽기·검증·해시는 표 크기에 따라 다르다:
// 얕은 표는 역할 수에 비례(40→400역할 약 0.02→0.19ms), 일렬로 깊은 표는 parseHierarchy가 역할마다 상위 사슬을
// 따라가 역할×깊이에 비례(같은 조건 약 0.08→3.5ms, 검수 실측). 메모리는 파일·Map 크기로 역할 수에 비례한다.
// 같은 폴더의 원장 쓰기 사건도 이름 비교 한 번으로 버린다(사건 수에 비례하는 문자열 비교, 메모리 증가 없음).
// macOS는 폴더 감시가 FSEvents라 하위 폴더(cards·mail 등) 사건도 커널에서 오지만, 재귀가 아닌 감시는 libuv가
// JS 콜백 전에 걸러낸다(2026-12-11 실측: 하위 폴더 쓰기 5번에 콜백 0번). 그 거름 비용도 사건 수에 비례할 뿐이다.
export function watchHierarchyChanges(file, {
  debounceMs = 200,
  watch = fs.watch,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (!file) return null;
  const base = path.basename(file);
  let timer = null, pending = false, listener = null, closed = false, handle = null;
  const fire = () => {
    timer = null;
    pending = true;
    listener?.();
  };
  const close = () => {
    if (closed) return;
    closed = true;
    if (timer) clearTimer(timer);
    timer = null;
    listener = null;
    try { handle?.close(); } catch { /* 이미 닫힘 */ }
  };
  try {
    handle = watch(path.dirname(file), { persistent: false }, (_event, name) => {
      if (closed) return;
      if (name != null && !String(name).startsWith(base)) return;
      if (timer) clearTimer(timer);
      timer = setTimer(fire, debounceMs);
      timer?.unref?.();
    });
    // 폴더가 사라지는 등 감시가 깨지면 닫고, 다음 주기 읽기에 맡긴다.
    handle.on?.("error", close);
  } catch {
    return null;
  }
  return {
    // 바뀜이 쌓여 있으면 true를 돌려주고 비운다.
    take() {
      const was = pending;
      pending = false;
      return was;
    },
    // 바뀜이 오면(이미 쌓여 있으면 바로) callback을 한 번 부른다. 돌려준 함수로 해제한다.
    onChange(callback) {
      if (closed) return () => {};
      listener = callback;
      if (pending) callback();
      return () => { if (listener === callback) listener = null; };
    },
    close,
    get closed() { return closed; },
  };
}
