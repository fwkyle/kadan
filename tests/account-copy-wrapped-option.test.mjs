import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {autoCopyAccount} from '../src/account-copy.mjs';
import {accountCopyConfirm, accountSwitchDialog, choiceDialog, dialogSample} from '../src/choice-dialog.mjs';
import * as S from './fixtures/choice-dialog-screens.mjs';

// 좁은 창(폭 80)에서 계정 창의 `Copy to …`·4번째 줄이 다음 줄로 접힌 화면 (2026-12-08 실측). 계정은 가짜다.
// 접힌 줄은 이어 붙여 읽되, 이은 글이 창의 두 계정으로 쓴 줄과 줄 전체로 같을 때만 누른다. 기대값 W1~W12는 카드 표의 ID.
const HOME = process.env.KADAN_HOME;
// 2라운드 기준 고정: 이어 붙이기는 두 계정이 모두 이메일 꼴일 때만 한다(실측도 이메일). 시험의 계정은 가짜 이메일이다.
const STARTED = 'first-user@example.test', NOW = 'second-user@example.test', OTHER = 'third-user@example.test';
const dialog = (o = {}) => S.accountDialog({started: STARTED, now: NOW, ...o});
const options4 = (o = {}) => S.accountOptions4({from: STARTED, to: NOW, ...o});
const copyConfirm = (o = {}) => S.copyConfirm({account: NOW, ...o});
const COPY = `Copy to ${NOW} and continue`;
const REMEMBER = S.rememberOption(STARTED, NOW);
const FOUR = options4();
const HEAD = "Continue, and don't ask again for";
const REMEMBER_FOLD = [`${HEAD} ${STARTED} →`, NOW];
const COPY_FOLD = ['Copy to', `${NOW} and continue`];
const IDLE = '⏺ 이어서 진행합니다.\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on';

// 확인 창을 좁은 폭으로 접는다: title 제목을 둘째 줄로, body 본문 문장을 여러 줄로.
const foldConfirm = (text, {title = false, body = false} = {}) => {
  let out = text;
  if (title) out = out.replace(/^(  (?:Continue this session as|Copy this session to)) (.*\?)$/mu, '$1\n  $2');
  if (body) {
    out = out.replace('shares its history, including', 'shares its history,\n  including');
    out = out.replace('read, with', 'read,\n  with');
  }
  return out;
};

// 가짜 Claude: 계정 창(접힌 선택지) → 선택지에서 Enter → 그 선택의 확인 창 → Continue에서 Enter → 입력창.
function claude({options = FOUR, marked = 3, folds = {3: REMEMBER_FOLD}, foldIndent, started = STARTED, now = NOW,
  confirmFold = {}, confirm = {}, onKey = null, render = null, confirmRender = null} = {}) {
  const p = {stage: 'account', options, marked, confirmMarked: 1, kind: null, keys: [], entered: [], started, now};
  const screen = () => {
    if (p.stage === 'account') {
      const text = dialog({options: p.options, marked: p.marked, started: p.started, now: p.now,
        folds: typeof folds === 'function' ? folds(p) : folds, foldIndent});
      return render ? render(text) : text;
    }
    if (p.stage === 'confirm') {
      const text = p.kind === 'remember'
        ? S.rememberConfirm({marked: p.confirmMarked, account: p.now, from: p.started, to: p.now, ...confirm})
        : copyConfirm({marked: p.confirmMarked, account: p.now});
      return confirmRender ? confirmRender(foldConfirm(text, confirmFold)) : foldConfirm(text, confirmFold);
    }
    return IDLE;
  };
  const press = name => {
    p.keys.push(name);
    const list = p.stage === 'account' ? p.options : ['Continue', 'Go Back'];
    const at = p.stage === 'account' ? 'marked' : 'confirmMarked';
    if (name === 'Down') p[at] = Math.min(list.length - 1, p[at] + 1);
    else if (name === 'Up') p[at] = Math.max(0, p[at] - 1);
    else {
      p.entered.push(list[p[at]]);
      if (p.stage === 'account') {
        p.kind = list[p[at]].startsWith('Continue, ') ? 'remember' : 'copy';
        p.stage = 'confirm';
      } else p.stage = 'done';
    }
    onKey?.(p, name);
  };
  const deps = {home: HOME, read: () => screen(), sleep: async () => {}, now: () => 0, armMs: 0, settleMs: 0,
    paneLive: () => true, key: (name, verify) => { verify(); press(name); }};
  return Object.assign(p, {screen, deps});
}
const run = (pane, extra = {}) => autoCopyAccount({...pane.deps, ...extra});
const blocked = async (pane, reason = 'footer-unknown', choice = 'remember') => {
  const result = await run(pane, {choice});
  assert.deepEqual([result.result, result.reason, result.keys, pane.keys], ['skipped', reason, [], []]);
};
// 선택지 줄 수·들여쓰기가 어긋나 계정 창 모양 자체가 안 읽히는 화면: 누르지 않고(키 0개) 그 주기에 알린다(원칙 E의 shape-unknown).
const notRead = async (pane, choice = 'remember') => {
  const result = await run(pane, {choice});
  assert.equal(result.result === 'accepted', false);
  assert.deepEqual([result.keys, pane.keys], [[], []]);
  assert.ok(['footer-unknown', 'shape-unknown'].includes(result.reason), result.reason);
};

