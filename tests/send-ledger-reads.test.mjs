// Why: 우편 한 통이 원장 전체를 여러 번 읽으면 원장이 커질수록 한 통의 비용이 그대로 커진다(CHK-PERF-002).
// 원장·카드·업무는 처음 한 번만 읽고, 안전 판정(소유·PID, 답장 수신 책임자) 직전에는 그 뒤에 붙은 줄만 확인한다.
// 관련된 줄이 끼었을 때만 전체를 다시 읽는다(줄 종류별 판정은 tests/cli-dup-reads.test.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = process.env.SEND_READS_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const child = path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers/send-ledger-reads-child.mjs');

function run(scenario) {
  const out = spawnSync(process.execPath, [child, root, scenario], {encoding: 'utf8', timeout: 60_000});
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout.trim().split('\n').at(-1));
}

// 정상 흐름은 바로 넣기·답장·최종 답장·차례 반환·보관(시작 기록 없음, 입력 보호로 막힘) 모두 원장 전체 읽기 1회다.
// turn-noise: 차례 반환 앞과 전송 앞에 감시 순회가 끼어도 같다.
for (const scenario of ['plain', 'store', 'storework', 'reply', 'final', 'work', 'peer', 'turn', 'turn-noise', 'hold']) {
  test(`우편 한 통의 원장 읽기 횟수: ${scenario}`, () => {
    const result = run(scenario);
    assert.equal(result.outcome, 'ok', result.logs.join('\n'));
    assert.equal(result.calls.length, 1, JSON.stringify(result.calls));
    assert.ok(result.lists.cards <= 1 && result.lists.works <= 1, JSON.stringify(result.lists));
  });
}

test('차례 반환 우편: 차례가 돌아가고 꼬리가 붙은 우편이 한 통 전달된다', () => {
  const result = run('turn');
  assert.equal(result.floorSends, 1);
  assert.equal(result.turnOwner, 'receiver');
  assert.ok(result.logs.some(line => line.includes('"turnReturn"')), result.logs.join('\n'));
});

test('첫 읽기와 차례 반환 사이에 책임 감독이 바뀌면 다시 읽고 차례를 넘기지 않는다', () => {
  const result = run('turn-handover');
  assert.equal(result.turnOwner, 'sender', '옛 책임자에게 차례가 가지 않는다');
  assert.ok(result.logs.some(line => line.includes('차례 반환 건너뜀')), result.logs.join('\n'));
  assert.ok(result.calls.length > 1, '인계가 끼었으므로 다시 읽는다');
});

test('입력 보호로 막힌 우편: 차례가 되돌아가고 꼬리 없이 보관된다', () => {
  const result = run('hold');
  assert.equal(result.turnOwner, 'sender');
  assert.equal(result.last.transport, 'mailbox');
  assert.equal(result.last.workKey, 'r/w1');
});

test('준비와 전송 사이에 수신자가 새로 시작되면 옛 PID로 보내지 않고 보관한다', () => {
  const result = run('generation');
  assert.equal(result.floorSends, 0);
  assert.ok(result.logs.some(line => line.includes('바로 넣지 못해 보관했습니다')), result.logs.join('\n'));
});
