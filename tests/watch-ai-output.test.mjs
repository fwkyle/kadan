// AI 호출 출력이 조각 경계에서 깨지거나, 부모가 늦게 읽는다고 뒷부분이 잘리지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {runJudgeProcess} from '../src/watch-ai-process.mjs';
import {stopChild} from './helpers/child-cleanup.mjs';

const callProcess = fileURLToPath(new URL('../src/watch-call-process.mjs', import.meta.url));
const MB = 1024 * 1024;
const nodeCommand = code => `'${process.execPath}' -e '${code}'`;
const judge = (code, settings = {}) => runJudgeProcess(nodeCommand(code),
  {timeout: 20_000, input: '', reportComplete: () => false, env: process.env, ...settings});

// "한글" 여섯 바이트를 한 바이트씩 쉬어 가며 보낸다.
const splitCode = stream => `const b=Buffer.from("한글🙂");let i=0;
  const t=setInterval(()=>{if(i===b.length)return clearInterval(t);process.${stream}.write(b.subarray(i,++i));},40);`;

for (const maxBytes of [0, 4096]) {
  for (const stream of ['stdout', 'stderr']) {
    test(`조각 경계에 걸친 한글이 깨지지 않는다(${stream}, 상한 ${maxBytes || '없음'})`, async () => {
      const result = await judge(splitCode(stream), {maxBytes});
      assert.equal(result.status, 0);
      assert.equal(result[stream], '한글🙂');
    });
  }
}

test('상한을 넘긴 출력은 125로 끝나고 부모가 모으는 양은 상한 안이다', async () => {
  const result = await judge('process.stdout.write("가".repeat(4*1024*1024))', {maxBytes: 100_000});
  assert.equal(result.status, 125);
  assert.match(result.stderr, /KADAN_JUDGE_OUTPUT_LIMIT=1/);
  assert.ok(Buffer.byteLength(result.stdout) <= 100_000 + 3, '넘는 조각은 넘기지 않는다');
});

// 부모가 delayMs 뒤에야 읽기 시작하는 호출. delayMs가 null이면 끝까지 읽지 않는다.
async function slowParent(t, code, {maxBytes, delayMs}) {
  const child = spawn(process.execPath, [callProcess, nodeCommand(code), '20000', ...(maxBytes ? [String(maxBytes)] : [])],
    {stdio: ['pipe', 'pipe', 'pipe', 'ipc']});
  t.after(() => stopChild(child));
  child.stdin.end();
  const started = Date.now();
  const result = {stdout: [], stderr: []};
  if (delayMs === null) {
    result.status = await new Promise(resolve => child.once('exit', resolve));
  } else {
    const closed = new Promise(resolve => child.once('close', resolve));
    // 듣는 쪽을 먼저 붙이고 세워 둔다. 붙이지 않으면 자식이 끝날 때 Node가 안 읽은 출력을 버려 잘림과 구별되지 않는다.
    for (const name of ['stdout', 'stderr']) child[name].on('data', data => result[name].push(data)).pause();
    await new Promise(resolve => setTimeout(resolve, delayMs));
    for (const name of ['stdout', 'stderr']) child[name].resume();
    result.status = await closed;
  }
  return {status: result.status, elapsedMs: Date.now() - started,
    stdout: Buffer.concat(result.stdout).toString(), stderr: Buffer.concat(result.stderr).toString()};
}
const bigOutput = (stream, size, status) =>
  `process.exitCode=${status};process.${stream}.write("x".repeat(${size})+"[끝]")`;

for (const [stream, status] of [['stdout', 0], ['stderr', 3]]) {
  test(`부모가 늦게 읽어도 ${stream} 뒷부분이 잘리지 않고 종료 코드 ${status}이 유지된다`, async t => {
    const result = await slowParent(t, bigOutput(stream, 3 * MB, status), {maxBytes: 8 * MB, delayMs: 1500});
    assert.equal(result[stream].length, 3 * MB + 3);
    assert.ok(result[stream].endsWith('[끝]'));
    assert.equal(result.status, status);
  });
}

test('상한 없는 호출도 부모가 늦게 읽을 때 뒷부분이 잘리지 않는다', async t => {
  // 뒤쪽 조각만 밀리는 크기: 이보다 크면 pipe가 안쪽 명령을 세워 두어 부모가 읽을 때까지 끝나지 않는다.
  for (const size of [40_000, 80_000, 160_000, 320_000]) {
    const result = await slowParent(t, bigOutput('stdout', size, 0), {maxBytes: 0, delayMs: 700});
    assert.equal(result.stdout.length, size + 3, `크기 ${size}`);
    assert.equal(result.status, 0);
  }
});