test('판독: 접힌 4번째·Copy 줄을 선택지 한 개로 읽는다 — 넓은 폭 화면과 같은 선택지·지문, 번호는 선택지 단위', () => {
  const wide = accountSwitchDialog(dialog({options: FOUR, marked: 3}));
  for (const marked of [0, 1, 2, 3]) {
    const folds = {2: COPY_FOLD, 3: REMEMBER_FOLD};
    const folded = accountSwitchDialog(dialog({options: FOUR, marked, folds}));
    assert.deepEqual([folded.strict, folded.wrapped, folded.marked, folded.options, folded.remember, folded.copy.index],
      [true, true, marked, FOUR, {index: 3}, 2]);
    assert.equal(folded.fingerprint, accountSwitchDialog(dialog({options: FOUR, marked})).fingerprint);
  }
  assert.equal(wide.wrapped, false);
});

test('W1 실측 80칸: 4번째가 `… →` / `<to>`로 접힘, 커서 4번째 → strict, Enter만으로 accepted/remember-continue', async () => {
  const pane = claude();
  assert.equal(accountSwitchDialog(pane.screen()).strict, true);
  const result = await run(pane);
  assert.deepEqual([result.result, result.reason, result.keys],
    ['accepted', 'remember-continue', ['Enter', 'Up', 'Enter']]);
  assert.deepEqual(pane.entered, [REMEMBER, 'Continue']);
});

test('W2 W1과 같되 커서 Exit → 화면 줄이 아니라 선택지 단위로 아래 3번 → 4번째', async () => {
  const pane = claude({marked: 0});
  assert.equal(pane.screen().split('\n').filter(line => /^ {4}\S|^ {2}[❯ ] \S/u.test(line)).length, 5);
  const result = await run(pane);
  assert.deepEqual([result.result, result.keys], ['accepted', ['Down', 'Down', 'Down', 'Enter', 'Up', 'Enter']]);
  assert.deepEqual(pane.entered, [REMEMBER, 'Continue']);
});

test('W3 Copy 줄이 `Copy to` / `<주소> and continue`로 접힘 → 선택지 3개 창과 4개 창 모두 Copy를 고른다', async () => {
  const three = claude({options: ['Exit Claude Code', 'Change login', COPY], marked: 0, folds: {2: COPY_FOLD}});
  const first = await run(three);
  assert.deepEqual([first.result, first.reason, first.keys],
    ['accepted', 'copy-continue', ['Down', 'Down', 'Enter', 'Up', 'Enter']]);
  assert.deepEqual(three.entered, [COPY, 'Continue']);
  for (const marked of [0, 3]) {
    const four = claude({marked, folds: {2: COPY_FOLD, 3: REMEMBER_FOLD}});
    const second = await run(four, {choice: 'copy'});
    assert.deepEqual([second.result, second.reason], ['accepted', 'copy-continue'], String(marked));
    assert.deepEqual(four.entered, [COPY, 'Continue']);
  }
});

test('W4 이어 붙인 줄의 계정(from·to·Copy 계정)이 창과 다르면 키 0개 — 4번째는 footer-unknown, 안 접힌 줄은 기존 이유', async () => {
  const folds = [
    {options: options4({from: OTHER}), folds: {3: [`${HEAD} ${OTHER} →`, NOW]}},
    {options: options4({to: OTHER}), folds: {3: [`${HEAD} ${STARTED} →`, OTHER]}},
    {options: options4({from: NOW, to: STARTED}), folds: {3: [`${HEAD} ${NOW} →`, STARTED]}},
    {options: ['Exit Claude Code', 'Change login', `Copy to ${OTHER} and continue`], marked: 0,
      folds: {2: ['Copy to', `${OTHER} and continue`]}},
  ];
  for (const [i, spec] of folds.entries()) {
    for (const choice of ['copy', 'remember']) {
      const pane = claude({marked: 0, ...spec});
      const dialog = accountSwitchDialog(pane.screen());
      assert.equal(dialog.strict, false, `${i} ${choice}`);
      await blocked(pane, 'footer-unknown', choice);
    }
  }
  // 같은 어긋남이 한 줄이면 지금처럼 continue-account-mismatch(안 접힌 줄은 이 변경 밖).
  await blocked(claude({options: options4({to: OTHER}), folds: {}}), 'continue-account-mismatch');
});

