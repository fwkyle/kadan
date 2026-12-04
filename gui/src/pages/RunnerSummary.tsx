import { useMemo, useRef, useState, type ReactNode } from "react";
import { fallbackLabels } from "../runner-draft";
import { HARD_ROLE, SECRETARY_ROLE } from "../preset-draft";
import {
  NO_EDIT, hasMachine, resolveView, screenSettings, slotValue, tableOf, type TableKind, type View,
} from "../machine-draft";
import { originLine, type OriginSession } from "../launch-origin";
import type { Choice, RunnersData, Settings } from "./Runners";

// 모델을 아직 안 고른 초안은 빈 글자로 두지 않고 그렇다고 말한다.
const text = (c: Choice) => [c.runner, c.model || "(모델 안 골랐음)", c.effort].filter(Boolean).join(" / ");

// 요약표 한 줄의 글. 어려운 일 작업자는 값이 없는 것이 기본이라 "미설정" 대신 "작업자와 같음"으로 말한다.
// 대체 후보는 다른 역할과 같이 저장된 목록을 그대로 보인다(없으면 "없음").
// commandTitle: 명령 팝업을 여는 버튼의 글. 없으면 "발령 명령 보기"다.
// seniors: 시니어 줄의 '지금 값'에 번호 목록으로 보일 등록 목록(그 밖의 역할은 null).
type Cells = { value: string; seniors: string[] | null; fallbacks: string[]; note: string; command: string; commandTitle?: string };
export function summaryCells(data: RunnersData, role: string, settings: Settings = data.settings!): Cells {
  // 값은 그 자리의 집에서 읽는다: 설정에 machine 칸이 있으면 기계 공통 자리는 machine, 그 밖은 활성 프리셋(machine-draft.ts).
  const current = slotValue(settings, role) as Choice | undefined;
  const fallbacks = fallbackLabels(settings, role);
  if (role === "senior")
    return { value: fallbacks.join(" + ") || "미설정", seniors: fallbacks, fallbacks: [], note: "없음 (등록된 시니어 전원에게 동시에 묻습니다)", command: data.commands[role] };
  if (role === HARD_ROLE)
    return {
      value: current ? text(current) : "비어 있음 — 작업자와 같음",
      seniors: null,
      fallbacks,
      note: "없음",
      command: data.commands[role] ?? "작업자와 같은 명령으로 띄웁니다",
    };
  // 비서 자리도 값이 없는 것이 기본이다. 띄우는 명령이 아니라 다시 열 때 모델·강도만 바꾸는 값이고 대체 후보는 없다.
  // 명령 칸의 글은 서버가 실행기별로 만든다(자리의 실행기가 비서의 실행기와 같을 때만 쓰인다는 것까지).
  if (role === SECRETARY_ROLE)
    return {
      value: current ? text(current) : "비어 있음 — 저장된 명령 그대로 다시 엽니다",
      seniors: null,
      fallbacks: [],
      note: "없음 (대체 후보를 두지 않습니다)",
      command: data.commands[role] ?? "비서를 다시 열 때 저장된 명령 그대로 엽니다",
      commandTitle: "다시 열 때 동작 보기",
    };
  return { value: current ? text(current) : "미설정", seniors: null, fallbacks, note: "없음", command: data.commands[role] };
}

// 대체 후보와 시니어 등록 목록이 같이 쓰는 번호 목록. 비어 있으면 안내 글만 보인다.
export function NumberedList({ items, empty }: { items: string[]; empty: string }) {
  return items.length ? <ol>{items.map((item, i) => <li key={i}>{item}</li>)}</ol> : <>{empty}</>;
}

// 시니어 줄의 '지금 값'은 대체 후보와 같은 번호 목록으로 아래로 보인다(옆으로 'A + B'로 잇지 않는다).
export const ValueCell = ({ cells }: { cells: Cells }) =>
  cells.seniors?.length ? <NumberedList items={cells.seniors} empty="" /> : <>{cells.value}</>;