test('부모가 끝까지 읽지 않으면 정해진 시간 뒤 끝나고, 잘린 출력을 성공으로 알리지 않는다', async t => {
  const result = await slowParent(t, bigOutput('stdout', 3 * MB, 0), {maxBytes: 8 * MB, delayMs: null});
  assert.ok(result.elapsedMs < 12_000, `${result.elapsedMs}ms`);
  assert.notEqual(result.status, 0);
});

// 부모가 IPC·stderr는 둔 채 stdout 읽기 끝만 닫는 호출. ready가 stderr에 보이면 닫는다. 읽기 끝을 닫은 뒤 걸린 시간을 잰다.
async function closeStdout(t, code, {maxBytes, ready}) {
  const child = spawn(process.execPath, [callProcess, nodeCommand(code), '20000', ...(maxBytes ? [String(maxBytes)] : [])],
    {stdio: ['pipe', 'pipe', 'pipe', 'ipc']});
  t.after(() => stopChild(child));
  child.stdin.end();
  child.stdout.on('data', () => {}).pause();
  let stderr = '';
  await new Promise(resolve => child.stderr.on('data', data => { stderr += data; if (stderr.includes(ready)) resolve(); }));
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(child.exitCode, null, '닫기 전에는 끝나지 않았다');
  const exited = new Promise(resolve => child.once('exit', resolve));
  const closedAt = Date.now();
  child.stdout.destroy();
  return {status: await exited, elapsedMs: Date.now() - closedAt, stderr};
}

for (const status of [0, 3]) {
  test(`밀린 출력을 넘기는 중 부모가 stdout만 닫으면 성공으로 알리지 않는다(원래 코드 ${status})`, async t => {
    const code = `process.exitCode=${status};process.stdout.write("x".repeat(${3 * MB}),()=>process.stderr.write("ready"))`;
    const result = await closeStdout(t, code, {maxBytes: 8 * MB, ready: 'ready'});
    assert.equal(result.status, status || 1);
    assert.ok(result.elapsedMs < 4000, `5초 상한이 아니라 쓰기 실패로 끝난다: ${result.elapsedMs}ms`);
  });
}

for (const maxBytes of [0, 8 * MB]) {
  test(`명령이 도는 중 부모가 stdout만 닫으면 1로 끝나고 명령도 남지 않는다(상한 ${maxBytes || '없음'})`, async t => {
    // 쓰기 실패를 무시하고 계속 도는 명령. 정리가 빠져도 5초 뒤 스스로 끝난다.
    const code = `process.stdout.on("error",()=>{});setInterval(()=>process.stdout.write("x"),50);
      setTimeout(()=>process.exit(0),5000);process.stderr.write("pid="+process.pid+";")`;
    const result = await closeStdout(t, code, {maxBytes, ready: ';'});
    assert.equal(result.status, 1);
    assert.ok(result.elapsedMs < 3000, `${result.elapsedMs}ms`);
    const pid = Number(result.stderr.match(/pid=(\d+);/)[1]);
    // 끝난 프로세스가 목록에서 사라지는 데 걸리는 짧은 시간만 기다린다(명령 스스로는 5초 뒤에야 끝난다).
    const gone = () => { try { process.kill(pid, 0); return false; } catch { return true; } };
    for (let i = 0; i < 20 && !gone(); i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(gone(), '안쪽 명령이 남았다');
  });
}

test('중단·보고 완료·시간 초과·명령 실패의 종료 코드와 표시는 그대로다', async () => {
  const waiting = 'setInterval(()=>{},1000)';
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  const [cancelled, reported, timedOut, failed] = await Promise.all([
    judge(waiting, {maxBytes: 4096, signal: controller.signal}),
    judge(waiting, {maxBytes: 4096, reportComplete: () => true}),
    judge(waiting, {maxBytes: 4096, timeout: 500}),
    judge('process.exit(7)', {maxBytes: 4096}),
  ]);
  assert.equal(cancelled.status, 143);
  assert.match(cancelled.stderr, /KADAN_JUDGE_CANCELLED=1/);
  assert.equal(reported.status, 0);
  assert.equal(timedOut.status, 124);
  assert.match(timedOut.stderr, /KADAN_JUDGE_TIMEOUT=1/);
  assert.equal(failed.status, 7);
});
