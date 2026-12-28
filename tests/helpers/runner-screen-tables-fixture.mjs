// 실행 모델 화면 "표 단위 저장"(프리셋 분리 PR 3b, 기대값 표 S1~S7) 시험 자료.
// mainBodies()는 machine 칸이 없는 설정에 편집을 차례로 걸고, PR 3b 전(origin/main e17ad139)의 화면 코드가 만들던 저장 요청 본문을
// 모은다. 그때부터 있던 공개 함수(stagePreset·clearPreset·presetSaveFields)만 쓰므로 main 코드에서도 돌아 기준값
// (tests/fixtures/runner-screen-tables-main.json)을 만들 수 있다. S1·S2의 "main과 바이트까지 같다" 대조에 쓴다.
import {c, opsShaped} from './runner-slots-fixture.mjs';

const gui = name => new URL(`../../gui/src/${name}`, import.meta.url).href;

// 설정 두 가지: 운영과 같은 꼴(label이 앞, fallback 있음)과, label이 roles 뒤에 있고 fallback 칸이 없는 프리셋.
export const SHAPES = {
  ops: () => opsShaped(),
  bare: () => {
    const value = opsShaped();
    const {roles} = value.presets.B;
    value.presets.B = {roles, label: '뒤에 붙은 설명'};
    return value;
  },
};

// 편집 한 걸음: ['stage', 역할, 대체 후보 칸인가, 값, 조작] 또는 ['clear', 역할]
const sol = c('codex', 'gpt-t-sol', 'high'), opus = c('claude', 'claude-t-opus', 'medium');
// 아래 표(네 자리)만 고치는 경우들.
export const LOWER_CASES = {
  '작업자 값': [['stage', 'worker', false, opus, 'add']],
  '검수자 대체 후보 추가': [['stage', 'reviewer', true, c('codex', 'gpt-t-luna', 'high'), 'add']],
  '검수자 대체 후보 1번 아래로': [['stage', 'reviewer', true, sol, 'down:1']],
  '어려운 일 대체 후보를 마지막까지 삭제': [['stage', 'worker-hard', true, sol, 'remove:1']],
  '어려운 일 작업자 비우기': [['clear', 'worker-hard']],
  '연속 편집': [['stage', 'worker', false, opus, 'add'], ['stage', 'reviewer', true, c('codex', 'gpt-t-luna', 'high'), 'add'],
    ['stage', 'conductor', false, c('agy', 'gem-t-xhigh'), 'add'], ['clear', 'worker-hard'], ['stage', 'worker', false, sol, 'add']],
};
// 위 표(다섯 자리)만 고치는 경우들.
export const UPPER_CASES = {
  '감시 AI 값': [['stage', 'watch', false, c('codex', 'gpt-t-luna', 'low'), 'add']],
  '슈퍼감독 대체 후보 추가': [['stage', 'super', true, c('codex', 'gpt-t-astra', 'low'), 'add']],
  '감시 AI 대체 후보를 마지막까지 삭제': [['stage', 'watch', true, sol, 'remove:1'], ['stage', 'watch', true, sol, 'remove:1']],
  '비서 비우기': [['clear', 'secretary']],
  '시니어 추가 뒤 1번 삭제': [['stage', 'senior', true, sol, 'add'], ['stage', 'senior', true, sol, 'remove:1']],
  '연속 편집': [['stage', 'watch', false, c('codex', 'gpt-t-luna', 'low'), 'add'], ['stage', 'explain', false, c('agy', 'gem-t-high'), 'add'],
    ['stage', 'super', true, c('codex', 'gpt-t-astra', 'low'), 'add'], ['clear', 'secretary'], ['stage', 'super', false, sol, 'add']],
};
// fallback 칸이 없는 프리셋(bare)에서는 지울 목록이 없는 걸음을 뺀다.
export const applies = (shape, steps) => shape !== 'bare' || !steps.some(step => /^(remove|down|up|replace)/.test(step[4] ?? ''));

export async function mainBodies() {
  const {stagePreset, clearPreset, presetSaveFields} = await import(gui('preset-draft.ts'));
  const out = {};
  for (const [shape, make] of Object.entries(SHAPES)) {
    for (const [table, cases] of [['lower', LOWER_CASES], ['upper', UPPER_CASES]]) {
      for (const [name, steps] of Object.entries(cases)) {
        if (!applies(shape, steps)) continue;
        let draft = make();
        for (const [kind, role, fallback, value, op] of steps)
          draft = kind === 'clear' ? clearPreset(draft, role) : stagePreset(draft, role, fallback, value, op);
        out[`${shape} / ${table} / ${name}`] = presetSaveFields(draft, '이유');
      }
    }
  }
  return out;
}
