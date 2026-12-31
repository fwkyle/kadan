// Why: 교대는 기억을 비우고 문서·카드만 새 세션에 넘긴다(docs/handover.md). 선임 명령을 그대로 이어받으면 후임이 선임의 대화를
// 이어 열 수 있어 대화 지정(resume·fork 등)을 뗀다. kadan refresh(refresh-plan.mjs)와 kadan swap(handover.mjs)이 같이 쓴다.
// 우편함도 handover.mjs를 불러오므로 이 파일은 바닥(floor)까지 이어지는 모듈을 부르지 않는다(tests/module-solo-import.test.mjs).
import { shellArg } from './adopt-permissions.mjs';
import { commandWords, launchIdentityOf, normalizeAiCommand } from './ai-identity.mjs';
import { CODEX_FLAG_OPTIONS, CODEX_VALUE_OPTIONS, conversationDesignations, conversationOf, walkKnownOptions } from './conversation-ref.mjs';

export const REFRESH_USAGE = 'KADAN_REFRESH_USAGE';
const fail = message => Object.assign(new Error(message), { code: REFRESH_USAGE, exitCode: 2 });

// 선임 명령을 이어받는 후임의 새 세션 명령. 선임이 대화를 이어 열거나 복제한 명령(take로 옮긴 세션)이면 그 대화 지정 낱말만 떼고
// 나머지(모델·강도·권한 모드·샌드박스 등)는 그대로 둔다 — 실행기 표의 틀로 바꾸면 권한이 넓어질 수 있어 쓰지 않는다.
// 떼고 나서 대화 지정이 없고, 남은 낱말이 그대로이고, 실행기·모델이 같은지 다시 확인한다. 하나라도 확인 못 하면 멈춘다.
// 돌려주는 값: null(대화 지정 없음 → 선임 명령 그대로) | {cmd, dropped}(새 세션 명령).
const CONVERSATION_WORD =
  /(^|[\s'"])(--resume|--conversation|--fork|--fork-session|--continue|-r|-c|resume|fork)([\s'"=]|$)/;
const SAFE_WORD = /^[\w@%+=:,./-]+$/;
const quoteWord = word => {
  if (SAFE_WORD.test(word)) return word;
  const assign = word.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s); // 앞쪽 VAR=값은 값만 감싸야 셸이 환경 변수로 읽는다
  return assign ? `${assign[1]}=${shellArg(assign[2])}` : shellArg(word);
};
const omoDesignations = (words, offset) => {
  const items = [];
  for (let i = offset; i < words.length; i++) {
    const word = words[i], name = word.split('=')[0];
    if (name !== '--fork' && name !== '--resume') continue;
    if (word.includes('=')) {
      if (!word.slice(word.indexOf('=') + 1)) return null; // `--fork=`처럼 값이 빈 꼴도 값 없는 꼴과 같다
      items.push({ at: i, length: 1 });
    }
    else if (words[i + 1] && !words[i + 1].startsWith('-')) { items.push({ at: i, length: 2 }); i++; }
    else return null; // 값 없는 --fork/--resume은 뜻을 모른다
  }
  return items;
};
// 앞에서부터 이어진 아는 옵션과 그 값(`--profile resume`의 resume 등)을 뺀 나머지. 아는 옵션이 끊긴 뒤는 추측하지 않고 모두 남긴다.
const afterKnownCodexOptions = words => {
  let at = 0;
  while (at < words.length) {
    const word = words[at], eq = word.indexOf('=');
    const inline = word.startsWith('--') && eq > 0 && CODEX_VALUE_OPTIONS.has(word.slice(0, eq));
    if (inline || CODEX_FLAG_OPTIONS.has(word)) at += 1; // --opt=값·값 없는 옵션
    else if (CODEX_VALUE_OPTIONS.has(word)) at += 2; // --opt 값
    else break;
  }
  return words.slice(at);
};
const freshStop = (why) => fail(`선임 실행 명령의 대화 지정을 떼지 못했다(${why}) — 후임이 선임 대화를 이어 열 수 있어 멈춘다. `
  + '`--as <실행기:모델[:강도]> --reason <이유>`로 새 명령을 정하거나 `kadan swap --cmd <명령>`을 써라');
export function freshSessionCommand(previousCmd) {
  if (typeof previousCmd !== 'string' || !previousCmd.trim()) return null;
  const words = commandWords(previousCmd.trim());
  if (!words) {
    if (CONVERSATION_WORD.test(previousCmd)) throw freshStop('셸 연산이 섞인 명령');
    return null;
  }
  const normalized = normalizeAiCommand(previousCmd);
  if (!normalized) return null;
  const offset = words.length - normalized.args.length;
  let items;
  if (normalized.harness === 'omo') {
    items = omoDesignations(words, offset);
    if (!items) throw freshStop('값 없는 omo --fork/--resume');
  } else {
    const found = conversationDesignations(previousCmd);
    items = found.items.map(item => ({ at: found.offset + item.at, length: item.length }));
    if (!items.length && conversationOf(previousCmd).conversationMode !== 'new') throw freshStop('대화 지정 자리를 모름');
    // codex 해석기는 모르는 꼴(-cfoo=bar 같은 붙여쓰기)에서 읽기를 멈춰 0건을 돌려준다. 그 뒤의 fork·resume은 추측하지 않는다.
    const dash = normalized.args.indexOf('--');
    const head = dash >= 0 ? normalized.args.slice(0, dash) : normalized.args;
    if (normalized.harness === 'codex' && !items.length
      && afterKnownCodexOptions(head).some(word => word === 'fork' || word === 'resume'))
      throw freshStop('codex 대화 지정 위치를 안전하게 확인할 수 없음');
  }
  if (!items.length) return null;
  const drop = new Set(items.flatMap(item => Array.from({ length: item.length }, (_, k) => item.at + k)));
  const kept = words.filter((_, i) => !drop.has(i));
  const cmd = kept.map(quoteWord).join(' ');
  const reread = commandWords(cmd);
  if (!reread || reread.length !== kept.length || reread.some((word, i) => word !== kept[i]))
    throw freshStop('인자가 달라짐');
  const left = normalized.harness === 'omo' ? omoDesignations(reread, offset) : conversationDesignations(cmd).items;
  if (conversationOf(cmd).conversationMode !== 'new' || !left || left.length) throw freshStop('떼고도 대화 지정이 남음');
  // codex resume·fork의 하위 옵션(--last·--all 등)이 최상위에 남으면 실행이 실패한다: 남은 낱말이 모두 아는 최상위 옵션이어야 한다.
  if (normalized.harness === 'codex' && !walkKnownOptions(cmd).ok) throw freshStop('codex 대화 하위 옵션이 남음');
  const before = launchIdentityOf(previousCmd);
  const after = launchIdentityOf(cmd);
  if (before.ok && (!after.ok || after.harness !== before.harness || after.model !== before.model))
    throw freshStop('실행기·모델이 달라짐');
  return { cmd, dropped: [...drop].sort((a, b) => a - b).map(i => words[i]) };
}
