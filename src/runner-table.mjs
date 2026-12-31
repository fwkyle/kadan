// Why: 실행기마다 다른 "같은 대화 다시 열기·대화 ID 찾기·한 번 호출" 지식을 runner-settings.json의
// runners.<실행기> 표(데이터) 한 곳에 두고, 코드는 실행기 이름을 모른 채 표를 읽는다(2026-10-14 [kyle]).
// 코드에는 틀 채우기 한 곳과 대화 ID 찾기 일반 함수 둘(open-file·pid-json)뿐이다. 빈 칸이면 미지원으로 거절한다.
// 실행기 출력 해석이나 실행기 이름 분기는 여기에 두지 않는다(CLAUDE.md "다중 provider 어댑터 금지").
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {commandWords} from './ai-identity.mjs';
import {conversationOf, conversationDesignations, walkKnownOptions} from './conversation-ref.mjs';
import {INLINE_FLAG} from './inline-screen.mjs';

// listModels: 실행기가 자기 모델 목록을 내는 명령 틀(자리 없음). 화면의 '목록 불러오기'를 누를 때만 실행한다.
// 이름이 models가 아닌 이유: runners.<실행기>.models는 이미 등록된 모델·강도 목록이다.
export const TABLE_KEYS = ['resume', 'fork', 'exec', 'execField', 'version', 'update', 'listModels'];
// 실행기·모델·강도 이름에 쓸 수 있는 글자(영문·숫자·./-[]).
export const NAME_PATTERN = /^[A-Za-z0-9._/\-[\]]+$/;
export const CONVERSATION_KINDS = ['open-file', 'pid-json'];
// 셸 문자열에 끼워 넣을 대화 ID는 좁은 글자만 허용한다.
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SENTINEL = {model: 'KADANMODEL', effort: 'KADANEFFORT', conversation: 'KADANCONVERSATION'};
const unsupported = (runner, key) => new Error(`이 실행기(${runner})는 ${key} 미지원 — runner-settings.json의 runners.${runner}.${key} 칸이 비어 있다`);

// 한 번 호출(exec) 틀 오류의 고정 구분 코드. 설명 AI가 시도 기록의 cause로 남긴다(explain-diag.mjs TEMPLATE_CAUSES).
const coded = (code, run) => { try { return run(); } catch (error) { error.code = code; throw error; } };

// 표에서 틀 하나를 꺼낸다. 비었으면 미지원.
export function runnerTemplate(settings, runner, key) {
  const value = settings?.runners?.[runner]?.[key];
  if (typeof value !== 'string' || !value.trim()) throw unsupported(runner, key);
  return value;
}

// {model}·{effort}·{conversation}·{prompt}·{cwd} 자리를 한 번에 채운다. 값이 없는 자리는 만들지 않고 거절한다(effort만 빈 글).
// `${이름}`은 자리가 아니라 틀 작성자가 쓴 글자라 그대로 둔다. fillQuoted·resumeTail도 같은 규칙이다(다르면 검사를 지난 틀에 임시 값이 남는다).
// 함수로 대입하므로 값 안의 `$&`·`$`` 같은 글자가 치환 문법으로 읽히지 않고, 채운 값 안의 `{cwd}` 같은 글자는 다시 채우지 않는다.
export function fillTemplate(template, values) {
  return template.replace(/(?<!\$)\{(effort|model|conversation|prompt|cwd)\}/g, (_, key) => {
    if (key === 'effort') return values.effort ?? '';
    if (values[key] == null || values[key] === '') throw new Error(`틀의 {${key}} 자리에 넣을 값이 없다`);
    return values[key];
  });
}

// 틀의 {model}·{effort}를 채운다. 값에 셸이 파일 이름 패턴으로 읽는 글자(대괄호 — 예: `claude-opus-5-5[1m]`)가 있고 그 자리가
// 따옴표 밖이면 값만 작은따옴표로 감싼다. zsh는 맞는 파일이 없는 패턴을 `no matches found`로 거절한다(2026-12-23).
// 틀의 다른 글자는 그대로 둔다: 틀 작성자가 자리에 친 따옴표는 겹치지 않고, `이름='값'` 앞머리도 깨지지 않으며,
// 안전한 값이면 결과가 예전과 글자까지 같다(시작 명령 비교가 글자로 견준다). 값은 NAME_PATTERN이라 따옴표를 담지 못한다.
export function fillQuoted(spawn, {model, effort}) {
  let quote = '', escaped = -1; // escaped: 역슬래시가 뜻을 없앤 글자의 자리. 작은따옴표 안의 역슬래시는 보통 글자다.
  return spawn.replace(/(?<!\$)\{(model|effort)\}|[\\'"]/g, (token, key, at) => {
    if (key) {
      const value = (key === 'model' ? model : effort) ?? '';
      return quote || at === escaped || /^[A-Za-z0-9_@%+=:,./-]*$/.test(value) ? value : `'${value}'`;
    }
    if (at === escaped) return token;
    if (token === '\\') { if (quote !== "'") escaped = at + 1; }
    else quote = quote ? (quote === token ? '' : quote) : token;
    return token;
  });
}

