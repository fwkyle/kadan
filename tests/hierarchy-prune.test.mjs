import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { heldRoles, planHierarchyPrune, pruneHierarchy, hierarchyCommand,
  PRUNE_GRACE_MS } from '../src/hierarchy-prune.mjs';
import { buildCardCenter } from '../src/card-center.mjs';
import { taskIdentity } from '../src/task-identity.mjs';
import { parseHierarchy } from '../src/hierarchy.mjs';
import { registerStartedRole } from '../src/hierarchy-register.mjs';
import { Handover } from '../src/handover.mjs';
import { createDatabase, writeStorageMarker, appendStream } from '../src/storage.mjs';
import { appendLedger } from '../src/ledger.mjs';
import { confirmDone } from '../src/cli-wait-done.mjs';
import { sleepStop } from '../src/lifecycle-tail.mjs';

const now = Date.parse('2026-09-28T12:00:00Z');
const old = new Date(now - 2 * PRUNE_GRACE_MS).toISOString();
const started = new Date(now - 3 * PRUNE_GRACE_MS).toISOString();
const table = {boss:'@user', leaf:'boss'};
const start = role => ({kind:'start',role,panePid:10,t:started});
const stop = role => ({kind:'stop',role,t:old});
const entries = [start('boss'), start('leaf'), stop('boss'), stop('leaf')];
const plan = extra => planHierarchyPrune({table,entries,cards:[],works:[],sessions:[],now,...extra});
const reason = (result, role = 'leaf') => result.retain.find(r => r.role === role)?.reason;

test('끝난 잎만 빼며 현재 자식이 있는 상위는 다음 회차까지 남긴다', () => {
  const result = plan();
  assert.deepEqual(result.remove.map(r => r.role), ['leaf']);
  assert.equal(reason(result, 'boss'), '하위 역할 있음');
  assert.deepEqual(Object.fromEntries(parseHierarchy(result.next)), {boss:'@user'});
  assert.equal(plan({table:result.next}).removeCount, 1);
  assert.deepEqual(table, {boss:'@user',leaf:'boss'});
});

test('살아 있는 자손의 상위 사슬과 PID 불일치 역할을 보존한다', () => {
  for (const pid of [10, 99]) {
    const result = plan({table:{...table, child:'leaf'},sessions:[{session:'kadan-child',pid}]});
    assert.equal(result.removeCount, 0);
    assert.equal(reason(result), '하위 역할 있음');
  }
  assert.equal(reason(plan({sessions:[{session:'kadan-leaf',pid:99}]})), 'PID 또는 시작 기록 모름');
  assert.equal(reason(plan({sessions:[{session:'kadan-leaf',pid:10}]})), '살아 있음');
});

test('오래된 시작은 종료 근거가 아니며 재시작·경보 해소 뒤에는 다시 관측해야 한다', () => {
  for (const records of [
    [start('leaf')],
    [start('leaf'),stop('leaf'),{...start('leaf'),t:old}],
    [start('leaf'),{kind:'alert',role:'leaf',alertKind:'죽음',t:old,resolved:true}],
    [start('leaf'),stop('leaf'),{kind:'done',role:'leaf',taskId:'x',t:old}],
    [start('leaf'),{...stop('leaf'),t:'bad'}],
    [start('leaf'),{...stop('leaf'),t:new Date(now+1).toISOString()}],
  ]) assert.equal(reason(plan({entries:records})), '종료 시각 모름');
  for (const records of [[],[stop('leaf')],[{...start('leaf'),panePid:null},stop('leaf')]]) {
    assert.equal(reason(plan({entries:records})), '시작 기록 모름');
  }
});

test('종료 뒤 우편함 보관 우편은 종료 근거를 지우지 않고, 실제 세션 전달·완료 확정은 지운다', () => {
  const after = new Date(now - PRUNE_GRACE_MS).toISOString();
  const mail = {kind:'send',role:'leaf',by:'사람',transport:'mailbox',mailId:'m-1',t:after};
  for (const death of [stop('leaf'), {kind:'alert',role:'leaf',alertKind:'죽음',t:old}]) {
    const kept = plan({entries:[start('leaf'),death,mail]});
    assert.deepEqual(kept.remove, [{role:'leaf',parent:'boss',observedDeadAt:old}], '꺼진 채 받은 보관 우편은 활동이 아니다');
  }
  // 짝: 세션에 실제로 들어간 전달(우편함 아님)과 다른 사람이 기록한 완료는 지금처럼 새 종료 관측을 기다리게 한다.
  for (const activity of [{kind:'send',role:'leaf',by:'boss',t:after}, {kind:'send',role:'leaf',by:'boss',transport:'pane',t:after},
    {kind:'done',role:'leaf',by:'boss',taskId:'x',result:'ok',t:after}]) {
    assert.equal(reason(plan({entries:[start('leaf'),stop('leaf'),activity]})), '종료 시각 모름');
  }
  // 보관 우편 뒤에 실제 전달이 오면 그 전달이 근거를 지운다(우편이 뒤의 활동을 가리지 않는다).
  assert.equal(reason(plan({entries:[start('leaf'),stop('leaf'),mail,{kind:'send',role:'leaf',by:'boss',t:after}]})), '종료 시각 모름');
});

