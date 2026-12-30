import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readLedger} from '../src/ledger.mjs';
import {openDatabase} from '../src/storage.mjs';
import {CardStore} from '../src/card-store.mjs';
import {WorkStore} from '../src/work-store.mjs';
import {workCommand} from '../src/work-command.mjs';
import {createWatchStoreReaders} from '../src/watch-store-cache.mjs';
import {planNotSentNotices} from '../src/watch-not-sent-notice.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = path.join(root, 'src/cli.mjs');
const hasTmux = spawnSync('tmux', ['-V']).status === 0;
const KEY = 'repo-a/work-allow';
// --dispatch 없이 --assign만 비었을 때의 문구(KDN-TODO-069). 쓰지 않은 --dispatch를 가리키지 않는다.
const ASSIGN_ONLY = /--assign에는 역할 이름이 필요하다\(실행은 만들지 않았다\): --assign <역할>/;

const RUNNERS = {
  claude: {spawn: 'claude --model {model} --effort {effort} --dangerously-skip-permissions'},
  codex: {spawn: 'codex -p lite --model "{model}" -c model_reasoning_effort="{effort}"'},
};
const SETTINGS = {
  version: 1,
  revision: 7,
  activePreset: 'P1',
  presets: {
    P1: {
      roles: {
        worker: {runner: 'claude', model: 'worker-model', effort: 'high'},
        reviewer: {runner: 'codex', model: 'primary-reviewer-model', effort: 'high'},
      },
    },
  },
  runners: RUNNERS,
};

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-work-allow-'));
  workCommand(['create', KEY], {
    title: '업무', goal: '결과', scope: '범위', acceptance: '완료 조건',
    owner: '감독', 'repo-path': home, board: '시험판',
  }, {home, by: '감독'});
  const body = path.join(home, 'card-body.md');
  const ruleFile = path.join(home, 'rules.md');
  fs.writeFileSync(ruleFile, '# 규칙\n');
  fs.writeFileSync(body, `# 검수\n\n## 읽고 시작할 것\n- ${ruleFile} — 규칙\n`);
  return {home, body};
}

function snapshot(home) {
  const hash = crypto.createHash('sha256');
  const walk = dir => {
    const entries = fs.readdirSync(dir, {withFileTypes: true})
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else hash.update(`${path.relative(home, full)}\0${fs.readFileSync(full)}\0`);
    }
  };
  walk(home);
  return hash.digest('hex');
}

// 같은 자리의 입력 거절은 모두 종료 코드 2다(TODO:KDN-TODO-942). 문구는 그대로이고 실행은 만들지 않는다.
test('work execute --assign의 사전 입력 거절은 단계·읽을 문서·역할 이름·판 모두 종료 코드 2다', () => {
  const {home, body} = fixture();
  const bare = path.join(home, 'bare.md');
  fs.writeFileSync(bare, '# 읽을 문서 없는 지시\n');
  for (const [id, board] of [['work-no-board', undefined], ['work-bad-board', '나쁜 판']]) {
    workCommand(['create', `repo-a/${id}`], {title: '업무', goal: '결과', scope: '범위', acceptance: '완료 조건',
      owner: '감독', 'repo-path': home, board}, {home, by: '감독'});
  }
  const cases = [
    ['단계', KEY, {phase: 'release'}, /^--assign은 implementation\|fix\|review\|research 실행에만 쓴다 \(release는 묶음에 들어가지 않는다\)$/],
    ['읽을 문서', KEY, {'body-file': bare}, /^--assign 발령에는 지시문 본문 '읽고 시작할 것'에 .*실행은 만들지 않았다/],
    ['역할 이름', KEY, {assign: '나쁜 이름'}, /^--assign 역할 이름에는 .*실행은 만들지 않았다\): 나쁜 이름$/],
    ['판 없음', 'repo-a/work-no-board', {}, /^업무에 판\(--board\)이 없어 .*실행은 만들지 않았다/],
    ['판 이름', 'repo-a/work-bad-board', {}, /^업무의 판 이름에는 .*실행은 만들지 않았다\): 나쁜 판$/],
  ];
  for (const [name, key, change, message] of cases) {
    const flags = {revision: '1', phase: 'review', round: '1', title: '검수', 'body-file': body, note: '발령', assign: '검수자-1', ...change};
    assert.throws(() => workCommand(['execute', key], flags, {home, by: '감독'}),
      error => { assert.match(error.message, message, name); assert.equal(error.exitCode, 2, name); return true; });
    assert.equal(new WorkStore(home).get(key).executions.length, 0, name);
  }
  const run = spawnSync(process.execPath, [cli, 'work', 'execute', KEY, '--revision', '1', '--phase', 'release', '--round', '1',
    '--title', '배포', '--body-file', body, '--note', '배포', '--assign', '검수자-1'],
  {encoding: 'utf8', env: {...process.env, KADAN_HOME: home, KADAN_ROLE: '감독'}});
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /묶음에 들어가지 않는다/);
});

