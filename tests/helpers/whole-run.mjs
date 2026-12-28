// 카단 역할 세션에서 시험 파일 없이 부른 실행을 거절할지 정한다.
// 이유: 셸 글롭이 0건으로 풀리면 파일 몇 개만 돌리려던 역할이 전체 시험(640여 개)을 돌린다(2026-12-24).
// 사람과 CI의 인자 없는 실행은 그대로 전체를 돈다. --shard도 파일이 없으면 전체 목록을 나누는 것이라 함께 거절한다.
import {insideKadanPane} from '../../src/window-setting.mjs';

export const WHOLE_RUN_REFUSAL = '카단 역할 세션에서 시험 파일 없이 불러 전체 시험을 돌리지 않았습니다. ' +
  '돌릴 파일을 적거나, 전체가 필요하면 --all을 붙이세요(npm test -- --all).';

export function wholeRunRefusal({env, files, all}) {
  if (files.length || all) return null;
  const inRole = Boolean(env.KADAN_ROLE || env.KADAN_PANE_SOCKET) || insideKadanPane(env, 'kadan');
  return inRole ? WHOLE_RUN_REFUSAL : null;
}
