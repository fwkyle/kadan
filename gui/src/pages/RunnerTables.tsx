import { useContext, useState } from "react";
import { save } from "../resource";
import { AppContext, ErrorMessage } from "../ui";

export type RunnerCatalog = Record<
  string,
  {
    spawn: string;
    catalog?: boolean;
    canListModels?: boolean;
    table?: Record<string, string>;
    conversation?: string;
    models: { model: string; efforts: string[] }[];
  }
>;
type Listed = { model: string; name: string; registered: boolean };
const TABLE_LABELS: [string, string][] = [
  ["resume", "다시 열기(resume)"],
  ["fork", "갈라 열기(fork)"],
  ["exec", "한 번 호출(exec)"],
  ["execField", "답 필드(execField)"],
  ["version", "버전 확인(version)"],
  ["update", "업데이트(update)"],
  ["listModels", "모델 목록 명령(listModels)"],
];

// 실행기마다 모델 등록·삭제와 명령 표 편집. 저장 검사는 서버의 공통 함수가 한다.
export function RunnerTables({ catalog, revision }: { catalog: RunnerCatalog; revision: number }) {
  return (
    <>
      <h3>실행기 모델·명령 표</h3>
      <p className="muted">
        실행기마다 고를 수 있는 모델을 등록·삭제하고, 다시 열기·한 번 호출 같은 명령 표를 고칩니다. 쓰고 있는 모델은 지울 수 없습니다.
      </p>
      {Object.entries(catalog).map(([name, spec]) => (
        <details key={name} className="runner-table">
          <summary>
            {name} · 모델 {spec.catalog ? "codex 목록 파일을 따름" : `${spec.models.length}개`}
          </summary>
          {spec.catalog ? (
            <p className="muted">codex 목록 파일을 따릅니다. 모델은 직접 등록·삭제하지 않습니다.</p>
          ) : (
            <Models name={name} spec={spec} revision={revision} />
          )}
          <TableForm name={name} spec={spec} revision={revision} />
        </details>
      ))}
      <NewRunner revision={revision} />
    </>
  );
}

function useSaver() {
  const context = useContext(AppContext);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null),
    [warnings, setWarnings] = useState<string[]>([]);
  const run = async (action: string, fields: Record<string, string>, done: string) => {
    setBusy(true);
    setError(null);
    try {
      const saved = await save(action, fields, context.token);
      setWarnings(saved.result.warnings ?? []);
      context.notice(done);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "저장 실패");
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, warnings, setError, setBusy, run, context };
}