// 이유는 main(이 변경 전)과 같다: 4번째 접힘은 계정 창으로 읽혀 footer-unknown, Copy 접힘은 선택지 목록이 끊겨
// 바닥 줄이 3줄이 되어 계정 창 모양 자체가 안 읽힌다(unrecognized/shape-unknown). 둘 다 키 0개.
test('W5 연속 줄의 들여쓰기가 한 칸 더·덜이면 차단 — 4번째 접힘은 footer-unknown, Copy 접힘은 shape-unknown(main과 같음)', async () => {
  for (const foldIndent of ['   ', '     ', '  ', '      ']) {
    for (const marked of [0, 3]) {
      const label = `${foldIndent.length} ${marked}`;
      const remember = claude({marked, folds: {3: REMEMBER_FOLD}, foldIndent});
      assert.equal(accountSwitchDialog(remember.screen()).strict, false, label);
      await blocked(remember, 'footer-unknown');
      const copy = claude({marked, folds: {2: COPY_FOLD}, foldIndent});
      assert.equal(accountSwitchDialog(copy.screen()), null, label);
      const result = await run(copy, {choice: 'copy'});
      assert.deepEqual([result.result, result.reason, result.keys, copy.keys],
        ['unrecognized', 'shape-unknown', [], []], label);
    }
  }
});

test('W6 연속 줄이 아는 꼴이 아닌 글이면 차단 — 접힌 줄에 글이 더 붙거나, 이미 끝난 줄 뒤에 글이 오거나, 모르는 글뿐일 때', async () => {
  const cases = {
    '4번째 to 뒤에 글': {3: [`${HEAD} ${STARTED} →`, `${NOW} extra words`]},
    '4번째 끝난 줄 뒤에 글': {3: [REMEMBER, 'extra words']},
    '4번째 모르는 글': {3: [`${HEAD} ${STARTED} →`, 'extra words']},
    'Copy 끝난 줄 뒤에 글': {2: [COPY, 'extra words']},
    'Copy 뒤에 모르는 글': {2: ['Copy to', 'extra words']},
    '4번째 머리말이 다름': {3: ['Continue, and always allow', `${STARTED} → ${NOW}`]},
  };
  for (const [name, folds] of Object.entries(cases)) {
    for (const marked of [0, 3]) {
      const pane = claude({marked, folds});
      assert.equal(accountSwitchDialog(pane.screen()).strict, false, name);
      await blocked(pane, 'footer-unknown');
    }
  }
});

test('W7 접힌 줄에 ❯ 표시가 있으면 차단 — 4번째 첫 줄에도 ❯가 있든 없든', async () => {
  const onContinuation = text => text.replace(`    ${NOW}`, `  ❯ ${NOW}`);
  for (const marked of [0, 3]) {
    const pane = claude({marked, render: onContinuation});
    assert.notEqual(pane.screen().indexOf(`❯ ${NOW}`), -1);
    assert.notEqual(accountSwitchDialog(pane.screen())?.strict, true);
    const result = await run(pane, {choice: 'remember'});
    assert.notEqual(result.result, 'accepted', String(marked));
    assert.deepEqual([result.keys, pane.keys], [[], []], String(marked));
  }
  // 창 안의 ❯가 접힌 줄 하나뿐이다(첫 줄에는 ❯가 없다): 한 선택지의 일부에 커서가 있는 모양은 인정하지 않는다.
  const lone = claude({marked: -1, render: onContinuation});
  assert.equal((lone.screen().match(/❯/gu) ?? []).length, 1);
  assert.equal(accountSwitchDialog(lone.screen()).strict, false);
  await blocked(lone);
  // Copy 줄의 접힌 줄에 ❯: 다른 ❯가 있을 때와 접힌 줄에만 있을 때.
  const markCopy = text => text.replace(`    ${NOW} and`, `  ❯ ${NOW} and`);
  const copyMark = claude({marked: 0, folds: {2: COPY_FOLD}, render: markCopy});
  const result = await run(copyMark, {choice: 'copy'});
  assert.notEqual(result.result, 'accepted');
  assert.deepEqual(copyMark.keys, []);
  const copyLone = claude({marked: -1, folds: {2: COPY_FOLD}, render: markCopy});
  assert.equal((copyLone.screen().match(/❯/gu) ?? []).length, 1);
  assert.equal(accountSwitchDialog(copyLone.screen()).strict, false);
  await blocked(copyLone, 'footer-unknown', 'copy');
});

test('W8 Exit·Change login 뒤에 연속 줄이 오면 차단 — 이 줄들은 이어 붙이지 않는다', async () => {
  const cases = {
    'Exit 뒤': {0: ['Exit Claude Code', 'more']},
    'Change login 뒤': {1: ['Change login', 'more']},
    'Exit 뒤 Change login 글': {0: ['Exit Claude Code', 'Change login']},
    '4번째 접힘과 함께 Exit 뒤': {0: ['Exit Claude Code', 'more'], 3: REMEMBER_FOLD},
  };
  for (const [name, folds] of Object.entries(cases)) {
    const pane = claude({marked: 3, folds});
    assert.equal(accountSwitchDialog(pane.screen())?.strict ?? false, false, name);
    await blocked(pane);
  }
});

