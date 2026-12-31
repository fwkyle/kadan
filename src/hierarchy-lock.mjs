// 관계표 등록과 정리는 같은 쓰기 잠금을 사용한다. 남의 잠금은 지우지 않는다.
import fs from 'node:fs';
import path from 'node:path';

export function withHierarchyLock(hierarchyPath, run) {
  const lock = path.join(path.dirname(hierarchyPath), 'hierarchy-register.lock');
  let handle;
  try { handle = fs.openSync(lock, 'wx'); }
  catch (cause) {
    // 잠금 파일이 이미 있을 때만 "남이 쓰는 중"이다. 폴더 없음·권한 오류는 기다려도 풀리지 않으므로 실제 원인을 알린다.
    if (cause?.code !== 'EEXIST') {
      throw Object.assign(
        new Error(`관계표 잠금 파일을 만들지 못함: ${cause?.message ?? cause} (관계표: ${hierarchyPath})`, {cause}),
        {code: cause?.code, lockFailed: true});
    }
    const error = new Error('관계표 쓰기 잠금을 얻지 못함', {cause});
    error.code = 'HIERARCHY_LOCKED';
    throw error;
  }
  try { return run(); }
  finally {
    fs.closeSync(handle);
    fs.unlinkSync(lock);
  }
}
