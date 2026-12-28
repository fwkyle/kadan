// 시작(start) 기록 한 줄의 모양. 받은 값만으로 만들고 바닥·창을 부르지 않는다(cli-start-support.mjs에서 옮김).
import { splitEnvPrefix } from "./ai-identity.mjs";
import { conversationOf } from "./conversation-ref.mjs";
import { shortOptionModel } from "./cli-family.mjs";
import { INLINE_FLAG } from "./inline-screen.mjs";
import { resolveLedgerBy } from "./ledger.mjs";

// 실행 명령에서 실행기(harness)와 모델을 읽어 원장에 남긴다. 판단에는 쓰지 않는다 —
// 사고 뒤 "어느 실행기·어느 모델이었나"를 원장만으로 답하기 위한 기록이다. 화면이 사라지면
// ps도 함께 사라진다. 실행기별 어댑터가 아니라 명령 첫 낱말과 --model 값을 그대로 옮긴다.
export function describeStartCmd(cmd) {
  if (typeof cmd !== "string" || !cmd.trim()) return {};
  const text = cmd.trim();
  // 앞붙임 환경 변수는 원문에서 먼저 뗀다. 공백으로 쪼개면 `이름='값 조각'`의 값이 실행기 칸에 남는다(TODO-1035).
  // 끝에 공백을 더해 읽는다: 실행기 없이 앞붙임만 있는 명령도 마지막 값까지 떼어진다.
  const rest = splitEnvPrefix(`${text} `).rest.trimEnd();
  const tokens = rest.split(/\s+/);
  let index = 0;
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index += 1;
  // 기준은 원래 코드(main 4176552)의 결과다. 새 읽기는 카단이 만든 비서 명령 꼴에만 쓴다: 환경변수 접두를 뺀 모든 낱말이
  // 각각 통째로 따옴표에 싸여 있다(serializeWords가 만든 꼴). 따옴표 밖 낱말이 하나라도 있으면 새 경로를 쓰지 않아 결과가 main과 같다.
  // 예외 하나: withInlineScreen이 끝에 따옴표 없이 붙이는 `--no-alt-screen`은 허용한다(실제 비서 명령이 그 꼴이다).
  const words = tokens.slice(index);
  const quotedWord = /^(?:'[^']*'|"[^"]*")$/;
  const cameFromKadan = words.length > 0 && words[0] !== undefined && quotedWord.test(words[0])
    && words.every(word => quotedWord.test(word) || word === INLINE_FLAG);
  const plain = cameFromKadan ? words.filter(word => word !== INLINE_FLAG).map(word => word.slice(1, -1)) : [];
  const harness = (cameFromKadan ? plain[0] : tokens[index])?.split("/").pop();
  // 모델: 원래 코드의 읽기를 그대로 먼저 돌리고(따옴표를 벗겨서 남긴다 — 안 벗기면 원장에 '\'kimi/k3[1m]\'' 처럼 박힌다,
  // 2026-09-12 실측), 값이 나오면 그것을 쓴다. 못 읽었고 카단이 만든 꼴일 때만 낱말 목록에서 `--model` 다음 낱말을 읽는다.
  const at = plain.indexOf("--model");
  const model = rest.match(/--model[=\s]+["']*([^\s"']+)["']*/)?.[1]
    ?? (cameFromKadan && at >= 0 ? plain[at + 1] : undefined)
    ?? shortOptionModel(rest);
  return {
    ...(harness ? { harness } : {}),
    ...(model ? { model } : {}),
    ...conversationOf(text),
    cmd: text,
  };
}

export function buildStartLedgerEntry({
  floorName,
  role,
  session,
  evidence,
  window,
  rottieTerminalId,
  orcaTerminalHandle,
  reused,
  cmd,
  cwd,
  env = process.env,
}) {
  return {
    kind: "start",
    floor: floorName,
    role,
    session,
    by: resolveLedgerBy({ env }),
    ...serverRestoreStartFields(env, {cmd, reused}),
    ...describeStartCmd(cmd),
    ...(cwd ? { cwd } : {}),
    ...(evidence.panePid ? { panePid: evidence.panePid } : {}),
    ...(evidence.rottiePid ? { rottiePid: evidence.rottiePid } : {}),
    ...(evidence.rottieTerminalId
      ? { rottieTerminalId: evidence.rottieTerminalId }
      : {}),
    ...(evidence.rottieWorkspaceId
      ? { rottieWorkspaceId: evidence.rottieWorkspaceId }
      : {}),
    ...(evidence.rottieBuild ? { rottieBuild: evidence.rottieBuild } : {}),
    ...Object.fromEntries(["herdrSocket", "herdrWorkspaceId", "herdrPaneId", "herdrTerminalId"]
      .filter(key => evidence[key]).map(key => [key, evidence[key]])),
    window,
    ...(rottieTerminalId ? { rottieTerminalId } : {}),
    ...(orcaTerminalHandle ? { orcaTerminalHandle } : {}),
    ...(typeof reused === "boolean" ? { reused } : {}),
    ...(evidence.outputLog ? { outputLog: evidence.outputLog } : {}),
  };
}

// 자동 복원 자식 CLI가 받은 연결 정보만 새 start에 남긴다. 다른 start·재사용에는 붙이지 않는다.
export function serverRestoreStartFields(env, {cmd, reused} = {}) {
  const id = env.KADAN_SERVER_RESTORE_ID, previous = env.KADAN_SERVER_RESTORE_OF;
  if (!cmd || reused === true || env.KADAN_ROLE !== 'autostart'
    || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id ?? '')
    || !/^[\da-f]{64}$/i.test(previous ?? '')) return {};
  return {reason: 'server-restore', serverRestoreId: id, serverRestoreOf: previous};
}
