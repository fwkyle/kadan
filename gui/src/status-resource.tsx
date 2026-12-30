import { dropStored, useResource, type UseOptions } from "./resource";

// 현황(`status`)은 전체 현황·전략 맵·사이드 탭·실행 모델 설정이 함께 읽는다. 같은 주소는 먼저 부른 쪽의 옵션이 남으므로
// (resource.ts) 부르는 곳마다 적지 않고 여기 한 곳에 둔다.
//
// 저장소를 고르지 않은 현황만 마지막 응답을 이 브라우저에 두었다가, 다음에 열 때 먼저 보인다(KDN-TODO-1126).
// - 이 컴퓨터에서 연 화면만 둔다. 원격 보기에 두면 그 기기에 현황이 남는다.
// - 화면 빌드가 바뀌면 버린다. 자료 모양이 달라졌을 수 있다.
// - 15초마다 오는 응답을 모두 쓰면 시간당 40~76MB를 쓴다(2026-12-29 추정). 1분에 한 번만 쓰고, 탭을 숨기거나 닫을 때
//   아직 쓰지 않은 마지막 값을 쓴다. 다른 탭이 더 새 현황을 두었으면 덮지 않는다.
const KEY = "kadan:last-status:v1";
const KEEP_EVERY_MS = 60_000;
const LOCAL_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])$/;
const isLocal = () => typeof location !== "undefined" && LOCAL_HOST.test(location.hostname);

// 화면 빌드 표시: 진입 스크립트 주소(빌드마다 해시가 바뀌는 `index-XXXX.js`).
const build = () => document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src ?? "";

function readKept() {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "null") as { build: string; data: unknown } | null;
  } catch {
    return null; // 보관 값이 깨졌거나 저장소를 못 쓰면 지금까지처럼 새 응답을 기다린다.
  }
}
const collectedAt = (data: unknown) => (data as { collectedAt?: string } | undefined)?.collectedAt ?? "";
// 둔 현황을 버리고 버린 시각을 적는다. 지우기만 하면, 그 전에 받은 현황을 들고 있던 다른 창이 닫힐 때 도로 쓴다.
function forget() {
  overall?.onData?.(undefined); // 아직 쓰지 않은 값도 버린다. 새 응답이 오면 다시 둔다.
  if (!isLocal()) return;
  try {
    localStorage.setItem(KEY, JSON.stringify({ data: { collectedAt: new Date().toISOString() } }));
  } catch {
    // 저장소를 못 쓰면 보관한 것도 없다.
  }
}
// '내 결정'에서 답을 보낼 때와 저장된 뒤에 부른다. 그 화면은 현황을 읽지 않으므로, 답하고 바로 닫으면 답하기 전 현황이
// 남는다. 버려 두면 다음에 열 때 새 응답을 기다린다. 결정은 응답의 여러 칸에 들어 있어, 골라 빼면 수와 목록이 어긋난다.
export function forgetLastStatus() {
  forget();
  dropStored("status"); // 이 창이 새 응답을 받기 전이면, 현황으로 돌아갔을 때 둔 값이 다시 보이지 않게 한다.
}
// 화면을 그리다 오류가 나면 부른다(본문은 App.tsx의 Boundary, 그 밖은 main.tsx). 보관 값 때문이었다면 다시 열어도 같은
// 오류가 되풀이되므로 버린다. 오류 화면 옆의 왼쪽 목록은 같은 값을 계속 받으므로, 이 페이지에서는 더 쓰지 않는다
// (다른 탭까지 막지는 못한다).
let crashed = false;
export function dropLastStatus() {
  crashed = true;
  forget();
}
export function statusOptions(): UseOptions {
  if (!isLocal()) return {};
  crashed = false;
  const last = readKept();
  let unsaved: unknown, keptAt = 0;
  const keep = () => {
    if (crashed || unsaved === undefined) return;
    keptAt = Date.now();
    try {
      const kept = collectedAt(readKept()?.data);
      // 지금보다 뒤 시각은 컴퓨터 시계가 앞서 있던 때의 값이다. 더 새것으로 치면 그 시각이 될 때까지 아무것도 쓰지 못한다.
      if (kept <= collectedAt(unsaved) || kept > new Date().toISOString())
        localStorage.setItem(KEY, JSON.stringify({ build: build(), data: unsaved }));
    } catch {
      // 보관하지 못해도(용량·사생활 보호 모드) 화면은 그대로 동작한다.
    }
    unsaved = undefined;
  };
  const options: UseOptions = {
    initial: last?.build === build() ? last.data : undefined,
    onData: (data) => {
      options.initial = unsaved = data; // 자료가 치워졌다 다시 만들어져도 페이지를 열 때의 옛 값으로 돌아가지 않는다.
      if (Date.now() - keptAt >= KEEP_EVERY_MS) keep();
    },
  };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) keep();
  });
  return options;
}
let overall: UseOptions | undefined;
export function useStatus<T>(repo: string | null = null) {
  return useResource<T>(
    "status" + (repo ? "?repo=" + encodeURIComponent(repo) : ""),
    repo ? {} : (overall ??= statusOptions()),
  );
}
// 보관 값을 보이는 동안의 안내. 언제 받은 값인지 보이는 머리의 '수집' 시각 바로 옆에 둔다. 줄을 따로 차지하면 새 응답이 와
// 안내가 사라질 때 아래 내용이 밀려, 막 누르려던 단추가 어긋난다.
export function LastStatusNotice({ stored }: { stored: boolean }) {
  if (!stored) return null;
  return <strong role="status"> · 마지막으로 받은 현황을 먼저 보입니다. 최신 값을 읽으면 바뀝니다.</strong>;
}
