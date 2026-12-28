// Why: 복원 판단은 가짜 입출력으로 검증하고, 실제 실행은 기존 start·send CLI 경계로만 한다.
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {readSystemLedger} from './ledger.mjs';
import {readWindowSetting} from './window-setting.mjs';
import {rottieConnectivity} from './floor-tmux.mjs';
import {readAsRestoreRefusal} from './start-as.mjs';

export const restoreStartDigest = entry => createHash('sha256').update(JSON.stringify(entry)).digest('hex');
const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));

export function systemBootTime({platform = process.platform, run = spawnSync, now = Date.now(),
  uptime = os.uptime} = {}) {
  if (platform !== 'darwin') return now - uptime() * 1000;
  const result = run('sysctl', ['-n', 'kern.boottime'], {encoding: 'utf8', timeout: 5000});
  const seconds = result.status === 0 && String(result.stdout).match(/\bsec\s*=\s*(\d+)/)?.[1];
  return seconds ? Number(seconds) * 1000 : NaN;
}

export function restoreEnvironment({home, setting, connected, env = process.env}) {
  const clean = {...env, KADAN_HOME: home, KADAN_ROLE: 'autostart'};
  for (const key of ['TMUX', 'TMUX_PANE', 'KADAN_PANE_SOCKET', 'KADAN_WINDOW_FORCE',
    'KADAN_ROTTIE_BIN', 'KADAN_SERVER_RESTORE_ID', 'KADAN_SERVER_RESTORE_OF']) delete clean[key];
  const window = setting?.window ?? 'none';
  clean.KADAN_WINDOW = window === 'rottie' && connected ? 'rottie' : 'none';
  if (clean.KADAN_WINDOW === 'rottie') clean.KADAN_ROTTIE_BIN = setting.rottieBin;
  return clean;
}

export function launchServerRole({home, item, id, env = process.env, run = spawnSync,
  read = () => readSystemLedger(home), window = () => readWindowSetting(home),
  connect = bin => rottieConnectivity({bin,
    spawnFn: (executable, args, options) => spawnSync(executable, args, {...options, timeout: 5000})}).ok}) {
  const entries = read();
  const last = entries.findLast(e => e.kind === 'start' && e.session === item.session);
  const index = entries.indexOf(last);
  // 세대 대조와 연결 지문은 준비 때의 마지막 start 기록으로 한다(item.start는 그 세대를 띄운 start라 다를 수 있다).
  const expected = restoreStartDigest(item.lastStart ?? item.start);
  if (!last || restoreStartDigest(last) !== expected
    || entries.slice(index + 1).some(e => (e.session === item.session || e.role === item.role)
      && e.kind === 'stop' && (!item.observedAt || !Number.isFinite(Date.parse(e.t))
        || Date.parse(e.t) > Date.parse(item.observedAt)))) {
    throw new Error('복원 준비 뒤 역할 상태 변경');
  }
  // 죽음 경보는 생존 근거가 아니다. 준비 뒤 새 start·관찰 뒤 stop만 재확인한다.
  const setting = window(); // 손상 설정은 숨김으로 추정하지 않는다.
  let connected = false;
  if (setting?.window === 'rottie') {
    try { connected = connect(setting.rottieBin); } catch { /* 연결 실패일 때만 숨김 허용 */ }
  }
  const childEnv = restoreEnvironment({home, setting, connected, env});
  childEnv.KADAN_SERVER_RESTORE_ID = id;
  childEnv.KADAN_SERVER_RESTORE_OF = expected;
  const hidden = childEnv.KADAN_WINDOW === 'none';
  const args = [cli, 'start', item.role, '--cmd', item.command, '--profile', item.profile,
    '--reason', 'server-restore', '--no-prompt', ...(hidden ? ['--hidden'] : [])];
  const result = run(process.execPath, args, {cwd: item.start.cwd, env: childEnv,
    encoding: 'utf8', timeout: 180_000, maxBuffer: 1024 * 1024});
  // 종료 0만으로 성공을 만들지 않는다. 기존 살아 있는 세션 재사용도 복원 성공이 아니다.
  const started = read().findLast(e => e.kind === 'start' && e.session === item.session);
  if (result.status !== 0 || result.error || !started || started.reused === true
    || started.serverRestoreId !== id || started.serverRestoreOf !== childEnv.KADAN_SERVER_RESTORE_OF
    || started.reason !== 'server-restore' || started.by !== 'autostart') {
    // 자식 start가 "직접 지정(--as) 모델이 막혀 띄우지 않았다"고 알린 경우(표준 오류의 거절 사유 줄)만 구조화한 이유로 올린다.
    // 분류는 자식이 낸 사유로만 한다: 여기서 설정을 다시 읽어 원인을 추정하지 않는다 — 자식이 거절한 뒤 설정이 허용으로 바뀌어도
    // 막힘이고, 다른 이유로 실패한 뒤 설정이 막힘으로 바뀌어도 일반 실패다. 이 복원의 새 시작 기록이 있으면 떴을 수 있어 일반 실패다.
    const refusal = started?.serverRestoreId !== id ? readAsRestoreRefusal(result.stderr) : null;
    if (refusal) throw Object.assign(new Error(refusal.reason), {restoreBlock: refusal});
    throw new Error('서버 복원 시작 기록 확인 실패');
  }
  return {hidden};
}

export function sendRestoreNotice({home, role, message, env = process.env, run = spawnSync}) {
  const childEnv = restoreEnvironment({home, setting: null, connected: false, env});
  const result = run(process.execPath, [cli, 'send', role, '--keep-turn', message], {
    env: childEnv, encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024,
  });
  if (result.status !== 0 || result.error) throw new Error('복원 안내 전달 실패');
}