test('정리로 빠진 역할을 다시 띄울 때 관계표 줄은 만든 쪽이 역할일 때만 되살아난다(24시간 유예를 두는 이유)', () => {
  const f = fixture();
  assert.equal(pruneHierarchy({...f.options,apply:true}).applied, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), {boss:'@user'});
  // 사람이 직접 다시 띄우면(만든 쪽을 모름) 옛 상위 줄이 돌아오지 않아 감시 알림의 보고 경로가 끊긴다.
  const byHuman = registerStartedRole({home:f.home,role:'leaf',creator:'사람',cmd:'claude',entries:f.snapshot.entries});
  assert.deepEqual([byHuman.registered, byHuman.reason], [false, '만든 사람의 역할을 모름']);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), {boss:'@user'});
  const byRole = registerStartedRole({home:f.home,role:'leaf',creator:'boss',cmd:'claude',entries:f.snapshot.entries});
  assert.equal(byRole.registered, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), {boss:'@user',leaf:'boss'});
});

test('마지막 시작 뒤 종료 관측부터 24시간을 센다', () => {
  for (const kind of ['stop','alert']) {
    const death = {kind,role:'leaf',alertKind:'죽음',t:new Date(now-PRUNE_GRACE_MS+1).toISOString()};
    assert.equal(reason(plan({entries:[start('leaf'),death]})), '종료 후 24시간 미경과');
    death.t = new Date(now-PRUNE_GRACE_MS).toISOString();
    assert.equal(plan({entries:[start('leaf'),death]}).removeCount, 1);
  }
});

test('카드 상태와 실제 발령 중 어느 한쪽이라도 미완료면 보존한다; 우편은 발령이 아니다', () => {
  const card={key:'repo/c',id:'c',role:'leaf',at:old,status:'assigned'};
  const send={kind:'send',role:'leaf',taskId:'c',t:started};
  for (const status of ['assigned','hold','draft','ready']) {
    assert.equal(reason(plan({cards:[{...card,status}]})), '미완료 카드');
  }
  // 끝난 카드라도 그 뒤에 다시 발령했으면 미완료다. 끝난 카드의 옛 발령은 아래 KDN-TODO-491 시험이 본다.
  const resent=[start('leaf'),{...send,t:old},stop('leaf')];
  assert.equal(reason(plan({cards:[{...card,status:'done',at:started}],entries:resent})), '미완료 카드');
  const completed=[start('leaf'),send,{...send,kind:'done',result:'ok'},stop('leaf')];
  assert.equal(plan({cards:[{...card,status:'done'}],entries:completed}).removeCount, 1);
  const failed=[start('leaf'),send,{...send,kind:'done',result:'failed',t:old},stop('leaf')];
  assert.equal(reason(plan({cards:[{...card,status:'done',at:started}],entries:failed})), '미완료 카드');
  assert.equal(plan({entries:[{...send,transport:'mailbox'},...entries]}).removeCount, 1);
  assert.equal(reason(plan({entries:[start('leaf'),{...send,taskId:'missing/card'},stop('leaf')]})), '카드 연결 모름');
});

test('역할·정식 카드 주소·인계를 구별하여 남은 책임을 보존한다', () => {
  const card={key:'repo/c',id:'c',role:'old',status:'assigned',at:started};
  const send={kind:'send',role:'old',taskId:'repo/c',t:started};
  const transfer={kind:'handover',phase:'transferred',from:'old',to:'leaf',taskIds:['repo/c'],t:old};
  assert.equal(reason(plan({cards:[card],entries:[...entries,send,transfer]})), '미완료 카드');
  assert.equal(plan({cards:[{...card,status:'done'}],entries:[...entries,send,transfer]}).removeCount, 1,
    '끝난 카드의 발령은 인계받은 역할도 붙잡지 않는다');
  const otherDone={kind:'done',role:'other',taskId:'repo/c',result:'ok',t:old};
  assert.equal(reason(plan({cards:[{...card,status:'done'}],entries:[...entries,send,transfer,otherDone]})), '미완료 카드');
});

// KDN-TODO-491: 끝난 카드의 done 없는 옛 발령이 꺼진 역할을 '미완료 발령'으로 영구히 붙잡았다(2026-12-31 실측 32개 역할).
// 발령은 종료 기록 앞에 둔다(종료 뒤 전달은 종료 근거를 지워 다른 이유로 남는다).
const between = new Date(now - 2.5 * PRUNE_GRACE_MS).toISOString();
const oldCard = {key:'repo/c',id:'c',role:'leaf',at:old,status:'done'};
const sent = {kind:'send',role:'leaf',taskId:'c',t:started};
const lived = (...records) => [start('boss'),start('leaf'),...records,stop('boss'),stop('leaf')];
const held = (cards, records) => {
  const {cards:displayed} = buildCardCenter({cards:cards.map(c=>({...c,history:[]})),entries:records,
    tree:[],runtimeKnown:false,now});
  return heldRoles({displayed,works:[],entries:records,identity:taskIdentity(cards)});
};

