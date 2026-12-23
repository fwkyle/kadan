// 자유 세션(solo) 프로필 이름. 다른 모듈을 불러오지 않는 잎 모듈이다.
// Why: role-instructions.mjs는 모듈을 읽는 시점에 이 값으로 프로필 목록을 만든다. 이 값을 solo-guard.mjs(원장·알림 모듈을
// 불러온다)에 두면 solo-guard가 먼저 읽히는 프로세스에서 초기화 전 참조로 죽는다(순환 import). 그래서 값만 따로 둔다.
export const SOLO_PROFILE = 'solo';