test('workCommand: --allow-old-runner는 send로 전달되고 미지정 시 키를 붙이지 않는다', () => {
  const {home, body} = fixture();
  const sent = [];
  const send = payload => { sent.push(payload); return {sent: true}; };

  workCommand(['execute', KEY], {
    revision: '1', phase: 'review', round: '1', title: '검수 1', 'body-file': body,
    note: '발령 1', assign: '검수자-1', dispatch: '검수 지시 1',
  }, {home, by: '감독', send});
  assert.equal(sent.length, 1);
  assert.equal(Object.hasOwn(sent[0], 'allowOldRunner'), false);

  workCommand(['execute', KEY], {
    revision: '2', phase: 'review', round: '1', title: '검수 2', 'body-file': body,
    note: '발령 2', assign: '검수자-2', dispatch: '검수 지시 2',
    'allow-old-runner': '둘째 검수보조 예외',
  }, {home, by: '감독', send});
  assert.equal(sent.length, 2);
  assert.equal(sent[1].allowOldRunner, '둘째 검수보조 예외');
});

test('workCommand: --dispatch·--assign 누락/빈 값/값 없음과 빈 예외 이유는 store.change 전에 종료 2로 거절한다', () => {
  const {home, body} = fixture();
  const base = {
    revision: '1', phase: 'review', round: '1', title: '검수', 'body-file': body, note: '시험',
  };
  const beforeRev = new WorkStore(home).get(KEY).revision;
  const beforeCards = new CardStore(home).list().length;
  const beforeLedger = readLedger(home).length;
  const beforeSnap = snapshot(home);
  let sentCount = 0;
  const ctx = {home, by: '감독', send: () => { sentCount++; return {sent: true}; }};

  const withoutDispatch = [
    {...base, 'allow-old-runner': '이유'},
    {...base, assign: '검수자-2', 'allow-old-runner': '이유'},
  ];
  for (const flags of withoutDispatch) {
    assert.throws(
      () => workCommand(['execute', KEY], flags, ctx),
      err => err?.exitCode === 2 && /--allow-old-runner는 --dispatch와 함께 쓴다/.test(err.message),
    );
  }

  for (const badAssign of [undefined, '', '   ', true, ['a', 'b']]) {
    const withAllow = {
      ...base, dispatch: '검수 지시', 'allow-old-runner': '이유',
      ...(badAssign !== undefined ? {assign: badAssign} : {}),
    };
    const withoutAllow = {
      ...base, dispatch: '검수 지시',
      ...(badAssign !== undefined ? {assign: badAssign} : {}),
    };
    for (const flags of [withAllow, withoutAllow]) {
      assert.throws(
        () => workCommand(['execute', KEY], flags, ctx),
        err => err?.exitCode === 2 && /--dispatch는 --assign <역할>과 함께 쓴다/.test(err.message),
        String(badAssign),
      );
    }
  }

  for (const badAssignOnly of ['', '   ', true, ['a', 'b']]) {
    assert.throws(
      () => workCommand(['execute', KEY], {...base, assign: badAssignOnly}, ctx),
      err => err?.exitCode === 2 && ASSIGN_ONLY.test(err.message) && !/--dispatch/.test(err.message),
      String(badAssignOnly),
    );
  }

  for (const badDispatch of ['', '   ', true, ['a', 'b']]) {
    for (const extra of [{}, {'allow-old-runner': '이유'}]) {
      assert.throws(
        () => workCommand(['execute', KEY], {
          ...base, assign: '검수자-2', dispatch: badDispatch, ...extra,
        }, ctx),
        err => err?.exitCode === 2 && /--dispatch 지시문이 비어 있다/.test(err.message),
        String(badDispatch),
      );
    }
  }

  for (const blank of ['', '   ', true, ['a', 'b'], null]) {
    assert.throws(
      () => workCommand(['execute', KEY], {
        ...base, assign: '검수자-2', dispatch: '검수 지시', 'allow-old-runner': blank,
      }, ctx),
      err => err?.exitCode === 2 && /--allow-old-runner에는 이유가 필요하다/.test(err.message),
      String(blank),
    );
  }

  assert.equal(sentCount, 0);
  assert.equal(new WorkStore(home).get(KEY).revision, beforeRev);
  assert.equal(new CardStore(home).list().length, beforeCards);
  assert.equal(readLedger(home).length, beforeLedger);
  assert.equal(snapshot(home), beforeSnap);
});

