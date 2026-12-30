// 실제 `kadan swap` 재현 틀: 격리 홈 + 격리 tmux 소켓 + 진짜 CLI·원장·카드. 역할 화면만 가짜 실행기가 그린다.
// 가짜 실행기는 이름만 claude다(모델·네트워크 없음): screens/<역할>.txt 내용을 그대로 그리고, 받은 글자를 received/<역할>.log에 적는다.
// 감시기의 관계표 반영(hierarchy-loaded)은 원장에 직접 적는다. 그 부분은 tests/handover-cli.test.mjs가 실제 runWatch로 본다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {appendLedger, readLedger, readMailBody} from '../../src/ledger.mjs';

export const hasTmux = spawnSync('tmux', ['-V']).status === 0;
const cli = fileURLToPath(new URL('../../src/cli.mjs', import.meta.url));
export const IDLE = '작업을 마쳤습니다.\n❯ \n';
export const working = (seconds = 75) => `✢ Grooving… (${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s · ↓ 1.7k tokens)\n❯ \n`;

const FAKE = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const home = process.env.KADAN_HOME, role = process.env.KADAN_ROLE;
process.stdin.setRawMode?.(true);
process.stdin.on('data', chunk => fs.appendFileSync(path.join(home, 'received', role + '.log'), chunk));
let shown = null;
const draw = () => {
  let text = '';
  try { text = fs.readFileSync(path.join(home, 'screens', role + '.txt'), 'utf8'); } catch {}
  if (text === shown) return;
  shown = text;
  process.stdout.write('\\x1b[2J\\x1b[H' + text.replace(/\\n$/, '').replaceAll('\\n', '\\r\\n'));
};
draw();
setInterval(draw, 50);
`;

export async function until(check, what, timeout = 10_000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`시험 대기 상한: ${what}`);
    await delay(50);
  }
}

// parents: 관계표. 표에 있는 역할 가운데 roles에 적은 것만 실제로 띄운다.
export function swapRig({parents, by}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-swap-'));
  for (const dir of ['screens', 'received', 'bin']) fs.mkdirSync(path.join(home, dir));
  const socket = path.basename(home), graph = path.join(home, 'parents.json'), context = path.join(home, 'context.md');
  fs.writeFileSync(graph, JSON.stringify(parents));
  fs.writeFileSync(context, '격리 시험 범위');
  const bin = path.join(home, 'bin', 'claude'), claude = `${bin} --model fake-model`;
  fs.writeFileSync(bin, FAKE, {mode: 0o755});
  const env = {...process.env, KADAN_HOME: home, KADAN_SOCKET: socket, KADAN_WINDOW: 'none', KADAN_FLOOR: 'tmux', KADAN_ROLE: by,
    // 화면 방식·신뢰 창·첫 인사 확인은 이 시험의 대상이 아니다. 기다림만 줄인다.
    KADAN_ALT_CHECK_MS: '0', KADAN_TRUST_TRIES: '1', KADAN_TRUST_INTERVAL_MS: '1', KADAN_START_BRIEF_TRIES: '1', KADAN_START_BRIEF_INTERVAL_MS: '1'};
  delete env.TMUX; delete env.TMUX_PANE;
  const tmux = (...args) => spawnSync('tmux', ['-L', socket, ...args], {env, encoding: 'utf8'});
  const raw = (args, role = by) => spawnSync(process.execPath, [cli, ...args],
    {env: {...env, KADAN_ROLE: role}, cwd: os.tmpdir(), encoding: 'utf8', timeout: 20_000, input: ''});
  const run = (args, role) => { const r = raw(args, role); assert.equal(r.status, 0, `${args.join(' ')}\n${r.stderr}${r.stdout}`); return r.stdout; };
  const json = (args, role) => JSON.parse(run(args, role));
  const rig = {home, socket, graph, context, env, tmux, raw, run, json, by};
  rig.capture = role => tmux('capture-pane', '-p', '-t', `=kadan-${role}:`).stdout;
  rig.alive = role => tmux('has-session', '-t', `=kadan-${role}`).status === 0;
  // 화면 파일을 바꾸고 tmux 화면에 실제로 그려질 때까지 기다린다.
  rig.screen = async (role, text) => {
    fs.writeFileSync(path.join(home, 'screens', `${role}.txt`), text);
    const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
    await until(() => { const shown = rig.capture(role); return lines.every(line => shown.includes(line)); }, `${role} 화면`);
  };
  rig.start = async (role, screen = IDLE, profile = 'worker') => {
    fs.writeFileSync(path.join(home, 'screens', `${role}.txt`), screen);
    run(['start', role, '--cmd', claude, '--cwd', os.tmpdir(), '--profile', profile]);
    await rig.screen(role, screen);
  };
  rig.received = role => { try { return fs.readFileSync(path.join(home, 'received', `${role}.log`), 'utf8'); } catch { return ''; } };
  rig.card = key => json(['card', 'show', key]);
  rig.assign = (id, role) => {
    const source = path.join(home, `${id}.md`);
    fs.writeFileSync(source, `# ${id}\n\n## 읽고 시작할 것\n- ${context} — 기준\n`);
    const created = json(['card', 'create', `qa/${id}`, '--repo-path', home, '--source', source]);
    json(['card', 'update', created.key, '--revision', '1', '--status', 'assigned', '--scope', '격리 시험', '--board', 'qa', '--role', role,
      '--note', '배정', '--rally-id', 'r1', '--rally-title', '묶음', '--rally-round', '1', '--rally-step', 'implementation']);
    run(['send', role, '--task', id, '시험 지시']);
    return created.key;
  };
  // 사람이 그 창에서 방금 입력한 표시. 판정은 60초 앞선 값까지 받으므로 느린 CI에서도 보호 시간 안이다.
  rig.typing = role => assert.equal(tmux('set-option', '-t', `=kadan-${role}:`, '@kadan_human_input', String(Math.floor(Date.now() / 1000) + 55)).status, 0);
  rig.idle = role => assert.equal(tmux('set-option', '-u', '-t', `=kadan-${role}:`, '@kadan_human_input').status, 0);
  // 전환 완료 편지 직전까지: swap → 후임 accept → finish(관계표 반영 대기) → 감시기 반영 기록.
  rig.prepareSwap = async (from, to, screen = IDLE) => {
    fs.writeFileSync(path.join(home, 'screens', `${to}.txt`), screen);
    const s = json(['swap', from, '--manual', '--to', to, '--at-boundary', '--hierarchy', graph, '--context', context, '--cwd', os.tmpdir(), '--cmd', claude]);
    await rig.screen(to, screen);
    rig.beforeAccept?.(s);
    const receipt = path.join(home, `receipt-${s.id}.json`);
    fs.writeFileSync(receipt, JSON.stringify({taskIds: s.taskIds, evidencePaths: [context], nextAction: '이어서 진행'}));
    json(['swap', 'accept', s.id, '--receipt', receipt], to);
    assert.equal(json(['swap', 'finish', s.id, '--timeout', '0']).phase, 'routes-pending');
    rig.beforeTransfer?.(s);
    appendLedger({kind: 'hierarchy-loaded', path: graph, hash: createHash('sha256').update(fs.readFileSync(graph)).digest('hex'), pid: process.pid}, home);
    return s;
  };
  rig.finish = s => json(['swap', 'finish', s.id, '--timeout', '0']);
  rig.ledger = () => readLedger(home);
  rig.mails = (role, pattern) => rig.ledger().filter(e => e.kind === 'send' && e.role === role && pattern.test(readMailBody(e.digest, home) ?? ''));
  rig.cleanup = () => {
    console.error(`격리 소켓 kill-server: ${socket}`);
    tmux('kill-server'); // 이 틀이 만든 소켓만
  };
  return rig;
}
