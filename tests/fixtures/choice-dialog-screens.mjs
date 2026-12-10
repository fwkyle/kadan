// 사람 선택 창 고정 화면. 계정 주소는 자리표시자다(공개 저장소 — 실제 주소를 넣지 않는다).
// ACCOUNT_A·ACCOUNT_B는 2026-12-01 claude 작업자 화면 실측 두 장을 옮긴 것이다(주소만 바꿈).
// 그 밖은 Claude Code 2.1.333 실행 파일의 계정 창 코드로 재구성했거나(표시함) 시험용으로 만든 화면이다.
const RULE = "─".repeat(80);
export const STARTED = "<계정A>", NOW = "<계정B>";

// 계정 창 본체. marked: ❯가 있는 선택지 번호. footer: 바닥 줄(줄 배열). copyTo: Copy 줄에 적힌 계정.
// folds: { 선택지 번호: [줄, …] } — 좁은 창에서 접힌 선택지(2026-12-08 실측, 폭 80). 첫 줄에만 ❯가 오고 다음 줄은 foldIndent로 들여 쓴다.
export function accountDialog({ marked = 0, footer = ["", " Not answered yet · ↓ after a second"], started = STARTED, now = NOW,
  copyTo = now, options = null, title = "This session belongs to another account", nowLine = `  Logged in as  ${now}`,
  folds = {}, foldIndent = "    " } = {}) {
  const labels = options ?? ["Exit Claude Code", "Change login", `Copy to ${copyTo} and continue`];
  const optionLines = labels.flatMap((label, i) => {
    const [head, ...rest] = folds[i] ?? [label];
    return [`  ${i === marked ? "❯" : " "} ${head}`, ...rest.map((part) => `${foldIndent}${part}`)];
  });
  return [RULE, `  ${title}`, "", `  Started as    ${started}`, nowLine, "", ...optionLines, "", ...footer].join("\n");
}

// 변형 A: 입력창 위에 nudge 우편이 들어간 채(입력 에코) 그 아래 선택 창. 바닥 줄은 글을 버린 뒤의 `Not answered yet`.
export const ACCOUNT_A = [
  "⏺ Automatic continue stopped · your login changed or ended · send a prompt to continue",
  "",
  "❯ qa-감독 → qa-작업자",
  "",
  "  Claude 계정·한도 상태 변경을 확인하기 위한 재개 요청이다. 멈춘 곳부터 이어서 진행하라.",
  "  … +95 lines",
  "",
  accountDialog(),
].join("\n");

// 변형 B: 슈퍼감독 우편의 발췌 꼴(빈 줄 없음, 바닥 줄 `Enter to confirm · Esc to exit`).
export const ACCOUNT_B = [
  "  This session belongs to another account",
  `  Started as    ${STARTED}`,
  `  Logged in as  ${NOW}`,
  "  ❯ Exit Claude Code",
  "    Change login",
  `    Copy to ${NOW} and continue`,
  "  Enter to confirm · Esc to exit",
].join("\n");

// 2단계 복사 확인 창(실행 파일 코드로 재구성 — 실측 화면 없음). 기본 선택은 Go Back.
export function copyConfirm({ marked = 1, account = NOW, options = ["Continue", "Go Back"], footer = ["", "  Enter to confirm · Esc to cancel"] } = {}) {
  return [RULE, `  Copy this session to ${account}?`, "",
    "  Continuing this conversation in a new account shares its history, including the files that Claude read, with that account.", "",
    ...options.map((label, i) => `  ${i === marked ? "❯" : " "} ${label}`), ...footer].join("\n");
}

// 2.1.337의 4번째 선택지. 2026-12-07 13:17 작업자 두 곳의 창(선택지 넷, ❯가 4번째)을 옮긴 것이다. 원본 화면 글은 남지 않아
// 슈퍼감독 우편의 예 + 실행 파일 코드로 옮겼고 주소는 자리표시자다.
export const rememberOption = (from = STARTED, to = NOW) => `Continue, and don't ask again for ${from} → ${to}`;
export const accountOptions4 = ({ from = STARTED, to = NOW } = {}) =>
  ["Exit Claude Code", "Change login", `Copy to ${to} and continue`, rememberOption(from, to)];
// 4번째 선택지의 확인 창(실행 파일 코드로 재구성 — 실측 화면 없음). 기본 선택은 Go Back.
// admins: 지금 로그인이 개인 구독이 아닐 때 붙는 문장.
export function rememberConfirm({ marked = 1, account = NOW, from = STARTED, to = NOW, admins = false } = {}) {
  const shares = "  Continuing this conversation in a new account shares its history, "
    + "including the files that Claude read, with that account.";
  const body = [shares,
    ...(admins ? ["  Its organization's admins may be able to read it."] : []),
    `  You won't be asked again about sessions started as ${from} while you're logged in as ${to}.`];
  const options = ["Continue", "Go Back"].map((label, i) => `  ${i === marked ? "❯" : " "} ${label}`);
  return [RULE, `  Continue this session as ${account}?`, "", ...body, "", ...options, "",
    "  Enter to confirm · Esc to cancel"].join("\n");
}

// 일반 선택 창(시험용): 모델 고르기 꼴.
export function genericDialog({ marked = 0, footer = "  Enter to confirm · Esc to exit" } = {}) {
  const labels = ["1. Default (recommended)", "2. Fable", "3. Haiku"];
  return ["⏺ 앞선 응답 한 줄", "", RULE, "  Select model", "  Switch between Claude models.", "",
    ...labels.map((label, i) => `  ${i === marked ? "❯" : " "} ${label}`), "", footer].join("\n");
}