test('workCommand: execute 도움말에 --allow-old-runner가 표시된다', () => {
  const {home} = fixture();
  const help = workCommand(['execute'], {help: true}, {home, by: '감독'});
  assert.match(help, /--allow-old-runner "<이유>"/);
});

test('실제 CLI+격리 tmux: work execute --allow-old-runner 통과·거절 및 원장 기록(N16·N17 거절 마지막 줄·재전송)', {skip: !hasTmux}, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-work-allow-cli-'));
  const auxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-work-allow-aux-'));
  const socket = path.basename(home);
  const env = {
    ...process.env,
    KADAN_HOME: home,
    KADAN_SOCKET: socket,
    KADAN_WINDOW: 'none',
    KADAN_FLOOR: 'tmux',
    KADAN_NOTIFY: 'off',
    KADAN_ROLE: '',
  };
  const call = (...args) => spawnSync(process.execPath, [cli, ...args], {
    env, cwd: os.tmpdir(), encoding: 'utf8', timeout: 15000,
  });
  const run = (...args) => {
    const res = call(...args);
    assert.equal(res.status, 0, `${args.join(' ')}: ${res.stderr}`);
    return res;
  };
  const tmux = (...args) => spawnSync('tmux', ['-L', socket, ...args], {env, encoding: 'utf8'});

  fs.writeFileSync(path.join(home, 'runner-settings.json'), JSON.stringify(SETTINGS));
  const receiver = path.join(auxDir, 'codex.mjs');
  fs.writeFileSync(
    receiver,
    "process.stdout.write('› ');" +
    "import fs from 'node:fs';import path from 'node:path';" +
    `const dir=${JSON.stringify(auxDir)};` +
    "process.stdin.on('data',b=>fs.appendFileSync(path.join(dir,process.env.KADAN_ROLE+'.received'),b));" +
    "fs.writeFileSync(path.join(dir,process.env.KADAN_ROLE+'.ready'),'ready');\n",
  );
  const harness = path.join(auxDir, 'codex');
  fs.writeFileSync(
    harness,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(receiver)} "$@"\n`,
  );
  fs.chmodSync(harness, 0o755);

  const ruleFile = path.join(auxDir, 'rules.md');
  const bodyFile = path.join(auxDir, 'body.md');
  fs.writeFileSync(ruleFile, '# 규칙\n');
  fs.writeFileSync(bodyFile, `# 검수\n\n## 읽고 시작할 것\n- ${ruleFile} — 규칙\n`);

  const started = [];
  try {
    const help = run('work', 'execute', '--help');
    assert.match(help.stdout, /--allow-old-runner/);

    run(
      'work', 'create', KEY,
      '--title', '업무', '--goal', '목표', '--scope', '범위', '--acceptance', '조건',
      '--owner', '감독', '--board', '시험판', '--repo-path', auxDir,
    );
    run(
      'start', 'rev-alt', '--hidden', '--profile', 'reviewer',
      '--cmd', `${harness} --model alt-reviewer-model`,
      '--reason', '둘째 검수보조 시험', '--no-prompt',
    );
    started.push('kadan-rev-alt');

    const beforeRev = new WorkStore(home).get(KEY).revision;
    const beforeCards = new CardStore(home).list().length;
    const beforeLedger = readLedger(home).length;
    const beforeSnap = snapshot(home);

    const noDispatchCases = [
      ['work', 'execute', KEY, '--revision', '1', '--phase', 'review', '--round', '1',
        '--title', '검수', '--body-file', bodyFile, '--note', '시험', '--allow-old-runner', '예외'],
      ['work', 'execute', KEY, '--revision', '1', '--phase', 'review', '--round', '1',
        '--title', '검수', '--body-file', bodyFile, '--note', '시험',
        '--assign', 'rev-alt', '--allow-old-runner', '예외'],
    ];
    for (const argv of noDispatchCases) {
      const res = call(...argv);
      assert.equal(res.status, 2, res.stdout + res.stderr);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, /--allow-old-runner는 --dispatch와 함께 쓴다/);
    }

    const blankCases = [
      ['--allow-old-runner', ''],
      ['--allow-old-runner', '   '],
      ['--allow-old-runner'],
    ];
    for (const extra of blankCases) {
      const res = call(
        'work', 'execute', KEY, '--revision', '1', '--phase', 'review', '--round', '1',
        '--title', '검수', '--body-file', bodyFile, '--note', '시험',
        '--assign', 'rev-alt', '--dispatch', '검수 지시', ...extra,
      );
      assert.equal(res.status, 2, `${extra.join(' ')}: ${res.stdout}${res.stderr}`);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, /--allow-old-runner에는 이유가 필요하다/);
    }

    const badDispatchCliCases = [
      ['--assign', 'rev-alt', '--dispatch', '--allow-old-runner', '예외'],
      ['--assign', 'rev-alt', '--dispatch', '', '--allow-old-runner', '예외'],
      ['--assign', 'rev-alt', '--dispatch', '   ', '--allow-old-runner', '예외'],
      ['--assign', 'rev-alt', '--dispatch'],
      ['--assign', 'rev-alt', '--dispatch', ''],
      ['--assign', 'rev-alt', '--dispatch', '   '],
    ];
    for (const extra of badDispatchCliCases) {
      const res = call(
        'work', 'execute', KEY, '--revision', '1', '--phase', 'review', '--round', '1',
        '--title', '검수', '--body-file', bodyFile, '--note', '시험', ...extra,
      );
      assert.equal(res.status, 2, `${extra.join(' ')}: ${res.stdout}${res.stderr}`);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, /--dispatch 지시문이 비어 있다/);
    }

    const badAssignCliCases = [
      ['--assign', '--dispatch', '검수 지시', '--allow-old-runner', '예외'],
      ['--assign', '', '--dispatch', '검수 지시', '--allow-old-runner', '예외'],
      ['--assign', '   ', '--dispatch', '검수 지시'],
      ['--assign', ''],
      ['--assign'],
    ];
    for (const extra of badAssignCliCases) {
      const res = call(
        'work', 'execute', KEY, '--revision', '1', '--phase', 'review', '--round', '1',
        '--title', '검수', '--body-file', bodyFile, '--note', '시험', ...extra,
      );
      assert.equal(res.status, 2, `${extra.join(' ')}: ${res.stdout}${res.stderr}`);
      assert.equal(res.stdout, '');
      if (extra.includes('--dispatch')) assert.match(res.stderr, /--dispatch는 --assign <역할>과 함께 쓴다/);
      else {
        assert.match(res.stderr, ASSIGN_ONLY);
        assert.doesNotMatch(res.stderr, /--dispatch/);
      }
    }

    assert.equal(new WorkStore(home).get(KEY).revision, beforeRev);
    assert.equal(new CardStore(home).list().length, beforeCards);
    assert.equal(readLedger(home).length, beforeLedger);
    assert.equal(snapshot(home), beforeSnap);

    // 옵션 없이 호출하면 기존처럼 KADAN_STALE_RUNNER로 거절된다
    const denied = call(
      'work', 'execute', KEY, '--revision', '1', '--phase', 'review', '--round', '1',
      '--title', '검수 거절', '--body-file', bodyFile, '--note', '예외 없음',
      '--assign', 'rev-alt', '--dispatch', '검수 지시',
    );
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, /옛 실행기·모델 세션이다/);
    const sendsAfterDenied = readLedger(home).filter(e => e.kind === 'send');
    assert.equal(sendsAfterDenied.length, 0);

    // 이유를 적으면 guardedSend까지 전달돼 예외 통과 + stderr 경고 + 원장 runnerGuard 기록
    const nextRev = String(new WorkStore(home).get(KEY).revision);
    const allowed = run(
      'work', 'execute', KEY, '--revision', nextRev, '--phase', 'review', '--round', '1',
      '--title', '검수 통과', '--body-file', bodyFile, '--note', '예외 통과',
      '--assign', 'rev-alt', '--dispatch', '검수 지시',
      '--allow-old-runner', '둘째 검수보조 예외',
    );
    assert.match(allowed.stderr, /옛 세션 예외 통과\(--allow-old-runner\)/);
    assert.match(allowed.stderr, /둘째 검수보조 예외/);
    const parsed = JSON.parse(allowed.stdout);
    assert.equal(parsed.card.role, 'rev-alt');
    assert.equal(parsed.dispatch.runnerGuard.result, 'allowed');
    assert.equal(parsed.dispatch.runnerGuard.reason, '둘째 검수보조 예외');

    const sends = readLedger(home).filter(e => e.kind === 'send');
    assert.equal(sends.length, 1);
    assert.deepEqual(sends[0].runnerGuard, {
      result: 'allowed',
      code: 'runner-or-model',
      reason: '둘째 검수보조 예외',
      settingsRevision: 7,
    });

    // N16(2026-12-04 사고 경로): 실행기 검사에 걸리면 카드는 assigned로 남고, 마지막 줄이 상태와 다시 보낼 명령이다.
    const known = new Set(new CardStore(home).list().map(c => c.key));
    const rejected = call(
      'work', 'execute', KEY, '--revision', String(new WorkStore(home).get(KEY).revision), '--phase', 'review',
      '--round', '2', '--title', '검수 2라운드', '--body-file', bodyFile, '--note', '예외 없음',
      '--assign', 'rev-alt', '--dispatch', '검수 지시',
    );
    assert.notEqual(rejected.status, 0);
    const left = new CardStore(home).list().find(c => !known.has(c.key));
    assert.equal(left.status, 'assigned');
    const last = rejected.stderr.trimEnd().split('\n').at(-1);
    const head = `오류: 전달 안 됨 — 카드 ${left.key}는 assigned로 남음(rev-alt 일을 받지 못함). 다시 보내기: `;
    assert.ok(last.startsWith(head), last);
    const suggested = last.slice(head.length);
    assert.equal(suggested,
      `kadan dispatch 'rev-alt' --task '${left.key}' --work '${KEY}' --allow-old-runner "<이유>" '<지시>'`);
    assert.match(rejected.stderr, /옛 실행기·모델 세션이다/, '앞 줄의 상세 오류는 그대로 둔다');
    // 감시 경보도 이 카드를 5분 뒤 잡는다
    const stores = createWatchStoreReaders(home);
    const watchCards = stores.cards.read();
    const plans = planNotSentNotices({cards: watchCards, entries: readLedger(home), works: stores.works.read(),
      now: Date.parse(left.at) + 31 * 60_000});
    // 앞에서 거절된 `검수 거절` 카드도 같은 모양이라 함께 잡히고, 예외로 전달된 `검수 통과` 카드는 빠진다
    const keys = plans.flatMap(p => p.keys);
    assert.ok(keys.includes(left.key));
    assert.equal(keys.length, 2);
    assert.ok(!keys.includes(parsed.card.key));
    // 안내한 명령에서 자리만 채워 그대로 치면 전달이 남는다
    const filled = suggested.replace('"<이유>"', "'의도한 자리'").replace("'<지시>'", "'검수 지시'")
      .replace(/^kadan /, `'${process.execPath}' '${cli}' `);
    const resent = spawnSync('sh', ['-c', filled], {env, cwd: os.tmpdir(), encoding: 'utf8', timeout: 15000});
    assert.equal(resent.status, 0, resent.stderr);
    assert.equal(readLedger(home).filter(e => e.kind === 'send' && e.executionKey === left.key).length, 1);

    // N17 재전송: plan 기록이 실패했던 발령은 안내한 명령 그대로 plan과 send가 모두 남는다. 원래 준 예외 옵션도 따라간다.
    const trigger = openDatabase(home);
    trigger.exec(`CREATE TRIGGER fail_plan BEFORE INSERT ON events WHEN NEW.stream='tasks/events.jsonl'
      AND json_extract(NEW.payload,'$.kind')='plan' BEGIN SELECT RAISE(ABORT, '가짜 plan 실패'); END`);
    const before17 = new Set(new CardStore(home).list().map(c => c.key));
    const noPlan = call(
      'work', 'execute', KEY, '--revision', String(new WorkStore(home).get(KEY).revision), '--phase', 'review',
      '--round', '3', '--title', '검수 3라운드', '--body-file', bodyFile, '--note', 'plan 실패',
      '--assign', 'rev-alt', '--dispatch', '검수 지시', '--allow-old-runner', '의도한 자리',
    );
    trigger.exec('DROP TRIGGER fail_plan');
    trigger.close();
    assert.notEqual(noPlan.status, 0);
    const stuck = new CardStore(home).list().find(c => !before17.has(c.key));
    const rows = kind => readLedger(home).filter(e => e.kind === kind && e.executionKey === stuck.key).length;
    assert.deepEqual([stuck.status, rows('plan'), rows('send')], ['assigned', 0, 0]);
    const again = noPlan.stderr.trimEnd().split('\n').at(-1).split('다시 보내기: ')[1];
    assert.match(again, /^kadan plan '시험판' .* && kadan dispatch .* --allow-old-runner "<이유>" '<지시>'$/);
    const redo = again.replace('"<이유>"', "'의도한 자리'").replace("'<지시>'", "'검수 지시'")
      .replaceAll('kadan ', `'${process.execPath}' '${cli}' `);
    const redone = spawnSync('sh', ['-c', redo], {env, cwd: os.tmpdir(), encoding: 'utf8', timeout: 15000});
    assert.equal(redone.status, 0, redone.stderr);
    assert.deepEqual([rows('plan'), rows('send')], [1, 1]);

    // KDN-TODO-124: 배정 저장이 실패하면 초안으로 남고, 안내한 한 줄(배정 → plan → 전송)을 그대로 치면 전달까지 끝난다.
    const block = openDatabase(home);
    block.exec(`CREATE TRIGGER fail_assign BEFORE INSERT ON events WHEN NEW.stream LIKE 'cards/%'
      AND json_extract(NEW.payload,'$.status')='assigned' BEGIN SELECT RAISE(ABORT, '가짜 배정 실패'); END`);
    const before124 = new Set(new CardStore(home).list().map(c => c.key));
    const unassigned = call(
      'work', 'execute', KEY, '--revision', String(new WorkStore(home).get(KEY).revision), '--phase', 'review',
      '--round', '4', '--title', '검수 4라운드', '--body-file', bodyFile, '--note', '배정 실패',
      '--assign', 'rev-alt', '--dispatch', '검수 지시', '--allow-old-runner', '의도한 자리',
    );
    block.exec('DROP TRIGGER fail_assign');
    block.close();
    assert.notEqual(unassigned.status, 0);
    const draft = new CardStore(home).list().find(c => !before124.has(c.key));
    const rows124 = kind => readLedger(home).filter(e => e.kind === kind && e.executionKey === draft.key).length;
    assert.deepEqual([draft.status, rows124('plan'), rows124('send')], ['draft', 0, 0]);
    const resume = unassigned.stderr.trimEnd().split('\n').at(-1);
    assert.ok(resume.startsWith(`오류: 배정 안 됨 — 카드 ${draft.key}는 초안(draft)으로 남음(rev-alt 일을 받지 못함). 이어가기: `), resume);
    const resumeLine = resume.split('이어가기: ')[1].replace('"<이유>"', "'의도한 자리'").replace("'<지시>'", "'검수 지시'")
      .replaceAll('kadan ', `'${process.execPath}' '${cli}' `);
    const resumed = spawnSync('bash', ['-c', resumeLine], {env, cwd: os.tmpdir(), encoding: 'utf8', timeout: 15000});
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(new CardStore(home).get(draft.key).status, 'assigned');
    assert.deepEqual([rows124('plan'), rows124('send')], [1, 1]);
  } finally {
    for (const s of started) tmux('kill-session', '-t', s);
  }
});

