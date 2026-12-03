// kyle에게 새 경보 알림이 나갈 때 비서 우편함에 남기는 짧은 사본(로티 비서 탭에서 보이게). 규칙·표는 docs/user-notify.md "비서 우편함 사본".
// 판정은 디코 설정·결과와 무관하다: 게시 정책(postPolicy)과 중복만 같은 기준으로 따로 본다. 원 경보의 결과·기록은 건드리지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Mailbox, SECRETARY} from './mailbox.mjs';
import {postPolicy} from './notify-policy.mjs';

export const SECRETARY_COPY_NOTE = 'kyle에게 간 경보의 사본입니다. kyle이 물으면 요약해 답하고, 다른 역할을 깨우거나 고치지 마세요.';
// 같은 키 사본 표시: 키마다 작은 파일 하나($KADAN_HOME/secretary-copy/<키 지문>, 내용은 사본 시각). 두 프로세스(감시기·watch-report)가
// 함께 써도 wx 생성으로 한쪽만 이긴다. 우편·원장은 읽지 않고, 7일 지난 표시는 새 표시를 만들 때 치운다.
export const COPY_MARK_DIR = 'secretary-copy';
export const COPY_MARK_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

// 사본 본문에는 감독용 `할 일:` 구절(원 경보 본문에 든 것 포함)을 싣지 않는다. 원 사용자 알림 본문은 그대로다.
export const stripTodo = text => String(text).replace(/[ \t]*·?[ \t]*할 일:[^\n]*/gu, '').replace(/[ \t]+$/gmu, '');

// opts.targetRoles: 경보가 가리키는 역할들(계정 창 묶음은 여럿). 비서만 가리키면 사본이 없다 — kyle이 비서 탭에서 이미 본다.
export function shouldCopyToSecretary(opts, result) {
  if (opts.kind !== 'alert' || result.duplicate || result.skipped) return false;
  if (!postPolicy(opts).post) return false;
  const roles = opts.targetRoles;
  return !(Array.isArray(roles) && roles.length > 0 && roles.every(role => role === SECRETARY));
}

// 같은 키가 창(windowMs, 없으면 영구) 안에 이미 사본을 남겼으면 false. 키 없는 경보는 호출 쪽이 부르지 않는다.
export function claimCopyKey(home, key, windowMs, now = Date.now()) {
  const dir = path.join(home, COPY_MARK_DIR);
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const file = path.join(dir, createHash('sha256').update(key).digest('hex').slice(0, 32));
  try {
    fs.writeFileSync(file, String(now), {flag: 'wx', mode: 0o600});
    pruneMarks(dir, now);
    return true;
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const at = Number(fs.readFileSync(file, 'utf8'));
  if (!windowMs || (Number.isFinite(at) && now - at < windowMs)) return false;
  fs.writeFileSync(file, String(now), {mode: 0o600});
  return true;
}

function pruneMarks(dir, now) {
  for (const name of fs.readdirSync(dir)) {
    try {
      const file = path.join(dir, name);
      if (now - fs.statSync(file).mtimeMs > COPY_MARK_KEEP_MS) fs.unlinkSync(file);
    } catch { /* 다른 프로세스가 치움 */ }
  }
}

// 경보 1건당 사본 1건 append(경보 수에 비례). 실패는 던지지 않고 한 줄만 남긴다.
export function copyToSecretary(message, opts, result, {home, now = Date.now(), warn = line => process.stderr.write(line)} = {}) {
  if (!shouldCopyToSecretary(opts, result)) return;
  try {
    if (opts.key && !claimCopyKey(home, opts.key, opts.dedupWindowMs, now)) return;
    new Mailbox(home, SECRETARY).sendUnlinked({by: 'watch', category: 'report', message: `${stripTodo(message)}\n\n${SECRETARY_COPY_NOTE}`});
  } catch (error) {
    try { warn(`kadan: 비서 우편함 사본 실패(${String(error.message).slice(0, 120)})\n`); } catch { /* 출력도 막히면 조용히 */ }
  }
}