test('W9 한 선택지에 이어 붙이는 줄은 최대 2줄 — 둘은 누르고, 셋(화면 4줄)은 차단', async () => {
  const two = claude({folds: {3: [`${HEAD} ${STARTED}`, '→', NOW]}});
  assert.equal(accountSwitchDialog(two.screen()).strict, true);
  assert.equal((await run(two)).result, 'accepted');
  const threeParts = [`${HEAD} ${STARTED}`, '→', NOW.slice(0, 2), NOW.slice(2)];
  const three = claude({folds: {3: threeParts}});
  assert.equal(accountSwitchDialog(three.screen())?.strict ?? false, false);
  await notRead(three);
  const copyThree = claude({marked: 0, folds: {2: ['Copy to', NOW, 'and', 'continue']}});
  assert.equal(accountSwitchDialog(copyThree.screen())?.strict ?? false, false);
  await notRead(copyThree, 'copy');
});

test('W10 확인 창 제목·본문이 접혀도 같은 규칙: 아는 꼴이면 누르고 아니면 차단 — 복사 창·4번째 창 모두', async () => {
  const specs = [['copy', 0, {2: COPY_FOLD, 3: REMEMBER_FOLD}], ['remember', 3, {3: REMEMBER_FOLD}]];
  for (const [choice, marked, folds] of specs) {
    for (const confirmFold of [{title: true}, {body: true}, {title: true, body: true}]) {
      const pane = claude({marked, folds, confirmFold});
      const result = await run(pane, {choice});
      assert.deepEqual([result.result, result.reason], ['accepted', `${choice}-continue`],
        `${choice} ${JSON.stringify(confirmFold)}`);
      assert.deepEqual(pane.entered.at(-1), 'Continue');
    }
  }
  // 접힌 제목은 strict이고 감시 전송도 막는다. 표본에 계정 글자가 남지 않는다.
  const folded = foldConfirm(copyConfirm(), {title: true});
  assert.deepEqual([accountCopyConfirm(folded).strict, accountCopyConfirm(folded).account], [true, NOW]);
  assert.equal(choiceDialog(folded).kind, 'account');
  assert.equal(dialogSample(folded).includes(NOW), false);
  // 제목 둘째 줄 들여쓰기가 다르거나 제목 꼴이 아니면 강하지 않다(누르지 않는다).
  assert.equal(accountCopyConfirm(folded.replace(`\n  ${NOW}?`, `\n     ${NOW}?`)), null);
  // 둘째 줄에 이메일 글자가 아닌 글이 더 붙으면 제목 조각이 아니다(2라운드 기준) — 확인 창으로 읽지 않는다.
  assert.equal(accountCopyConfirm(folded.replace(`\n  ${NOW}?`, `\n  ${NOW} extra?`)), null);
  const extraOption = folded.replace('Go Back', 'Go Back\n  Other');
  assert.equal(accountCopyConfirm(extraOption)?.strict ?? false, false);
  // 접힌 제목의 계정이 1단계와 다르면 Continue를 누르지 않는다.
  const wrong = claude({marked: 0, folds: {2: COPY_FOLD, 3: REMEMBER_FOLD}, confirmFold: {title: true},
    onKey: (p, name) => { if (name === 'Enter' && p.stage === 'confirm') p.now = OTHER; }});
  const other = await run(wrong, {choice: 'copy'});
  assert.notEqual(other.result, 'accepted');
  assert.equal(wrong.entered.includes('Continue'), false);
});

test('W11 키마다 다시 읽은 화면이 접힌 모양이고 그 사이 계정이 바뀌면 screen-changed — 키를 더 보내지 않는다', async () => {
  // 다시 읽은 화면은 다른 계정 쌍의 올바른 접힌 창이다(접힌 줄도 새 쌍으로 다시 그린다) — strict이지만 지문이 달라 막힌다.
  const swap = (pair) => (p, name) => {
    if (name !== 'Down') return;
    Object.assign(p, pair);
    p.options = options4({from: p.started, to: p.now});
  };
  const foldsOf = p => ({3: [`${HEAD} ${p.started} →`, p.now]});
  const swapTo = claude({marked: 0, folds: foldsOf, onKey: swap({now: OTHER})});
  const first = await run(swapTo);
  assert.deepEqual([first.result, first.reason, first.keys], ['failed', 'screen-changed', ['Down']]);
  const changed = accountSwitchDialog(swapTo.screen());
  assert.deepEqual([changed.strict, changed.wrapped, changed.now], [true, true, OTHER]);
  const swapFrom = claude({marked: 0, folds: foldsOf, onKey: swap({started: OTHER})});
  const second = await run(swapFrom);
  assert.equal(accountSwitchDialog(swapFrom.screen()).strict, true);
  assert.deepEqual([second.result, second.reason, second.keys, swapFrom.entered],
    ['failed', 'screen-changed', ['Down'], []]);
  // Enter 직전에 접힌 줄이 안 접힌 모양으로 풀려도 같은 창이다(같은 선택지·계정)이므로 누를 수 있다.
  let width = 'narrow';
  const unfold = text => (width === 'narrow' ? text : dialog({options: FOUR, marked: 3}));
  const resized = claude({marked: 3, render: unfold});
  const third = await run(resized, {sleep: async () => { width = 'wide'; }});
  assert.equal(third.result, 'accepted');
});

