// 자동 계속 멈춤 1회 재개 시험의 고정 화면. 모두 합성이다: 멈춤 줄·가로선·빈 입력창·바닥글의 줄 순서만 실측에서 가져오고
// 경로·역할 이름·입력 글은 가짜 값이다.
// 작업자 꼴: tests/claude-resume-stop.test.mjs의 사고 화면과 같은 줄 순서(한도 배너 → 턴 끝 줄 → 멈춤 줄 → 빈 입력창).
// 감독·슈퍼감독 꼴: 2026-12-07 실측 구조(사람 입력 줄 → `⎿` 한도 안내 두 줄 → 한도 배너 → 멈춤 줄 → 빈 입력창(❯ + U+00A0) → 바닥글 3줄).
export const RULE = '─'.repeat(40);
export const WIDE_RULE = '─'.repeat(120);
export const STOP_AUTO = '⏺ Automatic continue stopped · your login changed or ended · send a prompt to continue';
export const STOP_LOGIN = '⏺ Login reached its time limit · Please run /login\n  Once fixed, resend your message';
export const BANNER = '⏺ Usage limit reached · set to continue automatically at 2:30pm';
export const DONE = '✻ Cogitated for 25m 25s · done 11:37 AM';
export const TOOL = '⏺ Bash(npm test)\n  ⎿  12 passed\n';
// 실제 한도 바닥글 2줄 짝(활성 한도 + 자동 계속 예약). 이 짝이 보이면 한도가 아직 걸려 있다.
export const LIMIT_FOOTER = '  ⚠ Usage limit reached · limit resets 2:30pm\n  Continuing automatically at 2:30pm · Esc to cancel';
// 창이 좁아져 멈춤 줄이 접힌 꼴(같은 글, 줄바꿈만 다르다).
export const STOP_WRAPPED = STOP_AUTO.replace(' · send', '\n  · send');
export const WORKING_LINE = '✻ Cogitating… (32s · ↓ 1.7k tokens · esc to interrupt)';

export const footer = ({left = '3h 6m left', ctx = 25} = {}) => [
  '  ⚠ Usage limit reached · limit resets 2:30pm · clau.de/wrap-up · /usage-credits to keep using Claude Code',
  '  ~/Dev/demo[main]', `  Opus 5.5 | effort:high | ${left} | ctx:${ctx}%`, '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
].join('\n');
export const composer = (typed = ' ', foot = footer()) => `${RULE}\n❯${typed}\n${RULE}\n${foot}\n`;
export const screen = (...parts) => `${parts.join('\n')}\n`;

// 대상 화면.
export const WORKER_STOP = screen(TOOL, BANNER, '', DONE, '', STOP_AUTO, '', composer());
export const WORKER_STOP_LATER_FOOTER = screen(TOOL, BANNER, '', DONE, '', STOP_AUTO, '', composer(' ', footer({left: '2h 58m left', ctx: 26})));
export const SUPERVISOR_STOP = [
  '❯ 계속',
  "  ⎿  You've hit your 5-hour limit · resets 2:10pm (Asia/Seoul)",
  '     /usage-credits to finish what you’re working on.',
  '',
  '⏺ Usage limit reached · set to continue automatically at 2:10pm',
  '',
  STOP_AUTO,
  '',
  WIDE_RULE,
  '❯ ',
  WIDE_RULE,
  '  ~/Dev/demo[main]                                       ✔ Update installed · /restart to apply',
  '  Opus 5.5 | effort:medium | ctx:15%',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents',
].join('\n');
// 같은 자리에서 다시 멈춘 화면(재개 뒤 응답이 한 줄 더 쌓였다): 멈춤 줄 위 글줄이 달라 다른 멈춤이다.
export const WORKER_STOP_AGAIN = screen(TOOL, BANNER, '', DONE, '', STOP_AUTO, '', '⏺ 이어서 3단계를 진행했다.', '', DONE, '', STOP_AUTO, '', composer());

// 대상이 아닌 화면.
export const NOT_TARGETS = {
  '입력창에 글자 있음': screen(TOOL, STOP_AUTO, '', composer(' 지금 고치는 중')),
  '일하는 중': screen(TOOL, STOP_AUTO, '', WORKING_LINE, '', composer()),
  '멈춤 줄 뒤 다른 응답(입력창 바로 위가 아님)': screen(TOOL, STOP_AUTO, '', '⏺ 이어서 진행했다.', '', DONE, '', composer()),
  '문장 중간 인용': screen(TOOL, '⏺ 화면 끝에 "Automatic continue stopped · your login changed or ended" 줄이 보였다.', '', composer()),
  '도구 출력 안의 줄': screen('⏺ Bash(tail -n 3 screen.log)', `  ⎿  ${STOP_AUTO}`, '', composer()),
  '코드 인용 안의 줄': screen('⏺ 화면은 이렇게 보였다:', '', '```', STOP_AUTO, '```', '', composer()),
  '우편 미리보기(감독 화면)': screen('❯ watch → qa-boss', '', '  [감시sh 12:18] 끊김 kadan-qa-worker', `  ${STOP_AUTO}`,
    '  할 일: 행동 전 지금 상태를 확인하라.', '', '⏺ 작업자 화면을 확인했다.', '', DONE, '', composer()),
  '우편 미리보기가 입력창 바로 위': screen('⏺ 대기 중이다.', '', '❯ watch → qa-boss', '', '  [감시sh 12:18] 끊김 kadan-qa-worker',
    `  ${STOP_AUTO}`, '  할 일: 행동 전 지금 상태를 확인하라.', '', composer()),
  '로그인 시간 초과(/login 필요)': screen(TOOL, '', STOP_LOGIN, '', '✻ Churned for 1m 41s · done 12:07 AM', '', composer()),
  '한도 배너만': screen(TOOL, BANNER, '', composer()),
  '응답 표시 없는 줄': screen(TOOL, 'Automatic continue stopped · your login changed or ended · send a prompt to continue', '', composer()),
  '입력창 없음': screen(TOOL, STOP_AUTO, ''),
  '들여쓴 멈춤 줄': screen(TOOL, DONE, '', `  ${STOP_AUTO}`, '', composer()),
  '응답 글에 옮겨 적은 문구(턴 끝 줄이 멈춤 줄 아래)': screen('❯ 오류가 뭐였지?', '', STOP_AUTO, '', DONE, '', composer()),
  '실제 한도 바닥글(자동 계속 예약)이 같이 보임': screen(TOOL, BANNER, '', DONE, '', STOP_AUTO, '', composer(' ', LIMIT_FOOTER)),
};
