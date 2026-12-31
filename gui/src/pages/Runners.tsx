import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { invalidateResources, save, useResource } from "../resource";
import { useStatus } from "../status-resource";
import type { Stamp } from "../types";
import { PresetEditor } from "./PresetEditor";
import { PresetManager } from "./PresetManager";
import { CompareMode } from "./CompareMode";
import { RunnerTables } from "./RunnerTables";
import { RunnerSummary } from "./RunnerSummary";
import { RecentChanges } from "./RecentChanges";
import type { OriginSession } from "../launch-origin";
import { renameDone, resolveView, type View } from "../machine-draft";
import {
  ActionForm,
  AppContext,
  ErrorMessage,
  Freshness,
  JsonValue,
  Loading,
} from "../ui";
export type Choice = { runner: string; model: string; effort?: string };
// 자리 값 한 벌: 역할 값(roles)과 대체 후보 목록(fallback). 프리셋과 기계 공통(machine 칸)이 같은 모양이다.
export type SlotSet = {
  roles: Record<string, Choice | Choice[]>;
  fallback?: Record<string, Choice[]>;
};
export type Settings = {
  revision: number;
  compare?: {enabled: boolean; presets: string[]; enabledAt: string | null};
  activePreset: string;
  presets: Record<string, SlotSet & { label?: string }>;
  // 기계 공통 자리(슈퍼감독·감시 AI·시니어·설명 AI·비서)의 값. 이 칸이 있으면 다섯 자리는 프리셋이 아니라 여기서 읽고 쓴다
  // (gui/src/machine-draft.ts). 2026-12-08 이주 뒤로는 있는 것이 기본이고, 이 칸이 없는 옛 파일만 활성 프리셋에서 읽는다.
  machine?: SlotSet;
  // 아래 표가 보고 있는 프리셋(화면이 얹는 칸 — 서버 응답·저장 요청에는 없다). 없으면 활성 프리셋이다.
  viewPreset?: string;
  // fromGlobal: 전역 차단에서 일부 역할만 풀고 남은 항목. 자유 세션(solo)만 보는 표식이라 이 화면의 역할 판정에는 쓰지 않는다.
  blocked?: { model: string; roles?: string[]; fromGlobal?: boolean; reason: string }[];
  favorites?: Choice[];
};
const label = (c: Choice) =>
  [c.runner, c.model, c.effort].filter(Boolean).join(" / ");