// 카드 글(prompt)은 명령 문자열에 글자로 끼워 넣지 않는다. 따옴표 처리로 막는 방식은 틀 작성자가 "{prompt}"처럼 쓰면 깨진다.
// {prompt} 자리에는 셸 변수 참조만 넣고 글 자체는 그 프로세스의 환경변수로 넘긴다. 셸은 변수 값을 다시 해석하지 않는다.
export const EXEC_PROMPT_ENV = 'KADAN_EXPLAIN_PROMPT';
// 저장 검사: {prompt}는 앞뒤가 공백(또는 처음·끝)인 독립 낱말일 때만 받는다. 따옴표나 다른 글자에 붙으면 거절한다.
export function checkExecTemplate(template) {
  const total = template.split('{prompt}').length - 1;
  const alone = [...template.matchAll(/(?<=^|\s)\{prompt\}(?=\s|$)/g)].length;
  if (total !== alone) {
    throw Object.assign(new Error('exec 틀의 {prompt}는 앞뒤가 공백인 독립 낱말이어야 한다(따옴표·다른 글자에 붙이지 않는다) — 글은 환경변수로 넘기므로 틀이 따옴표를 칠 필요가 없다'),
      {code: 'prompt-token-invalid'});
  }
}

// 한 번 호출(exec) 틀: {prompt}가 있으면 "$KADAN_EXPLAIN_PROMPT"로 채우고 글은 env로, 없으면 표준 입력으로 보낸다. 글이 명령줄(ps)에 나오지 않는다(환경변수는 같은 사용자의 `ps eww`에는 보일 수 있다).
// execField 칸이 있으면 표준 출력 JSON에서 그 필드가 답이고, 없으면 표준 출력 전체가 답이다(실행기마다 다른 출력 모양을 코드가 모르게).
export function execCommand(settings, runner, {model, effort, prompt, cwd}) {
  const template = coded('exec-template-missing', () => runnerTemplate(settings, runner, 'exec'));
  checkExecTemplate(template);
  const inArgs = template.includes('{prompt}');
  const text = String(prompt ?? '').replaceAll('\0', '');
  if (!model && template.includes('{model}')) {
    throw Object.assign(new Error('틀의 {model} 자리에 넣을 값이 없다'), {code: 'exec-value-missing'});
  }
  // 모델·강도를 먼저 채운다: 폴더 값에 든 따옴표가 "이 자리가 따옴표 안인가" 판단에 섞이지 않는다.
  const command = coded('exec-value-missing', () => fillTemplate(fillQuoted(template, {model, effort}),
    {cwd, prompt: inArgs ? `"$${EXEC_PROMPT_ENV}"` : undefined}));
  return {command, stdin: inArgs ? '' : text, env: inArgs ? {[EXEC_PROMPT_ENV]: text} : {}, field: settings.runners[runner].execField || null};
}