function Models({ name, spec, revision }: { name: string; spec: RunnerCatalog[string]; revision: number }) {
  const { busy, error, setError, setBusy, run, context } = useSaver();
  const [model, setModel] = useState(""),
    [efforts, setEfforts] = useState(""),
    [reason, setReason] = useState(""),
    [listed, setListed] = useState<Listed[] | null>(null);
  const noReason = !reason.trim();
  const load = async () => {
    setBusy(true);
    setError(null);
    try {
      const saved = await save("/runners/models-list", { runner: name }, context.token);
      setListed((saved.result as unknown as { models: Listed[] }).models);
    } catch (e) {
      setError(e instanceof Error ? e.message : "불러오기 실패");
    } finally {
      setBusy(false);
    }
  };
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (noReason) return setError("바꾸는 이유를 적어 주세요.");
    if (await run("/runners/model-add", { runner: name, model, efforts, reason, revision: String(revision) }, `${name} 모델을 등록했습니다: ${model}`)) {
      // 불러온 목록은 지우지 않는다: 방금 등록한 줄만 '이미 등록됨'으로 바꿔, 강도별 모델 여러 개를 이어서 등록할 때
      // 목록을 매번 다시 불러오지 않게 한다(2026-11-20: 등록할 때마다 목록이 사라졌다).
      const added = model;
      setListed((old) => old?.map((m) => (m.model === added ? { ...m, registered: true } : m)) ?? null);
      setModel("");
      setEfforts("");
      setReason("");
    }
  };
  // 삭제도 등록처럼 사람이 이유를 적어야 한다. 이유 칸이 비어 있으면 삭제 버튼을 막고 안내한다.
  const remove = (m: string) =>
    run("/runners/model-remove", { runner: name, model: m, reason, revision: String(revision) }, `${name} 모델을 뺐습니다: ${m}`);
  return (
    <div>
      <label>
        바꾸는 이유 (필수 — 등록·삭제가 함께 씁니다)
        <input required maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      {noReason && <p className="muted">이유를 적으면 삭제·등록할 수 있습니다.</p>}
      <h4>등록된 모델</h4>
      <ul>
        {spec.models.map((m) => (
          <li key={m.model}>
            {m.model} <small className="muted">({m.efforts.join(", ") || "강도 없음"})</small>{" "}
            <button type="button" disabled={busy || noReason} onClick={() => remove(m.model)}>
              삭제
            </button>
          </li>
        ))}
        {!spec.models.length && <li className="muted">없음</li>}
      </ul>
      <form className="action-form" onSubmit={add}>
        <fieldset disabled={busy}>
          {spec.canListModels && (
            <p>
              <button type="button" onClick={load}>
                목록 불러오기
              </button>{" "}
              <small className="muted">실행기의 목록 명령을 20초 안에서 한 번 돌립니다. 저장하지 않습니다.</small>
            </p>
          )}
          {listed && (
            <label>
              아직 등록 안 된 모델
              <select value={model} onChange={(e) => setModel(e.target.value)}>
                <option value="">고르기</option>
                {listed.map((m) => (
                  <option key={m.model} value={m.model} disabled={m.registered}>
                    {m.model}
                    {m.name ? ` — ${m.name}` : ""}
                    {m.registered ? " · 이미 등록됨" : ""}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            모델 이름{!spec.canListModels && " (직접 적기)"}
            <input required value={model} onChange={(e) => setModel(e.target.value)} />
          </label>
          <label>
            강도 목록 (쉼표, 비워도 됨)
            <input value={efforts} onChange={(e) => setEfforts(e.target.value)} placeholder="low,medium,high" />
          </label>
          <button className="primary">모델 등록</button>
        </fieldset>
      </form>
      <ErrorMessage error={error} />
    </div>
  );
}

function TableForm({ name, spec, revision }: { name: string; spec: RunnerCatalog[string]; revision: number }) {
  const { busy, error, warnings, run } = useSaver();
  // 건드린 칸만 따로 들고 나머지는 늘 지금 설정을 보인다. 화면을 열어 둔 사이 밖에서 바뀐 칸을 옛 값으로 되돌려 저장하지 않는다.
  // saved는 방금 저장한 값이다. 새 설정(다음 revision)을 받을 때까지만 보여, 저장 직후 옛 값이 잠깐 비치지 않게 한다.
  const [touched, setTouched] = useState<Record<string, string>>({}),
    [saved, setSaved] = useState<{ revision: number; values: Record<string, string> } | null>(null),
    [reason, setReason] = useState("");
  const current: Record<string, string> = {
    spawn: spec.spawn,
    conversation: spec.conversation ?? "",
    ...Object.fromEntries(TABLE_LABELS.map(([k]) => [k, spec.table?.[k] ?? ""])),
    ...(saved?.revision === revision ? saved.values : {}),
  };
  const draft = { ...current, ...touched };
  // 지금 값으로 되돌린 칸은 안 건드린 칸으로 본다.
  const edit = (key: string, value: string) => {
    const { [key]: _, ...rest } = touched;
    setTouched(value === current[key] ? rest : { ...rest, [key]: value });
  };
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocal(null);
    const table: Record<string, unknown> = {};
    let parseError: string | null = null;
    for (const key of [...TABLE_LABELS.map(([k]) => k), "conversation"]) {
      if (!(key in touched)) continue;
      if (draft[key].trim() === "") table[key] = null;
      else if (key === "conversation") {
        try { table[key] = JSON.parse(draft[key]); } catch { parseError = "conversation은 JSON이어야 합니다"; }
      } else table[key] = draft[key];
    }
    if (parseError) return alertError(parseError);
    const fields: Record<string, string> = { runner: name, reason, revision: String(revision), table: JSON.stringify(table) };
    if ("spawn" in touched) fields.spawn = draft.spawn;
    if (await run("/runners/runner", fields, `${name} 명령 표를 저장했습니다. 다음 발령부터 적용됩니다.`)) {
      setSaved({ revision, values: touched });
      setTouched({});
      setReason("");
    }
  };
  const [local, setLocal] = useState<string | null>(null);
  const alertError = (m: string) => setLocal(m);
  return (
    <form className="action-form" onSubmit={submit}>
      <h4>명령 표 (빈 칸으로 저장하면 그 칸을 지웁니다)</h4>
      <fieldset disabled={busy}>
        <label>
          대화형 실행(spawn) — {"{model}"} 필수
          <input value={draft.spawn} onChange={(e) => edit("spawn", e.target.value)} />
        </label>
        {TABLE_LABELS.map(([key, text]) => (
          <label key={key}>
            {text}
            <input value={draft[key]} onChange={(e) => edit(key, e.target.value)} />
          </label>
        ))}
        <label>
          대화 찾는 법(conversation, JSON)
          <textarea rows={4} value={draft.conversation} onChange={(e) => edit("conversation", e.target.value)} />
        </label>
        <label>
          바꾸는 이유 (필수)
          <input required maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
        </label>
        <button className="primary">{busy ? "저장 중…" : "명령 표 저장"}</button>
      </fieldset>
      <ErrorMessage error={local || error} />
      {warnings.map((message) => <p className="warning" key={message}>{message}</p>)}
    </form>
  );
}

function NewRunner({ revision }: { revision: number }) {
  const { busy, error, run } = useSaver();
  const [name, setName] = useState(""),
    [spawn, setSpawn] = useState(""),
    [reason, setReason] = useState("");
  return (
    <details>
      <summary>새 실행기 추가</summary>
      <form
        className="action-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await run("/runners/runner", { runner: name, spawn, reason, revision: String(revision), table: "{}", newOnly: "1" }, `실행기를 추가했습니다: ${name}`)) {
            setName(""); setSpawn(""); setReason("");
          }
        }}
      >
        <fieldset disabled={busy}>
          <label>실행기 이름<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label>대화형 실행(spawn) — {"{model}"} 필수<input required value={spawn} onChange={(e) => setSpawn(e.target.value)} /></label>
          <label>바꾸는 이유 (필수)<input required maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
          <button className="primary">실행기 추가</button>
        </fieldset>
        <ErrorMessage error={error} />
      </form>
    </details>
  );
}
