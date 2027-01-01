import {spawnSync} from 'node:child_process';

// 맥이 깨어 있던 시간만 가는 시계(ms). 순회 도중 잠든 시간을 가르는 데 쓴다: Node의 시계는 맥에서 잠든 동안에도 간다.
// 맥은 커널의 절대 시계(두 번째 값, 1초에 hw.tbfrequency번)를 sysctl 한 번으로 읽는다. 못 읽으면 null이다.
// 리눅스의 performance.now()는 잠든 동안 멈추므로 그대로 쓴다.
export function readAwakeMs(spawn = spawnSync, platform = process.platform) {
  if (platform !== 'darwin') return performance.now();
  try {
    const {status, stdout} = spawn('/usr/sbin/sysctl', ['-n', 'hw.tbfrequency', 'kern.monotonicclock_usecs'],
      {encoding: 'utf8', timeout: 2000});
    const [, perSecond, ticks] = String(stdout).match(/^(\d+)\n\d+ (\d+)\n$/u) ?? [];
    const ms = Number(ticks) / Number(perSecond) * 1000;
    return status === 0 && Number.isFinite(ms) ? ms : null;
  } catch { return null; }
}
