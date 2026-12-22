import './helpers/isolated-home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDatabase, writeStorageMarker} from '../src/storage.mjs';
import {appendLedger} from '../src/ledger.mjs';
import {createWatchMailReader} from '../src/watch-mail-reader.mjs';
import {watchLedgerHandle} from '../src/watch-ledger-handle.mjs';
import {scanSleeping, createSleepingScanner} from '../src/sleeping-questions.mjs';
import {ownerGenerations} from '../src/owner-generation.mjs';
import {buildWatchScope, buildSupervisorScope} from '../src/watch-scope.mjs';
import {superProfiles} from '../src/super-role.mjs';
import {intendedStop} from '../src/lifecycle-tail.mjs';
import {withEffectiveOwner} from '../src/handover-state.mjs';
import {RateLimitRetry} from '../src/watch-rate-limit.mjs';
import {QueueResume, QUEUE_BANNER} from '../src/watch-queue-resume.mjs';
import {assessMissingStartReports, alertedStartReports} from '../src/watch-start-report.mjs';
import {ProgressWatch} from '../src/watch-progress.mjs';
import {seedAlertState} from '../src/watch-alert-body.mjs';
import {hierarchyPruneDue} from '../src/watch-prune.mjs';
import {autopilotWingmanSnapshot} from '../src/autopilot.mjs';
import {watchResponsibility} from '../src/watch-report.mjs';
import {planNotSentNotices} from '../src/watch-not-sent-notice.mjs';
import {proceedNoticedKeys} from '../src/watch-proceed-notice.mjs';
import {MailWatch} from '../src/watch-mail.mjs';

const role = 'fixture-worker', session = 'kadan-' + role, lead = 'fixture-lead';
const at = n => new Date(n * 1000).toISOString();
const cards = [{key:'fixture/task',id:'task',role,status:'assigned',activity:'running',at:at(1)}];
const works = [{key:'fixture/work',owner:lead,status:'open',executions:[{key:cards[0].key}],at:at(0)}];
const parents = new Map([[role,lead],[lead,'@user']]);
const tasks = [{role,taskId:'task'}], now = 9_000_000;
const seen = {role,session,alive:true,pid:1,expectedPid:1,startedAt:'x',digest:'screen',screen:'›'};
const observations = new Map([[session,seen]]);
const history = [
  {kind:'start',role,session,panePid:1,roleProfile:'worker'},
  {kind:'send',role,by:lead,taskId:'task',executionKey:'fixture/task'},
  {kind:'watch-ai-request',role,session,evidenceDigest:'first',source:'progress'},
  {kind:'rate-limit-retry',role,session,key:session + ':x:1:no-success',taskId:'task',action:'scheduled'},
  {kind:'queue-resume',role,session,key:session + ':x:1:task',action:'sent',fingerprint:'queued'},
  {kind:'alert',id:'start-report:fixture',resolved:true},
  {kind:'send',role,by:lead,mailId:'question',transport:'mailbox',mailRule:1,expectReply:true},
  {kind:'watch-mail-reminder',role,mailId:'question',action:'result',delivery:'sent'},
  {kind:'handover',from:lead,to:'fixture-next',taskIds:[],phase:'transferred',handoverId:'turn'},
  {kind:'stop',session,role,sleep:true},
  {kind:'sleeping-question-notice',role,sleepSeq:2,mailIds:['question']},
  {kind:'start',role,session,panePid:2},
  {kind:'hierarchy-prune',applied:true},
  {kind:'autopilot',phase:'off'},
  {kind:'done',role,taskId:'task',executionKey:'fixture/task',result:'ok'},
  {kind:'alert',alertKind:'진행자격',noticeKeys:['notice']},
];

async function decisions(entries, raw, letters) {
  const records = [];
  const record = e => records.push(e);
  const retry = new RateLimitRetry({record,resume:()=>{}});
  const queue = new QueueResume({record,sendEnter:()=>{},probeCount:0});
  const opts = {entries,tasks,observations,cards,now,fresh:()=>false};
  const mail = new MailWatch({record,send:()=>({delivery:'sent'}),readLetters:()=>letters});
  try {
    mail.tick({entries:raw,cards,works,now,floor:{list:()=>[],read:()=>''},readEntries:()=>raw,
      readCards:()=>cards,readWorks:()=>works,parents});
    const retryScreen = '■ exceeded retry limit, last status: 429 Too Many Requests\n›';
    const withScreen = screen => ({...opts,observations:new Map([[session,{...seen,screen}]])});
    const retries = [retry.tick(opts),retry.tick(withScreen(retryScreen)),retry.alerts];
    const queues = [await queue.tick(opts),await queue.tick(withScreen(QUEUE_BANNER)),queue.alerts];
    return [retries,queues,records,
      buildWatchScope(cards,entries,parents,works),buildSupervisorScope(cards,entries,parents,works),
      watchResponsibility(role,cards,entries,parents), superProfiles(raw), intendedStop(entries,session),
      withEffectiveOwner(works[0],raw),assessMissingStartReports(cards,entries,observations,now,0),
      alertedStartReports(entries),new ProgressWatch().select({...opts,enabled:true}),
      hierarchyPruneDue(raw,now),autopilotWingmanSnapshot(entries,now),seedAlertState(raw),
      planNotSentNotices({entries,cards,works,now}),proceedNoticedKeys(entries)];
  } finally { mail.close(); }
}

test('모든 prefix의 감시 판정이 배열 기준과 같고 중간 재시작·리셋 뒤에도 복원된다', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'watch-prefix-'));
  createDatabase(home); writeStorageMarker(home,'sqlite');
  const make = () => createWatchMailReader(home,null,{readCards:()=>cards,readWorks:()=>works});
  let reader = make(), scan = createSleepingScanner(), previous = null;
  for (let n = 0; n <= history.length; n++) {
    if (n) appendLedger({...history[n-1],t:at(n)},home);
    if (n === 6) { reader = make(); previous = null; }
    if (n === 10) { reader.resetIncremental(); previous = null; }
    const raw = reader.readEntries(), entries = reader.project(raw,cards);
    const handle = watchLedgerHandle(raw), projected = watchLedgerHandle(entries);
    assert.ok(handle.brokenChecked && projected.brokenChecked);
    const tail = previous ? raw.slice(previous.count) : raw;
    assert.deepEqual(handle.tail,tail);
    assert.deepEqual(handle.since(previous?.position ?? 0),tail);
    assert.deepEqual(handle.kind(['start','stop']),raw.filter(e=>['start','stop'].includes(e.kind)));
    assert.deepEqual(scan(raw),scanSleeping([...raw]));
    const requests = new Map();
    for (const e of entries) {
      if (e.kind !== 'watch-ai-request' || !e.evidenceDigest || e.source === 'supervisor-health') continue;
      const previous = requests.get(e.session);
      if (!previous || Date.parse(e.t) > Date.parse(previous.t)) requests.set(e.session,e);
    }
    assert.deepEqual(projected.fold('requests'),requests);
    assert.equal(handle.facts.bounds.isPreviousAt(role,at(1)), ownerGenerations([...raw]).isPreviousAt(role,at(1)));
    const plain = entries.slice(), plainRaw = raw.slice(), letters = reader.letters(raw);
    assert.deepEqual(await decisions(entries,raw,letters),await decisions(plain,plainRaw,letters),'prefix '+n);
    previous = handle;
  }
});
