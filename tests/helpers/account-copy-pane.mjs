// 계정 창 자동 선택 시험용 가짜 pane. 실제 전용 키 함수(sendTmuxAccountKey)를 가짜 tmux 응답으로 돌리고,
// 키가 닿는 순간의 화면에서 ❯가 놓인 줄을 기록한다(실제 Claude·운영 세션 없음).
// hooks: beforeKey(키 검사가 시작될 때 — has-session), afterSleep, afterFirstEnter·afterSecondEnter(그 Enter 뒤의 화면).
import assert from 'node:assert/strict';
import {autoCopyAccount} from '../../src/account-copy.mjs';
import {sendTmuxAccountKey} from '../../src/floor-tmux.mjs';
import * as S from '../fixtures/choice-dialog-screens.mjs';

export const SESSION = 'kadan-qa-review', ROLE = 'qa-review', PID = 12345;
export const COPY = `Copy to ${S.NOW} and continue`;
// 평소 화면: 응답 한 줄 + 입력창(가로선 사이의 ❯) + 바닥글.
export const DONE = '⏺ 이어서 진행합니다.\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on';

// 화면에서 ❯가 놓인 줄의 글자(없으면 'none').
const markedLine = screen => /^\s*❯\s+(\S.*?)\s*$/mu.exec(screen)?.[1] ?? 'none';

export function simulatedPane({home, initial, beforeKey, afterSleep, afterFirstEnter, afterSecondEnter} = {}) {
  let clock = 0, screen = initial ?? S.accountDialog({marked: 2}), phase = 'account', entered = 0;
  const keys = [];
  const setScreen = next => { screen = next; };
  const run = ([command, ...args]) => {
    if (command === 'has-session') { beforeKey?.({phase, setScreen, keys}); return ''; }
    if (command === 'display-message') return args.at(-1) === '#{pane_in_mode}' ? '0' : `${PID}|0`;
    if (command === 'list-clients' || command === 'show-options') return '';
    assert.equal(command, 'send-keys');
    const key = args.at(-1), selected = markedLine(screen);
    keys.push([phase, key, selected]);
    if (key !== 'Enter') return '';
    entered += 1;
    if (entered === 1 && /^Copy to \S.* and continue$/u.test(selected)) { phase = 'confirm'; setScreen(afterFirstEnter ?? S.copyConfirm({marked: 0})); }
    else if (phase === 'confirm' && selected === 'Go Back') { phase = 'account'; setScreen(S.accountDialog()); }
    else { phase = 'after'; setScreen(afterSecondEnter ?? DONE); }
    return '';
  };
  const execute = () => autoCopyAccount({
    home, read: () => screen, paneLive: () => true, now: () => clock,
    key: (name, verify) => sendTmuxAccountKey(SESSION, name, {expectedPid: PID, run, beforeKey: verify}),
    sleep: async ms => { clock += ms; afterSleep?.({ms, phase, setScreen}); },
  });
  return {keys, execute, enters: () => keys.filter(([, key]) => key === 'Enter').map(([, , selected]) => selected)};
}