test('끝난 카드의 done 없는 옛 발령은 꺼진 역할을 붙잡지 않는다', () => {
  for (const status of ['done','cancelled','superseded','archived']) {
    const cards=[{...oldCard,status}];
    assert.equal(held(cards,lived(sent)).has('leaf'), false, status);
    assert.deepEqual(plan({cards,entries:lived(sent)}).remove.map(r=>r.role), ['leaf'], status);
    // 업무가 열려 있거나 보류여도 그 안의 끝난 카드는 같다. 업무 책임자는 따로 남는다.
    for (const work of ['open','hold']) {
      const works=[{key:'repo/w',owner:'boss',status:work,executions:[{key:'repo/c'}]}];
      const result=plan({cards,works,entries:lived(sent)});
      assert.deepEqual([result.remove.map(r=>r.role),reason(result,'boss')], [['leaf'],'미완료 업무'], `${status} ${work}`);
    }
  }
});

test('완료 뒤 같은 실행에 다시 보낸 발령도 카드가 끝났으면 붙잡지 않는다', () => {
  // 같은 역할·같은 실행은 첫 완료만 인정하므로, 다시 보낸 발령은 완료를 또 적어도 짝이 맞지 않는다(491의 11개 역할).
  const finished={...sent,kind:'done',result:'ok',t:started}, again={...sent,t:between};
  for (const records of [lived(sent,finished,again), lived(sent,finished,again,{...finished,t:between})]) {
    assert.equal(held([oldCard],records).has('leaf'), false);
    assert.deepEqual(plan({cards:[oldCard],entries:records}).remove.map(r=>r.role), ['leaf']);
    // 짝: 카드를 닫은 뒤에 다시 보낸 발령이면 화면 상태가 미완료라 계속 붙잡는다.
    assert.equal(reason(plan({cards:[{...oldCard,at:started}],entries:records})), '미완료 카드');
  }
});

test('저장 상태만 끝난 카드, 다시 연 카드, 연결을 모르는 발령은 계속 붙잡는다', () => {
  // 담당 칸이 다른 역할이라 '미완료 카드'로는 leaf가 잡히지 않는다. 발령 자체가 붙잡는지를 본다.
  const elsewhere={...oldCard,role:'other'};
  assert.equal(held([elsewhere],lived(sent)).has('leaf'), false, '견줄 기준: 끝난 카드');
  for (const status of ['done','cancelled','archived']) {
    const cards=[{...elsewhere,status,at:started}], records=lived({...sent,t:between});
    assert.equal(held(cards,records).get('leaf'), '미완료 발령', `${status} 뒤 새 발령: 화면 상태가 미완료`);
    assert.equal(reason(plan({cards,entries:records})), '미완료 발령', status);
  }
  for (const status of ['assigned','ready','draft','hold']) {
    assert.equal(reason(plan({cards:[{...elsewhere,status}],entries:lived(sent)})), '미완료 발령', `다시 연 카드 ${status}`);
  }
  // 끝난 다른 카드가 있어도 주소를 풀지 못한 발령은 남긴다.
  assert.equal(reason(plan({cards:[oldCard],entries:lived({...sent,taskId:'unregistered'})})), '미완료 발령');
  assert.equal(reason(plan({cards:[oldCard],entries:lived({...sent,taskId:'missing/card'})})), '카드 연결 모름');
  const twins=[oldCard,{...oldCard,key:'other/c'}];
  assert.equal(reason(plan({cards:twins,entries:lived(sent)})), '카드 연결 모름', '짧은 ID가 두 저장소에 있음');
});

test('끝난 카드의 옛 발령만 있어도 살아 있는 역할과 잠든 역할은 관계표에 남는다', () => {
  const alive=plan({cards:[oldCard],entries:lived(sent),sessions:[{session:'kadan-leaf',pid:10}]});
  assert.deepEqual([alive.removeCount,reason(alive)], [0,'살아 있음']);
  const asleep=[start('boss'),start('leaf'),sent,stop('boss'),{...stop('leaf'),sleep:true,conversation:'c-1'}];
  const napping=plan({cards:[oldCard],entries:asleep});
  assert.deepEqual([napping.removeCount,reason(napping)], [0,'잠재움']);
});

test('실행이 끝나도 열린·보류 업무의 현재 책임자와 다음 담당은 보존한다', () => {
  for (const status of ['open','hold']) {
    assert.equal(reason(plan({works:[{owner:'leaf',status}]})), '미완료 업무');
    assert.equal(reason(plan({works:[{owner:'boss',turnOwner:'leaf',status}]})), '미완료 업무');
    assert.equal(reason(plan({works:[{owner:'old',status}],entries:[...entries,{kind:'handover',phase:'transferred',from:'old',to:'leaf',taskIds:[],t:old}]})), '미완료 업무');
  }
  assert.equal(plan({works:[{owner:'leaf',status:'done'}]}).removeCount, 1);
});

