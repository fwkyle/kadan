// KDN-TODO-498: 시작 기록에 프로필(roleProfile)이 없는 옛 세션을 다시 띄울 세션 미리 보기에서 조용히 빼지 않는다.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {relaunchLines, relaunchPreview} from '../src/relaunch-preview.mjs';
import {launchFor, readSettings} from '../src/runner-settings.mjs';
import {workCommand} from '../src/work-command.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {makeCard, makeHome, workFields} from './helpers/preset-pin-rig.mjs';

test('KDN-TODO-498 프로필 없는 옛 세션: 발령과 같은 추론으로 알 수 있으면 평가하고, 모르면 "프로필을 알 수 없음"으로 보인다', () => {
  const {home, repo} = makeHome(), pids = {};
  const floor = {name: 'fake', alive: s => Object.hasOwn(pids, s), pid: s => pids[s]};
  const settings = readSettings(home);
  const seed = (role, launch, extra = {}) => {
    const pid = String(100 + Object.keys(pids).length); pids[`kadan-${role}`] = pid;
    appendLedger({kind: 'start', role, session: `kadan-${role}`, floor: 'fake', panePid: pid, cmd: launch.cmd, ...extra}, home);
  };
  const other = launchFor(settings, 'reviewer'), mine = launchFor(settings, 'worker');
  workCommand(['create', 'pin/w'], workFields(repo), {home, by: 'boss'});
  seed('old-ok', mine); makeCard(home, repo, 'c1', 'old-ok', 'implementation', 'pin/w');
  seed('old-stale', other); makeCard(home, repo, 'c2', 'old-stale', 'implementation', 'pin/w');
  seed('old-unknown', mine);
  seed('대시보드', mine);                         // 기반 프로세스는 발령 대상이 아니다
  seed('solo', mine, {roleProfile: 'solo'});      // 자유 세션도 아니다
  seed('gone', mine); delete pids['kadan-gone'];  // 살아 있지 않다
  const preview = relaunchPreview({home, floor});
  assert.deepEqual([preview.checked, preview.ok], [2, 1]);
  assert.deepEqual(preview.relaunch.map(i => [i.role, i.profile, i.work]), [['old-stale', 'worker', 'pin/w']]);
  assert.deepEqual(preview.unknownProfile.map(i => i.role), ['old-unknown']);
  const text = relaunchLines(preview).join('\n');
  assert.match(text, /프로필을 알 수 없음 1개/); assert.match(text, /old-unknown/);
  assert.doesNotMatch(text, /대시보드|solo|gone/);
  // 업무 하나만 보는 미리 보기에는 그 업무에 붙지 않은 세션을 싣지 않는다.
  assert.equal(relaunchPreview({home, floor, workKey: 'pin/w'}).unknownProfile, undefined);
});

test('KDN-TODO-498 프로필을 모르는 세션만 있으면 "다시 띄울 작업자·검수자 없음"이라고 단정하지 않는다', () => {
  const base = {checked: 0, ok: 0, relaunch: [], fallbackOk: []}, unknownProfile = [{role: 'old', have: 'codex · m'}];
  const text = preview => relaunchLines(preview).join('\n');
  assert.match(text({...base, unknownProfile}), /프로필을 알 수 없음 1개/);
  assert.doesNotMatch(text({...base, unknownProfile}), /작업자·검수자 없음/);
  assert.match(text(base), /다시 띄울 작업자·검수자 없음\(살아 있는 세션·업무 짝 0개 확인\)/, '모르는 세션이 없으면 지금 그대로');
  assert.match(text({...base, checked: 2, ok: 2, unknownProfile}), /다시 띄울 작업자·검수자 없음\(살아 있는 세션·업무 짝 2개 확인\)/, '확인한 범위가 있으면 그 수를 적는다');
});