test('W12 넓은 폭 기존 화면은 그대로: 같은 선택지·지문·번호, wrapped는 거짓', () => {
  const wide = accountSwitchDialog(dialog({options: FOUR, marked: 3}));
  assert.deepEqual([wide.strict, wide.wrapped, wide.options, wide.marked], [true, false, FOUR, 3]);
  const three = accountSwitchDialog(dialog());
  assert.deepEqual([three.strict, three.wrapped, three.options.length], [true, false, 3]);
});

test('표본: 접힌 줄이 이어 붙은 창은 접힌 조각에 나뉜 계정 글자를 남기지 않는다(글자를 지운 모양만)', async () => {
  const [from, to] = ['old-user@example.test', 'new-user@example.test'];
  const folds = {3: [`${HEAD} ${from} →`, to]};
  const screen = dialog({started: from, now: to, options: options4({from, to}), folds, marked: 3});
  const parsed = accountSwitchDialog(screen);
  assert.equal(parsed.strict, true);
  for (const text of [from, to, 'old-user', 'new-user', 'example']) {
    assert.equal(dialogSample(screen).includes(text), false, text);
  }
  const pane = claude({started: from, now: to, options: options4({from, to}), folds});
  const result = await run(pane);
  assert.equal(result.result, 'accepted');
  for (const sample of Object.values(result.screens)) {
    assert.equal(/old-user|new-user|example/u.test(sample), false, sample);
  }
});

// ---- 1라운드 수정(검수 2장 공통 중요): 이어 붙이기는 걸러 내기 전의 화면 줄 기준, 그 밖의 변형은 main처럼 막는다 ----
const RULE_LINE = '────────────';
const ORG = {started: 'old org', now: 'new org'}; // 이메일이 아닌 표시명(받아들인 한계, W23)
const orgOptions = () => S.accountOptions4({from: ORG.started, to: ORG.now});
const orgHead = `${HEAD} ${ORG.started} →`;
const noAccountText = text => assert.equal(/old|new|org/u.test(text), false, text);

test('W13 4번째 첫 줄과 계정 조각 사이에 빈 줄이 있으면 main처럼 막는다(키 0개)', async () => {
  for (const marked of [0, 3]) {
    const pane = claude({marked, folds: {3: [`${HEAD} ${STARTED} →`, '', NOW]}});
    assert.equal(accountSwitchDialog(pane.screen()).strict, false);
    await blocked(pane);
  }
  // 둘째 조각 앞의 빈 줄도 같다.
  await blocked(claude({folds: {3: [`${HEAD} ${STARTED}`, '→', '', NOW]}}));
});

test('W14 Copy 접힘 사이에 빈 줄이 있으면 막는다(키 0개)', async () => {
  for (const choice of ['copy', 'remember']) {
    const pane = claude({marked: 0, folds: {2: ['Copy to', '', `${NOW} and continue`]}});
    assert.equal(accountSwitchDialog(pane.screen())?.strict ?? false, false);
    const result = await run(pane, {choice});
    assert.equal(result.result === 'accepted', false);
    assert.deepEqual([result.keys, pane.keys], [[], []]);
  }
});

test('W15 조각 사이의 같은 칸 가로선: 키 0개, Copy로 넘어가지 않고, 표본에 계정 글자가 없다(이메일·표시명 모두)', async () => {
  const cases = [
    {...ORG, options: orgOptions(), folds: {3: [orgHead, RULE_LINE, ORG.now]}},
    {started: 'src@example.test', now: 'dst@example.test',
      options: options4({from: 'src@example.test', to: 'dst@example.test'}),
      folds: {3: [`${HEAD} src@example.test →`, RULE_LINE, 'dst@example.test']}},
  ];
  for (const spec of cases) {
    for (const marked of [0, 3]) {
      for (const choice of ['copy', 'remember']) {
        const pane = claude({...spec, marked});
        const dialog = accountSwitchDialog(pane.screen());
        assert.equal(dialog.strict, false);
        assert.equal(dialog.wrapped, false);
        const result = await run(pane, {choice});
        assert.deepEqual([result.result, result.reason, result.keys, pane.keys], ['skipped', 'footer-unknown', [], []]);
        assert.equal(/old|new|org|example/u.test(Object.values(result.screens).join('\n')), false);
      }
    }
    assert.equal(/old|new|org|example/u.test(dialogSample(claude(spec).screen())), false);
  }
  // 가로선이 Copy 접힘 사이에 있어도 같다.
  await notRead(claude({marked: 0, folds: {2: ['Copy to', RULE_LINE, `${NOW} and continue`]}}), 'copy');
});