// 낱말 하나를 셸에 다시 쓸 글로. 작은따옴표는 '"'"'로 잇는다(commandWords는 따옴표 밖 역슬래시를 읽지 못한다).
// `이름=값`은 값만 감싼다: 앞붙임 환경 변수를 통째로 감싸면 셸이 실행할 명령 이름으로 읽는다(2026-12-26 F04).
// zsh(맥 tmux의 기본 셸)는 따옴표 없는 낱말 맨 앞의 `=이름`과 앞붙임 값 맨 앞·콜론 뒤의 `=이름`을 명령 경로로 풀다 실패해
// 명령 전체를 실행하지 않는다. 그 꼴만 더 감싼다. 앞붙임 자리는 앞 낱말로 가르므로 명령 전체 낱말에 map으로만 쓴다.
const ENV_WORD = /^[A-Za-z_][A-Za-z0-9_]*=/;
const shellWord = (word, at, words) => {
  const expands = /^=./.test(word)
    || (/^\w+=(?:.*:)?=./.test(word) && words.slice(0, at + 1).every(item => ENV_WORD.test(item)));
  if (!expands && /^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  const name = word.match(ENV_WORD)?.[0] ?? '';
  return `${name}'${word.slice(name.length).replaceAll("'", `'"'"'`)}'`;
};

// resume(또는 fork) 틀 = spawn 틀 + 뒤에 붙는 대화 인자. 그 꼬리(낱말 목록)를 돌려준다. 이 모양이 아니면 거절.
// resume 틀은 {model}·{effort}·{conversation} 자리만 쓴다. {prompt}·{cwd} 등은 채울 값이 없는데, 아래 tailOf의 모양 검사는 그 자리를
// 임시 값('P'·'/')으로 채워 통과시키므로 여기서 먼저 거절한다. `{이름}` 꼴만 본다: JSON 값의 중괄호나 `${이름}`은 자리가 아니다.
const RESUME_SLOTS = ['{model}', '{effort}', '{conversation}'];
export function resumeTail(settings, runner) {
  const slots = runnerTemplate(settings, runner, 'resume').match(/(?<!\$)\{\w+\}/g) ?? [];
  const unknown = [...new Set(slots)].filter(slot => !RESUME_SLOTS.includes(slot));
  if (unknown.length) throw new Error(`${runner}.resume 틀에 쓸 수 없는 자리가 있다: ${unknown.join('·')} (${RESUME_SLOTS.join('·')}만 쓴다)`);
  return tailOf(settings, runner, 'resume');
}
export function tailOf(settings, runner, key) {
  const resume = runnerTemplate(settings, runner, key);
  const sentinel = template => commandWords(fillTemplate(template, {model: SENTINEL.model, effort: SENTINEL.effort,
    conversation: SENTINEL.conversation, prompt: 'P', cwd: '/'}));
  const spawnWords = sentinel(settings.runners[runner].spawn), resumeWords = sentinel(resume);
  if (!spawnWords || !resumeWords || resumeWords.length <= spawnWords.length
    || spawnWords.some((word, i) => resumeWords[i] !== word)) {
    throw new Error(`${runner}.${key} 틀은 spawn 틀 뒤에 대화 인자를 붙인 모양이어야 한다`);
  }
  const tail = resumeWords.slice(spawnWords.length);
  if (tail.filter(word => word.includes(SENTINEL.conversation)).length !== 1) {
    throw new Error(`${runner}.${key} 꼬리에는 {conversation}이 정확히 한 번 있어야 한다`);
  }
  return tail;
}

const slotMatches = (word, templateWord, mark = SENTINEL.conversation) => templateWord.includes(mark)
  ? word.length > templateWord.length - mark.length
    && word.startsWith(templateWord.slice(0, templateWord.indexOf(mark)))
    && word.endsWith(templateWord.slice(templateWord.indexOf(mark) + mark.length))
  : word === templateWord;

const slotValue = (word, templateWord, mark = SENTINEL.conversation) => word.slice(templateWord.indexOf(mark),
  word.length - (templateWord.length - templateWord.indexOf(mark) - mark.length));

// spawn 틀의 한 자리(모델 또는 강도). 옵션 이름을 코드에 두지 않으려고 틀을 표식 값으로 채워 읽는다(tailOf와 같은 방식).
// 값 낱말이 옵션 꼴(-로 시작)이 아니면 틀에서 그 앞에 있는 낱말이 옵션 이름(lead)이고, 옵션 꼴이면 `--이름=값` 한 낱말이다.
function templateSlot(runner, template, key) {
  const mark = SENTINEL[key];
  const at = template.flatMap((word, i) => word.includes(mark) ? [i] : []);
  if (!at.length) return null;
  const word = template[at[0]];
  if (at.length > 1 || word.split(mark).length !== 2) throw new Error(`${runner}.spawn 틀에 ${key} 자리가 여러 번 있어 자리를 정할 수 없다`);
  const other = SENTINEL[key === 'model' ? 'effort' : 'model'];
  if (word.includes(other)) throw new Error(`${runner}.spawn 틀의 한 낱말에 모델과 강도 자리가 함께 있어 자리를 가를 수 없다`);
  const lead = word.startsWith('-') ? null : template[at[0] - 1];
  if (lead !== null && !lead?.startsWith('-')) throw new Error(`${runner}.spawn 틀의 ${key} 자리 앞에 옵션 이름이 없어 자리를 정할 수 없다`);
  return {word, mark, lead};
}
// 걷기 결과의 **옵션 자리**에서만 찾는다: 틀의 옵션 이름과 같고 그 값 낱말이 틀의 값 모양과 맞는 옵션.
// 다른 옵션의 값 자리에 있는 낱말은 걷기에서 옵션으로 나오지 않으므로 후보가 아니다(PR #362 재검수 N2).
const slotHits = (words, options, slot) => options.filter(option => slot.lead === null
  ? option.inline && slotMatches(words[option.at], slot.word, slot.mark)
  : !option.inline && option.name === slot.lead && option.valueAt != null && slotMatches(words[option.valueAt], slot.word, slot.mark));
const slotWordAt = option => option.valueAt ?? option.at;
const WALK_REASONS = {'unknown-runner': '옵션 표가 없는 실행기', 'unknown-option': '카단이 모르는 옵션',
  'bare-word': '옵션 자리가 아닌 낱말(하위 명령·첫 프롬프트 등)', 'double-dash': '`--` 뒤 입력'};
function walkOrThrow(words) {
  const walked = walkKnownOptions(words.map(shellWord).join(' '));
  if (!walked.ok) {
    throw new Error(`마지막 시작 명령을 끝까지 해석하지 못했다(${WALK_REASONS[walked.reason]}: ${walked.word}) — `
      + '모델 자리를 확실히 가릴 수 없어 바꾸지 않는다');
  }
  return walked.options;
}

// restart --model-from-settings: 명령에서 모델·강도 자리의 **값만** 바꾼다(2026-11-10, PR #362 재검수 N1·N2).
// command는 평소 restart 명령(옛 명령 + 현재 대화의 resume 꼬리)이다. 꼬리를 뗀 낱말을 conversation-ref의 옵션 표로
// 처음부터 끝까지 걸어 옵션과 값을 가른 뒤, 옵션 자리에서만 모델·강도 자리를 찾는다. 끝까지 해석되지 않으면 바꾸지 않는다.
// 실행 파일·다른 옵션과 그 값·낱말 순서·권한 옵션의 있고 없음은 건드리지 않는다.
// - 모델 자리는 정확히 1번, 찾은 값이 expectModel(시작 기록에서 읽은 모델)과 같아야 한다.
// - 강도 자리는 0번 또는 1번. effort 값이 있고 자리가 있으면 값을 바꾸고, 자리가 없으면 틀의 강도 낱말을 모델 자리의 값 바로 뒤에 넣는다
//   (옵션과 그 값이 끝난 자리라 다른 옵션과 값 사이를 가르지 않는다. 틀에 강도 자리가 없는 실행기는 넣지 않는다).
//   effort 값이 없으면 옛 강도 자리는 그대로 둔다.
// - 바꾼 뒤 같은 걷기로 다시 해석해, 옵션 자리가 옛 것과 같고(넣은 강도 자리만 예외) 모델·강도 값 말고 모든 낱말이 같은지 확인한다.
// 돌려주는 값: {command, previous: {model, effort(없으면 null)}}.
export function swapModelSlots(settings, runner, command, {model, effort, expectModel}) {
  const all = commandWords(command), tail = resumeTail(settings, runner);
  const template = commandWords(fillTemplate(runnerTemplate(settings, runner, 'spawn'),
    {model: SENTINEL.model, effort: SENTINEL.effort, conversation: SENTINEL.conversation, prompt: 'P', cwd: '/'}));
  if (!all || all.length <= tail.length || !template) throw new Error(`명령 또는 ${runner}.spawn 틀을 낱말로 읽을 수 없다`);
  const words = all.slice(0, -tail.length);
  const options = walkOrThrow(words);
  const modelSlot = templateSlot(runner, template, 'model'), effortSlot = templateSlot(runner, template, 'effort');
  if (!modelSlot) throw new Error(`${runner}.spawn 틀에 {model} 자리가 없다`);
  const modelHits = slotHits(words, options, modelSlot), effortHits = effortSlot ? slotHits(words, options, effortSlot) : [];
  if (modelHits.length !== 1)
    throw new Error(`마지막 시작 명령에서 모델 자리를 ${modelHits.length}번 찾았다(정확히 1번이어야 한다) — 설정 틀과 다른 꼴이라 모델을 바꾸지 않는다`);
  if (effortHits.length > 1) throw new Error(`마지막 시작 명령에서 강도 자리를 ${effortHits.length}번 찾았다 — 어느 것을 바꿀지 정할 수 없다`);
  const modelAt = slotWordAt(modelHits[0]), effortAt = effortHits.length ? slotWordAt(effortHits[0]) : -1;
  const previous = {model: slotValue(words[modelAt], modelSlot.word, modelSlot.mark),
    effort: effortAt >= 0 ? slotValue(words[effortAt], effortSlot.word, effortSlot.mark) : null};
  if (previous.model !== expectModel)
    throw new Error(`모델 자리에서 읽은 값(${previous.model})이 시작 기록의 모델(${expectModel})과 다르다 — 자리를 잘못 짚었을 수 있어 바꾸지 않는다`);
  const next = [...words];
  next[modelAt] = modelSlot.word.replace(modelSlot.mark, model);
  let inserted = [];
  if (effort && effortAt >= 0) next[effortAt] = effortSlot.word.replace(effortSlot.mark, effort);
  else if (effort && effortSlot) {
    inserted = [...(effortSlot.lead === null ? [] : [effortSlot.lead]), effortSlot.word.replace(effortSlot.mark, effort)];
    next.splice(modelAt + 1, 0, ...inserted);
  }
  assertOnlySlotsChanged({before: words, after: next, options, changed: [modelAt, effortAt], insertAt: modelAt + 1, inserted});
  return {command: [...next, ...all.slice(-tail.length)].map(shellWord).join(' '), previous};
}

// 바꾼 명령을 같은 걷기로 다시 해석해 스스로 확인한다. 넣은 강도 낱말을 빼면 낱말 수·옵션 자리(이름·위치·값 위치)가 옛 것과 같고,
// 모델·강도 값 낱말 말고는 모든 낱말이 같아야 한다. 넣은 강도는 새 걷기에서 옵션 자리 하나로 읽혀야 한다.
function assertOnlySlotsChanged({before, after, options, changed, insertAt, inserted}) {
  const differ = () => { throw new Error('모델·강도 말고 다른 낱말이나 옵션 자리가 달라진다 — 바꾸지 않는다'); };
  const again = walkOrThrow(after);
  const back = at => at >= insertAt + inserted.length ? at - inserted.length : at;
  const isInserted = at => at >= insertAt && at < insertAt + inserted.length;
  if (inserted.length && !again.some(option => option.at === insertAt
    && (option.valueAt ?? option.at) === insertAt + inserted.length - 1)) differ();
  const rest = again.filter(option => !isInserted(option.at));
  if (rest.length !== options.length || after.length !== before.length + inserted.length) differ();
  rest.forEach((option, i) => {
    const old = options[i];
    if (option.name !== old.name || option.inline !== old.inline || back(option.at) !== old.at
      || (option.valueAt == null ? old.valueAt != null : back(option.valueAt) !== old.valueAt)) differ();
  });
  after.forEach((word, at) => {
    if (!isInserted(at) && !changed.includes(back(at)) && word !== before[back(at)]) differ();
  });
}

// 마지막 시작 명령에서 대화 인자만 바꿔 다시 연다: 꼬리가 이미 붙어 있으면(이전 restart) 떼고, 새 ID로 붙인다.
// 대화를 가리키는 다른 인자(fork·--continue 등)가 남으면 같은 대화를 보장할 수 없어 거절한다.
export function rebuildResumeCommand(settings, runner, oldCmd, conversation) {
  if (!CONVERSATION_ID.test(String(conversation))) throw new Error('대화 ID 형식이 안전하지 않다');
  const tail = resumeTail(settings, runner);
  // 카단이 붙인 --no-alt-screen은 꼬리 비교 앞에서 떼고, 호출자가 다시 붙인다(inline-screen.mjs).
  const words = commandWords(typeof oldCmd === 'string' ? oldCmd.trim() : oldCmd)?.filter(word => word !== INLINE_FLAG);
  if (!words?.length) throw new Error('마지막 시작 명령을 읽을 수 없다(셸 결합·주석·확장이 있다)');
  // 이전 restart·서버 복원이 붙인 resume 꼬리는 명령 어디에 있든, 판정 해석기(conversation-ref)가 대화 지정으로 본 자리가
  // 정확히 하나이고 표의 꼬리와 같은 모양이면 떼고, 현재 대화의 resume 꼬리를 끝에 붙인다. 옵션 값 안의 낱말은 해석기가 건너뛴다.
  // 대화 ID 자리는 CONVERSATION_ID를 통과해야 한다. 갈라 연(fork) 꼬리도 명령 어디에 있든(adopt는 그 뒤에 모델·강도·권한 옵션을
  // 붙인다) 표의 fork 꼬리와 같은 모양이 한 벌이고, 해석기가 본 대화 지정이 모두 그 한 벌 안에 있을 때만 뗀다.
  // 쌍과 떨어진 fork 표시, 한 벌 밖의 다른 지정(resume 하나 더·continue·값 없는 resume), 표와 다른 꼴은 떼지 않고 아래에서 거절한다.
  const reject = why => { throw new Error(`마지막 시작 명령에 대화 지정(resume·fork·continue)이 ${why} — 같은 대화를 보장할 수 없다`); };
  const fits = (at, candidate) => at >= 0 && at + candidate.length <= words.length
    && candidate.every((word, i) => slotMatches(words[at + i], word)
      && (!word.includes(SENTINEL.conversation) || CONVERSATION_ID.test(slotValue(words[at + i], word))));
  const {offset, items} = conversationDesignations(words.map(shellWord).join(' '));
  const slot = item => offset + item.at;
  let base = words;
  const fork = settings.runners[runner].fork ? tailOf(settings, runner, 'fork') : null;
  const forkStarts = fork ? items.filter(item => item.kind === 'pair' && fits(slot(item), fork)).map(slot) : [];
  const forkAt = forkStarts.length === 1 ? forkStarts[0] : -1;
  if (forkAt >= 0 && items.every(item => slot(item) >= forkAt && slot(item) + item.length <= forkAt + fork.length)) {
    base = [...words.slice(0, forkAt), ...words.slice(forkAt + fork.length)];
  } else if (items.length > 1) reject('둘 이상 있다');
  else if (items.length === 1) {
    const [item] = items;
    if (item.kind !== 'pair' || !fits(slot(item), tail)) reject('이미 있고 표의 resume 꼬리와 다르다');
    base = [...words.slice(0, slot(item)), ...words.slice(slot(item) + tail.length)];
  }
  if (base.includes('--')) reject('이미 있고 `--` 뒤 입력이 남아 위치를 옮길 수 없다');
  if (conversationOf(base.map(shellWord).join(' ')).conversationMode !== 'new') {
    throw new Error('마지막 시작 명령에 대화 지정(resume·fork·continue)이 이미 있고 표의 resume 꼬리와 다르다 — 같은 대화를 보장할 수 없다');
  }
  const next = [...base, ...tail.map(word => word.replace(SENTINEL.conversation, conversation))];
  const result = next.map(shellWord).join(' ');
  const check = conversationOf(result);
  if (check.conversationMode !== 'resume' || check.conversationRef !== conversation) reject('다시 만든 명령에서 현재 대화로 읽히지 않는다');
  return result;
}

// adopt처럼 "새로 여는" 명령을 표의 resume 틀로 만든다(2026-11-24 PR #481 검수). 틀은 resumeTail과 같은 검사를 거치므로
// spawn 틀 뒤에 대화 인자를 붙인 모양이 아니거나 낱말로 읽을 수 없는 틀(닫히지 않은 따옴표 등)은 던진다.
// 틀을 낱말로 읽어 자리 표식만 실제 값으로 바꾸고 shellWord로 다시 묶는다 — 틀 작성자가 자리에 친 따옴표가 값에 겹쳐 남지 않고,
// 값 안의 글자(예: 모델 `x[1m]`)는 셸이 파일 이름 패턴으로 읽지 않게 필요한 때만 따옴표로 감싼다.
// 틀에 {effort} 자리가 없으면 강도는 `--effort <값>`으로 뒤에 덧붙인다(effort가 있을 때만). {model} 자리는 정확히 한 번 있어야 한다.
export function resumeCommandFromTable(settings, runner, {model, effort, conversation}) {
  resumeTail(settings, runner);
  const words = commandWords(fillTemplate(runnerTemplate(settings, runner, 'resume'),
    {model: SENTINEL.model, effort: SENTINEL.effort, conversation: SENTINEL.conversation}));
  const count = mark => words.filter(word => word.includes(mark)).length;
  if (count(SENTINEL.model) !== 1) throw new Error(`${runner}.resume 틀에는 {model}이 정확히 한 번 있어야 한다`);
  const hasEffortSlot = count(SENTINEL.effort) > 0;
  const values = {[SENTINEL.model]: model, [SENTINEL.effort]: effort ?? '', [SENTINEL.conversation]: conversation};
  const filled = words.map(word => word.replace(/KADANMODEL|KADANEFFORT|KADANCONVERSATION/g, mark => values[mark]));
  return [...filled, ...(effort && !hasEffortSlot ? ['--effort', effort] : [])].map(shellWord).join(' ');
}

// 모델 목록 명령의 표준 출력: 줄마다 첫 낱말이 모델 id다. 이름 규칙에 맞지 않는 줄·빈 줄·중복은 버린다.
// 나머지 글(탭 뒤 표시 이름 등)은 사람이 보는 이름으로만 돌려준다.
export function parseModelList(stdout) {
  const seen = new Map();
  for (const line of String(stdout ?? '').split('\n')) {
    const [id, ...rest] = line.trim().split(/\s+/);
    if (id && NAME_PATTERN.test(id) && !seen.has(id)) seen.set(id, rest.join(' '));
  }
  return [...seen].map(([model, name]) => ({model, name}));
}

// ---- 대화 ID 찾기: 일반 함수 둘 ----

export function checkConversationSpec(spec) {
  if (!spec || typeof spec !== 'object' || !CONVERSATION_KINDS.includes(spec.kind))
    throw new Error(`conversation.kind는 ${CONVERSATION_KINDS.join('|')}`);
  if (spec.kind === 'open-file') {
    if (typeof spec.pattern !== 'string') throw new Error('conversation.pattern(정규식 글) 필요');
    if (new RegExp(`${spec.pattern}|`).exec('').length !== 2) throw new Error('conversation.pattern에는 캡처 그룹이 정확히 하나 있어야 한다');
    // evidence: 저장 여부와 무관하게 대화 ID를 드러내는 다른 파일(lock 등)의 정규식들. 서로 다른 ID가 보이면 거절한다.
    for (const extra of spec.evidence ?? [])
      if (typeof extra !== 'string' || new RegExp(`${extra}|`).exec('').length !== 2) throw new Error('conversation.evidence 항목에는 캡처 그룹이 정확히 하나 있어야 한다');
  } else {
    if (typeof spec.path !== 'string' || !spec.path.includes('{pid}')) throw new Error('conversation.path에는 {pid}가 있어야 한다');
    if (typeof spec.field !== 'string' || !spec.field) throw new Error('conversation.field 필요');
    for (const [key, value] of Object.entries(spec.match ?? {}))
      if (typeof value !== 'string') throw new Error(`conversation.match.${key}는 글이어야 한다`);
  }
  if (spec.stored != null && (typeof spec.stored !== 'string' || !spec.stored.includes('{conversation}')))
    throw new Error('conversation.stored에는 {conversation}이 있어야 한다');
  return spec;
}

function expandHome(value, homeDir) {
  return value.startsWith('~/') ? path.join(homeDir, value.slice(2)) : value;
}

// open-file의 pattern·evidence 정규식이 `^~/`로 시작하면 그 자리를 사용자 홈 폴더(글자 그대로)로 바꾼다(stored·path의 `~/`와 같은 뜻).
// 표에 개인 경로를 적지 않고도 "홈 아래 이 폴더의 파일만"으로 고정할 수 있다. 그렇게 시작하지 않는 정규식은 글자 하나 바뀌지 않는다.
const HOME_ANCHOR = '^~/';
function homePattern(pattern, homeDir) {
  if (!pattern.startsWith(HOME_ANCHOR)) return pattern;
  return `^${homeDir.replace(/\/+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/${pattern.slice(HOME_ANCHOR.length)}`;
}

// 경로 한 칸(세그먼트)에만 `*`를 허용하는 찾기. 맞는 경로를 모두 돌려준다(없으면 빈 배열).
// 비용: `*` 칸마다 폴더 나열 1번 + 그 뒤 칸에서 후보마다 존재 확인 1번(후보 수 = 그 폴더의 항목 수).
// strict: "없음이 확정"(ENOENT·ENOTDIR)만 없음으로 본다. 하나도 찾지 못했는데 그 밖의 오류(권한 없음 등)로 보지 못한
// 자리가 있으면 처음 만난 그 오류를 그대로 던진다 — 부르는 쪽이 "없음"과 "확인 못 함"을 가른다. 하나라도 찾으면 던지지 않는다.
// 기본(strict 아님)은 모든 오류를 없음으로 삼는다.
const ABSENT = new Set(['ENOENT', 'ENOTDIR']);
export function globPaths(pattern, {strict = false} = {}) {
  let current = ['/'], blocked = null;
  const missed = error => { if (strict && !ABSENT.has(error?.code)) blocked ??= error; };
  for (const segment of pattern.split('/').filter(Boolean)) {
    const next = [];
    for (const dir of current) {
      if (!segment.includes('*')) {
        const full = path.join(dir, segment);
        if (!strict) { if (fs.existsSync(full)) next.push(full); continue; }
        try { fs.statSync(full); next.push(full); } catch (error) { missed(error); }
        continue;
      }
      const quoted = segment.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'));
      const re = new RegExp(`^${quoted.join('[^/]*')}$`);
      let names = [];
      try { names = fs.readdirSync(dir); } catch (error) { missed(error); /* 없는 폴더는 후보 없음 */ }
      for (const name of names) if (re.test(name)) next.push(path.join(dir, name));
    }
    if (!next.length) {
      if (blocked) throw blocked;
      return [];
    }
    current = next;
  }
  return current;
}
// 경로 한 칸(세그먼트)에만 `*`를 허용하는 존재 확인.
export const existsWithGlob = pattern => globPaths(pattern).length > 0;
// 엄격한 존재 확인: 없음이 확정일 때만 false다. 권한 오류처럼 확인하지 못했으면 던진다(globPaths strict).
export const existsWithGlobStrict = pattern => globPaths(pattern, {strict: true}).length > 0;
// 위와 같되 일반 파일만 센다(비서 복원 — 대화 파일 자리에 폴더가 있으면 대화가 아니다).
export const existsFileWithGlobStrict = pattern => globPaths(pattern, {strict: true}).some(file => fs.statSync(file).isFile());

// 대화가 아직 없어서(첫 입력 전·미저장) 못 찾은 거절에만 conversationAbsent 표시를 단다. 여러 개·형식 불일치 같은 다른 거절과
// 가르려는 것이고(방금 띄운 비서의 kadan up 안내가 쓴다), 문구와 거절 자체는 그대로다.
const notYet = message => Object.assign(new Error(message), {conversationAbsent: true});
// 하나로 확정하지 못한 거절에 그때 본 대화 번호 묶음(seenConversations)을 실어 준다. 문구와 거절 자체는 그대로다.
// 쓰는 곳: 밖에서 대화 번호로 가리킨 kadan take가 "이 역할이 연 흔적 가운데 그 번호가 있는가"를 가른다(solo-guard.mjs soloTakeConflict).
const withSeen = (error, seen) => Object.assign(error, {seenConversations: [...new Set(seen)].filter(id => typeof id === 'string')});

// deps: pids, openFiles(), readJson(경로), processStartedAt(pid)(Unix ms), tmuxLocation, homeDir, exists(패턴)
// 0개·여러 개·형식 불일치는 모두 거절한다. "가장 최근" 같은 추측은 없다.
export function findConversation(spec, deps) {
  checkConversationSpec(spec);
  const homeDir = deps.homeDir ?? os.homedir();
  let id;
  if (spec.kind === 'open-file') {
    const re = new RegExp(homePattern(spec.pattern, homeDir));
    const files = deps.openFiles();
    const ids = [...new Set(files.map(file => re.exec(file)?.[1]).filter(Boolean))];
    const seen = new Set(ids);
    for (const extra of spec.evidence ?? []) for (const file of files) { const hit = new RegExp(homePattern(extra, homeDir)).exec(file)?.[1]; if (hit) seen.add(hit); }
    if (seen.size > 1) throw withSeen(new Error(`본체 사슬이 서로 다른 대화 ${seen.size}개의 흔적을 열고 있어 하나로 확정할 수 없다`), seen);
    if (ids.length === 0) throw withSeen(notYet('이 역할이 열어 둔 대화 파일이 없다 — 첫 입력 전이거나 아직 저장되지 않았다'), seen);
    if (ids.length > 1) throw withSeen(new Error(`열린 대화 파일이 ${ids.length}개라 하나로 확정할 수 없다`), seen);
    id = ids[0];
  } else {
    const found = [];
    for (const pid of deps.pids) {
      const file = expandHome(spec.path.replaceAll('{pid}', pid), homeDir);
      // 수정 시각을 내용보다 먼저 본다: 읽는 사이 파일이 바뀌면 옛 내용에 새 시각이 붙어 낡은 파일 막기를 지나간다.
      // 시각을 못 봤는데 내용이 읽히면(그 사이 생긴 파일) mtime이 없어 아래에서 거절한다.
      let mtime, json;
      try { mtime = fs.statSync(file).mtimeMs; } catch { /* 없는 파일이면 아래 읽기도 실패해 건너뛴다 */ }
      try { json = deps.readJson(file); } catch { continue; }
      if (json && typeof json === 'object') found.push({mtime, json, pid});
    }
    if (found.length === 0) throw notYet('이 역할의 프로세스에 묶인 대화 정보 파일이 없다');
    if (found.length > 1) throw withSeen(new Error(`대화 정보 파일이 ${found.length}개라 하나로 확정할 수 없다`), found.map(item => item.json[spec.field]));
    const {json, mtime, pid} = found[0];
    let startedAt;
    try { startedAt = deps.processStartedAt(pid); }
    catch { throw new Error('프로세스 시작 시각을 확인할 수 없다 — 기존 세션을 끄지 않는다'); }
    if (!Number.isFinite(startedAt) || startedAt <= 0) {
      throw new Error('프로세스 시작 시각을 확인할 수 없다 — 기존 세션을 끄지 않는다');
    }
    // ps lstart가 초 아래를 버리므로 같은 초는 허용한다. 이전 초의 파일은 재사용 PID의 낡은 파일이다.
    if (!Number.isFinite(mtime) || Math.floor(mtime / 1000) < Math.floor(startedAt / 1000)) {
      throw new Error('낡은 대화 정보 파일이다 — 현재 프로세스가 시작되기 전에 쓰였다');
    }
    for (const [key, template] of Object.entries(spec.match ?? {})) {
      if (!Object.hasOwn(json, key)) continue;
      const expected = template.replaceAll('{tmux}', deps.tmuxLocation ?? '');
      if (typeof json[key] !== 'string' || json[key] !== expected)
        throw new Error(`대화 정보 파일의 ${key} 값이 이 역할의 자리와 다르거나 없다 — 다른 세션의 대화일 수 있다`);
    }
    id = json[spec.field];
    if (typeof id !== 'string') throw new Error(`대화 정보 파일에 ${spec.field} 값이 없다`);
  }
  if (!CONVERSATION_ID.test(id)) throw new Error('찾은 대화 ID 형식이 안전하지 않다');
  // 권한 오류처럼 확인하지 못한 것은 "아직 없음"이 아니다. 거절은 같고 문구만 가른다(conversationAbsent를 달지 않는다).
  let stored = true;
  try { if (spec.stored) stored = (deps.exists ?? existsWithGlobStrict)(expandHome(spec.stored.replaceAll('{conversation}', id), homeDir)); }
  catch { throw withSeen(new Error('대화 폴더를 읽지 못해 확인할 수 없다 — 기존 세션을 끄지 않는다'), [id]); }
  if (!stored)
    throw withSeen(notYet('다시 열 대화가 아직 저장되지 않았다(첫 입력 전일 수 있다) — 기존 세션을 끄지 않는다'), [id]);
  return id;
}

// 저장된 대화가 지금도 남아 있는가(꺼진 역할을 다시 열기 전 확인). 표에 stored 칸이 없는 실행기는 확인할 수 없어 null이다.
// false는 "없음이 확정"일 때만이다. 권한 오류처럼 확인하지 못했으면 던진다 — 부르는 쪽(깨우기·재우기 판정)이
// "확인 필요"(wake-check-failed, check: stored)로 가른다(2026-12-04 검수 1f9d86d2-1).
export function conversationStored(spec, id, {homeDir = os.homedir(), exists = existsWithGlobStrict} = {}) {
  const pattern = storedPattern(spec, id, homeDir);
  return pattern === null ? null : Boolean(exists(pattern));
}
// 그 대화의 저장 경로 틀(`*`가 남아 있을 수 있다). 표에 stored 칸이 없는 실행기는 null.
export function storedPattern(spec, id, homeDir = os.homedir()) {
  return spec?.stored ? expandHome(spec.stored.replaceAll('{conversation}', id), homeDir) : null;
}
