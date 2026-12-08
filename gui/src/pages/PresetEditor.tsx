import {Fragment, useContext, useEffect, useId, useMemo, useState} from 'react';
import {invalidateResources, save} from '../resource';
import {AppContext, ErrorMessage} from '../ui';
import {HARD_ROLE, SECRETARY_ROLE, clearPreset, reasonFor, stagePreset} from '../preset-draft';
import {changedRoles, effortProblems, emptyModelRoles} from '../runner-draft';
import {
  NO_EDIT, compareLocksTable, dropDraft, flatView, followView, hasMachine, raiseFloor, renameLockName, savedEdit,
  screenSettings, seeUpTo, slotHome, slotValue, tableOf, tableSave, tableStatus, takeScreen,
  type Edit, type TableKind, type View,
} from '../machine-draft';
import {EMPTY_EFFORT_NOTE} from '../effort-keep';
import {RunnerForm} from './RunnerForm';
import {
  CommandButton, MachineFold, NumberedList as List, OriginLine, PresetHead, ValueCell, summaryCells, tableRoles, viewOf,
} from './RunnerSummary';
import {RecentChanges} from './RecentChanges';
import {COMPARE_LOCK_NOTE, revertReason, revertSaveBlock, type SettingsEvent} from '../revert';
import type {OriginSession} from '../launch-origin';
import type {Choice, RunnersData, Settings} from './Runners';

// 어려운 일 작업자 자리의 값이 정해져 있는가(모델까지 골랐는가). 대체 후보 칸은 이때만 연다.
// 자리의 집은 보고 있는 프리셋이다(slotHome — 따로 고르지 않았으면 활성 프리셋).
export const hardReady = (draft: Settings) =>
  Boolean((slotHome(draft, HARD_ROLE)?.roles[HARD_ROLE] as Choice | undefined)?.model);

// 어려운 일 작업자 자리: 비우면 작업자와 같은 값으로 띄운다. 값이 있어야 대체 후보를 둘 수 있고, 비우면 대체 후보도 함께 지운다.
// 비우기도 저장 전까지는 변경안이다.
export function HardSlot({draft, clear}: {draft: Settings; clear: () => void}) {
  const value = slotValue(draft, HARD_ROLE) as Choice | undefined;
  const count = slotHome(draft, HARD_ROLE)?.fallback?.[HARD_ROLE]?.length ?? 0;
  return <div className="action-form">
    <p>{value ? `지금 값: ${[value.runner, value.model, value.effort].filter(Boolean).join(' / ')}`
      : '비어 있음 — 작업자와 같은 값으로 띄웁니다'}</p>
    <p className="muted">어려움 카드를 맡길 작업자를 <code>kadan start 역할 --profile worker --difficulty hard</code>로 띄울 때 쓰는 값입니다.
      {hardReady(draft)
        ? ' 대체 후보는 아래에서 고르고, 번호로 띄웁니다: --difficulty hard --fallback 번호. 비우면 대체 후보도 함께 지워집니다.'
        : ' 값을 정하면 대체 후보 칸이 열립니다. 값이 비어 있으면 작업자와 같아 따로 후보를 둘 수 없습니다.'}</p>
    <button type="button" disabled={!value} onClick={clear}>비우기{count ? ` (대체 후보 ${count}개도 지움)` : ''}</button>
  </div>;
}

