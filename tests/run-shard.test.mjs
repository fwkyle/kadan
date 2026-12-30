import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {parseShard, selectShard} from './helpers/shard.mjs';

// CI 우분투·맥 시험을 조각으로 나누는 계산(tests/helpers/shard.mjs)과, 실행기(tests/run.mjs)가 그 조각만 도는지 본다.
const here = fileURLToPath(new URL('./', import.meta.url));
const runner = path.join(here, 'run.mjs');
const listAll = () => fs.readdirSync(here).filter(f => f.endsWith('.test.mjs')).sort().map(f => `tests/${f}`);

test('두 조각의 합집합은 전체이고 겹치지 않는다(실제 시험 파일 목록)', () => {
  const all = listAll();
  const one = selectShard(all, {index: 1, total: 2});
  const two = selectShard(all, {index: 2, total: 2});
  assert.equal(one.length + two.length, all.length);
  assert.equal(new Set([...one, ...two]).size, all.length);
  assert.deepEqual([...one, ...two].sort(), all);
  assert.ok(one.length > 0 && two.length > 0);
});

test('세 조각의 합집합은 전체이고 겹치지 않는다(실제 시험 파일 목록)', () => {
  const all = listAll();
  const parts = [1, 2, 3].map(index => selectShard(all, {index, total: 3}));
  assert.ok(parts.every(part => part.length > 0));
  assert.equal(new Set(parts.flat()).size, parts.flat().length, '겹치는 파일이 없다');
  assert.deepEqual(parts.flat().sort(), all);
});

// CI 설정(.github/workflows/ci.yml)은 YAML 해석기 없이(의존성 제로) 주석을 뺀 줄로 본다.
// 조각 하나가 표에서 빠지거나 ci 모음 작업이 결과를 안 보면, 시험이 빠진 채 필수 검사가 통과한다.
const ciLines = fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  .split('\n').filter(line => line.trim() && !/^\s*#/.test(line));

// header 줄보다 깊게 들여쓴 몸통 줄. header는 lines 안에 정확히 한 번 있어야 한다.
function block(lines, header) {
  assert.equal(lines.filter(line => line === header).length, 1, `${header.trim()} 줄이 하나다`);
  const start = lines.indexOf(header) + 1;
  const depth = line => line.search(/\S/);
  const end = lines.findIndex((line, i) => i >= start && depth(line) <= depth(header));
  return lines.slice(start, end === -1 ? undefined : end);
}

test('CI 매트릭스: 운영체제마다 1/3·2/3·3/3이 한 번씩 있고, 그 조각을 합치면 시험 파일 전체다', () => {
  const job = block(ciLines, '  test:');
  const [include, ...rows] = block(job, '      matrix:');
  assert.equal(include, '        include:');
  const matrix = rows.map(row => {
    const match = /^ {10}- \{os: ([\w-]+), shard: '([^']+)'\}$/.exec(row);
    assert.ok(match, `읽을 수 있는 매트릭스 줄이다: ${row}`);
    return `${match[1]} ${match[2]}`;
  });
  assert.deepEqual(matrix.toSorted(), ['macos-latest 1/3', 'macos-latest 2/3', 'macos-latest 3/3',
    'ubuntu-latest 1/3', 'ubuntu-latest 2/3', 'ubuntu-latest 3/3']);
  const all = listAll();
  for (const system of ['ubuntu-latest', 'macos-latest']) {
    const shards = matrix.filter(entry => entry.startsWith(`${system} `)).map(entry => parseShard(entry.split(' ')[1]));
    assert.deepEqual(shards.flatMap(shard => selectShard(all, shard)).sort(), all, system);
  }
  // 매트릭스 값이 실제 러너와 실행기 인자로 이어진다.
  assert.ok(job.includes('    runs-on: ${{ matrix.os }}'));
  assert.ok(job.includes('        run: npm test -- ${SHARD:+--shard=$SHARD}'));
  assert.ok(job.includes('          SHARD: ${{ matrix.shard }}'));
});

