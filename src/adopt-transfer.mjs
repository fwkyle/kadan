// The receiving agent acknowledges from its own process tree; screen echo is never an acknowledgement.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {conversationFile, readConversationPermissions, samePermissions, shellArg} from './adopt-permissions.mjs';
import {ancestors, processIdentity, verifySource} from './adopt-process.mjs';
import {closeRottieWindow, removeRottieWindow} from './floor-tmux.mjs';
import {appendLedger} from './ledger.mjs';
import {cleanWindowMessage} from './cli-start-support.mjs';
import {SOLO_PROFILE} from './solo-profile.mjs';

// 인수 요청 뒤 원본 대화에 새 입력이 들어왔을 때 원본을 남기는 이유. 그 입력은 복제본에 없으므로 원본을 닫으면 잃는다.
const NEW_INPUT = '인수 요청 뒤 원본 대화에 새 입력이 있음 — 그 입력은 새 창으로 넘어오지 않았다';
// 자유 세션 승격에서 원본을 끄지 않고 남긴 결과(solo-promote.mjs의 문구와 같은 꼴).
const soloRetained = (request, reason) => ({source: 'solo-retained', soloRole: request.soloSource.role, reason,
  message: `감독 ${request.role}이 이어받았습니다. 원래 창 ${request.soloSource.role}은 그대로 두었습니다(${reason}). 확인한 뒤 직접 끄세요`});
// 로티가 준 원인 문구는 코드 옆 `message`에 남긴다(#314 cleanWindowMessage 꼴). 문구가 비면 칸이 없다.
const messageField = message => { const text = cleanWindowMessage(message); return text ? {message: text} : {}; };
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n',
  {flag: 'wx', mode: 0o600});
function directory(home, id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('올바른 인수 ID가 필요합니다.');
  return path.join(home, 'adoptions', id);
}

// soloSource: 자유 세션(solo) 승격일 때만 원본의 다섯 값(solo-promote.mjs fixSoloSource). 이때 source(로티 탭 직접 닫기)는 null이다 —
// 원본 정리는 인수 확인 뒤 끄기 함수가 다섯 값을 다시 맞춰 본 다음에만 한다.
// profile: 카단 밖 대화를 자유 세션으로 들일 때만 'solo'. 확인·닫기 절차는 같고 안내 문구만 다르다(감독이라고 부르지 않는다).
export function prepareTransfer({home, role, session, conversation, permissions, source, floor, soloSource = null, profile,
  inspect = processIdentity, cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))}) {
  if (!floor.alive(session)) throw new Error('새 감독 세션이 살아 있지 않습니다.');
  const target = inspect(floor.pid(session));
  if (source && ancestors(target.pid, inspect).some(row => row.pid === source.shell.pid)) {
    throw new Error('새 감독이 원본 탭 안에 있습니다. 원본 탭을 닫을 수 없습니다.');
  }
  const id = randomUUID();
  const dir = directory(home, id);
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  write(path.join(dir, 'request.json'), {id, role, session, conversation, permissions, source, target,
    ...(soloSource ? {soloSource} : {}), ...(profile ? {profile} : {}), createdAt: new Date().toISOString()});
  if (profile === SOLO_PROFILE) return {id, instruction: '먼저 이 창에서 아래 명령의 설명을 이 대화에서 이어받은 실제 내용으로 바꾸어 한 번 실행하세요'
    + '(이어받은 대화를 확인할 수 없으면 실행하지 말고 사용자에게 알리세요): '
    + `${shellArg(process.execPath)} ${shellArg(cli)} take accept ${id} `
    + '--summary "이어받은 목표·승인 범위와 다음 행동". '
    + '결과의 source가 removed면 "원래 탭을 닫았습니다", retained면 "원래 탭은 그대로 두었습니다 — 직접 닫으세요"라고, '
    + '그 밖이면 결과 그대로 사용자에게 알린 뒤 대화를 이어가세요.'};
  return {id, instruction: '대화에서 맡긴 목표·승인 범위·다음 행동을 먼저 확인하세요. '
    + '확인할 수 없으면 인수 명령을 실행하지 말고 막힌 점을 보고하세요. '
    + '확인했으면 이 새 감독 창에서 다음 명령의 설명을 실제 내용으로 바꾸어 한 번 실행하세요: '
    + `${shellArg(process.execPath)} ${shellArg(cli)} take accept ${id} `
    + '--summary "이어받은 목표·승인 범위와 다음 행동". '
    + (soloSource
      ? `성공하면 원래 자유 세션 창 '${soloSource.role}'은 쉬고 있음이 확인된 경우에만 꺼집니다. 결과의 message를 사용자에게 그대로 알린 뒤 맡은 일을 이어가세요.`
      : '성공하면 원본 Rottie 탭이 닫힐 수 있습니다. 결과의 source가 retained면 원본 탭이 남아 있다는 것과 reason을 사용자에게 알리세요. '
        + '성공 결과를 확인한 뒤 맡은 일을 이어가세요.')};
}

