// Why: 받는 창에 확실히 못 넣은 재안내(전송 전 거절 not-sent)가 이어질 때 훑기마다 원장에 2줄씩 쌓이지 않게 한다.
// 오래된미확정·배정미전달·진행자격 재안내가 같은 상한과 같은 세는 방식을 쓴다. 사람 입력 보류는 세지 않는다.
// 이만큼 쌓인 키는 마지막 실패 뒤 하루가 지나야 다시 시도한다.
export const MISS_LIMIT = 3, MISS_RETRY_MS = 24 * 60 * 60_000;

// misses: 키 → {count, at(마지막 실패 시각)}
export const addMiss = (misses, key, at) => misses.set(key, {count: (misses.get(key)?.count ?? 0) + 1, at});
export const resting = (miss, now) => miss?.count >= MISS_LIMIT && now - miss.at < MISS_RETRY_MS;