test('생존·카드·원장 정보 모름과 깨진 관계는 실패로 닫는다', () => {
  for (const extra of [{sessions:null},{sessions:[{session:'kadan-leaf',alive:true,pid:null}]},
    {sessions:[{session:'kadan-leaf',alive:false,state:'unknown'}]},
    {cards:null},{works:null},{entries:[{broken:'x'}]}, {table:{leaf:'missing'}}]) assert.throws(()=>plan(extra));
});

function fixture() {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-prune-'));
  const file=path.join(home,'parents.json');
  fs.writeFileSync(file,JSON.stringify(table));
  const snapshot={entries:[{kind:'hierarchy-loaded',path:file},...entries],cards:[],works:[],version:null};
  const options={home,file,floor:{list:()=>[]},now:()=>now,readSnapshot:()=>snapshot};
  return {home,file,snapshot,options};
}

test('미리 보기는 잠금·백업을 만들거나 파일을 바꾸지 않는다', () => {
  const f=fixture(), original=fs.readFileSync(f.file,'utf8');
  const result=pruneHierarchy(f.options);
  assert.equal(result.applied,false);assert.equal(result.removeCount,1);
  assert.deepEqual(fs.readdirSync(f.home),['parents.json']);
  assert.equal(fs.readFileSync(f.file,'utf8'),original);
});

test('적용은 먼저 원본을 백업하고 유효한 관계표만 남긴다; 두 잠금 모두 배타적이다', () => {
  const f=fixture(),original=fs.readFileSync(f.file,'utf8');
  f.options.floor.list=()=>{
    assert.throws(()=>new Handover({home:f.home}).locked(()=>assert.fail()),/잠금/);
    const registration=registerStartedRole({home:f.home,role:'new',creator:'boss',entries:f.snapshot.entries});
    assert.equal(registration.registered,false);assert.match(registration.reason,/진행 중/);
    return [];
  };
  const result=pruneHierarchy({...f.options,apply:true});
  assert.equal(result.applied,true);
  assert.equal(fs.readFileSync(result.backup,'utf8'),original);
  assert.equal(fs.statSync(result.backup).mode&0o777,0o600);
  assert.deepEqual(Object.fromEntries(parseHierarchy(JSON.parse(fs.readFileSync(f.file,'utf8')))),{boss:'@user'});
  assert(!fs.existsSync(path.join(f.home,'hierarchy-register.lock')));
  assert(!fs.existsSync(path.join(f.home,'handovers','.lock')));
});

test('인계 폴더의 인수 근거 파일은 열린 인계로 보지 않는다', () => {
  const f=fixture();
  fs.mkdirSync(path.join(f.home,'handovers'));
  fs.writeFileSync(path.join(f.home,'handovers','x.receipt.json'),JSON.stringify({taskIds:[],evidencePaths:[],nextAction:'n'}));
  fs.writeFileSync(path.join(f.home,'handovers','y.json'),JSON.stringify({id:'y',phase:'complete',hierarchy:f.file}));
  assert.equal(pruneHierarchy({...f.options,apply:true}).applied,true);
  fs.writeFileSync(path.join(f.home,'handovers','z.json'),JSON.stringify({id:'z',phase:'preparing'}));
  assert.throws(()=>pruneHierarchy({...f.options,apply:true}),/인계 관계표 모름/);
});

test('열린 인계와 기존 등록·인계 잠금은 적용을 막고 남의 잠금을 보존한다', () => {
  for (const blocker of ['handover','register','open']) {
    const f=fixture(),original=fs.readFileSync(f.file,'utf8');
    fs.mkdirSync(path.join(f.home,'handovers'));
    if (blocker==='handover') fs.mkdirSync(path.join(f.home,'handovers','.lock'));
    if (blocker==='register') fs.writeFileSync(path.join(f.home,'hierarchy-register.lock'),'owned');
    if (blocker==='open') fs.writeFileSync(path.join(f.home,'handovers','test.json'),JSON.stringify({id:'test',phase:'routes-pending',hierarchy:f.file}));
    assert.throws(()=>pruneHierarchy({...f.options,apply:true}),/잠금|진행 중|열린 인계/);
    assert.equal(fs.readFileSync(f.file,'utf8'),original);
    if(blocker==='register')assert.equal(fs.readFileSync(path.join(f.home,'hierarchy-register.lock'),'utf8'),'owned');
    if(blocker==='handover')assert(fs.existsSync(path.join(f.home,'handovers','.lock')));
  }
});