// 역할 줄의 '값의 출처': 지금 살아 있는 그 프로필 세션들이 어떻게 떴는지의 요약. 살아 있는 세션이 없거나 세션 상태를 모르면 아무것도 그리지 않는다.
export function OriginLine({ live, role }: { live?: OriginSession[] | null; role: string }) {
  const line = originLine(live, role);
  return line ? <span className="origin" title="지금 떠 있는 세션이 설정·대체 후보·덮어쓰기 중 무엇으로 떴는지 센 것입니다(설정값 자체의 출처가 아닙니다)">{line}</span> : null;
}

// 발령 때 채워질 명령은 길어서 표 칸에 두지 않는다. 줄마다 작은 버튼으로 기본 <dialog> 팝업을 열어 지금 값과 대체 후보의 명령을 본다.
// 읽기 전용 화면에서도 같은 길로 본다. 명령 글은 서버가 만든 값을 그대로 보인다(화면에서 틀을 다시 조립하지 않는다).
export function CommandButton({ data, role, label, cells }: { data: RunnersData; role: string; label: string; cells: Cells }) {
  const ref = useRef<HTMLDialogElement>(null);
  const title = cells.commandTitle ?? "발령 명령 보기";
  const seniors = role === "senior" ? (data.seniorCommands ?? []) : [];
  const fallbacks = data.fallbackCommands?.[role] ?? [];
  return (
    <>
      <button type="button" className="row-command" onClick={() => ref.current?.showModal()}>{title}</button>
      <dialog ref={ref} className="command-dialog" aria-label={`${label} ${title}`}>
        <h3>{label} · {title.replace(/ 보기$/, "")}</h3>
        <h4>지금 값</h4>
        {seniors.length > 1
          ? <ol>{seniors.map((line, i) => <li key={i}><code>{line}</code></li>)}</ol>
          : <code>{cells.command}</code>}
        {fallbacks.length > 0 && <>
          <h4>대체 후보 (순서대로)</h4>
          <ol>{fallbacks.map((line, i) => <li key={i}><code>{line}</code></li>)}</ol>
        </>}
        <form method="dialog"><button>닫기</button></form>
      </dialog>
    </>
  );
}

// 표 하나에 들어가는 역할 줄: 위 표(기계 공통)는 다섯 자리, 아래 표(업무 프리셋)는 네 자리. 순서는 서버가 준 역할 순서 그대로다.
export const tableRoles = (data: RunnersData, kind: TableKind) =>
  Object.entries(data.roles).filter(([role]) => tableOf(role) === kind);