// 비서 자리: 비워 두면 비서는 저장된 명령 그대로 다시 열린다. 값이 있으면 다시 열 때 모델·강도만 그 값으로 바뀐다.
// 자리의 실행기가 비서의 실행기와 같을 때만 쓰인다(다르면 저장된 명령 그대로 열고 안내만 한다).
// 대체 후보는 없다. 비우기도 저장 전까지는 변경안이다.
export function SecretarySlot({draft, clear}: {draft: Settings; clear: () => void}) {
  const value = slotValue(draft, SECRETARY_ROLE) as Choice | undefined;
  return <div className="action-form">
    <p>{value ? `지금 값: ${[value.runner, value.model, value.effort].filter(Boolean).join(' / ')}`
      : '비어 있음 — 비서는 저장된 명령 그대로 다시 열립니다'}</p>
    <p className="muted">비서를 새로 띄울 때가 아니라 같은 대화로 다시 열 때(<code>kadan restart 비서</code>, <code>kadan up</code> 복원)
      쓰는 값입니다. 저장된 명령에서 모델과 추론 강도만 이 값으로 바꾸고 다른 옵션은 그대로 둡니다.
      지금 켜져 있는 비서에는 다음에 다시 열 때 반영됩니다. 대체 후보는 두지 않습니다.</p>
    <p className="muted">실행기는 같은 대화로 다시 열 수 있는 것만 고를 수 있고, 이 자리의 실행기가 지금 비서의 실행기와 같을 때만 쓰입니다.
      다르면 비서는 저장된 명령 그대로 열리고 안내 한 줄만 나옵니다(실행기를 바꾸면 같은 대화를 이어 열 수 없기 때문입니다).</p>
    <button type="button" disabled={!value} onClick={clear}>비우기</button>
  </div>;
}

const sameList = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);
const KINDS: TableKind[] = ['machine', 'preset'];
const VIEW_LOCK_NOTE = '저장 전 변경이 있어 다른 프리셋을 볼 수 없습니다 — 먼저 저장하거나 되돌리세요';
// 대시보드 단계가 2 미만으로 확인된 경우와 단계를 못 읽은 경우에 같이 쓰는 글(2026-12-08 [kyle] 문구).
const OLD_SERVER_NOTE = '떠 있는 대시보드에서 기계 공통 저장을 확인하지 못했습니다 — 대시보드를 다시 띄운 뒤 저장하세요';

// 표 하나의 화면 상태(저장 이유·저장 중·거절·오류·경고·열린 줄). 변경안 자체는 편집기가 표 둘을 한 벌(Edit)로 든다.
function useTableUi(initialOpen: string[]) {
  // 바꾸는 이유: 손대기 전(null)에는 기본 문구(바꾼 역할 이름)를 칸에 미리 채워 보인다. 칸은 늘 보이고 고쳐 쓸 수 있다.
  const [reason, setReason] = useState<string | null>(null), [busy, setBusy] = useState(false);
  // 저장이 서버에서 '설정이 바뀌었다'로 거절됐을 때의 설정 버전(화면이 아직 새 값을 못 읽은 사이의 리비전 충돌). 최신 설정을 읽으면 푼다.
  const [refused, setRefused] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]), [reset, setReset] = useState(0);
  // 편집 칸을 여는 것만으로는 변경안이 바뀌지 않는다(열린 줄 이름만 따로 든다).
  const [open, setOpen] = useState<string[]>(initialOpen);
  const clear = () => { setReason(null); setError(null); setOpen([]); setReset(n => n + 1); };
  return {
    reason, setReason, busy, setBusy, refused, setRefused, error, setError, warnings, setWarnings, reset, open, setOpen, clear,
  };
}

