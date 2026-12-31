// 서버가 계산한 상태 문구를 화면 이름(워크·카드)으로 바꿔 보인다(KDN-TODO-214).
// 서버 값은 그대로 둔다: 같은 값을 CLI(kadan work list·kadan board)와 우편이 읽고, 화면도 거르기(health)·멈춘 이유 묶기(stopped.ts)의
// 비교에 쓴다. 그래서 글자를 그리는 자리에서만 부르고, 주소·비교·복사해 보내는 문장에는 쓰지 않는다.
// 문장 전체가 아래 표나 서버가 이어 붙인 꼴과 같을 때만 바꾼다. 사람이 적은 글(다음 행동·이유)에 든 낱말은 건드리지 않는다.
// '돌린다'는 뜻의 실행(실행 완료·실행 신호·실행 중)은 바꾸지 않는다. 서버에 새 문구가 생기면 tests/screen-text.test.ts가 알린다.
const SCREEN_TEXT = new Map(Object.entries({
  // src/dashboard-execution.mjs
  "실행 확인 필요": "카드 확인 필요",
  "미완료 실행의 담당 세션이 확인되지 않습니다.": "미완료 카드의 담당 세션이 확인되지 않습니다.",
  "종료 후 실행 확인": "종료 후 카드 확인",
  "업무는 닫혔지만 미종료 또는 미확인 실행이 남아 있습니다.": "워크는 닫혔지만 미종료 또는 미확인 카드가 남아 있습니다.",
  "업무 완료": "워크 완료",
  "업무 종료 기록 기준입니다.": "워크 종료 기록 기준입니다.",
  "업무 일시정지": "워크 일시정지",
  "업무가 일시정지되어 있습니다.": "워크가 일시정지되어 있습니다.",
  "실행 일시정지": "카드 일시정지",
  "실행 준비": "카드 준비",
  "열린 업무지만 아직 연결된 실행이 없습니다.": "열린 워크지만 아직 연결된 카드가 없습니다.",
  "실행은 종료됐고 업무 결과의 최종 확인이 남아 있습니다.": "카드는 종료됐고 워크 결과의 최종 확인이 남아 있습니다.",
  // src/work-followup.mjs
  "실행 종료": "카드 종료",
  "실행 근거 확인 필요": "카드 근거 확인 필요",
  "실행 보류": "카드 보류",
  "답변 범위와 해당 실행의 재개를 확인하세요.": "답변 범위와 해당 카드의 재개를 확인하세요.",
  "배정된 실행을 진행합니다.": "배정된 카드를 진행합니다.",
  "필요한 독립검수와 연결된 후속 실행을 확인하세요.": "필요한 독립검수와 연결된 후속 카드를 확인하세요.",
  "실행은 종료됐습니다. 품질 근거와 전체 완료 조건을 확인하세요.": "카드는 종료됐습니다. 품질 근거와 전체 완료 조건을 확인하세요.",
  "업무 취소": "워크 취소",
  "일부 실행의 연결 근거를 확인하지 못했습니다.": "일부 카드의 연결 근거를 확인하지 못했습니다.",
  "업무 보류": "워크 보류",
  "여러 실행의 후속 처리": "여러 카드의 후속 처리",
  "자동 상태와 현재 실행의 완료·품질 판정이 일치하지 않습니다.": "자동 상태와 현재 카드의 완료·품질 판정이 일치하지 않습니다.",
  "다음 실행과 담당자를 기록하세요.": "다음 카드와 담당자를 기록하세요.",
  // src/work-dashboard.mjs
  "종료 후 미종료 실행 · 확인 필요": "종료 후 미종료 카드 · 확인 필요",
  "업무에 명시한 현재 차례": "워크에 명시한 현재 차례",
  "각 실행의 차례 기록·전달·진행 보고 기준": "각 카드의 차례 기록·전달·진행 보고 기준",
}));

const CHECK_TAIL = " · 해당 실행의 보류·대기 연결 확인 필요"; // 사용자 결정 질문 뒤에 서버가 붙이는 꼬리
const PHASE = /^실행 (\d+\/\d+건 종료)(?: · 남은 실행 (\d+건))?( · 업무는 미완료)?$/; // 워크의 진행 줄(flowPhase)
const ROUND = /^(\d+라운드|병렬 실행 \d+건) · (.+)$/s; // 워크의 티키타카 줄(flowLabel)
const STEP = /^(.+): ([^\s:]+\/[^\s:]+)$/; // 여러 카드의 다음 행동 한 칸: "이름표: 저장소/카드ID"
const WAIT_TAIL = /^(.+)( · [^·]+\(그때까지 놀고 있음 알림 없음\))$/s; // 기다리는 시각을 적어 둔 워크의 차례 이유

export function screenText(text: string): string;
export function screenText(text: string | undefined): string | undefined;
export function screenText(text: string | undefined): string | undefined {
  if (!text) return text;
  const exact = SCREEN_TEXT.get(text);
  if (exact) return exact;
  const phase = PHASE.exec(text);
  if (phase) return `카드 ${phase[1]}${phase[2] ? ` · 남은 카드 ${phase[2]}` : ""}${phase[3] ? " · 워크는 미완료" : ""}`;
  const round = ROUND.exec(text);
  if (round) return `${round[1].replace("병렬 실행", "병렬 카드")} · ${SCREEN_TEXT.get(round[2]) ?? round[2]}`;
  if (text.endsWith(CHECK_TAIL)) return text.slice(0, -CHECK_TAIL.length) + CHECK_TAIL.replace("실행의", "카드의");
  const wait = WAIT_TAIL.exec(text);
  if (wait) return screenText(wait[1]) + wait[2];
  const steps = text.split(" / ").map((step) => STEP.exec(step));
  if (steps.every((step) => step !== null)) return steps.map((step) => `${SCREEN_TEXT.get(step[1]) ?? step[1]}: ${step[2]}`).join(" / ");
  return text;
}