test('파일·발령 정보 변경과 적용 직전 생존 복귀·조회 실패에는 쓰지 않는다', () => {
  for (const change of ['file','snapshot','alive','failure']) {
    const f=fixture(),original=fs.readFileSync(f.file,'utf8');let calls=0;
    f.options.floor.list=()=>{
      calls++;
      if(calls===1&&change==='snapshot') f.options.readSnapshot=()=>({...f.snapshot,cards:[{key:'r/c',id:'c',role:'leaf',status:'hold'}]});
      if(calls===2&&change==='file')fs.appendFileSync(f.file,' ');
      if(calls===2&&change==='alive')return [{session:'kadan-leaf',pid:11}];
      if(change==='failure')throw new Error('생존 조회 실패');
      return [];
    };
    // readSnapshot은 호출 도중 교체를 볼 수 있게 연결한다.
    const readSnapshot=()=>f.options.readSnapshot();
    assert.throws(()=>pruneHierarchy({...f.options,readSnapshot,apply:true}),/변경|살아남|실패/);
    assert.equal(fs.readFileSync(f.file,'utf8'),original+(change==='file'?' ':''));
  }
});

test('SQLite 자료 변경은 적용 직전 버전 검사에서 멈춘다', () => {
  const f=fixture();createDatabase(f.home);writeStorageMarker(f.home,'sqlite');
  for(const entry of f.snapshot.entries)appendLedger(entry,f.home);
  let calls=0;
  const floor={list:()=>{if(++calls===1)appendLedger({kind:'start',role:'new',panePid:30,t:old},f.home);return [];}};
  assert.throws(()=>pruneHierarchy({home:f.home,file:f.file,floor,now:()=>now,apply:true}),/원장·카드 변경/);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)),table);
});

test('CLI 기본 미리 보기와 잘못된 옵션, tmux 조회 실패를 확인한다', () => {
  const f=fixture();for(const e of f.snapshot.entries)appendStream(f.home,'ledger.jsonl',e);
  const bin=path.join(f.home,'bin');fs.mkdirSync(bin);
  const executable=path.join(bin,'tmux');fs.writeFileSync(executable,'#!/bin/sh\nexit 0\n',{mode:0o700});
  const env={...process.env,KADAN_HOME:f.home,KADAN_FLOOR:'tmux',PATH:`${bin}:${process.env.PATH}`};
  const args=['src/cli.mjs','hierarchy','prune'];
  const dry=spawnSync(process.execPath,args,{encoding:'utf8',env});
  assert.equal(dry.status,0,dry.stderr);assert.equal(JSON.parse(dry.stdout).applied,false);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)),table);
  fs.writeFileSync(executable,'#!/bin/sh\nexit 1\n',{mode:0o700});
  const failed=spawnSync(process.execPath,[...args,'--apply'],{encoding:'utf8',env});
  assert.equal(failed.status,1);assert.match(failed.stderr,/생존 상태 모름/);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)),table);
  assert.throws(()=>hierarchyCommand(['prune'],{apply:'false'},{home:f.home,floor:{list:()=>[]}}),/사용법/);
});

test('CLI add는 자동 등록이 빠진 역할을 표에 더하고 잘못된 인자를 거부한다', () => {
  const f=fixture();
  for(const e of f.snapshot.entries)appendStream(f.home,'ledger.jsonl',e);
  const added=hierarchyCommand(['add','사람이-띄운-역할','boss'],{},{home:f.home,floor:{list:()=>[]}});
  assert.equal(added.registered,true);
  assert.equal(added.parent,'boss');
  assert.equal(JSON.parse(fs.readFileSync(f.file,'utf8'))['사람이-띄운-역할'],'boss');
  assert.equal(hierarchyCommand(['add','사람이-띄운-역할','leaf'],{},{home:f.home,floor:{list:()=>[]}}).registered,false);
  assert.throws(()=>hierarchyCommand(['add','역할만'],{},{home:f.home,floor:{list:()=>[]}}),/사용법/);
  assert.throws(()=>hierarchyCommand(['add','역할','상위'],{apply:true},{home:f.home,floor:{list:()=>[]}}),/사용법/);
  assert.throws(()=>hierarchyCommand(['add'],{},{home:f.home,floor:{list:()=>[]}}),/사용법/);
});

// 잠재우기 PR-1 기대값 표 56·57줄(2026-12-03).
test('[56] 잠든 역할(마지막 종료 근거가 sleep: true인 stop)은 24시간이 지나도 남기고 reasons에 잠재움으로 센다', () => {
  const asleep = [start('boss'), start('leaf'), stop('boss'), {...stop('leaf'), sleep: true, conversation: 'c-1'}];
  const result = plan({entries: asleep});
  assert.equal(reason(result), '잠재움');
  assert.equal(result.reasons['잠재움'], 1);
  assert.deepEqual(result.remove, []);
  // 한참 지나도 같다(상한 없음).
  assert.equal(reason(plan({entries: asleep, now: now + 400 * PRUNE_GRACE_MS})), '잠재움');
  // 일반 종료는 지금처럼 정리된다(같은 표에서 sleep 칸만 뺀 것).
  assert.deepEqual(plan().remove.map(r => r.role), ['leaf']);
  // 새 칸을 모르는 옛 판독기처럼 sleep 칸이 없으면 평범한 stop으로 떨어진다.
  assert.equal(plan({entries: asleep.map(({sleep, ...e}) => e)}).removeCount, 1);
});