export type RunnersData = Stamp & {
  // 이 기계에 고정된 창 선택(KADAN_HOME 설정). 대시보드 프로세스의 환경변수가 아니다.
  window?: {
    kind: "rottie" | "none" | "unset" | "broken";
    label: string;
    rottieBin?: string;
    error?: string;
  };
  settings: Settings | null;
  roles: Record<string, string>;
  commands: Record<string, string>;
  // '발령 명령 보기' 팝업 재료: 역할별 대체 후보 명령(순서대로)과 시니어 한 명씩의 명령. 서버가 만든 글이다.
  fallbackCommands?: Record<string, string[]>;
  seniorCommands?: string[];
  catalog: Record<
    string,
    {
      spawn: string;
      needsEffort: boolean;
      // codex처럼 모델 목록을 파일에서 읽는 실행기. 모델을 직접 등록·삭제하지 않는다.
      catalog?: boolean;
      // 실행기 명령 표(exec 등). 설명 AI의 강도 필요 여부를 서버와 같게 판정하는 데 쓴다.
      table?: Record<string, string>;
      error?: string;
      models: { model: string; efforts: string[] }[];
    }
  >;
  history: unknown[];
  // 쉬는 역할 정리 후보: 기준 시간(설정값)과 마지막 실행이 고른 후보 수. 후보 수를 모르면 null이다.
  idleRoles?: {
    hours: number;
    source: "setting" | "default";
    min: number;
    max: number;
    defaultHours: number;
    mailOff: boolean;
    lastRunAt: string | null;
    candidates: number | null;
  };
  // 감시 AI는 이 실행기만 고를 수 있고, 1순위 포함 최대 maxAttempts개를 자동으로 차례로 시도한다.
  watch?: { runner: string; maxAttempts: number };
  // 시니어는 안전 허용 목록의 실행기에서 최대 max명을 등록하고, 질문하면 전원에게 동시에 묻는다.
  senior?: { runners: string[]; max: number };
  // 설명 AI는 실행기 표에 한 번 호출(exec) 틀이 있는 실행기만 고를 수 있고, 1순위 포함 최대 maxAttempts개를 시도한다.
  explain?: { runners: string[]; maxAttempts: number };
  // 비서 자리는 같은 대화로 다시 열 수 있는 실행기(runners)만 고를 수 있다. 대체 후보는 없다.
  // runner는 옛 길의 실행기 하나로, 이전 화면이 읽던 칸이라 그대로 온다(runners가 없는 옛 서버에서는 이것만 고른다).
  secretary?: { runner: string; runners?: string[] };
};
// 설정 화면은 설정만 둔다(2026-10-25 [kyle]). 지금 열린 창의 생존·모델·다시 띄우기는 전략 맵 옆 칸에 있다.
// ready: 쓰기 토큰·원격 여부(session)를 읽었는가. 읽기 전에는 원격 읽기 전용일 수 있으므로 표만 보이고 쓰기 칸은 열지 않는다.
// 표는 runners 자료 하나로 그린다. 마지막으로 받은 설정을 먼저 보이고(stored) 그 사이 새 값을 읽는다. 보관 값으로는 고치지 않는다.
export default function Runners({ ready = true }: { ready?: boolean }) {
  const { readOnly } = useContext(AppContext),
    resource = useResource<RunnersData>("runners", { remember: true }),
    data = resource.data,
    viewOnly = readOnly || !ready || resource.stored,
    // 열어 둔 고급 설정이 주기 새로고침·저장 뒤에도 닫히지 않도록 이 화면이 직접 들고 있는다.
    [advancedOpen, setAdvancedOpen] = useState(false),
    // 아래 표(업무 프리셋)가 보려는 프리셋. 고르기는 보기만 바꾼다(활성 전환은 따로 있는 단추). 이 화면이 들고 있어 주기 새로고침·
    // 저장 뒤에도 유지되고, 저장소에는 두지 않아 브라우저를 새로 고치면 활성 프리셋으로 돌아간다.
    [view, setView] = useState<View>(null),
    // 대시보드 요약 응답의 서버 단계(runtime.runnerSlots). 옛 코드로 떠 있는 대시보드에는 기계 공통 저장을 보내지 않는다.
    // 요약은 모든 화면이 이미 읽는 조회라 같은 주소를 다시 보내지 않는다. 아직 못 읽었으면 모름(undefined)이다.
    summary = useResource<{ runtime?: { runnerSlots?: unknown } | null }>("summary"),
    // 역할 줄의 '값의 출처'가 세는 살아 있는 세션 목록. 표를 그린 뒤에 따로 읽고(OriginFeed), 모르면 줄에 아무것도 보이지 않는다.
    [live, setLive] = useState<OriginSession[] | null>(null);
  // 보던 프리셋이 목록에서 사라졌으면 활성 프리셋 보기로 돌아간다(편집 화면·읽기 전용 화면 모두). 한번 돌아가면 같은 이름이 다시
  // 생겨도 그 프리셋으로 돌아가지 않는다 — 다른 프리셋일 수 있다. 그 프리셋의 변경안은 편집기가 버린다.
  const lost = Boolean(data?.settings && resolveView(data.settings, view).lost);
  useEffect(() => { if (lost) setView(null); }, [lost]);
  // 프리셋 관리와 편집기 사이의 두 가지 잠금(둘 다 이름·요청 내용을 기억하지 않는다):
  // renameLock — 아래 표에 저장 전 변경이 있어 이름 바꾸기를 막을 프리셋(편집기가 알린다).
  // managerWriting — 프리셋 관리의 쓰기가 나가 있다(그동안 두 표의 바꾸기·저장을 잠근다).
  const [renameLock, setRenameLock] = useState<string | null>(null),
    [managerWriting, setManagerWriting] = useState(false);
  // 프리셋 관리의 쓰기가 실패·끊겼을 때 부른다: 기존 다시 읽기를 걸고, 실행 모델 설정의 그 조회가 끝나면 풀린다(성공·실패 모두).
  const reread = useCallback(async () => {
    invalidateResources();
    try { await resource.refresh(); } catch { /* 조회 실패는 화면의 오류 표시가 맡는다. */ }
  }, [resource.refresh]);
  // 아래 표가 따로 골라 보고 있는 프리셋의 이름(활성 프리셋을 따라가는 중이면 null).
  const viewing = view && data?.settings && !lost ? resolveView(data.settings, view).name : null;
  return (
    <section>
      <h1>실행 모델 설정</h1>
      <p>다음 발령에 쓸 AI 도구·모델·강도를 역할별로 설정합니다. 설정 변경은 다음 발령부터 적용되며 열린 창은 그대로입니다.
        지금 열린 창이 살아 있는지·어느 모델인지는 <a href="#strategy-map">전략 맵</a>에서 유닛을 눌러 봅니다.</p>
      {data?.window && (
        <p id="window-setting">
          새 담당 창: <strong>{data.window.label}</strong>
          {data.window.rottieBin && <> · <code>{data.window.rottieBin}</code></>}
          {data.window.kind === "unset" && (
            <> — 고정 전에는 셸 환경변수를 따르고, 없으면 백그라운드입니다. <code>kadan window set rottie --rottie-bin 절대경로</code></>
          )}
          {data.window.error && <> · {data.window.error}</>}
        </p>
      )}
      <h2>다음 발령의 실행 모델</h2>
      <ErrorMessage error={resource.error} />
      <Freshness collectedAt={data?.collectedAt} {...resource} />
      {!data ? (
        <Loading />
      ) : !data.settings ? (
        <p>
          실행 모델 설정이 없습니다.{" "}
          <code>kadan runners init --reason 이유</code>로 먼저 설정하세요.
        </p>
      ) : (
        <>
          <p>
            활성 프리셋 <strong>{data.settings.activePreset}</strong> · 버전{" "}
            {data.settings.revision}
          </p>
          {resource.stored && (
            <p className="muted" role="status">
              마지막으로 받은 설정을 먼저 보입니다. 최신 값을 읽은 뒤에 바꿀 수 있습니다.
            </p>
          )}
          {/* 값의 출처는 표를 그린 뒤 살아 있는 세션 목록을 따로 읽어 채운다. 보관 값으로 그리는 동안은 읽지 않는다. */}
          {ready && !resource.stored && <OriginFeed onLive={setLive} />}
          {viewOnly ? (
            <RunnerSummary data={data} live={live} view={view} onView={setView} />
          ) : (
            <PresetEditor data={data} settings={data.settings} live={live} view={view} onView={setView}
              runnerSlots={summary.data?.runtime?.runnerSlots} paused={managerWriting} onRenameLock={setRenameLock} />
          )}
          {/* 비교 모드는 따로 조회(/runners/compare)를 보낸다. 표를 먼저 그리고, 최신 설정과 session을 읽은 뒤에 붙인다. */}
          {ready && !resource.stored && <CompareMode settings={data.settings} />}
          {viewOnly ? (
            <RecentChanges data={data} saved={null} draft={null}
              locked={resource.stored ? "마지막으로 받은 설정입니다 — 최신 값을 읽은 뒤 되돌릴 수 있습니다"
                : readOnly ? "원격 보기에서는 되돌릴 수 없습니다" : "설정을 읽는 중입니다 — 읽은 뒤 되돌릴 수 있습니다"} />
          ) : (
            <details
              className="runner-advanced"
              open={advancedOpen}
              onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
            >
              <summary>고급 설정 — 프리셋 · 즐겨찾기 · 실행기 표 · 쉬는 역할</summary>
              <details>
                <summary>대체 후보·감시 AI·시니어·설명 AI 안내</summary>
                <p className="muted">
                  대체 후보(폴백)는 원인이 확인된 쿼터·로그인·모델 오류에만 사용합니다. 자동
                  전환은 없습니다. 검수자 시작 시 작업자를 지정한 경우에는 다른 계열의 첫 후보를 고릅니다.
                </p>
                <p className="muted">
                  감시 AI만 예외입니다. 감시기가 스스로 부르므로, 1순위가 시간 초과·호출
                  실패로 응답하지 못하면 대체 후보를 차례로 자동 시도합니다(1순위 포함 최대{" "}
                  {data.watch?.maxAttempts ?? 3}개, 시도마다 5분 상한). 비워 두면 감시 프로필의
                  KADAN_JUDGE_MODEL을 씁니다.
                </p>
                <p className="muted">
                  시니어는 작업 결과에 결정할 부분이 있을 때 감독이 <code>kadan senior</code>로
                  의견을 한 번 묻는 고급 모델입니다(Claude Code 어드바이저와는 다른 기능). 최대{" "}
                  {data.senior?.max ?? 2}명을 등록하면 묻는 즉시 등록된 전원에게 동시에 묻고, 감독은 모델을 고르지 않습니다.
                  대체 후보는 없고, 한도·실패는 재시도 없이 그 시니어 칸에 표시됩니다.
                </p>
                <p className="muted">
                  설명 AI는 감시 AI가 아닙니다. 발령·완료·막힘·결정이 생긴 카드의 요약 칸만 채웁니다(1순위 포함 최대{" "}
                  {data.explain?.maxAttempts ?? 2}개, 시도당 75초 상한). 이 칸이 비어 있거나 고른 실행기에
                  exec 틀이 없으면 아무것도 하지 않고, 칸을 채운 시점 이후의 사건만 다룹니다.
                </p>
              </details>
              {/* 보던 프리셋의 이름을 여기서 바꾸면 아래 표가 새 이름을 따라간다. 근거는 그 요청의 2xx 응답과 그 버전뿐이다
                  (조회·최근 변경으로 추측하지 않는다). 옛 이름은 그 버전보다 옛 설정에서만 쓴다. */}
              <PresetManager settings={data.settings} viewing={viewing} renameLock={renameLock}
                onWriting={setManagerWriting} reread={reread}
                onRenamed={(from, to, revision, followed) =>
                  setView((old) => renameDone(old, from, to, revision, followed))} />
              <Favorites settings={data.settings} />
              <RunnerTables catalog={data.catalog} revision={data.settings.revision} />
              {data.idleRoles && (
                <details id="idle-roles">
                  <summary>
                    쉬는 역할 알림 기준 {data.idleRoles.hours}시간 · 정리 후보{" "}
                    {data.idleRoles.candidates === null ? "모름" : data.idleRoles.candidates + "개"}
                  </summary>
                  <p className="muted" style={{ wordBreak: "keep-all", overflowWrap: "break-word", textWrap: "pretty" }}>
                    화면이 이 시간 넘게 그대로이고 맡은 일이 없는 역할을 정리 후보로 골라, 그 역할의 직속 상위 감독에게
                    우편으로 알립니다. 카단은 아무것도 끄지 않고, 끌지는 받은 감독이 정합니다. 같은 역할은 이 시간이 지나도
                    그대로일 때 다시 알립니다. 기본값은 {data.idleRoles.defaultHours}시간입니다
                    {data.idleRoles.source === "default" ? "(지금 기본값 사용 중)" : ""}.
                    {data.idleRoles.mailOff ? " 지금은 끄기 파일(idle-roles.off)이 있어 우편을 보내지 않습니다." : ""}
                  </p>
                  <ActionForm
                    revision={data.settings.revision}
                    spec={{
                      action: "/runners/idle-hours",
                      title: "기준 시간 저장",
                      fields: [
                        {
                          name: "hours",
                          label: `기준 시간(${data.idleRoles.min}~${data.idleRoles.max}시간)`,
                          value: String(data.idleRoles.hours),
                          type: "number",
                          options: null,
                          required: true,
                        },
                        {
                          name: "reason",
                          label: "바꾸는 이유",
                          value: "",
                          type: "text",
                          options: null,
                          required: true,
                        },
                      ],
                    }}
                  />
                </details>
              )}
            </details>
          )}
        </>
      )}
    </section>
  );
}
// 살아 있는 세션 목록을 읽어 부모에 넘긴다. 이 화면의 첫 표시가 아니라 표를 그린 뒤에 마운트된다.
// 가벼운 역할 창구(roles)를 먼저 읽는다. 현황(status)은 전체 수집이라 원장이 클수록 늦다(KDN-TODO-143).
// 역할 창구를 쓸 수 없을 때만 현황으로 읽는다: 오류·시간 초과, 세션 목록을 모름(live가 null),
// 세션에 launch 칸이 없는 옛 서버(칸이 있고 null이면 시작 기록이 없는 세션이다).
// 원격 보기는 역할 창구가 늘 403이라 부르지 않고 처음부터 현황으로 읽는다.
// collectedAt: 서버가 그 자료를 모은 시각.
type LiveSessions = { live?: OriginSession[] | null; collectedAt?: string };
type OnLive = (live: OriginSession[] | null) => void;
// 역할 창구에서 마지막으로 제대로 받은 목록과 받은 시각(at).
type LastRoles = { live: OriginSession[]; at: number; collectedAt?: string };
export function OriginFeed({ onLive }: { onLive: OnLive }) {
  const { readOnly } = useContext(AppContext);
  return readOnly ? <StatusOriginFeed before={null} onLive={onLive} /> : <RolesOriginFeed onLive={onLive} />;
}
function RolesOriginFeed({ onLive }: { onLive: OnLive }) {
  const { data, error, timedOut, updatedAt } = useResource<LiveSessions>("roles");
  const live = data?.live?.every((session) => session.launch !== undefined) ? data.live : null;
  const failed = Boolean(error || timedOut || (data && !live));
  const last = useRef<LastRoles | null>(null);
  // 저장 뒤 모두 다시 읽는 동안에는 자료가 그대로인 채 updatedAt만 0이 된다. 그때 받은 시각을 되돌리지 않는다.
  if (live && (live !== last.current?.live || updatedAt > last.current.at))
    last.current = { live, at: updatedAt, collectedAt: data?.collectedAt };
  useEffect(() => { if (!failed) onLive(live); }, [failed, live, onLive]);
  return failed ? <StatusOriginFeed before={last.current} onLive={onLive} /> : null;
}
// before: 역할 창구가 끊기기 전에 받은 목록. 그보다 새 현황이 올 때까지 두어, 줄이 사라졌다 나타나거나 옛 값으로 바뀌지 않게 한다.
function StatusOriginFeed({ before, onLive }: { before: LastRoles | null; onLive: OnLive }) {
  const { data, stored, updatedAt, refresh } = useStatus<LiveSessions>();
  // 브라우저에 받아 둔 현황(stored)은 쓰지 않는다. 다른 화면에서 먼저 읽은 현황은 before보다 새것일 때만 쓴다.
  // 방금 받았어도 서버가 먼저 모아 둔 것(서버는 10초 동안 같은 수집을 다시 준다)이면 before보다 오래된 값이다.
  const older = Boolean(before?.collectedAt && data?.collectedAt && data.collectedAt < before.collectedAt);
  const newer = data && !stored && !older && updatedAt > (before?.at ?? 0) ? data : null;
  useEffect(() => { onLive(before?.live ?? null); }, [before, onLive]);
  // 새 현황이 없는 동안에는 부르지 않는다. 부모가 마지막에 받은 목록을 그대로 들고 있다.
  useEffect(() => { if (newer) onLive(newer.live ?? null); }, [newer, onLive]);
  // 방금 읽은 현황은 구독해도 바로 다시 읽지 않는다. before보다 새것이 없으면 한 번 새로 읽는다.
  // before가 있으면 서버에도 새로 모으게 한다(fresh). 지킬 목록이 없으면 서버가 모아 둔 것으로 충분하다.
  useEffect(() => { if (!newer) void refresh(Boolean(before)); }, [before, refresh]);
  return null;
}
// 즐겨찾기 관리: 목록 보기와 삭제. 추가는 각 역할의 '이 조합 즐겨찾기' 버튼으로 한다.
function Favorites({ settings }: { settings: Settings }) {
  const context = useContext(AppContext),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null);
  const list = settings.favorites || [];
  const remove = async (i: number) => {
    setBusy(true);
    setError(null);
    try {
      await save(
        "/runners/favorite",
        {
          op: "remove:" + (i + 1),
          reason: "즐겨찾기 삭제",
          revision: String(settings.revision),
        },
        context.token,
      );
      context.notice("즐겨찾기에서 뺐습니다: " + label(list[i]));
    } catch (e) {
      setError(e instanceof Error ? e.message : "저장 실패");
    } finally {
      setBusy(false);
    }
  };
  return (
    <details>
      <summary>즐겨찾기 관리 ({list.length}개)</summary>
      {list.length ? (
        <ul>
          {list.map((fav, i) => (
            <li key={i}>
              {label(fav)}{" "}
              <button type="button" disabled={busy} onClick={() => remove(i)}>
                삭제
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">
          아직 없습니다. 역할 바꾸기 칸에서 조합을 고르고 '이 조합 즐겨찾기'를
          누르세요.
        </p>
      )}
      <ErrorMessage error={error} />
    </details>
  );
}
