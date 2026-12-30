import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sendHumanKeys, tmux } from '../src/floor-tmux.mjs';
import { createInputParser, toSendTokens } from '../src/board-input.mjs';
import { buildEntries, cellWidth } from '../src/board-model.mjs';
import { renderFrame } from '../src/board-view.mjs';

// kadan board를 실제 tmux(실행기가 만든 격리 소켓)로 확인한다. 운영 소켓·운영 세션은 쓰지 않는다.
const hasZsh = spawnSync('zsh', ['-fc', 'exit 0']).status === 0;
const strip = (text) => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, label) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) { if (check()) return; await wait(20); }
  assert.fail(`시간 초과: ${label}`);
}
const screenOf = (session) => tmux(['capture-pane', '-p', '-t', `=${session}:`]).stdout;
const titleOf = (session) => tmux(['display-message', '-p', '-t', `=${session}:`, '#{pane_title}']).stdout.trim();
// 버퍼가 없으면 종료 0에 빈 출력이다. 조회 실패도 빈 출력이라, 종료 코드를 봐야 "남은 버퍼 없음"과 갈린다.
function buffers() {
  const listed = tmux(['list-buffers', '-F', '#{buffer_name}']);
  assert.equal(listed.status, 0, `버퍼 목록 조회 실패: ${listed.stderr || listed.error}`);
  return listed.stdout.trim();
}

async function withPane(session, command, body) {
  const created = tmux(['new-session', '-d', '-s', session, '-x', '80', '-y', '12', ...command]);
  assert.equal(created.status, 0, created.stderr);
  try { return await body(); } finally { tmux(['kill-session', '-t', `=${session}`]); }
}
// board가 하는 그대로: 터미널이 준 바이트 → 해석기 → 전송 토큰 → 바닥 함수.
function typeInto(session, bytes) {
  const pid = tmux(['display-message', '-p', '-t', `=${session}:`, '#{pane_pid}']).stdout.trim();
  const { tokens, over } = toSendTokens(createInputParser().feed(bytes));
  assert.equal(over, false);
  return sendHumanKeys(session, tokens, { allowed: new Set([session]), expectedPid: pid, markState: new Map() });
}
const tempDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), name));

test('격리 tmux: 여러 줄 붙여넣기는 괄호로 감싸 전달되고 앞뒤 글자·키 순서가 유지되며 버퍼가 남지 않는다', async () => {
  const session = 'kadan-board-paste-raw', dir = tempDir('board-raw-');
  const out = path.join(dir, 'bytes'), script = path.join(dir, 'receiver.mjs');
  fs.writeFileSync(out, '');
  fs.writeFileSync(script, `import fs from 'node:fs';
process.stdin.setRawMode(true);
process.stdin.on('data', (b) => fs.appendFileSync(${JSON.stringify(out)}, b));
process.stdout.write('\\x1b[?2004hREADY');\n`);
  await withPane(session, [process.execPath, script], async () => {
    await until(() => screenOf(session).includes('READY'), '수신기 준비');
    typeInto(session, 'ab\x1b[200~line1\nline2;\x1b[201~cd\r');
    await until(() => fs.readFileSync(out, 'utf8').endsWith('cd\r'), '바이트 도착');
    // tmux는 버퍼의 줄바꿈(LF)을 CR로 바꿔 넣는다. 감싸져 있으므로 받는 쪽은 Enter로 읽지 않는다.
    assert.equal(fs.readFileSync(out, 'utf8'), 'ab\x1b[200~line1\rline2;\x1b[201~cd\r');
    assert.equal(buffers(), '');
  });
});

