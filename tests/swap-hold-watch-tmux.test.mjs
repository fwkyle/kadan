// 실제 `kadan swap`으로 인계받은 hold 카드(발견 F23)를 실제 감시 순회(runWatch)로 본다.
// 진짜: CLI·원장·카드·tmux 화면 읽기·재개 문구 전송 묶음. 가짜: 역할 화면(가짜 실행기), 감시 시계, 경보를 받는 쪽.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {appendLedger} from '../src/ledger.mjs';
import {CardStore} from '../src/card-store.mjs';
import {createWatchSenders} from '../src/commands/watch.mjs';
import {tmuxFloor} from '../src/floor-tmux.mjs';
import {runWatch} from '../src/watch-runner.mjs';
import {autoContinueStop} from '../src/watch-auto-continue-resume.mjs';
import {NUDGE_MESSAGE} from '../src/claude-nudge.mjs';
import {hasTmux, swapRig, working, IDLE} from './helpers/swap-rig.mjs';
import {BANNER, DONE, STOP_WRAPPED, composer, screen} from './fixtures/auto-continue-screens.mjs';

const STOP = screen(BANNER, '', DONE, '', STOP_WRAPPED, '', composer('', '  ⏵⏵ bypass permissions on'));

test('F23 실제 swap: 인계받은 hold 중에는 재개 문구가 가지 않고 계속 일하면 경보가 나며, hold가 풀리면 한 번 간다', {skip: !hasTmux, timeout: 90_000}, async () => {
  const rig = swapRig({parents: {'qa-작업자': 'qa-감독', 'qa-감독': 'qa-상위', 'qa-상위': '@user'}, by: 'qa-감독'});
  assert.ok(autoContinueStop(STOP), '재개 대상으로 읽히는 화면이다');
  const saved = Object.fromEntries(['KADAN_HOME', 'KADAN_SOCKET', 'TMUX', 'TMUX_PANE'].map(name => [name, process.env[name]]));
  const store = new CardStore(rig.home), alerts = [];
  // 감시 시계가 실제보다 앞서 가므로 초 단위 활동 시각으로 옛 화면을 다시 쓰는 캐시(watch-screen-cache)를 끈다.
  const floor = {...tmuxFloor, list: () => tmuxFloor.list().map(({screenVersion, ...row}) => row)};
  // 감시 한 묶음: 회차마다 시계가 1분 가고, 회차 앞에서 후임 화면을 바꾼다.
  const watch = async (cycles, before) => {
    let minute = 0;
    const controller = new AbortController(), base = Date.now() + 10 * 60_000;
    await before(0);
    await runWatch({signal: controller.signal, intervalMs: 60_000, stallN: 2, stallAfterMs: 300_000, idleMs: 15 * 60_000,
      parents: new Map(Object.entries(JSON.parse(fs.readFileSync(rig.graph, 'utf8')))), routes: new Map(), superRole: 'qa-상위',
      now: () => base + minute * 60_000, floor, readEntries: rig.ledger, readCards: () => store.list(), readWorks: () => [], readDecisions: () => [],
      sendAlert: () => {}, autoContinueResume: createWatchSenders(rig.ledger, {selectedFloor: tmuxFloor}).autoContinueResume,
      holdTracker: {beginCycle() {}, endCycle() {}, isHeld: () => false, alerts: () => []},
      record: e => { appendLedger(e, rig.home); if (e.kind === 'alert' && e.alertKind === '일시정지중작업' && !e.resolved) alerts.push([e.session, e.recipient]); },
      spawn: () => ({status: 0, stdout: ''}), print: () => {},
      sleep: async () => { if (++minute >= cycles) controller.abort(); else await before(minute); }});
  };
  const nudges = () => rig.received('qa-작업자-2').split(NUDGE_MESSAGE).length - 1;
  try {
    await rig.start('qa-감독', IDLE, 'conductor');
    await rig.start('qa-작업자');
    const key = rig.assign('card-hold', 'qa-작업자');
    rig.json(['card', 'update', key, '--revision', String(store.get(key).revision), '--status', 'hold', '--note', '잠시 멈춤']);
    const s = await rig.prepareSwap('qa-작업자', 'qa-작업자-2');
    assert.equal(rig.finish(s).phase, 'complete');
    assert.equal(store.get(key).role, 'qa-작업자', '저장된 담당은 선임 그대로다');
    Object.assign(process.env, {KADAN_HOME: rig.home, KADAN_SOCKET: rig.socket});
    delete process.env.TMUX; delete process.env.TMUX_PANE;

    await watch(2, () => rig.screen('qa-작업자-2', STOP));
    assert.equal(nudges(), 0, 'hold 중에는 재개 문구가 가지 않는다');
    assert.deepEqual(rig.ledger().filter(e => e.kind === 'auto-continue-resume'), []);

    await watch(4, minute => rig.screen('qa-작업자-2', working(65 + minute * 60)));
    assert.deepEqual(alerts, [['kadan-qa-작업자-2', 'qa-감독']]);

    rig.json(['card', 'update', key, '--revision', String(store.get(key).revision), '--status', 'assigned', '--note', '재개']);
    await watch(1, () => rig.screen('qa-작업자-2', STOP));
    assert.equal(nudges(), 1, '같은 화면이라도 hold가 풀리면 실제로 한 번 간다');
  } finally {
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    rig.cleanup();
  }
});
