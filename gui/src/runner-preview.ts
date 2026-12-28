import type {Choice} from './pages/Runners';

// 시니어 가운데 scripts/senior.sh(codex exec)로 부르는 실행기. 서버 SENIOR_SCRIPT_RUNNER와 같다.
const SENIOR_SCRIPT_RUNNER = 'codex';

// 바꾸기 칸의 시니어 '바뀔 명령' 한 명분. 서버 seniorCommandLabel(src/senior.mjs)과 같은 갈래·같은 글이다.
// 옛 화면은 agy에도 `KADAN_SENIOR_EFFORT=max senior.sh`를 보였다(2026-11-20). 두 곳이 다시 어긋나지 않게
// gui/tests/runner-preview.test.ts가 서버 함수와 글자를 대조한다.
export const seniorPreview = (choice: Choice) =>
  choice.runner === SENIOR_SCRIPT_RUNNER
    ? `KADAN_SENIOR_MODEL=${choice.model} KADAN_SENIOR_EFFORT=${choice.effort || 'max'} senior.sh (codex exec, 저장소 읽기 전용)`
    : `${choice.runner} 대화창 · 모델 ${choice.model} (도구 없는 에이전트, 저장소 읽기 전용 폴더)`;

// 바꾸기 칸의 비서 자리 '바뀔 명령'. 서버 secretaryCommandLabel(src/secretary-settings.mjs)과 같은 갈래다.
// legacy: 서버가 알려 주는 옛 길의 실행기(secretary.runner — 옵션 꼴을 그대로 보이는 실행기). 그 밖의 실행기는 실행기 표의
// 모델·강도 자리 값만 바뀌므로 옵션 글자를 지어내지 않고 값만 보인다. 비서의 실행기가 자리와 다르면 쓰이지 않는다는 것도 알린다.
export const secretaryPreview = (choice: Choice, legacy: string) =>
  choice.runner === legacy
    ? '비서를 다시 열 때 저장된 명령의 모델·강도만 바꿈: '
      + `--model ${choice.model}${choice.effort ? ` -c model_reasoning_effort="${choice.effort}"` : ''}`
    : `비서가 ${choice.runner}일 때 다시 열면 저장된 명령의 모델·강도 자리 값만 바꿈: 모델 ${choice.model}`
      + `${choice.effort ? ` · 강도 ${choice.effort}` : ''} — 비서의 실행기가 ${choice.runner}가 아니면 쓰지 않음`;
