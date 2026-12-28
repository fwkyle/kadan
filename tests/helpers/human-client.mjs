// 시험용 사람 client: pty에 실제로 attach한 tmux client. 붙기만 하면 client_activity는 client_created와 같고,
// type()으로 키를 눌러야 활동이 갱신된다(격리 소켓 실측 2026-10-17). 제어 모드 client는 키로 세지 않아 쓰지 않는다.
import {spawn, spawnSync} from 'node:child_process';

// 입력(부모)이나 화면(tmux client) 어느 한쪽이 끊기면 바로 끝낸다. 기본 pty.spawn은 macOS 파이썬(3.9)에서 둘 다 끊기면
// 빈 목록을 select해 영원히 멈춘다: 시험이 강제로 끝난 뒤 부모 없는 파이썬이 며칠씩 남았다(2026-12-24).
export const PTY_ATTACH = `import os,pty,sys
def read(fd):
    try: data = os.read(fd, 1024)
    except OSError: data = b''
    if not data: os._exit(0)
    return data
pty.spawn(sys.argv[1:], read, read)`;

export function attachHuman(tmuxBin, socket, target) {
  const env = {...process.env, TERM: 'xterm-256color'};
  delete env.TMUX; delete env.TMUX_PANE; // 물려받은 바깥 tmux와 섞이지 않게 한다
  const child = spawn('python3', ['-c', PTY_ATTACH, tmuxBin, '-u', '-L', socket, 'attach', '-t', target],
    {stdio: ['pipe', 'ignore', 'ignore'], env});
  child.stdin.on('error', () => {});
  const clients = () => spawnSync(tmuxBin,
    ['-L', socket, 'list-clients', '-t', target, '-F', '#{client_created} #{client_activity}'],
    {encoding: 'utf8', env}).stdout.trim();
  const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const end = Date.now() + 5000;
  while (clients() === '' && Date.now() < end) sleep(20);
  if (clients() === '') { child.kill(); throw new Error('시험 사람 client가 tmux에 붙지 못했다'); }
  return {
    child, clients,
    // 붙은 뒤 delayMs 지나 키를 누른다. 활동은 초 단위라 붙은 시각보다 1초 이상 뒤여야 값이 달라진다.
    type(keys = 'x', delayMs = 2500) {
      sleep(delayMs); child.stdin.write(keys);
      const until = Date.now() + 5000;
      const moved = () => { const [c, a] = clients().split(' ').map(Number); return a > c; };
      while (!moved() && Date.now() < until) sleep(20);
    },
    kill() { child.kill(); },
  };
}
