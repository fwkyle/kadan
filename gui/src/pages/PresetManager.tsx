import {useContext, useState} from 'react';
import {save} from '../resource';
import {AppContext, ErrorMessage} from '../ui';
import {downloadText} from '../download';
import {guardedWrite, pickCopySource, renameBlock} from '../preset-draft';
import type {Settings} from './Runners';

// 프리셋 만들기(복사)·이름 바꾸기·삭제·내보내기·가져오기. 판정은 모두 서버(CLI와 같은 함수)가 한다.
// viewing: 같은 화면의 아래 표가 보고 있는 프리셋(따로 고르지 않았으면 null). renameLock: 아래 표에 저장 전 변경이 있어 이름 바꾸기를
// 막을 프리셋(없으면 null). onRenamed: 이름 바꾸기가 2xx로 저장됐다(옛 이름, 새 이름, 그 응답의 설정 버전, 보낼 때 그 프리셋을
// 보고 있었는가) — 표가 새 이름을 따라가는 유일한 근거다. onWriting: 이 관리의 쓰기가 나가 있는가(참/거짓).
// reread: 설정을 다시 읽고 그 조회가 끝나면 풀리는 약속. 쓰기가 실패·끊기면 부르고, 끝날 때까지 onWriting(true)를 유지한다.
export function PresetManager({settings, viewing = null, renameLock = null, onRenamed, onWriting, reread}: {
  settings: Settings; viewing?: string | null; renameLock?: string | null;
  onRenamed?: (from: string, to: string, revision: number, followed: boolean) => void;
  onWriting?: (writing: boolean) => void; reread?: () => Promise<unknown>;
}) {
  const context = useContext(AppContext);
  const names = Object.keys(settings.presets);
  const [reason, setReason] = useState(''), [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState(''), [chosenFrom, setFrom] = useState(settings.activePreset);
  // 표시와 제출이 같은 값을 쓰도록 최신 목록에 맞춘다(이름 바꾸기·삭제로 고른 이름이 사라질 수 있다).
  const from = pickCopySource(names, settings.activePreset, chosenFrom);
  const [renaming, setRenaming] = useState<string | null>(null), [renameTo, setRenameTo] = useState('');
  const [file, setFile] = useState<{name: string; text: string} | null>(null);
  const [importAs, setImportAs] = useState(''), [replace, setReplace] = useState(false);
  const locked = (name: string) => Boolean(settings.compare?.enabled && settings.compare.presets.includes(name));
  let filePreset = '';
  try {
    const parsed: unknown = file ? JSON.parse(file.text) : null;
    if (parsed && typeof parsed === 'object' && 'preset' in parsed && parsed.preset
      && typeof parsed.preset === 'object' && 'name' in parsed.preset && typeof parsed.preset.name === 'string') {
      filePreset = parsed.preset.name;
    }
  } catch { /* 파일 형식의 최종 검사는 서버가 한다. */ }
  const importLocked = locked(importAs.trim() || filePreset);
  // 아래 표에 저장 전 변경이 있는 프리셋은 이름을 바꾸지 않는다(이유 글 또는 null).
  const draftBlock = (name: string) => renameBlock(name, renameLock);
  const run = async (action: string, fields: Record<string, string>, done: string, needReason = true) => {
    if (busy) return false;
    if (needReason && !reason.trim()) { setError('바꾸는 이유를 먼저 적어 주세요.'); return false; }
    setBusy(true); setError(null);
    // 쓰기가 나가 있는 동안 같은 화면의 두 표를 잠근다. 실패하거나 응답이 끊기면 다시 읽기가 끝난 뒤에 푼다(guardedWrite).
    try {
      const saved = await guardedWrite(
        () => save(action, {...fields, revision: String(settings.revision), reason}, context.token),
        () => reread?.() ?? Promise.resolve(), writing => onWriting?.(writing),
      );
      context.notice(done.replace('{imported}', saved.result.imported ?? ''));
      return saved;
    } catch (e) { setError(e instanceof Error ? e.message : '저장 실패'); return false; }
    finally { setBusy(false); }
  };
  const exportOne = async (name: string) => {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      const saved = await save('/runners/preset-export', {preset: name}, context.token);
      downloadText(saved.result.filename ?? 'kadan-preset.json', saved.result.text ?? '');
      context.notice('내보냈습니다: ' + name);
    } catch (e) { setError(e instanceof Error ? e.message : '내보내기 실패'); }
    finally { setBusy(false); }
  };
  return <details style={{wordBreak: 'keep-all', overflowWrap: 'break-word'}}>
    <summary>프리셋 관리 ({names.length}개)</summary>
    <p className="muted">프리셋에는 역할별 모델·대체 후보·설명만 담깁니다. 실행기 명령 틀은 파일에 싣지 않습니다.
      활성 프리셋은 지울 수 없고, 가져온 프리셋은 자동으로 켜지지 않습니다.</p>
    <label>바꾸는 이유 (아래 만들기·이름 바꾸기·삭제·가져오기에 공통)
      <input maxLength={500} value={reason} disabled={busy} onChange={e => setReason(e.target.value)} /></label>
    <ul>
      {names.map(name => <li key={name}>
        <strong>{name}</strong>{name === settings.activePreset && ' (활성)'}
        {settings.presets[name].label && settings.presets[name].label !== name && ` — ${settings.presets[name].label}`}{' '}
        <button type="button" disabled={busy} onClick={() => exportOne(name)}>내보내기</button>{' '}
        {locked(name) && <span className="warning">비교 모드 중 — 먼저 끄기 </span>}
        {draftBlock(name) && <span className="muted">{draftBlock(name)} </span>}
        <button type="button" disabled={busy || locked(name) || draftBlock(name) !== null} onClick={() => {
          setRenaming(renaming === name ? null : name); setRenameTo('');
        }}>
          이름 바꾸기</button>{' '}
        <button type="button" disabled={busy || locked(name) || name === settings.activePreset}
          title={name === settings.activePreset ? '활성 프리셋은 지울 수 없습니다. 먼저 다른 프리셋으로 전환하세요.' : undefined}
          onClick={() => {
            if (window.confirm(`프리셋 '${name}'을 삭제할까요?`))
              void run('/runners/preset-remove', {preset: name}, '삭제했습니다: ' + name);
          }}>삭제</button>
        {renaming === name && <form className="action-form" onSubmit={async e => {
          e.preventDefault();
          // 칸을 열어 둔 뒤에 변경안이 생겼어도(Enter·직접 제출) 보내지 않는다.
          if (locked(name) || draftBlock(name) !== null) return;
          // 보낼 때 그 프리셋을 보고 있었는가. 이 제출 처리 안의 지역 값이고 2xx 응답에서만 쓴다.
          const followed = viewing === name;
          const saved = await run(
            '/runners/preset-rename', {from: name, preset: renameTo}, `이름을 바꿨습니다: ${name} → ${renameTo}`,
          );
          if (!saved) return;
          // 내 이름 바꾸기의 성공은 이 2xx 응답과 그 버전뿐이다. 버전이 실리지 않은 응답으로는 표를 옮기지 않는다.
          const revision = saved.result.revision;
          if (typeof revision === 'number') onRenamed?.(name, renameTo, revision, followed);
          setRenaming(null);
        }}>
          <label>새 이름<input required value={renameTo} disabled={busy} onChange={e => setRenameTo(e.target.value)} /></label>
          <button disabled={busy || locked(name) || draftBlock(name) !== null || !renameTo}>이름 바꾸기 저장</button>
        </form>}
      </li>)}
    </ul>
    <form className="action-form" onSubmit={async e => {
      e.preventDefault();
      if (await run('/runners/preset-add', {preset: newName, from}, '만들었습니다: ' + newName)) setNewName('');
    }}>
      <h4>프리셋 만들기 (복사로 시작)</h4>
      <label>복사할 프리셋<select value={from} disabled={busy} onChange={e => setFrom(e.target.value)}>
        {names.map(n => <option key={n} value={n}>{n}</option>)}</select></label>
      <label>새 이름<input required value={newName} disabled={busy} onChange={e => setNewName(e.target.value)} /></label>
      <button disabled={busy || !newName}>만들기</button>
    </form>
    <form className="action-form" onSubmit={async e => {
      e.preventDefault();
      if (!file || importLocked) return;
      const saved = await run('/runners/preset-import',
        {file: file.text, as: importAs, ...(replace ? {replace: '1'} : {})}, '가져왔습니다: {imported} (활성 프리셋은 그대로입니다)');
      if (saved) { setFile(null); setImportAs(''); setReplace(false); }
    }}>
      <h4>파일에서 가져오기</h4>
      <label>내보내기 파일(.json, 64KB 이하)<input type="file" accept="application/json,.json" disabled={busy}
        onChange={async e => {
          const picked = e.target.files?.[0];
          setError(null); setFile(null);
          if (!picked) return;
          if (picked.size > 64 * 1024) { setError(`파일이 너무 큽니다(${picked.size}바이트, 상한 65536).`); return; }
          setFile({name: picked.name, text: await picked.text()});
        }} /></label>
      <label>다른 이름으로 가져오기 (비우면 파일 안의 이름)
        <input value={importAs} disabled={busy} onChange={e => setImportAs(e.target.value)} /></label>
      {importLocked && <p className="warning">비교 모드 중 — 먼저 끄기 (다른 이름으로 가져오기는 가능합니다)</p>}
      <label><input type="checkbox" checked={replace} disabled={busy || importLocked}
        onChange={e => setReplace(e.target.checked)} />
        같은 이름이 있으면 바꾸기 (기존 프리셋을 통째로 교체합니다)</label>
      <button disabled={busy || !file || importLocked}>가져오기</button>
    </form>
    <ErrorMessage error={error} />
  </details>;
}