for (const [name, newline] of [['LF', '\n'], ['CR', '\r']]) {
  const skip = !hasZsh && 'zsh 없음';
  test(`격리 tmux: zsh에 여러 줄(${name})을 붙여넣어도 실행되지 않고 입력 줄에 남는다`, { skip }, async () => {
    const session = `kadan-board-paste-zsh-${name}`, dir = tempDir('board-zsh-');
    const first = path.join(dir, '1'), second = path.join(dir, '2');
    // 줄 편집기는 프롬프트를 그린 뒤에 괄호 붙여넣기를 켠다. 켜는 출력 바로 뒤에 창 제목을 붙여, 제목이 보이면 켜진 것이 되게 한다.
    // 모듈을 먼저 불러야 zsh 기본값이 들어 있는 배열에 덧붙는다(-d: 시스템 전역 설정은 읽지 않는다).
    fs.writeFileSync(path.join(dir, '.zshrc'),
      `zmodload zsh/zle\nPS1='READY> '\nzle_bracketed_paste[1]+=$'\\e]2;PASTE-ON\\a'\n`);
    await withPane(session, ['env', `ZDOTDIR=${dir}`, 'zsh', '-d', '-i'], async () => {
      await until(() => titleOf(session) === 'PASTE-ON', 'zsh 괄호 붙여넣기 켜짐');
      typeInto(session, `\x1b[200~: >${first}${newline}: >${second}\x1b[201~`);
      await until(() => screenOf(session).replace(/\n/g, '').includes(second), '붙여넣은 글자 표시');
      await wait(300);
      assert.deepEqual([first, second].map((f) => fs.existsSync(f)), [false, false], '붙여넣기만으로 실행되면 안 된다');
      assert.equal(buffers(), '');
      typeInto(session, '\r'); // 사람이 Enter를 누르면 그때 실행된다
      await until(() => fs.existsSync(first) && fs.existsSync(second), 'Enter 뒤 실행');
    });
  });
}

test('격리 tmux: 글자마다 tmux가 실제로 옮긴 커서 칸 수와 cellWidth가 같다', async () => {
  const glyphs = [...'✅❌⏳⚡⭐✨⏰⛔🌙🚀', ...'⚑⇡▸▶·…│┃↑↓→0#*', '가', 'A'];
  const session = 'kadan-board-width', dir = tempDir('board-width-');
  const out = path.join(dir, 'cols.json'), script = path.join(dir, 'measure.mjs');
  const [tmpName, outName] = [`${out}.tmp`, out].map((p) => JSON.stringify(p));
  // 글자를 줄 처음에 찍고 커서 위치를 물어(ESC[6n) tmux가 센 칸 수를 얻는다.
  fs.writeFileSync(script, `import fs from 'node:fs';
const glyphs = ${JSON.stringify(glyphs)}, cols = [];
let got = '';
const ask = () => process.stdout.write('\\r\\x1b[K' + glyphs[cols.length] + '\\x1b[6n');
process.stdin.setRawMode(true);
process.stdin.on('data', (b) => {
  got += b;
  const m = /\\x1b\\[\\d+;(\\d+)R/.exec(got);
  if (!m) return;
  got = ''; cols.push(Number(m[1]) - 1);
  if (cols.length < glyphs.length) ask();
  else { fs.writeFileSync(${tmpName}, JSON.stringify(cols)); fs.renameSync(${tmpName}, ${outName}); }
});
ask();\n`);
  await withPane(session, [process.execPath, script], async () => {
    await until(() => fs.existsSync(out), '폭 측정');
    const cols = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.deepEqual(glyphs.map((g) => [g, cellWidth(g)]), glyphs.map((g, i) => [g, cols[i]]));
  });
});

test('격리 tmux 80x12: 2칸 이모지가 든 화면이 줄을 넘기지 않고 그린 줄 그대로 보인다', async () => {
  const session = 'kadan-board-frame', dir = tempDir('board-frame-');
  const file = path.join(dir, 'frame'), script = path.join(dir, 'show.mjs');
  const entries = buildEntries({ supers: [{ role: 'x', repos: null }], sessions: new Set(['kadan-x']),
    summary: null, autopilotRepos: null, toSession: (role) => `kadan-${role}` });
  const marks = '✅ ❌ ⏳ ⚡ '.repeat(8);
  const status = { works: [{ title: marks }], rows: [{ title: marks }], decisions: [], alerts: { count: 0, items: [] }, recent: [] };
  const frame = renderFrame({ entries, state: { sel: 0, notice: marks.repeat(2) }, focus: 'list',
    panes: { side: true, desc: true, term: true }, cols: 80, rows: 12, dashboard: '연결됨', desc: { status },
    term: { lines: Array(8).fill(marks), paneWidth: 80, paneHeight: 8, cursor: null } });
  fs.writeFileSync(file, frame);
  fs.writeFileSync(script, `import fs from 'node:fs';
process.stdout.write(fs.readFileSync(${JSON.stringify(file)}, 'utf8') + '\\x1b]2;DRAWN\\x07');
setInterval(() => {}, 1000);\n`);
  await withPane(session, [process.execPath, script], async () => {
    await until(() => titleOf(session) === 'DRAWN', '화면 그리기');
    const shown = screenOf(session).split('\n').slice(0, 12).map((l) => l.trimEnd());
    assert.deepEqual(shown, strip(frame).split('\r\n').map((l) => l.trimEnd()));
  });
});
