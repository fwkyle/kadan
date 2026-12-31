import { useSyncExternalStore } from "react";
import { Resource, type ResourceOptions } from "./resource-core.ts";
import { writeAllowed } from "./write-policy.ts";
import { createJsonLoader } from "./resource-http.ts";
export { json } from "./resource-http.ts";

const resources = new Map<string, Resource<unknown>>();
const api = "/api/dashboard/";
document.addEventListener("visibilitychange", () => {
  for (const resource of resources.values())
    resource.setVisible(!document.hidden);
});
// remember: 마지막으로 받은 응답을 이 브라우저에 보관해 두었다가 다음에 화면을 열 때 먼저 보인다(그 사이 새 값을 읽는다).
// 쓰기 토큰이 없는 조회 응답에만 쓴다. 보관 값으로는 저장하지 않게 화면이 stored를 보고 읽기 전용으로 둔다.
export type UseOptions = ResourceOptions & { remember?: boolean };
const LAST = "kadan:last:v1:";
function lastValue<T>(url: string): T | undefined {
  try {
    const text = localStorage.getItem(LAST + url);
    return text ? (JSON.parse(text) as T) : undefined;
  } catch {
    return undefined;
  }
}
function keepLast(url: string, data: unknown) {
  try {
    localStorage.setItem(LAST + url, JSON.stringify(data));
  } catch {
    // 보관하지 못해도(용량·사생활 보호 모드) 화면은 그대로 동작한다.
  }
}
function resourceFor<T>(path: string, { remember, ...options }: UseOptions) {
  const url = path.startsWith("/") ? path : api + path;
  let resource = resources.get(url) as Resource<T> | undefined;
  if (!resource) {
    resource = new Resource<T>(
      createJsonLoader<T>(url),
      {
        pollMs: 15_000, staleMs: 5000, ...(options as ResourceOptions<T>),
        ...(remember ? { initial: lastValue<T>(url), onData: (data: T) => keepLast(url, data) } : {}),
      },
    );
    resource.setVisible(!document.hidden);
    resources.set(url, resource as Resource<unknown>);
    if (resources.size > 64)
      for (const [key, old] of resources) {
        if (!old.subscribed && key !== url) {
          resources.delete(key);
          if (resources.size <= 64) break;
        }
      }
  }
  return resource;
}
export function useResource<T>(path: string, options: UseOptions = {}) {
  const resource = resourceFor<T>(path, options);
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
  );
  return { ...snapshot, refresh: resource.refresh };
}
// 화면을 그리기 전에 조회를 먼저 보낸다. 서버는 요청을 온 순서대로 하나씩 처리하므로, 가벼운 조회(session·runners)를
// 무거운 조회(summary)보다 앞에 세우려는 것이다. 나중에 같은 주소를 구독하면 이 조회를 그대로 이어 쓴다.
// 옵션은 그 주소의 useResource와 같게 준다(먼저 만든 쪽의 옵션이 쓰인다).
export function prime(path: string, options: UseOptions = {}) {
  void resourceFor(path, options).refresh();
}
// 지난번에 받아 둔 값(stored)을 보이던 중이면 비운다. 이번에 읽은 값은 그대로 둔다.
export function dropStored(path: string) {
  resources.get(api + path)?.dropStored();
}
// only: 다시 읽을 주소(물음표 앞). 주지 않으면 전부다.
export function invalidateResources(only?: readonly string[]) {
  for (const [url, resource] of resources)
    if (!only || only.includes(url.split("?")[0])) resource.invalidate();
}
// 실행 모델 저장이 바꾸는 조회(KDN-TODO-141). 설정값·버전은 runners와 비교 모드가, 저장 기록 한 줄은 기록 목록이 보인다.
// 여기 없는 저장은 무엇이 바뀌는지 모르는 것이라 전부 다시 읽는다. 다른 화면이 실행 모델 설정을 읽게 되면 여기에 더한다.
const SETTINGS_READS = [api + "runners", "/runners/compare", api + "ledger"];
const CHANGED_BY = new Map<string, readonly string[]>([
  ...["compare", "set", "preset-save", "machine-save", "preset", "fallback", "favorite", "preset-add", "preset-rename",
    "preset-remove", "preset-import", "runner", "model-add", "model-remove"]
    .map((name) => ["/runners/" + name, SETTINGS_READS] as const),
  // 쉬는 역할 기준 시간은 현황의 정리 후보와 같은 요약(idleRolesSummary)에 실린다.
  ["/runners/idle-hours", [...SETTINGS_READS, api + "status"]],
  // 읽기만 하는 POST라 바뀌는 것이 없다.
  ["/runners/models-list", []],
  ["/runners/preset-export", []],
]);
export type SaveResult = {
  location: string;
  result: {
    key?: string;
    revision?: number;
    warnings?: string[];
    delivery?: { status: string; error?: string; role?: string };
    to?: string; // 질문을 받은 역할(/ask)
    mailId?: string | null;
    output?: string; // CLI 출력 요약(/roles/restart — 새 pane PID·대화 id·창)
    pending?: boolean; // /roles/restart — 화면 응답 상한(28초)을 넘겨 자식이 계속 진행 중
    filename?: string; // /runners/preset-export — 내려받을 파일 이름과 글
    text?: string;
    imported?: string; // /runners/preset-import — 가져온 프리셋 이름과 다음 안내
    next?: string;
  };
};
// 원격 보기(session의 readOnly:true)에서는 쓰기 전송을 아예 보내지 않는다. 서버도 405로 막지만 화면이 먼저 멈춘다.
let readOnly = false;
export const setReadOnly = (value: boolean) => {
  readOnly = value;
};

export async function save(
  action: string,
  fields: Record<string, string>,
  token: string,
): Promise<SaveResult> {
  if (!writeAllowed(action, token, readOnly))
    throw new Error("원격 보기에서는 저장할 수 없습니다.");
  const controller = new AbortController(),
    timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetch(action, {
      method: "POST",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      body: new URLSearchParams({ ...fields, token }),
      signal: controller.signal,
    });
    if (!response.ok) {
      // 원격 로그인 갱신으로 결정 token이 바뀌었을 수 있다. 다음 시도 전에 session을 새로 읽는다.
      if (response.status === 403) invalidateResources();
      throw new Error(
        (await response.text()).slice(0, 1000) ||
          `저장 실패 (${response.status})`,
      );
    }
    const result = (await response.json()) as SaveResult;
    invalidateResources(CHANGED_BY.get(action));
    return result;
  } catch (error) {
    if (controller.signal.aborted)
      throw new Error(
        "저장 결과를 확인하지 못했습니다. 내용은 유지했습니다. 최신 기록을 확인한 뒤 다시 시도하세요.",
      );
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