export function acceptTransfer({home, id, flags, floor, env = process.env, inspect = processIdentity,
  lineage = () => ancestors(process.pid, inspect), verify = verifySource,
  readPermissions = readConversationPermissions, locate = conversationFile,
  close = closeRottieWindow, remove = removeRottieWindow, record = event => appendLedger(event, home),
  stopSolo = null}) {
  const dir = directory(home, id);
  const request = JSON.parse(fs.readFileSync(path.join(dir, 'request.json'), 'utf8'));
  const resultPath = path.join(dir, 'result.json');
  if (fs.existsSync(resultPath)) return JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  if (typeof flags.summary !== 'string' || !flags.summary.trim() || flags.summary.length > 4000
    || flags.summary === '이어받은 목표·승인 범위와 다음 행동') {
    throw new Error('이어받은 목표·승인 범위와 다음 행동을 --summary 한 문장으로 적어 주세요.');
  }
  const verifyReceiver = () => {
    if (env.KADAN_ROLE !== request.role || !floor.alive(request.session)
      || String(floor.pid(request.session)) !== request.target.pid
      || JSON.stringify(inspect(request.target.pid)) !== JSON.stringify(request.target)
      || !lineage().some(row => row.pid === request.target.pid)) {
      throw new Error('인수 확인은 생성한 새 감독 프로세스 안에서만 가능합니다.');
    }
  };
  verifyReceiver();
  const harness = request.conversation.harness;
  const currentId = harness === 'claude' ? env.CLAUDE_CODE_SESSION_ID : env.CODEX_THREAD_ID;
  if (!currentId || currentId === request.conversation.id) {
    throw new Error('새 감독의 복제 대화 ID를 확인하지 못했습니다.');
  }
  const currentFile = locate({harness, id: currentId, cwd: request.conversation.cwd});
  const currentPolicy = readPermissions(currentFile, harness);
  if ((harness === 'claude' && currentPolicy.sessionId !== currentId)
    || JSON.stringify(currentPolicy.args) !== JSON.stringify(request.permissions.args)) {
    throw new Error('새 감독의 실제 권한이 원본과 다릅니다. 원본 탭을 보존합니다.');
  }
  const original = readPermissions(request.conversation.file, harness);
  if (!samePermissions(original, request.permissions, harness)) {
    throw new Error('원본 대화의 권한이 바뀌었습니다. 원본 탭을 보존합니다.');
  }
  // 권한은 같고 새 입력만 생겼으면 인수는 기록하되 원본은 닫지 않는다(KDN-TODO-290). 거절하면 다시 불러도 늘 거절돼 끝나지 않는다.
  const newInput = JSON.stringify(original.lastUser) !== JSON.stringify(request.permissions.lastUser);
  if (request.source) {
    verify(request.source);
    if (lineage().some(row => row.pid === request.source.shell.pid)) {
      throw new Error('인수 프로세스가 원본 탭 안에 있습니다. 닫지 않습니다.');
    }
  }
  // Exclusive receipt prevents duplicate closes, including an interrupted or ambiguous close.
  try {
    write(path.join(dir, 'accepted.json'), {role: request.role, conversation: currentId,
      summary: flags.summary, at: new Date().toISOString()});
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    throw new Error(`이미 인수 기록이 있습니다. 기록은 덮어쓰지 않습니다. kadan take status ${id} 로 상태를 확인하세요.`);
  }
  record({kind: 'adopt', phase: 'accepted', adoptionId: id, role: request.role, session: request.session,
    by: request.role, sourceTerminalId: request.source?.terminalId ?? null});
  let result = {id, status: 'accepted', source: 'retained', reason: '자동 종료할 원본 Rottie 탭 없음'};
  if (newInput) {
    result = {id, status: 'accepted', ...(request.soloSource ? soloRetained(request, NEW_INPUT) : {source: 'retained', reason: NEW_INPUT})};
  } else if (request.soloSource) {
    // 자유 세션 승격: 인수를 기록한 뒤에만, 새 감독을 한 번 더 확인하고 원본 solo를 끈다. 끄기 직전 재대조(다섯 값·쉬는지·백그라운드 표시)는
    // stopSolo(부르는 쪽이 solo-promote.mjs stopPromotedSolo를 넘긴다)가 끄기 함수의 beforeStop으로 넘긴다. 못 끄면 인수는 그대로 두고
    // 원본을 남긴다. stopSolo가 없으면(연결되지 않은 호출) 끄지 않는다.
    let cleanup;
    try {
      verifyReceiver();
      if (typeof stopSolo !== 'function') throw new Error('원본을 끄는 확인 절차가 연결되지 않음');
      cleanup = stopSolo({home, request, floor});
    }
    catch (error) { cleanup = soloRetained(request, error.message); }
    result = {id, status: 'accepted', ...cleanup};
  } else if (request.source) {
    // Recheck both ends after recording acceptance, immediately before closing the source.
    verifyReceiver();
    verify(request.source);
    const options = {bin: request.source.bin, terminalId: request.source.terminalId};
    const closed = close(options);
    result = {id, status: 'accepted', source: 'close-failed', code: closed.code, ...messageField(closed.message)};
    if (closed.closed) {
      const removed = remove(options);
      result = {id, status: 'accepted', source: removed.removed ? 'removed' : 'remove-failed', code: removed.code,
        ...(removed.removed ? {} : messageField(removed.message))};
    }
  }
  write(resultPath, result);
  record({kind: 'adopt', phase: 'finished', adoptionId: id, role: request.role, session: request.session,
    by: request.role, result});
  return result;
}

export function transferStatus(home, id) {
  const dir = directory(home, id);
  const request = JSON.parse(fs.readFileSync(path.join(dir, 'request.json'), 'utf8'));
  const result = path.join(dir, 'result.json');
  return {id, role: request.role, session: request.session, createdAt: request.createdAt,
    ...(request.profile ? {profile: request.profile} : {}),
    sourceTerminalId: request.source?.terminalId ?? null,
    ...(fs.existsSync(result) ? JSON.parse(fs.readFileSync(result, 'utf8')) :
      {status: fs.existsSync(path.join(dir, 'accepted.json')) ? 'accepted-unfinished' : 'awaiting-acceptance'})};
}
