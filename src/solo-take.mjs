// Why: 카단 밖에서 대화 번호를 직접 준 `kadan take --resume`이 살아 있는 자유 세션(solo)의 대화를 감독으로 복제하지 않게 한다.
// 부른 쪽이 solo이거나 --from으로 solo를 가리킨 경우는 승격 길(solo-promote.mjs)로 간다. 여기는 그 밖의 take가 대화 번호로 가리켰을 때의 대조다.
// 판정표(네 줄)는 solo-guard.mjs soloTakeConflict에 있다. 이 파일은 "살아 있는 solo마다 그 pane이 연 대화를 찾는다"만 한다.
// 비용: 원장은 take가 이미 읽은 배열만 본다(추가 읽기 없음). 프로세스 조회(tmux·ps·lsof)는 살아 있는 solo 한 개당 한 번이고,
// 같은 실행기의 solo만 조회한다. solo가 없으면 조회 0번이다.
import {launchIdentityOf, normalizeAiCommand} from './ai-identity.mjs';
import {launchStart, paneConversationTrace} from './role-conversation.mjs';
import {withoutLateStops} from './lifecycle-tail.mjs';
import {SOLO_PROFILE, soloTakeConflict} from './solo-guard.mjs';

// 살아 있는 solo 가운데 요청한 대화와 겹치는 것이 있으면 거절 문장, 없으면 null.
// conversation: take가 정한 대화({harness, id}). lookup: commands/restart.mjs conversationLookup()의 조회 묶음.
// tmux 바닥이 아니면 pane의 프로세스를 볼 길이 없어 대조하지 않는다(통과).
export function soloTakeOutsideRefusal({entries, conversation, alive, sessionName, floorName, readSettings, lookup}) {
  if (!conversation?.id || floorName !== 'tmux') return null;
  const latest = new Map();
  for (const entry of withoutLateStops(entries)) {
    if ((entry.kind === 'start' || entry.kind === 'stop') && typeof entry.role === 'string') latest.set(entry.role, entry);
  }
  let runners;
  for (const [role, last] of latest) {
    if (last.kind !== 'start' || last.roleProfile !== SOLO_PROFILE) continue;
    const session = sessionName(role);
    if (!alive(session)) continue;
    const start = launchStart(entries.filter(entry => entry.session === session));
    if (!start) continue;
    // 실행기는 명령에서 env 앞붙임(`env A=B`·`A=B`)과 경로·래퍼를 벗겨 읽는다. solo는 --cmd를 사람이 적으므로
    // 모델을 생략한 명령(`codex`)이나 env로 시작하는 명령도 여기서 빠지면 안 된다(모델을 못 읽어도 실행기는 읽힌다).
    const harness = normalizeAiCommand(start.cmd)?.harness;
    // 실행기가 다르면 같은 대화일 수 없다. 실행기를 읽지 못한 solo는 요청 번호와 이어 줄 근거가 없다.
    if (!harness || harness !== conversation.harness) continue;
    let spec;
    try { spec = (runners ??= readSettings()?.runners ?? {})[harness]?.conversation; }
    catch { continue; }
    // 모델을 읽었으면 그 모델의 프로세스만, 못 읽었으면 실행기 이름만으로 본체 사슬을 찾는다(matchesAiProcess의 model 생략).
    const identity = launchIdentityOf(start.cmd);
    const model = identity.ok && identity.harness === harness ? identity.model : undefined;
    const trace = paneConversationTrace({session, start, harness, model, spec, deps: lookup});
    const refused = soloTakeConflict({role, harness: conversation.harness, requested: conversation.id, trace});
    if (refused) return refused;
  }
  return null;
}