// 기계 공통 구역. 접힘이 기본이고, 접힌 줄에 다섯 자리 값을 한 줄로 보인다(펼치면 그 값은 표에 있어 줄에서는 숨긴다 — style.css).
// settings는 화면이 쓰는 설정 한 벌(보고 있는 프리셋이 적힌 것)이다. forceOpen: 저장 전 변경이 있으면 접지 않는다.
// 설정에 machine 칸이 없으면(아직 나누지 않음) 값은 활성 프리셋의 것이고, 펼친 안에 그 안내가 나온다(2026-12-04 [kyle] 시안 1A).
export function MachineFold({ data, settings, forceOpen = false, children }: {
  data: RunnersData; settings: Settings; forceOpen?: boolean; children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const split = hasMachine(settings);
  const values = tableRoles(data, "machine")
    .map(([role, label]) => `${label} ${summaryCells(data, role, settings).value}`).join(" · ");
  return (
    <details className="machine-fold" open={open || forceOpen} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary onClick={(event) => { if (forceOpen) event.preventDefault(); }}>
        <strong className="fold-title">기계 공통</strong>
        {split ? <span className="slot-badge">이 맥 전체 한 벌</span> : (
          <>
            <span className="slot-badge">아직 나누지 않음</span>
            <span className="slot-badge">{`활성 프리셋 ${settings.activePreset} 값`}</span>
          </>
        )}
        <span className="fold-values">{values}</span>
      </summary>
      {split ? <p className="muted">프리셋을 바꿔도 그대로입니다. 슈퍼감독·감시 AI·시니어·설명 AI·비서.</p> : (
        <p className="fold-notice">
          <strong>기계 공통으로 아직 나누지 않았습니다.</strong>
          {` 슈퍼감독·감시 AI·시니어·설명 AI·비서는 활성 프리셋 ${settings.activePreset}의 값을 씁니다. 프리셋을 전환하면 이 다섯 자리도 함께 바뀝니다. 나누기는 `}
          <code>kadan runners migrate</code>로 합니다.
        </p>
      )}
      {children}
    </details>
  );
}

// 업무 프리셋 구역의 머리: 제목, 볼 프리셋 고르기(보기만 바꾼다 — 활성 전환은 children의 단추로 따로 한다), 설명.
// locked가 글이면 고르기를 잠그고 그 이유를 보인다(아래 표에 저장 전 변경이 있을 때).
export function PresetHead({ settings, view, onView, locked = null, children }: {
  settings: Settings; view: string; onView: (name: string) => void; locked?: string | null; children?: ReactNode;
}) {
  return (
    <div className="preset-head">
      <h3>업무 프리셋</h3>
      <div className="preset-pick">
        <select className="preset-view" aria-label="프리셋" value={view} disabled={locked !== null}
          onChange={(event) => onView(event.target.value)}>
          {Object.entries(settings.presets).map(([name, preset]) => {
            const label = preset.label && preset.label !== name ? ` — ${preset.label}` : "";
            return <option key={name} value={name}>{`${name}${label}${name === settings.activePreset ? " (활성)" : ""}`}</option>;
          })}
        </select>
        {children}
        <span className="muted">업무마다 고르는 값입니다. 감독·작업자·검수자.</span>
      </div>
      {locked && <p className="muted preset-view-lock">{locked}</p>}
    </div>
  );
}

// 고르는 칸의 값(이름)을 보기 상태로: 활성 프리셋을 고르면 "활성 프리셋을 따라간다"(null)로 돌아간다.
export const viewOf = (settings: Settings, name: string): View => (name === settings.activePreset ? null : { name });

// current: 이 표의 값이 지금 발령에 쓰이는 값인가. 아니면(활성이 아닌 프리셋 보기) 떠 있는 세션 줄과 발령 명령 단추를 두지 않는다.
function SummaryTable({ data, settings, kind, live, current = true }: {
  data: RunnersData; settings: Settings; kind: TableKind; live?: OriginSession[] | null; current?: boolean;
}) {
  return (
    <div className="table-scroll runners-summary">
      <table>
        <thead>
          <tr>
            <th>역할</th>
            <th>지금 값</th>
            <th>대체 후보 (순서대로)</th>
          </tr>
        </thead>
        <tbody>
          {tableRoles(data, kind).map(([role, label]) => {
            const cells = summaryCells(data, role, settings);
            return (
              <tr key={role}>
                <th>{label}</th>
                <td>
                  <ValueCell cells={cells} />
                  {current && <OriginLine live={live} role={role} />}
                  {current && <CommandButton data={data} role={role} label={label} cells={cells} />}
                </td>
                <td>
                  <NumberedList items={cells.fallbacks} empty={cells.note} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// 읽기 전용 화면(원격 보기·보관 값·준비 전): 편집 화면과 같은 배치(기계 공통 요약 줄 + 업무 프리셋 표)에 바꾸기·저장 줄·전환 단추가 없다.
// 볼 프리셋은 고를 수 있다. 떠 있는 세션 줄과 발령 명령 글은 활성 프리셋 기준이라, 활성이 아닌 프리셋을 볼 때는 아래 표에 두지 않는다.
export function RunnerSummary({ data, live, view = null, onView }: {
  data: RunnersData; live?: OriginSession[] | null; view?: View; onView?: (view: View) => void;
}) {
  const settings = data.settings!;
  const name = resolveView(settings, view).name;
  const screen = useMemo(() => screenSettings(settings, name, NO_EDIT), [settings, name]);
  return (
    <>
      <MachineFold data={data} settings={screen}>
        <SummaryTable data={data} settings={screen} kind="machine" live={live} />
      </MachineFold>
      <section className="preset-section">
        <PresetHead settings={settings} view={name} onView={(next) => onView?.(viewOf(settings, next))} />
        <SummaryTable data={data} settings={screen} kind="preset" live={live}
          current={name === settings.activePreset} />
      </section>
    </>
  );
}