test('W16 조각 앞 들여쓰기가 탭 / 공백3+탭 / 공백2 / 공백1 / 공백5면 모두 키 0개', async () => {
  for (const foldIndent of ['\t', '   \t', '  ', ' ', '     ', '\t\t', '    \t']) {
    for (const folds of [{3: REMEMBER_FOLD}, {2: COPY_FOLD}]) {
      for (const marked of [0, 3]) {
        const pane = claude({marked, folds, foldIndent});
        const label = JSON.stringify([foldIndent, Object.keys(folds), marked]);
        assert.equal(accountSwitchDialog(pane.screen())?.strict ?? false, false, label);
        const result = await run(pane, {choice: 'remember'});
        assert.equal(result.result === 'accepted', false, label);
        assert.deepEqual([result.keys, pane.keys], [[], []], label);
      }
    }
  }
});

test('W17 조각이 그 자체로 아는 선택지이면(계정 표시명이 같은 글이어도) 흡수하지 않는다', async () => {
  for (const name of ['Exit Claude Code', 'Change login']) {
    const options = options4({from: STARTED, to: name});
    const pane = claude({options, now: name, folds: {3: [`${HEAD} ${STARTED} →`, name]}});
    const dialog = accountSwitchDialog(pane.screen());
    assert.deepEqual([dialog.strict, dialog.wrapped], [false, false], name);
    await blocked(pane);
  }
  // 첫 줄이 머리말인 조각·Exit 글이 뒤따르는 Copy 접힘도 같다.
  await blocked(claude({folds: {3: [`${HEAD} ${STARTED} →`, `Copy to ${NOW} and continue`]}}));
  await notRead(claude({marked: 0, folds: {2: ['Copy to', 'Exit Claude Code']}}), 'copy');
});

test('strict여도 선택 목록이 셋이거나 넷+4번째 remember 꼴이 아니면 누르지 않는다(방어)', () => {
  for (const options of [FOUR.slice(0, 3), FOUR]) {
    assert.equal(accountSwitchDialog(dialog({options, marked: 0})).strict, true);
  }
  for (const options of [[...FOUR, 'Extra'], ['Exit Claude Code', 'Change login', REMEMBER, COPY],
    ['Exit Claude Code', 'Change login', COPY, COPY]]) {
    assert.equal(accountSwitchDialog(dialog({options, marked: 0}))?.strict ?? false, false);
  }
});

test('접힌 창의 표본: 계정 줄 밖의 글자가 남는 다른 경로가 없다(strict이고 접히지 않은 창·접힌 창·접힌 확인 창)', () => {
  const screens = [
    dialog({started: ORG.started, now: ORG.now, options: orgOptions(), marked: 3}),
    dialog({started: ORG.started, now: ORG.now, options: orgOptions(), marked: 3,
      folds: {3: [orgHead, ORG.now]}}),
    dialog({started: ORG.started, now: ORG.now, options: orgOptions(), marked: 0,
      folds: {2: ['Copy to', `${ORG.now} and continue`], 3: [orgHead, ORG.now]}}),
    foldConfirm(copyConfirm({account: ORG.now}), {title: true}),
    S.rememberConfirm({account: ORG.now, from: ORG.started, to: ORG.now}),
  ];
  for (const screen of screens) noAccountText(dialogSample(screen));
});

// ---- 2라운드 기준 고정(재검수 2장): 이어 붙이기는 두 계정이 이메일 꼴일 때만, 조각은 이메일 글자·`→`·공백뿐 ----
const DECOYS = {
  '가로선 포함 표시명(W19)': [`${RULE_LINE} Review Group`, [RULE_LINE, 'Review Group']],
  '바닥 안내 줄과 같은 표시명(W20)': ['Enter to confirm · Esc to exit', ['Enter to confirm · Esc to exit']],
  'Not answered yet 표시명(W20)': ['Not answered yet · ↓ after a second', ['Not answered yet · ↓ after a second']],
  '세션 제목 가로선 꼴 표시명(W21)': ['──── Review Session ─', ['──── Review Session ─']],
  '❯ 표시명': ['❯ Review Group', ['❯ Review Group']],
};