test('[57] 잠든 역할을 kadan stop으로 종료 전환하면(sleepEnded) 그 시각부터 24시간 규칙을 탄다', () => {
  const recent = new Date(now - PRUNE_GRACE_MS / 2).toISOString();
  const base = [start('boss'), start('leaf'), stop('boss'), {...stop('leaf'), sleep: true, conversation: 'c-1'}];
  const ended = t => ({kind: 'stop', role: 'leaf', t, sessionGone: true, sleepEnded: true, conversation: 'c-1'});
  assert.equal(reason(plan({entries: [...base, ended(recent)]})), '종료 후 24시간 미경과');
  assert.deepEqual(plan({entries: [...base, ended(old)]}).remove.map(r => r.role), ['leaf']);
  // 깨우면(새 start) 잠재움이 풀려 보통 판정으로 돌아간다.
  const woke = [...base, {...start('leaf'), t: recent}];
  assert.equal(reason(plan({entries: woke, sessions: [{session: 'kadan-leaf', pid: 10}]})), '살아 있음');
});

// KDN-TODO-046: 잠재운 뒤 늦게 적힌 죽음 경보나 그 해소가 잠재움 근거를 덮어, 잠든 역할이 관계표에서 빠질 수 있었다.
test('잠재운 뒤 같은 세대의 죽음 경보(미해소·해소)가 와도 잠재움으로 남는다', () => {
  const nap = [start('boss'), start('leaf'), stop('boss'), {...stop('leaf'), sleep: true, conversation: 'c-1'}];
  const death = {kind: 'alert', alertKind: '죽음', role: 'leaf', t: old}, cleared = {...death, resolved: true};
  for (const late of [[death], [cleared], [death, cleared]]) {
    const result = plan({entries: [...nap, ...late]});
    assert.deepEqual([result.removeCount, reason(result)], [0, '잠재움'], JSON.stringify(late.map(e => e.resolved ?? false)));
  }
  // 종료로 바꾸거나(sleepEnded) 다시 시작하면 잠재움은 끝난다. 그 뒤의 경보는 예전 규칙 그대로다.
  const ended = {...stop('leaf'), sessionGone: true, sleepEnded: true};
  assert.deepEqual(plan({entries: [...nap, death, ended]}).remove.map(r => r.role), ['leaf']);
  assert.deepEqual(plan({entries: [...nap, death, start('leaf'), death]}).remove.map(r => r.role), ['leaf']);
  assert.equal(reason(plan({entries: [...nap, death, start('leaf'), death, cleared]})), '종료 시각 모름');
  // 잠재우기 전의 해소는 지금처럼 앞 종료 근거만 지운다.
  assert.equal(reason(plan({entries: [start('boss'), start('leaf'), stop('leaf'), cleared]})), '종료 시각 모름');
});

// KDN-TODO-1170: 정리는 카드 변경 이력 없이 판정하므로 이력을 아는 대시보드보다 더 남길 수 있다. 덜 남기면 안 된다(docs/hierarchy.md).
test('담당이 바뀐 뒤 끝난 카드: 이력이 없는 정리는 이력을 아는 판정보다 더 남기기만 한다', () => {
  const at = days => new Date(now - days * PRUNE_GRACE_MS).toISOString();
  const row = (revision, status, role, t) => ({key:'repo/c',id:'c',workType:'execution',revision,status,role,at:t,by:'boss'});
  const history = [row(1,'draft','leaf',at(9)), row(2,'assigned','leaf',at(8.5)), row(3,'assigned','heir',at(7)), row(4,'done','heir',at(5))];
  const card = history.at(-1), names = ['boss','leaf','heir'], tree = {boss:'@user',leaf:'boss',heir:'boss'};
  const records = [...names.map(role => ({kind:'start',role,panePid:10,t:at(10)})),
    {kind:'send',role:'leaf',taskId:'c',t:at(8)}, {kind:'send',role:'heir',taskId:'c',t:at(6)},
    {kind:'done',role:'heir',taskId:'c',result:'ok',t:at(4)}, ...names.map(role => ({kind:'stop',role,t:at(3)}))];
  const kept = cards => plan({table:tree,cards,entries:records}).retain.map(r => [r.role,r.reason]);
  assert.deepEqual(kept([{...card,history}]), [['boss','하위 역할 있음']], '이력을 알면 둘 다 정리 대상');
  assert.deepEqual(kept([card]), [['boss','하위 역할 있음'],['leaf','미완료 발령'],['heir','미완료 카드']], '이력이 없으면 더 남긴다');
});

