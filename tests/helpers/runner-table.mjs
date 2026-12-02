// 실행기 명령 표 시험용 값 — 2026-10-14 실측 조사(실행기 명령 표)에서 확인한 틀. 운영 설정이 아니다.
export const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
// `^~/`는 사용자 홈 폴더로 바뀐다(runner-table.mjs homePattern). 인정하는 짝은 conversations/<ID>.db와 presence/<ID>.lock 둘뿐이다
// (폴더마다 앞보기로 확장자를 묶는다. 캡처 그룹은 하나).
export const AGY_CONVERSATION_PATTERN = `^~/\\.gemini/antigravity-cli/(?:conversations/(?=[^/]*\\.db$)|presence/(?=[^/]*\\.lock$))(${UUID})\\.(?:db|lock)$`;
export const AGY_CONVERSATION_STORED = '~/.gemini/antigravity-cli/conversations/{conversation}.db';
export const TABLE = {
  codex: {
    spawn: 'codex -p lite --model {model} -c model_reasoning_effort="{effort}"',
    resume: 'codex -p lite --model {model} -c model_reasoning_effort="{effort}" resume {conversation}',
    fork: 'codex -p lite --model {model} -c model_reasoning_effort="{effort}" fork {conversation}',
    exec: 'codex exec -m {model} -c model_reasoning_effort={effort} -s read-only --skip-git-repo-check',
    version: 'codex --version', update: 'codex update',
    conversation: {kind: 'open-file', pattern: `/sessions/.+/rollout-[0-9T-]+-(${UUID})\\.jsonl$`,
      evidence: [`/thread-writer-locks/(${UUID})\\.lock$`]},
  },
  claude: {
    spawn: 'claude --model {model} --effort {effort} --dangerously-skip-permissions',
    resume: 'claude --model {model} --effort {effort} --dangerously-skip-permissions --resume {conversation}',
    fork: 'claude --model {model} --effort {effort} --dangerously-skip-permissions --resume {conversation} --fork-session',
    exec: 'claude -p --model {model} --tools "" --no-session-persistence --output-format json',
    version: 'claude --version', update: 'claude update',
    conversation: {kind: 'pid-json', path: '~/.claude/sessions/{pid}.json', field: 'sessionId',
      match: {tmux: '{tmux}'}, stored: '~/.claude/projects/*/{conversation}.jsonl'},
  },
  agy: {
    spawn: 'agy --model {model} --dangerously-skip-permissions',
    resume: 'agy --model {model} --dangerously-skip-permissions --conversation {conversation}',
    exec: 'agy --model {model} --print-timeout 90s --output-format json --print {prompt}',
    version: 'agy --version', update: 'agy update',
    // 쉬는 agy는 대화 .db를 열어 두지 않고 presence 잠금(`presence/<ID>.lock`)만 쥔다(2026-12-02 운영 실측: 떠 있는 agy 8개 모두).
    // 그래서 사용자 홈의 agy 폴더 아래 열린 .db와 잠금 둘 다 ID 출처로 보고(캡처 그룹은 하나), 저장 파일은 stored로 확인한다.
    conversation: {kind: 'open-file', pattern: AGY_CONVERSATION_PATTERN, stored: AGY_CONVERSATION_STORED},
  },
  omo: {
    spawn: 'omo --model {model} --thinking {effort} --no-recommended-models',
    resume: 'omo --model {model} --thinking {effort} --no-recommended-models --session {conversation}',
    exec: 'omo -p --mode json --no-tools --no-session --model {model} --thinking {effort} {prompt}',
    version: 'omo --version', update: 'omo update',
    // conversation 칸 없음: 대화 ID가 열린 파일 이름이 아니라 session-holders/<ID>/<PID>.json의 폴더 이름이라 두 찾기 방식에 맞지 않는다.
  },
  devin: {
    spawn: 'devin --model {model} --permission-mode dangerous --respect-workspace-trust false',
    resume: 'devin --model {model} --permission-mode dangerous --respect-workspace-trust false --resume {conversation}',
    version: 'devin --version', update: 'devin update',
  },
};
export const settingsWith = (runners = TABLE) => ({version: 1, revision: 1, activePreset: 'B',
  presets: {B: {roles: {}}}, runners: structuredClone(runners)});