test('W19~W21 표시명이 가로선·바닥 안내·세션 제목 가로선·❯와 같게 만든 가짜 창은 이어 붙이지 않는다(키 0개, 표본에 글자 없음)', async () => {
  for (const [label, [name, parts]] of Object.entries(DECOYS)) {
    for (const marked of [0, 3]) {
      for (const choice of ['copy', 'remember']) {
        const spec = {started: STARTED, now: name, options: S.accountOptions4({from: STARTED, to: name}),
          folds: {3: [`${HEAD} ${STARTED} →`, ...parts]}, marked};
        const pane = claude(spec);
        const parsed = accountSwitchDialog(pane.screen());
        assert.deepEqual([parsed?.strict ?? false, parsed?.wrapped ?? false], [false, false], label);
        const result = await run(pane, {choice});
        assert.equal(result.result === 'accepted', false, label);
        assert.deepEqual([result.keys, pane.keys], [[], []], label);
        assert.equal(/Review|Session/u.test(Object.values(result.screens ?? {}).join('\n')), false, label);
      }
    }
    // 두 계정이 모두 이메일이어도 가로선·장식 줄이 조각 사이에 끼면 이어 붙이지 않는다.
    const email = claude({folds: {3: [`${HEAD} ${STARTED} →`, parts[0], NOW]}});
    assert.equal(accountSwitchDialog(email.screen())?.strict ?? false, false, label);
  }
  // Copy 줄도 같다: 표시명이 장식이면 접힌 Copy 줄을 흡수하지 않는다.
  for (const [label, [name, parts]] of Object.entries(DECOYS)) {
    const pane = claude({started: STARTED, now: name, marked: 0,
      options: ['Exit Claude Code', 'Change login', `Copy to ${name} and continue`],
      folds: {2: ['Copy to', ...parts.map((part, i) => (i === parts.length - 1 ? `${part} and continue` : part))]}});
    await notRead(pane, 'copy');
    assert.equal(accountSwitchDialog(pane.screen())?.strict ?? false, false, label);
  }
});

test('W22 확인 창 제목 둘째 줄이 `❯ …`이면 제목 조각이 아니다 — 두 번째 Enter를 보내지 않는다', async () => {
  const decorated = (kind) => {
    const remember = S.rememberConfirm({marked: 0, account: NOW, from: STARTED, to: NOW});
    const text = kind === 'copy' ? copyConfirm({marked: 0}) : remember;
    return foldConfirm(text, {title: true}).replace(`\n  ${NOW}?`, `\n  ❯ ${NOW}?`);
  };
  for (const kind of ['copy', 'remember']) {
    const screen = decorated(kind);
    assert.equal(accountCopyConfirm(screen), null, kind);
    assert.equal(choiceDialog(screen).kind, 'account', kind);
    const pane = claude({marked: kind === 'copy' ? 0 : 3, folds: {2: COPY_FOLD, 3: REMEMBER_FOLD},
      confirmRender: decorated.bind(null, kind)});
    const result = await run(pane, {choice: kind});
    assert.deepEqual([result.result, result.reason], ['failed', 'confirm-unrecognized'], kind);
    assert.equal(pane.entered.length, 1, kind);
    assert.equal(pane.entered.includes('Continue'), false, kind);
  }
  // 확인 창의 ❯는 제목 줄을 포함해 정확히 하나다: 본문 쪽에 ❯가 하나 더 있으면 strict가 아니다.
  const twice = copyConfirm().replace('  Continuing this', '  ❯ Continuing this');
  assert.equal(accountCopyConfirm(twice)?.strict ?? false, false);
  assert.equal(accountCopyConfirm(copyConfirm()).strict, true);
});

test('W23 이메일이 아닌 평범한 표시명이 접히면 이어 붙이지 않는다 — 받아들인 한계(누르지 않고 알림)', async () => {
  const group = {started: 'Review First Group', now: 'Review Group'};
  const spec = {...group, options: S.accountOptions4({from: group.started, to: group.now}),
    folds: {3: [`${HEAD} ${group.started} →`, group.now]}};
  for (const marked of [0, 3]) {
    const pane = claude({...spec, marked});
    const parsed = accountSwitchDialog(pane.screen());
    assert.deepEqual([parsed.strict, parsed.wrapped], [false, false]);
    await blocked(pane);
  }
  const copyOptions = ['Exit Claude Code', 'Change login', `Copy to ${group.now} and continue`];
  const copy = claude({...group, marked: 0, options: copyOptions,
    folds: {2: ['Copy to', `${group.now} and continue`]}});
  await notRead(copy, 'copy');
  // 한쪽만 이메일이어도 막는다. 안 접힌 같은 표시명 창은 main처럼 누를 수 있다(이 변경 밖).
  const half = claude({started: STARTED, now: group.now, options: S.accountOptions4({from: STARTED, to: group.now}),
    folds: {3: [`${HEAD} ${STARTED} →`, group.now]}});
  await blocked(half);
  const wide = claude({...group, options: S.accountOptions4({from: group.started, to: group.now}), folds: {}});
  assert.equal(accountSwitchDialog(wide.screen()).strict, true);
  // 확인 창 제목: 이메일이 아닌 계정 조각은 제목 조각이 아니다.
  const title = foldConfirm(copyConfirm({account: group.now}), {title: true});
  assert.equal(accountCopyConfirm(title), null);
});