// 검수 7e7f764b-4: 잠재운 뒤 늦게 확정된 완료가 잠재움 근거를 지워, 뒤따른 죽음 경보가 24시간 뒤 삭제 근거가 됐다.
test('잠재운 뒤 늦게 확정된 완료(done)와 죽음 경보가 이어져도 잠재움으로 남는다', () => {
  const session = 'kadan-leaf', at = days => new Date(now - days * PRUNE_GRACE_MS).toISOString();
  const records = [{...start('boss'),t:at(5)}, {...start('leaf'),session,t:at(5)}, {kind:'send',role:'leaf',session,taskId:'late',t:at(4.5)},
    {...stop('leaf'),session,sleep:true,conversation:'c-1',t:at(4)}];
  confirmDone({entries:records,role:'leaf',taskId:'late',result:'ok',cards:[],record:e => records.push({...e,t:at(3)})});
  assert.equal(records.at(-1).kind, 'done');
  records.push({kind:'alert',alertKind:'죽음',role:'leaf',session,t:at(2)});
  assert.ok(sleepStop(records, session));
  const result = plan({entries:records});
  assert.deepEqual([result.removeCount, reason(result)], [0, '잠재움']);
  // 잠재움이 아닌 종료 뒤의 완료는 지금처럼 종료 근거를 지운다.
  assert.equal(reason(plan({entries:[start('boss'),start('leaf'),stop('leaf'),{kind:'done',role:'leaf',taskId:'late',t:old}]})), '종료 시각 모름');
});

// 정리 전 사본의 자리와 최근 30개 보관(KDN-TODO-018).
const backupsOf = home => path.join(home, 'backups', 'hierarchy-prune');
// 회차마다 시각을 하루씩 옮기고 끝난 잎을 되돌려 놓아 정리할 줄이 늘 하나 있게 한다.
function pruneTimes(f, count, {from = 0} = {}) {
  return Array.from({length: count}, (_, i) => {
    fs.writeFileSync(f.file, JSON.stringify({...table, [`keep${from + i}`]: '@user'}));
    const at = now + (from + i) * PRUNE_GRACE_MS;
    const {backup} = pruneHierarchy({...f.options, apply: true, now: () => at});
    assert.ok(backup, '정리할 줄이 있어 사본을 만들었다');
    return backup;
  });
}

test('정리 전 사본은 홈의 전용 폴더에 두고 휴지통은 건드리지 않는다', () => {
  const f = fixture(), trash = path.join(f.home, '.trash'), chosen = path.join(f.home, 'chosen-trash');
  const past = 'parents.json.before-prune-2026-09-01T00-00-00-000Z-00000000-0000-4000-8000-000000000000';
  for (const dir of [trash, chosen]) { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, past), '옛 사본'); }
  const saved = process.env.KADAN_TRASH_DIR;
  process.env.KADAN_TRASH_DIR = chosen;
  try {
    const [backup] = pruneTimes(f, 1);
    assert.equal(path.dirname(backup), backupsOf(f.home));
    assert.match(path.basename(backup), /^parents\.json\.before-prune-/);
    assert.equal(fs.statSync(backupsOf(f.home)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(backup).mode & 0o777, 0o600);
    pruneTimes(f, 31, {from: 1});
  } finally {
    if (saved === undefined) delete process.env.KADAN_TRASH_DIR; else process.env.KADAN_TRASH_DIR = saved;
  }
  for (const dir of [trash, chosen]) {
    assert.deepEqual(fs.readdirSync(dir), [past]);
    assert.equal(fs.readFileSync(path.join(dir, past), 'utf8'), '옛 사본');
  }
});

test('같은 관계표의 사본은 최근 30개만 남기고 가장 오래된 것부터 지운다', () => {
  const f = fixture(), made = pruneTimes(f, 30, {from: 100});
  assert.equal(fs.readdirSync(backupsOf(f.home)).length, 30, '30개까지는 지우지 않는다');
  // 파일 수정 시각이 뒤집혀 있어도 이름에 적힌 시각으로 순서를 본다.
  fs.utimesSync(made[0], new Date(now + 1e12), new Date(now + 1e12));
  const [latest] = pruneTimes(f, 1, {from: 130});
  assert.deepEqual(fs.readdirSync(backupsOf(f.home)).sort(), [...made.slice(1), latest].map(p => path.basename(p)).sort());
  // 시계가 뒤로 가도 방금 만든 사본은 남긴다.
  const [back] = pruneTimes(f, 1, {from: 5});
  assert.equal(fs.existsSync(back), true);
  assert.equal(fs.readdirSync(backupsOf(f.home)).length, 30);
});

