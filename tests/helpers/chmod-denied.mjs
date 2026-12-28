// Why: "권한이 없어 확인하지 못함"을 가짜 함수가 아니라 실제 폴더 권한으로 재현하는 시험이 같이 쓴다.
// 권한 000이 막지 않는 환경(root로 도는 실행기)에서는 그 시험이 뜻이 없으므로 먼저 이 함수로 물어 건너뛴다.
import fs from 'node:fs';

// 그 폴더를 권한 000으로 바꿨을 때 실제로 나열이 막히는가. 물어본 뒤 권한은 700으로 되돌린다.
export function chmodDenies(dir) {
  fs.chmodSync(dir, 0);
  try { fs.readdirSync(dir); return false; } catch { return true; } finally { fs.chmodSync(dir, 0o700); }
}
