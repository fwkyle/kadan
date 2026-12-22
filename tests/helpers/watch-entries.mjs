// 감시 판독기(createWatchMailReader)는 원장 배열 대신 수집 손잡이를 내준다. 시험이 배열 기준과 비교할 때 쓴다:
// 평범한 배열이면 그대로, 손잡이면 호출 시점에 그 조회를 전부 읽은 배열이다.
export const listOf = entries => Array.isArray(entries) ? entries : entries.scan(null);