test('--assign: 판 없는 업무·못 쓰는 역할 이름은 실행을 만들기 전에 거절하고 아무것도 남기지 않는다', () => {
  const {home, body} = fixture();
  const NO_BOARD = 'repo-a/work-no-board';
  workCommand(['create', NO_BOARD], {
    title: '업무', goal: '결과', scope: '범위', acceptance: '완료 조건', owner: '감독', 'repo-path': home,
  }, {home, by: '감독'});
  const BAD_BOARD = 'repo-a/work-bad-board';
  workCommand(['create', BAD_BOARD], {
    title: '업무', goal: '결과', scope: '범위', acceptance: '완료 조건', owner: '감독', 'repo-path': home, board: '시험.판',
  }, {home, by: '감독'});
  const sent = [];
  const execute = (key, assign, extra = {}) => workCommand(['execute', key], {
    revision: String(new WorkStore(home).get(key).revision), phase: 'implementation', round: '1', title: '구현', 'body-file': body, note: '발령', assign, ...extra,
  }, {home, by: '감독', send: payload => { sent.push(payload); return {sent: true}; }});
  const state = key => ({revision: new WorkStore(home).get(key).revision, executions: new WorkStore(home).get(key).executions,
    cards: new CardStore(home).list().map(card => card.key), plans: readLedger(home).filter(entry => entry.kind === 'plan').length});
  const cases = [[NO_BOARD, '작업자', /판\(--board\)이 없/], [BAD_BOARD, '작업자', /판 이름/], [KEY, 'a.b', /역할 이름/], [KEY, '작업자 1', /역할 이름/], [KEY, 'a/b', /역할 이름/]];
  for (const [key, role, pattern] of cases) for (const extra of [{}, {dispatch: '지시'}]) {
    const before = state(key);
    // 같은 명령을 두 번 쳐도 초안이 쌓이지 않는다.
    for (let i = 0; i < 2; i++) assert.throws(() => execute(key, role, extra), error => {
      assert.match(error.message, pattern);
      assert.match(error.message, /실행은 만들지 않았다/);
      assert.doesNotMatch(error.message, /이미 등록됐다/);
      return true;
    });
    assert.deepEqual(state(key), before, `${key} ${role}`);
  }
  assert.equal(sent.length, 0);
  // 판을 적은 뒤에는 같은 명령이 통과한다. --assign 없는 실행 등록은 판이 없어도 예전처럼 된다.
  const bare = workCommand(['execute', NO_BOARD], {revision: '1', phase: 'implementation', round: '1', title: '등록만', 'body-file': body, note: '등록'}, {home, by: '감독'});
  assert.equal(bare.executions.length, 1);
  workCommand(['update', NO_BOARD], {revision: '2', board: '시험판', note: '판 지정'}, {home, by: '감독'});
  assert.equal(execute(NO_BOARD, ' 작업자 ').card.role, '작업자');
});