test('다른 관계표의 사본·이름이 다른 파일·링크·폴더는 지우지 않는다', () => {
  const f = fixture(), dir = backupsOf(f.home);
  // 이름은 같고 폴더가 다른 관계표, 이름이 앞부분만 같은 관계표.
  const other = path.join(f.home, 'other');
  fs.mkdirSync(other);
  const twin = {...f, file: path.join(other, 'parents.json')}, similar = {...f, file: path.join(f.home, 'parentsXjson')};
  for (const g of [twin, similar]) g.options = {...f.options, file: g.file};
  const others = [...pruneTimes(twin, 2, {from: 1}), ...pruneTimes(similar, 2, {from: 11})];
  const [first] = pruneTimes(f, 1, {from: 21});
  const name = path.basename(first), target = path.join(f.home, 'outside.txt');
  fs.writeFileSync(target, '밖의 파일');
  // 첫 사본과 같은 꼴이되 고유값만 다른 이름으로 링크와 폴더를 둔다.
  const shaped = n => path.join(dir, name.replace(/[0-9a-f]{12}$/, String(n).padStart(12, '0')));
  assert.notEqual(shaped(1), first);
  fs.symlinkSync(target, shaped(1));
  fs.mkdirSync(shaped(2));
  const odd = [`${name}.bak`, `x${name}`, name.toUpperCase().replace('PARENTS', 'other-'), 'parents.json.before-prune-note', 'memo.txt'];
  for (const n of odd) fs.writeFileSync(path.join(dir, n), n);
  const made = pruneTimes(f, 30, {from: 100});
  assert.equal(fs.existsSync(first), false, '정식 사본 가운데 가장 오래된 것은 지운다');
  for (const kept of [...others, ...made, ...odd.map(n => path.join(dir, n))]) assert.equal(fs.existsSync(kept), true, kept);
  assert.equal(fs.lstatSync(shaped(1)).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(target, 'utf8'), '밖의 파일');
  assert.equal(fs.lstatSync(shaped(2)).isDirectory(), true);
});

test('사본을 만들지 못하면 정리하지 않고, 오래된 사본을 지우지 못해도 정리는 끝난다', t => {
  const f = fixture(), original = fs.readFileSync(f.file, 'utf8');
  fs.writeFileSync(path.join(f.home, 'backups'), '폴더 자리를 막은 파일');
  assert.throws(() => pruneHierarchy({...f.options, apply: true}));
  assert.equal(fs.readFileSync(f.file, 'utf8'), original);
  // 전용 폴더가 다른 곳을 가리키는 링크면 거기에 쓰거나 지우지 않는다.
  const linked = fixture(), elsewhere = path.join(linked.home, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.mkdirSync(path.join(linked.home, 'backups'));
  fs.symlinkSync(elsewhere, backupsOf(linked.home));
  assert.throws(() => pruneHierarchy({...linked.options, apply: true}), /폴더가 아니/);
  assert.equal(fs.readFileSync(linked.file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(elsewhere), []);

  const g = fixture();
  pruneTimes(g, 30);
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', file => {
    if (String(file).startsWith(backupsOf(g.home))) throw Object.assign(new Error('EACCES'), {code: 'EACCES'});
    return unlink(file);
  });
  fs.writeFileSync(g.file, JSON.stringify(table));
  const result = pruneHierarchy({...g.options, apply: true, now: () => now + 40 * PRUNE_GRACE_MS});
  assert.equal(result.applied, true);
  assert.equal(fs.existsSync(result.backup), true);
  t.mock.restoreAll();
});

test('backups 폴더 자체가 밖을 가리키는 링크면 밖에 만들지도 지우지도 않고 정리를 멈춘다', () => {
  const f = fixture(), original = fs.readFileSync(f.file, 'utf8');
  pruneTimes(f, 30);
  fs.writeFileSync(f.file, original);
  // 이름 규칙에 맞는 사본 30개가 든 폴더를 홈 밖으로 옮기고 그 자리를 링크로 바꾼다.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'kadan-prune-outside-')), backups = path.join(f.home, 'backups');
  fs.renameSync(backups, path.join(outside, 'backups'));
  fs.symlinkSync(path.join(outside, 'backups'), backups);
  const kept = path.join(outside, 'backups', 'hierarchy-prune'), before = fs.readdirSync(kept).sort();
  fs.chmodSync(kept, 0o755);
  assert.equal(before.length, 30);
  const later = {...f.options, apply: true, now: () => now + 50 * PRUNE_GRACE_MS};
  assert.throws(() => pruneHierarchy(later), /폴더가 아니/);
  assert.deepEqual(fs.readdirSync(kept).sort(), before);
  assert.equal(fs.statSync(kept).mode & 0o777, 0o755, '밖의 폴더 권한도 그대로');
  assert.equal(fs.readFileSync(f.file, 'utf8'), original);
  // 링크가 가리키는 곳이 비어 있어도 그 안에 폴더를 만들지 않는다.
  const empty = path.join(outside, 'empty');
  fs.mkdirSync(empty);
  fs.unlinkSync(backups);
  fs.symlinkSync(empty, backups);
  assert.throws(() => pruneHierarchy(later), /폴더가 아니/);
  assert.deepEqual(fs.readdirSync(empty), []);
});

test('오래된 사본 하나를 지우지 못해도 나머지 넘친 사본은 지운다', t => {
  const f = fixture(), made = pruneTimes(f, 30), unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', file => {
    if (file === made[0]) throw Object.assign(new Error('EACCES'), {code: 'EACCES'});
    return unlink(file);
  });
  const added = pruneTimes(f, 2, {from: 100});
  t.mock.restoreAll();
  assert.deepEqual(fs.readdirSync(backupsOf(f.home)).sort(),
    [made[0], ...made.slice(2), ...added].map(p => path.basename(p)).sort());
});