// 확인 스텝이 조건으로 건너뛰어지거나 다른 스텝으로 갈라지면, 결과를 안 보고도 필수 검사 ci가 통과한다.
function assertSingleCheckStep(lines) {
  const steps = block(block(lines, '  ci:'), '    steps:');
  assert.equal(steps.filter(line => /^ {6}- /.test(line)).length, 1, 'ci 작업의 스텝은 하나다');
  assert.ok(!steps.some(line => /^\s*(- +)?["']?if["']?\s*:/.test(line)), 'ci 작업의 스텝에 if:가 없다');
}

test('CI 모음 작업 ci: 스텝을 건너뛰게 하거나 나눈 사본은 거절한다', () => {
  assertSingleCheckStep(ciLines);
  const name = '      - name: Require every check to succeed';
  const at = ciLines.indexOf(name);
  assert.ok(at > 0);
  const broken = (...lines) => ciLines.toSpliced(at, 1, ...lines);
  assert.throws(() => assertSingleCheckStep(broken(name, '        if: false')), /if:가 없다/);
  assert.throws(() => assertSingleCheckStep(broken('      - if: false', name.replace('- ', '  '))), /if:가 없다/);
  assert.throws(() => assertSingleCheckStep(broken('      - run: "true"', name)), /스텝은 하나다/);
  assert.throws(() => assertSingleCheckStep(broken('      - uses: actions/checkout@v4', name)), /스텝은 하나다/);
});

test('CI 모음 작업 ci: 앞 작업이 실패·취소돼도 돌고, 모든 조각과 공개 문자열 검사가 success일 때만 통과한다', () => {
  const job = block(ciLines, '  ci:');
  assert.ok(job.includes('    if: always()'));
  assert.ok(job.includes('    needs: [test, public-strings]'));
  assert.ok(!job.some(line => /^ {4}name:/.test(line)), '필수 검사 이름이 작업 id 그대로 ci다');
  assert.ok(job.includes('          TEST_RESULT: ${{ needs.test.result }}'));
  assert.ok(job.includes('          PUBLIC_RESULT: ${{ needs.public-strings.result }}'));
  assert.ok(job.includes('        run: test "$TEST_RESULT" = success && test "$PUBLIC_RESULT" = success'));
  // continue-on-error가 있으면 실패한 조각이 있어도 실행이 통과할 수 있다.
  assert.ok(!ciLines.some(line => /continue-on-error/.test(line)));
  assert.ok(block(ciLines, '  test:').includes('      fail-fast: false'));
});

test('같은 입력이면 같은 결과이고 전체 개수 1이면 전부다', () => {
  const all = ['a', 'b', 'c', 'd', 'e'];
  assert.deepEqual(selectShard(all, {index: 1, total: 2}), selectShard(all, {index: 1, total: 2}));
  assert.deepEqual(selectShard(all, {index: 1, total: 1}), all);
  assert.deepEqual(selectShard(all, {index: 1, total: 2}), ['a', 'c', 'e']);
  assert.deepEqual(selectShard(all, {index: 2, total: 2}), ['b', 'd']);
});

test('새 파일을 하나 더해도 어느 한 조각에 정확히 한 번 들어간다', () => {
  const all = listAll();
  for (const extra of ['tests/aaa-new.test.mjs', 'tests/mmm-new.test.mjs', 'tests/zzz-new.test.mjs']) {
    const grown = [...all, extra].sort();
    const hits = [1, 2].filter(index => selectShard(grown, {index, total: 2}).includes(extra));
    assert.equal(hits.length, 1, extra);
    const union = [1, 2].flatMap(index => selectShard(grown, {index, total: 2}));
    assert.equal(union.length, grown.length);
  }
});

test('조각 인자: 1/2·2/2는 받고 0/2·3/2·형식 오류는 이유를 적어 거절한다', () => {
  assert.deepEqual(parseShard('1/2'), {index: 1, total: 2});
  assert.deepEqual(parseShard('2/2'), {index: 2, total: 2});
  assert.throws(() => parseShard('0/2'), /1부터 전체 개수\(2\) 사이/);
  assert.throws(() => parseShard('3/2'), /1부터 전체 개수\(2\) 사이/);
  assert.throws(() => parseShard('1/0'), /전체 개수는 1 이상/);
  for (const bad of ['', '1', '1/', '/2', 'a/b', '1/2/3', '-1/2', '1.5/2', '1 /2']) {
    assert.throws(() => parseShard(bad), /번호\/전체/, JSON.stringify(bad));
  }
});

// 가짜 시험 파일 3개를 실행기에 직접 넘겨, 조각마다 돈 파일이 다르고 합치면 전체인지 본다.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-shard-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const log = path.join(dir, 'ran.log');
  const names = ['a', 'b', 'c'].map(n => path.join(dir, `${n}.test.mjs`));
  for (const file of names) {
    fs.writeFileSync(file, `import test from 'node:test';import fs from 'node:fs';
test('fake', () => fs.appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(path.basename(file))} + '\\n'));`);
  }
  return {names, log};
}
const ran = log => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).sort() : []);
const runShard = (shard, names) => spawnSync(process.execPath, [runner, ...shard, ...names], {encoding: 'utf8', env: process.env});

test('실행기: --shard=1/2와 2/2가 서로 다른 파일을 돌고 합치면 전부이며 완료 줄이 조각 크기를 적는다', t => {
  const {names, log} = fixture(t);
  const first = runShard(['--shard=1/2'], names);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(ran(log), ['a.test.mjs', 'c.test.mjs']);
  assert.match(first.stderr, /시험 조각 1\/2: 전체 3개 중 2개/);
  assert.match(first.stderr, /시험 파일: 완료 2\/2, 실패 0/);
  const second = runShard(['--shard', '2/2'], names);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(ran(log), ['a.test.mjs', 'b.test.mjs', 'c.test.mjs']);
  assert.match(second.stderr, /시험 조각 2\/2: 전체 3개 중 1개/);
  assert.match(second.stderr, /시험 파일: 완료 1\/1, 실패 0/);
});

test('실행기: 조각에 고른 파일이 0개면 시험을 돌리지 않고 실패한다(검수 재현 두 가지)', t => {
  const {names, log} = fixture(t);
  // 파일 1개를 2/2로 나누면 2번 조각이 빈다. 번호가 전체 파일 수를 넘어도 같다.
  for (const [shard, files] of [['--shard=2/2', names.slice(0, 1)], ['--shard=456/456', names]]) {
    const result = runShard([shard], files);
    assert.notEqual(result.status, 0, shard);
    assert.match(result.stderr, /고른 시험 파일이 0개/, shard);
    assert.doesNotMatch(result.stderr, /시험 파일: 완료/, shard);
  }
  assert.deepEqual(ran(log), []);
  // --shard가 없으면 기존 동작 그대로 돈다.
  assert.equal(runShard([], names.slice(0, 1)).status, 0);
  assert.deepEqual(ran(log), ['a.test.mjs']);
});

test('실행기: 잘못된 조각 인자는 시험을 하나도 돌리지 않고 실패한다', t => {
  const {names, log} = fixture(t);
  for (const bad of [['--shard=0/2'], ['--shard=3/2'], ['--shard=x'], ['--shard']]) {
    const result = runShard(bad, names);
    assert.notEqual(result.status, 0, bad.join(' '));
    assert.match(result.stderr, /조각/, bad.join(' '));
  }
  assert.deepEqual(ran(log), []);
});
