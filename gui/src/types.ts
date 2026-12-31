export type Stamp = {
  collectedAt: string;
  runtime?: { commit?: string; startedAt?: string; dirty?: boolean } | null;
};
// 결정 안내 두 가지. 알릴 것이 있을 때만 온다.
export type DecisionNotices = {
  decisionWarning?: string; // 읽지 못해 건너뛴 결정이 있다는 서버 문구
  unknownRepoDecisions?: number; // 저장소 하나를 고른 화면에서, 저장소를 알 수 없는 열린 결정 수
};
export type Row = {
  key: string;
  kind: "work" | "execution";
  workKey?: string;
  workType?: string;
  title: string;
  originalTitle?: string;
  id?: string;
  repo: string;
  revision: number;
  state: string;
  stateLabel: string;
  stored?: string;
  healthKind: string;
  healthLabel: string;
  healthReason: string;
  bucket?: string;
  board?: string;
  owner?: string;
  at?: string;
  reportAt?: string;
  reportLabel?: string;
  signalAt?: string;
  signalLabel?: string;
  purpose?: string;
  summary?: string;
  next?: string;
  scope?: string;
  model?: string;
  modelTitle?: string;
  effort?: string;
  flowLabel?: string;
  reviewLabel?: string;
  flowTitle?: string;
  flowPhase?: string;
  rallyStep?: string;
  difficulty?: 'hard' | null; // hard인 카드만 값이 온다
  turnLabel?: string;
  turnReason?: string;
  parentWorkKey?: string;
  failureReason?: string;
  // 라운드가 있는 열린 업무 행에만 온다. 서버 dashboard/work-round.mjs가 상세 라운드 표의 flow에서 옮긴다.
  roundNow?: { round: number; label: string; openedAt: string | null };
  // 카드별 작업 시간(ms)과 실제 모델 판정. 서버 card-worktime.mjs가 계산한다.
  workMs?: number | null;
  workBasis?: "start" | "assigned" | null;
  waitMs?: number | null;
  closeMs?: number | null;
  reworks?: number | null;
  profile?: string | null;
  modelState?: "known" | "unknown" | null;
};
export type Field = {
  name: string;
  label: string;
  value: string | number;
  type: "text" | "textarea" | "select" | "radio" | "number" | "hidden";
  options: [string, string][] | null;
  recommendedValue?: string;
  required: boolean;
};
export type FormSpec = {
  action: string;
  title: string;
  fields: Field[];
  disabled?: boolean;
};
export type Mail = {
  card?: { key: string; title: string } | null;
  mailId?: string;
  digest?: string;
  t: string;
  by: string;
  role: string;
  currentSender?: string;
  currentRecipient?: string;
  preview?: string;
  status: string;
  replyStatus?: string;
  resolvedReason?: string;
  read?: boolean;
  executionKey?: string;
  workKey?: string;
  replyTo?: string;
};
export type Decision = {
  id: string;
  card: string | null; // 채팅 질문(chat)은 카드 없이 업무(work)로만 등록된다
  chat?: boolean;
  work?: string;
  revision: number;
  question: string;
  body?: {bytes: number; sha256: string};
  bodyText?: string;
  bodyError?: string;
  replyTo?: string;
  replyDelivery?: {status: string; role: string; error?: string};
  questionTitle?: string;
  questionHtml?: string;
  reason: string;
  reasonHtml?: string;
  recommendation: string;
  reversible?: string; // 요청할 때 붙은 '되돌리는 방법'(완전자율에서 추천대로 진행할 자격 표시)
  proceeded?: { by: string; at: string; recommendation: string; reversible: string }; // 완전자율이 추천대로 진행했다는 기록(결정은 열려 있다)
  requestedBy: string;
  at: string;
  options: string[];
  status: string;
  answer?: { text: string; choice?: string; at: string };
  delivery?: { status: string; role?: string; error?: string };
  cancelReason?: string;
};
export type HistoryEntry = {
  at?: string;
  by?: string;
  kind?: string;
  action?: string;
  note?: string;
  progress?: string;
  nextAction?: string;
  result?: string;
  transition?: string;
  turn?: string;
  status?: string;
};
export type DetailData = Stamp & Pick<DecisionNotices, "decisionWarning"> & {
  key: string;
  kind: "work" | "execution";
  revision: number;
  title: string;
  row: Row;
  forms: FormSpec[];
  reviewFlow?: ReviewFlow | null;
  reviewFlows?: ReviewFlow[];
  summaryHtml?: string;
  facts: [string, string | null][];
  history: HistoryEntry[];
  mail: Mail[];
  mailTotal: number;
  instructions?: {
    body: string;
    prefixHtml: string;
    sections: { title: string; label: string; content: string; html: string }[];
  };
  report?: { html: string; state: string; at?: string; by?: string };
  runs?: { role?: string; state?: string; result?: string; at?: string }[];
  related?: {
    key: string;
    title: string;
    rallyRound: string;
    rallyStep: string;
    displayState: string;
  }[];
  executions?: { key: string; phase: string; round: number; row: Row | null }[];
};
export type ReviewStage = {
  key: string;
  title: string;
  role?: string;
  step: string;
  state: string;
  stateLabel: string;
  outcome: string | null;
  outcomeLabel: string;
  resultAt: string | null;
  resultBy: string | null;
  hasResult: boolean;
  stale: boolean;
};
export type ReviewFlow = {
  id: string;
  title: string;
  cardKeys: string[];
  reviewCount: number;
  fixCount: number;
  verdict: string;
  label: string;
  summary: string;
  rounds: {number: number; work: ReviewStage[]; review: ReviewStage[]}[];
  warnings: string[];
  pendingResults: number;
};
export type Paged<T> = Stamp & {
  items: T[];
  total: number;
  page: number;
  pages: number;
  pageSize?: number;
};
export type Summary = Stamp & {
  secretary?: boolean | null; // 비서가 살아 있나. null = 세션 상태 모름
  decisions: number | null;
  waiting: number | null;
  autopilot?: import("./autopilot-repos").AutopilotStrip; // Autopilot 상태(서버가 이미 읽은 원장·결정으로 계산)
  sidebar?: { repo: string; decisions: number | null; merges: number | null; super: string | null }[]; // 사이드 탭 재료
  counts: { work: number | null; executions: number; unlinked: number };
  errors: string[];
};
export type WorktimeRow = {
  profile: string;
  model: string | null;
  effort: string;
  step: string;
  count: number;
  medianMs: number;
  meanMs: number;
  assignedBasis: number;
  reworkCards: number;
};
export type WorktimeData = Stamp & {
  period: "today" | "7d" | "all";
  since: string | null;
  count: number;
  noDuration: number;
  unknownReasons: Record<string, number>;
  rows: WorktimeRow[];
};