const COMPOSER = [RULE, "❯ ", RULE, "  ⏵⏵ bypass permissions on (shift+tab to cycle)"];
// 창을 닫은(고른) 뒤: 같은 글자가 화면에 남고 그 아래 빈 입력창이 다시 나온 화면.
export const ACCOUNT_THEN_COMPOSER = [accountDialog({ footer: [] }), "", ...COMPOSER].join("\n");
// 우편·카드가 이 창을 인용한 작업자 화면(도구 출력 안의 인용 + 입력창).
export const QUOTED_IN_WORKER = [
  "⏺ Bash(kadan card show qa/exec-1)",
  "  ⎿  변형 B — 슈퍼감독 우편의 발췌:",
  ...ACCOUNT_B.split("\n").map((line) => `     ${line}`),
  "",
  "✻ Cooked for 12s",
  "",
  ...COMPOSER,
].join("\n");
// 감독 화면: 받은 우편(입력 에코)이 이 창을 인용했고 응답이 이어진 뒤 빈 입력창.
export const QUOTED_IN_SUPERVISOR = [
  "❯ qa-슈퍼 → qa-감독",
  "",
  ...ACCOUNT_B.split("\n"),
  "",
  "⏺ 확인했습니다. 감시기가 이 창을 알아보게 하겠습니다.",
  "",
  ...COMPOSER,
].join("\n");
// 코드 인용 안의 창이 화면 끝까지 이어진 화면(응답이 그리는 중).
export const FENCED = ["⏺ 화면은 이렇게 보입니다:", "", "```", ...ACCOUNT_B.split("\n")].join("\n");
// 2026-12-10 실측(감독 화면, 6시간 무경보): 위쪽 우편 본문이 코드 울타리를 열었는데 Claude가 `… +N lines`로 접어 닫는 울타리가
// 화면에 없고, 그 아래 새 응답(`⏺`, 줄 맨 앞)이 이어진 뒤 화면 끝에 실제 계정 창이 떴다. 본문·주소는 자리표시자로 바꿨다.
// response: false면 새 응답 줄 없이 접힘 줄 바로 뒤에 창이 온다(일반 세션 — 2라운드 검수 지적). fence: 우편 본문 안 여는 울타리 줄.
export const foldedFenceAbove = (dialog = accountDialog(), { response = true, fence = "  ```" } = {}) => [
  "⏺ Bash(kadan read qa-감독 --lines 15 2>&1 | tail -15)",
  "  ⎿  ● Explored 1 file (result.md)",
  "     … +12 lines (ctrl+o to expand)",
  "",
  "✻ Cooked for 9s · done 7:55 PM",
  "",
  "❯ qa-감독 → qa-슈퍼 · qa/work-keys",
  "",
  "  [머지 요청 — PR #4]",
  "",
  "  ## merge-check 출력",
  fence,
  "  결과: 같음",
  "  … +106 lines",
  ...(response ? ["⏺ Artifacts unavailable for this login. Try a restart."] : []),
  "",
  dialog,
].join("\n");
export const ACCOUNT_AFTER_FOLDED_FENCE = foldedFenceAbove();
// 줄 맨 앞(0칸) 코드 울타리 안에 줄 맨 앞 `⏺` 줄이 든 인용(Codex 코드 블록 등). closed: 닫는 울타리가 있는가.
export const quotedWithResponseHead = (dialog, { closed = false, info = "" } = {}) => [
  "• 화면은 이렇게 보입니다:", "", `\`\`\`${info}`, "⏺ Artifacts unavailable for this login. Try a restart.", "",
  ...(closed ? ["```", ""] : []), dialog,
].join("\n");
// 접힌 우편 본문의 언어 지정 울타리 아래 정상 입력창이 돌아온 화면(자동 선택이 끝난 뒤 모양). quoteTitle: 응답이 창 제목을 인용한다.
export const foldedFenceThenComposer = ({ quoteTitle = false, info = "text" } = {}) => [
  "❯ qa-감독 → qa-슈퍼", `  \`\`\`${info}`, "  folded code", "  … +106 lines",
  ...(quoteTitle ? ["⏺ 이전 안내에서 This session belongs to another account 를 확인했습니다:", "  This session belongs to another account"] : ["⏺ 이어서 진행합니다."]),
  "", RULE, "❯ ", RULE, "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
].join("\n");
export const FENCED_GENERIC = ["⏺ 목록은 이렇게 보입니다:", "", "```", "  ❯ 1. Default", "    2. Fable", "", "  Enter to confirm · Esc to exit"].join("\n");
// 일하는 중: 창 문구가 위에 보이지만 화면 끝은 일하는 줄과 입력창이다.
export const WORKING = [...ACCOUNT_B.split("\n"), "", "✻ Cogitating… (32s · ↓ 1.7k tokens · esc to interrupt)", "", ...COMPOSER].join("\n");
// 목록 덩어리 안에 일하는 표시가 있는 화면.
export const WORKING_IN_LIST = ["  ❯ 1. Default", "    2. Fable", "  • Working (5m 12s • esc to interrupt)", "", "  Enter to confirm · Esc to exit"].join("\n");

// 한도 선택 메뉴와 폴더 신뢰 창: 각자의 경로가 맡는다(바닥 줄이 일반 선택 창과 겹친다).
export const LIMIT_MENU = ["What do you want to do?", "", "❯ 1. Stop and wait for limit to reset", "  2. Wait here, then continue automatically shortly",
  "", "Enter to confirm · Esc to cancel"].join("\n");
export const TRUST_PROMPT = [" Accessing workspace:", "", " /tmp/qa-repo", "", " Quick safety check: Is this a project you created or one you trust?", "",
  " ❯ No, exit", "   Yes, I trust this folder", "", " Enter to confirm · Esc to cancel"].join("\n");