// 보고 있는 프리셋을 활성으로 전환한다(지금의 /runners/preset과 이유 칸). 보기만 바꾸는 고르기와 따로 둔 단추다.
function ActivateForm({name, revision}: {name: string; revision: number}) {
  const context = useContext(AppContext);
  const [reason, setReason] = useState(''), [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return <form className="preset-activate" onSubmit={async event => {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError(null);
    try {
      await save('/runners/preset', {preset: name, reason, revision: String(revision)}, context.token);
      setReason('');
    } catch (e) { setError(e instanceof Error ? e.message : '저장 실패'); }
    finally { setBusy(false); }
  }}>
    <label>바꾸는 이유<input required maxLength={500} value={reason} disabled={busy}
      onChange={event => setReason(event.target.value)} /></label>
    <button disabled={busy}>활성으로 전환</button>
    <ErrorMessage error={error} />
  </form>;
}

// '다음 발령의 실행 모델' 편집기 = 표 둘(2026-12-04 [kyle] 시안): 위는 기계 공통 다섯 자리(접힌 요약 줄), 아래는 보고 있는 업무 프리셋의
// 네 자리. 표마다 변경안·충돌 판정·저장 줄이 따로이고, 저장 줄은 자기 표의 변경만 보낸다(판정은 machine-draft.ts의 "표 단위").
// 설정에 machine 칸이 없으면(아직 나누지 않음) 위 표가 사는 곳은 활성 프리셋의 다섯 자리다. 새 서버 경로는 없다.
// view: 아래 표가 보려는 프리셋(null이면 활성 프리셋). 화면(Runners)이 들고 있어 주기 새로고침·저장 뒤에도 유지된다.
export function PresetEditor({
  data, settings, initialOpen = [], initialEdit = NO_EDIT, live, view = null, onView, runnerSlots, paused = false,
  onRenameLock,
}: {
  data: RunnersData; settings: Settings; initialOpen?: string[]; initialEdit?: Edit; live?: OriginSession[] | null;
  view?: View; onView?: (view: View) => void;
  // 같은 화면의 프리셋 관리가 쓰기(이름 바꾸기·만들기·삭제·가져오기)를 보내고 응답을 기다리는 중이다: 그동안 두 표의 바꾸기와
  // 저장을 잠근다(표 자기 저장 중과 같은 길). 참/거짓 하나뿐이고 무엇을 보냈는지는 받지 않는다.
  paused?: boolean;
  // 프리셋 관리가 이름 바꾸기를 막을 프리셋을 알린다(아래 표에 저장 전 변경이 있으면 보고 있는 프리셋, 없으면 null).
  onRenameLock?: (name: string | null) => void;
  // 대시보드 요약 응답의 runtime.runnerSlots(서버 단계). 옛 코드로 떠 있는 대시보드에는 기계 공통 저장을 보내지 않는다.
  runnerSlots?: unknown;
}) {
  const context = useContext(AppContext), id = useId();
  const [held, setEdit] = useState<Edit>(initialEdit);
  const ui = {machine: useTableUi(initialOpen), preset: useTableUi(initialOpen)};
  // 볼 프리셋의 판정(이름·사라짐·모름). 설정과 함께 받은 최근 변경으로, 조회 사이에 지워졌다 같은 이름으로 다시 생긴 것도 가려낸다.
  const seen = useMemo(
    () => followView(settings, view, held, (data.history ?? []) as SettingsEvent[]),
    [settings, view, held, data.history],
  );
  const name = seen.name;
  // 보던 프리셋이 사라졌다: 이 그리기부터 활성 프리셋을 보고, 사라진 프리셋의 변경안(되돌리기 이력 포함)은 쓰지 않는다.
  // 들고 있던 상태는 아래 effect가 정리한다 — 그 전의 한 번의 그리기에서도 그 변경안이 활성 프리셋 위에 얹히지 않는다.
  const edit = useMemo(() => (seen.lost ? dropDraft(held, 'preset') : held), [seen.lost, held]);
  const split = hasMachine(settings), compareOn = Boolean(settings.compare?.enabled);
  // 저장된 값(변경안 없는 한 벌)과 화면이 쓰는 한 벌(변경안을 얹은 것). 값이 바뀔 때만 새로 만든다: 편집 칸은 받은 설정 객체가
  // 바뀌면 고르던 값을 다시 맞추므로, 그릴 때마다 새 객체를 주면 안 된다.
  const saved = useMemo(() => screenSettings(settings, name, NO_EDIT), [settings, name]);
  const screen = useMemo(() => screenSettings(settings, name, edit), [settings, name, edit]);
  // 편집 칸에 넘기는 한 벌(아홉 자리가 활성 프리셋 하나에 풀린 모양).
  const formView = useMemo(() => flatView(screen), [screen]);
  const status = {
    machine: tableStatus(settings, name, edit, 'machine', seen.unsure),
    preset: tableStatus(settings, name, edit, 'preset', seen.unsure),
  };
  const anyBusy = ui.machine.busy || ui.preset.busy, anyDirty = status.machine.dirty || status.preset.dirty;
  useEffect(() => {
    context.draft(id, anyDirty || anyBusy);
    return () => context.draft(id, false);
  }, [context.draft, id, anyDirty, anyBusy]);
  // 보던 프리셋이 사라졌다: 활성 프리셋 보기로 돌아가고 그 프리셋의 변경안·되돌리기 이력·저장 줄 상태를 버린다.
  // (보기는 화면(Runners)도 같은 판정으로 되돌린다 — 읽기 전용 화면과 같은 길이다.)
  useEffect(() => {
    if (!seen.lost) return;
    setEdit(old => dropDraft(old, 'preset'));
    ui.preset.clear(); ui.preset.setRefused(null);
    onView?.(null);
  }, [seen.lost, onView]);
  // 그대로라고 판정한 조회마다 아래 표 변경안의 확인한 버전과 그때 본 이름을 올린다(모르면 올리지 않는다).
  useEffect(() => {
    if (!seen.lost && !seen.unsure) setEdit(old => seeUpTo(old, settings.revision, seen.name));
  }, [seen.lost, seen.unsure, seen.name, settings.revision]);
  // 아래 표에 저장 전 변경이 있는 동안 프리셋 관리가 보는 프리셋의 이름 바꾸기를 막게 알린다. 편집기가 내려가면 푼다.
  const renameLock = renameLockName(settings, name, edit, seen.unsure);
  useEffect(() => {
    onRenameLock?.(renameLock);
    return () => onRenameLock?.(null);
  }, [renameLock, onRenameLock]);
  // 거절 뒤 최신 설정을 읽었다. 그 표의 자리가 그대로면 변경안은 새 버전으로 이어 쓰므로 저장을 다시 누르면 된다.
  // 자리가 바뀌었으면 그 표의 저장 줄이 충돌 안내와 '다시 읽기'를 보인다.
  useEffect(() => {
    for (const kind of KINDS) {
      const refused = ui[kind].refused;
      if (refused === null || settings.revision <= refused) continue;
      ui[kind].setRefused(null);
      const settled = !tableStatus(settings, name, edit, kind, seen.unsure).conflict;
      if (settled) context.notice('최신 값을 읽었습니다. 바꾼 것은 그대로입니다 — 저장을 다시 누르세요.');
    }
  }, [settings, name, edit, seen.unsure, ui.machine.refused, ui.preset.refused, context.notice]);
  // 화면 한 벌에 조작을 건 결과에서 표별 변경안을 받는다. 아래 표를 처음 고치면 보던 프리셋을 고정한다(활성 프리셋이 다른 곳에서
  // 바뀌어도 고치던 프리셋을 계속 보고 그 프리셋에 저장한다).
  const take = (after: Settings, event?: SettingsEvent) => {
    const taken = takeScreen(settings, name, edit, after, event);
    setEdit(taken.edit);
    if (taken.touched.includes('preset') && view === null) onView?.({name});
  };
  const stage = (r: string, f: boolean, c: Choice, op: string) => take(stagePreset(screen, r, f, c, op));
  // 바꾸기 창에서 새 모델을 등록했다: 설정 버전만 올라간 것이라 고친 줄은 그대로 둔다. 이 줄은 등록한 모델을 고른 변경안으로 만든다
  // (대체 후보 칸은 '추가'를 눌러야 반영). 등록을 기다리는 동안 고친 줄을 잃지 않게 함수형 갱신이다.
  const registered = (role: string, fallback: boolean, choice: Choice, revision: number) => {
    setEdit(old => {
      const raised = raiseFloor(old, revision);
      if (fallback) return raised;
      const after = stagePreset(screenSettings(settings, name, raised), role, false, choice, 'add');
      return takeScreen(settings, name, raised, after).edit;
    });
    if (!fallback && tableOf(role) === 'preset' && view === null) onView?.({name});
  };
  const discard = (kind: TableKind) => {
    setEdit(old => dropDraft(old, kind)); ui[kind].clear(); ui[kind].setRefused(null);
  };
  // 다시 읽기: 최신 설정을 새로 받아 오고 그 표에서 고치던 변경안은 버린다. 설정 파일은 건드리지 않는다.
  const reload = (kind: TableKind) => { invalidateResources(); discard(kind); };
  // 되돌리기: 그 변경이 바꾼 칸만 이전 값으로 변경안에 채운다(저장은 그 표의 '저장'을 눌러야 한다). 채워진 표의 이력에만 적힌다.
  const fillRevert = (event: SettingsEvent, apply: (draft: Settings) => Settings) => take(apply(screen), event);
  const pick = (next: string) => {
    setEdit(old => dropDraft(old, 'preset')); ui.preset.clear(); onView?.(viewOf(settings, next));
  };
  const anyStuck = KINDS.some(kind => status[kind].conflict || ui[kind].refused !== null);
  // 최근 변경의 되돌리기 잠금. machine 칸이 없으면 비교 모드가 켜져 있는 동안 모두 끈다(보고 있는 프리셋이 비교 목록 안이든 밖이든).
  // machine 칸이 있으면 비교 잠금은 사건마다 갈린다(기계 공통 사건은 끄지 않는다): 되돌리기 판단(planRevert)이 프리셋 쪽 사건만 끈다.
  const lockReason = anyBusy || paused ? '저장 중입니다' : !split && compareOn ? COMPARE_LOCK_NOTE
    : anyStuck ? '다른 곳에서 설정이 바뀌었습니다 — 최신 값을 읽은 뒤 되돌릴 수 있습니다' : null;

  const table = (kind: TableKind) => {
    const t = ui[kind], {dirty, conflict, catching} = status[kind];
    const rows = tableRoles(data, kind), roleNames = rows.map(([role]) => role);
    const label = (role: string) => data.roles[role] ?? role;
    const locked = compareLocksTable(settings, kind, name), waiting = t.refused !== null;
    const frozen = t.busy || paused || conflict || waiting || locked;
    const changed = dirty ? changedRoles(saved, screen, roleNames) : [];
    // 모델을 안 고른 변경안은 서버까지 보내지 않고 저장 줄에서 알린다.
    const unpicked = emptyModelRoles(screen, roleNames).map(label);
    // 강도를 고르지 않았거나(조용히 낮은 강도로 저장되지 않게) 강도 목록이 빈 모델이면 서버가 거절하므로 저장하지 않는다.
    const problems = effortProblems(screen, changed, data.catalog);
    const noEffort = problems.filter(p => p.kind === 'pick').map(p => label(p.role));
    const emptyList = problems.filter(p => p.kind === 'empty').map(p => label(p.role));
    const reverts = dirty ? (edit[kind]?.reverts ?? []) : [];
    // 비교 모드가 켜진 동안 되돌리기로 채운 값이 든 변경안은 저장하지 않는다(프리셋에 사는 칸만 — 기계 공통 칸은 막지 않는다).
    const revertBlock = revertSaveBlock(reverts, saved, screen, compareOn);
    const autoReason = reverts.length ? revertReason(reverts) : reasonFor('', changed.map(label));
    const reasonText = t.reason?.trim() ? t.reason : autoReason;
    // 저장 요청을 만들 수 없는 이유(요청을 보내지 않는다): 대시보드 단계가 낮거나 모름, 비울 수 없는 자리.
    const made = dirty ? tableSave(settings, name, edit, kind, reasonText, runnerSlots, seen.unsure) : null;
    const refusal = !made || made.ok ? null : made.code === 'server-too-old' ? OLD_SERVER_NOTE
      : made.code === 'cannot-clear' ? `${made.roles.map(label).join('·')} 자리는 비울 수 없습니다` : null;
    const blocked = frozen || catching || unpicked.length > 0 || problems.length > 0 || revertBlock !== null
      || !made?.ok;
    const toMachine = kind === 'machine' && split;
    // 이 표의 값이 지금 발령에 쓰이는 값인가(위 표는 늘, 아래 표는 활성 프리셋을 볼 때).
    const current = kind === 'machine' || name === settings.activePreset;
    const target = kind === 'machine' ? settings.activePreset : name;
    const toggle = (role: string) =>
      t.setOpen(old => old.includes(role) ? old.filter(r => r !== role) : [...old, role]);
    const submit = async () => {
      if (blocked || !made?.ok) return;
      t.setBusy(true); t.setError(null);
      try {
        const result = await save(made.path, made.fields, context.token);
        t.setWarnings(result.result.warnings ?? []);
        setEdit(old => savedEdit(old, kind, result.result.revision ?? settings.revision + 1));
        t.clear();
        context.notice('저장했습니다. 다음 발령부터 적용됩니다.');
      } catch (e) {
        const message = e instanceof Error ? e.message : '저장 실패';
        // 서버의 리비전 거절(runner-settings change): 저장되지 않았다. 최신 값을 바로 다시 읽는다.
        if (message.startsWith('설정이 바뀌었다')) { t.setRefused(settings.revision); invalidateResources(); }
        else t.setError(message);
      }
      finally { t.setBusy(false); }
    };
    return <>
      {locked && <p className="warning">{COMPARE_LOCK_NOTE}</p>}
      <div className="table-scroll runners-summary">
        <table>
          <thead>
            <tr>
              <th>역할</th>
              <th>지금 값</th>
              <th>대체 후보 (순서대로)</th>
              <th>편집</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([role, roleLabel]) => {
              const cells = summaryCells(data, role, saved), next = summaryCells(data, role, screen);
              const edited = changed.includes(role), isOpen = t.open.includes(role);
              const listChanged = edited && !sameList(cells.fallbacks, next.fallbacks);
              return <Fragment key={role}>
                <tr className={edited ? 'is-changed' : undefined}>
                  <th>{roleLabel}</th>
                  <td>{edited && cells.value !== next.value
                    ? (cells.seniors
                      ? <>
                        <div>지금: <List items={cells.seniors} empty="미설정" /></div>
                        <div><strong>바꿀 값</strong> <span className="pending-mark">(저장 전)</span>: <List
                          items={next.seniors ?? []} empty="미설정" /></div>
                      </>
                      : <>{cells.value} → <strong>{next.value}</strong> <span className="pending-mark">(저장 전)</span></>)
                    : <ValueCell cells={cells} />}
                    {/* 떠 있는 세션 줄과 발령 명령 글은 지금 쓰는 설정(활성 프리셋) 기준이다. 활성이 아닌 프리셋을 볼 때 아래 표에는 두지 않는다. */}
                    {current && <OriginLine live={live} role={role} />}
                    {current && <CommandButton data={data} role={role} label={roleLabel} cells={cells} />}</td>
                  <td>{listChanged
                    ? <>
                      <div>지금: <List items={cells.fallbacks} empty="없음" /></div>
                      <div><strong>바꿀 값</strong> <span className="pending-mark">(저장 전)</span>: <List
                        items={next.fallbacks} empty="없음" /></div>
                    </>
                    : <List items={cells.fallbacks} empty={cells.note} />}</td>
                  {/* '바꾸기'는 역할 칸이 아니라 오른쪽 끝 '편집' 칸에 둔다(2026-11-20 [kyle]). 펼침 편집·저장 흐름은 그대로다. */}
                  <td className="edit-cell">
                    <button type="button" className="row-edit" aria-expanded={isOpen}
                      disabled={!isOpen && frozen} onClick={() => toggle(role)}>
                      {isOpen ? '닫기' : '바꾸기'}
                    </button>
                  </td>
                </tr>
                {isOpen && <tr className="runner-edit-row">
                  <td colSpan={4}>
                    <div className="runner-edit">
                      <fieldset disabled={frozen}>
                        <legend>{roleLabel} 바꾸기</legend>
                        {/* 편집 칸에는 아홉 자리가 풀린 한 벌(flatView)을 넘긴다: 편집 칸은 활성 프리셋만 읽으면 된다. */}
                        {role !== 'senior' && <RunnerForm key={`${t.reset}:${role}:base`} data={data}
                          settings={formView} role={role} stage={stage} registered={registered} />}
                        {role === HARD_ROLE && <HardSlot draft={screen}
                          clear={() => take(clearPreset(screen, HARD_ROLE))} />}
                        {role === SECRETARY_ROLE && <SecretarySlot draft={screen}
                          clear={() => take(clearPreset(screen, SECRETARY_ROLE))} />}
                        {role !== SECRETARY_ROLE && (role !== HARD_ROLE || hardReady(screen)) && <RunnerForm
                          key={`${t.reset}:${role}:fallback`} data={data}
                          settings={formView} role={role} fallback stage={stage} registered={registered} />}
                      </fieldset>
                    </div>
                  </td>
                </tr>}
              </Fragment>;
            })}
          </tbody>
        </table>
      </div>
      {dirty && <div className="runner-save-bar"><form className="runner-save-row"
        onSubmit={event => { event.preventDefault(); void submit(); }}>
        <p className="save-title"><strong>{changed.length
          ? `바꾼 것 ${changed.length}줄` : '바꾼 것 있음'} — 아직 저장 전</strong></p>
        <button className="primary" disabled={blocked}>{t.busy ? '저장 중…' : '저장'}</button>
        <button type="button" disabled={t.busy} onClick={() => discard(kind)}>되돌리기</button>
        {toMachine
          ? <p className="muted save-note">기계 공통에 저장됩니다. 다음 발령부터 적용되고 열린 창은 그대로입니다.</p>
          : <p className="muted save-note">프리셋 <strong>{target}</strong>에 저장됩니다. 다음 발령부터 적용되고 열린 창은 그대로입니다.</p>}
        {waiting && <p className="save-warn">다른 곳에서 설정이 바뀌어 저장되지 않았습니다. 최신 값을 읽는 중입니다.</p>}
        {conflict && <p className="save-warn">
          {toMachine ? '다른 곳에서 기계 공통이 바뀌어 저장되지 않습니다. 최신 값을 불러온 뒤 다시 고르세요.'
            : '다른 곳에서 이 프리셋이 바뀌어 저장되지 않습니다. 최신 값을 불러온 뒤 다시 고르세요.'}{' '}
          <button type="button" disabled={t.busy} onClick={() => reload(kind)}>다시 읽기</button></p>}
        {refusal && <p className="save-warn">{refusal}</p>}
        {revertBlock && <p className="save-warn">{revertBlock}</p>}
        {unpicked.length > 0 && <p className="save-warn">{unpicked.map(text => `${text}: 모델을 고르세요`).join(' · ')}</p>}
        {noEffort.length > 0 && <p className="save-warn">{noEffort.map(text => `${text}: 강도를 고르세요`).join(' · ')}</p>}
        {emptyList.length > 0
          && <p className="save-warn">{emptyList.map(text => `${text}: ${EMPTY_EFFORT_NOTE}`).join(' · ')}</p>}
        <label className="save-reason">바꾸는 이유
          <input maxLength={500} value={t.reason ?? autoReason} disabled={t.busy}
            placeholder="비우면 바꾼 역할 이름으로 채웁니다" onChange={event => t.setReason(event.target.value)} />
        </label>
      </form>
      <ErrorMessage error={t.error} /></div>}
      {!dirty && <ErrorMessage error={t.error} />}
      {t.warnings.map(message => <p className="warning" key={message}>{message}</p>)}
    </>;
  };

  return <div style={{wordBreak: 'keep-all', overflowWrap: 'break-word', textWrap: 'pretty'}}>
    <p className="muted">역할 줄의 <strong>바꾸기</strong>로 값을 고른 뒤 고친 표 아래 <strong>저장</strong>을 누르세요. 저장 전에는 실행 모델 설정이
      바뀌지 않습니다. 설정을 바꾸지 않고 한 번만 다른 모델로 띄우려면 띄울 때 <code>--as 실행기:모델[:강도]</code>를
      붙입니다(슈퍼감독은 <code>kadan super --as …</code>).</p>
    <MachineFold data={data} settings={saved} forceOpen={status.machine.dirty}>
      {table('machine')}
    </MachineFold>
    <section className="preset-section">
      <PresetHead settings={settings} view={name} onView={pick} locked={status.preset.dirty ? VIEW_LOCK_NOTE : null}>
        {name !== settings.activePreset && <ActivateForm name={name} revision={screen.revision} />}
      </PresetHead>
      {table('preset')}
    </section>
    <RecentChanges data={data} saved={saved} draft={screen} locked={lockReason} fill={fillRevert} />
  </div>;
}