test('W24 이메일 꼴(점·플러스·하이픈·하위 도메인)의 실측 접힘·Copy 접힘·확인 제목 접힘은 그대로 누른다', async () => {
  const [from, to] = ['first.user+a@mail.example.test', 'second-user@sub.example.co'];
  const folds = {2: ['Copy to', `${to} and continue`], 3: [`${HEAD} ${from} →`, to]};
  for (const [choice, marked] of [['remember', 3], ['remember', 0], ['copy', 0]]) {
    const pane = claude({started: from, now: to, options: options4({from, to}), folds, marked,
      confirmFold: {title: true, body: true}});
    const result = await run(pane, {choice});
    assert.deepEqual([result.result, result.reason], ['accepted', `${choice}-continue`], `${choice} ${marked}`);
  }
});

// ---- 3라운드(2차 재검수 2장 공통 중요): 접힌 확인 제목은 계정 전체를 본다 — 둘째 줄만 보지 않는다 ----
const TITLE_HEAD = {copy: 'Copy this session to', remember: 'Continue this session as'};
// 한 줄 확인 제목을 `머리말 + 첫 줄에 남길 계정 글자` / `나머지?` 두 줄로 접는다.
const splitAfter = (kind, kept) => text => {
  const out = text.replace(`${TITLE_HEAD[kind]} ${kept} `, `${TITLE_HEAD[kind]} ${kept}\n  `);
  assert.notEqual(out, text);
  return out;
};
const stoppedAtConfirm = async (pane, choice, label) => {
  const result = await run(pane, {choice});
  assert.deepEqual([result.result, result.reason, result.keys.filter(key => key === 'Enter').length],
    ['failed', 'confirm-unrecognized', 1], label);
  assert.equal(pane.entered.includes('Continue'), false, label);
  assert.equal(choiceDialog(pane.screen()).kind, 'account', label);
};

test('W25 넓은 1단계의 비이메일 표시명, 확인 제목이 `… Review Group` / `<이메일>?`로 접힘 → 확인 창에서 멈춘다', async () => {
  for (const name of ['Review Group Target-user@example.test', 'Review Team Second-User%tag@example.test']) {
    const kept = name.slice(0, name.lastIndexOf(' '));
    for (const [choice, marked] of [['copy', 2], ['remember', 3]]) {
      const pane = claude({now: name, options: S.accountOptions4({from: STARTED, to: name}), folds: {}, marked,
        confirmRender: splitAfter(choice, kept)});
      assert.equal(accountSwitchDialog(pane.screen()).strict, true);
      await stoppedAtConfirm(pane, choice, `${choice} ${name}`);
      assert.equal(accountCopyConfirm(pane.screen()), null, name);
    }
  }
});

test('W26 1단계 계정이 둘 다 이메일이어도 확인 제목 첫 줄에 계정 글자(표시명 조각)가 있으면 이어 붙이지 않는다', async () => {
  for (const [choice, marked] of [['copy', 2], ['remember', 3]]) {
    const heading = TITLE_HEAD[choice];
    for (const split of [`${heading} Review Group\n  ${NOW}?`, `${heading} second-user@\n  example.test?`]) {
      const pane = claude({marked, folds: {},
        confirmRender: text => text.replace(`${heading} ${NOW}?`, split)});
      await stoppedAtConfirm(pane, choice, split);
    }
  }
});

test('1단계 두 계정 중 하나라도 이메일이 아니면 잘 접힌 이메일 제목도 읽지 않는다(계정 창과 같은 조건)', async () => {
  for (const [choice, marked] of [['copy', 2], ['remember', 3]]) {
    const from = 'Review First Group';
    const spec = {started: from, options: S.accountOptions4({from, to: NOW}), folds: {}, marked};
    const folded = claude({...spec, confirmFold: {title: true}});
    await stoppedAtConfirm(folded, choice, choice);
    assert.equal(accountCopyConfirm(folded.screen()).wrapped, true);
    // 안 접힌 확인 제목이면 main처럼 누른다(이 변경 밖).
    assert.equal((await run(claude(spec), {choice})).result, 'accepted', choice);
  }
});

test('W27 정상 이메일 확인 제목이 머리말 / `<이메일>?`로 접히면 그대로 누른다', async () => {
  for (const [choice, marked] of [['copy', 2], ['remember', 3]]) {
    const pane = claude({marked, folds: {}, confirmFold: {title: true}});
    const result = await run(pane, {choice});
    assert.deepEqual([result.result, result.reason], ['accepted', `${choice}-continue`]);
    assert.deepEqual(pane.entered.at(-1), 'Continue');
  }
});
