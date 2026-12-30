import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createDatabase,writeStorageMarker} from '../src/storage.mjs';
import {appendLedger,readLedger,readMailBody} from '../src/ledger.mjs';
import {digest,findDoneMarkers,extractCardPath,collectCardFiles,buildTree} from '../src/cli.mjs';
import {renderWallHtml} from '../src/wall.mjs';
import {ROLE_PROFILES} from '../src/role-instructions.mjs';
import {CardStore} from '../src/card-store.mjs';
import {assessMissingStartReports} from '../src/watch-start-report.mjs';

const cli=fileURLToPath(new URL('../src/cli.mjs',import.meta.url));
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
const pause=()=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);

test('격리 실제 CLI+tmux: 5 profiles·원문/수신/저장·완료 회신·raw·PID/복사모드·inbox', {skip:spawnSync('tmux',['-V']).status!==0},()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'kadan-role-cli-'));
  createDatabase(home);writeStorageMarker(home,'sqlite');
  const socket=path.basename(home),env={...process.env,KADAN_HOME:home,KADAN_SOCKET:socket,KADAN_WINDOW:'none',KADAN_FLOOR:'tmux',KADAN_ROLE:''};
  const transcript=[],started=[];
  const call=(...args)=>{const r=spawnSync(process.execPath,[cli,...args],{env,cwd:os.tmpdir(),encoding:'utf8',timeout:10000});transcript.push({args,status:r.status,stdout:r.stdout,stderr:r.stderr});return r;};
  const run=(...args)=>{const r=call(...args);assert.equal(r.status,0,r.stderr);return r.stdout;};
  const tx=(...args)=>{const r=spawnSync('tmux',['-L',socket,...args],{env,encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout;};
  // 수신기의 터미널은 raw 모드다(아래 두 실행 파일의 stty). 줄 단위 모드에서는 두 가지가 깨졌다(2026-12-31 실측).
  // (1) 한 줄이 1,024바이트 이상이면 그 줄부터 받지 못한다. 전체 크기는 상관없다(짧은 줄 32KB는 두 모드 모두 온전).
  // (2) 터미널이 되비춘 글자 c가 수신기의 화면 지우기(ESC[2J) 중간에 끼면 tmux가 ESC[c(장치 속성 질의)로 읽는다.
  // 그 답 ESC[?1;2;4c가 받은 글에 붙는다.
  // tmux는 줄바꿈과 Enter를 CR로 보낸다. icrnl은 raw로 바뀌기 전에 온 글과 뒤에 온 글을 똑같이 LF로 읽게 한다
  // (바쁜 맥에서는 첫 안내가 stty보다 먼저 올 수 있다).
  // 되비춤을 꺼서 답이 생기지 않게 한다. 받은 글에서 제어 문자를 지우지 않는다: 제품이 붙인 군더더기까지 숨기게 된다.
  const receiver=path.join(home,'codex.mjs');
  fs.writeFileSync(receiver,"import fs from 'node:fs';import path from 'node:path';const prompt=()=>process.stdout.write('\\x1b[2J\\x1b[H› ');prompt();fs.writeFileSync(path.join(process.env.KADAN_HOME,process.env.KADAN_ROLE+'.ready'),'x');process.stdin.on('data',b=>{fs.appendFileSync(path.join(process.env.KADAN_HOME,process.env.KADAN_ROLE+'.received'),b);prompt();});\n");
  // 카드 발령 대상은 등록 실행기+모델로 시작한 세대여야 한다 — 시험 실행기도 그 형태를 갖춘다.
  const harness=path.join(home,'codex');
  fs.writeFileSync(harness,`#!/bin/sh\nstty raw -echo icrnl || exit 1\nexec ${quote(process.execPath)} ${quote(receiver)} "$@"\n`);fs.chmodSync(harness,0o755);
  // 프로필로 시작하는 역할은 claude 이름의 수신기로 띄운다: 옛 start-brief 시험이 `--cmd claude`로 다섯 프로필을 시작했고, 첫 안내를
  // 건너뛰는 결함이 실행기 종류(claude)별로 생길 수 있어서다(검수 exec-075c4be8). 프로필 없는 역할은 그대로 codex 이름이다.
  const claudeHarness=path.join(home,'claude');
  fs.writeFileSync(claudeHarness,`#!/bin/sh\nstty raw -echo icrnl || exit 1\nexec ${quote(process.execPath)} ${quote(receiver)} "$@"\n`);fs.chmodSync(claudeHarness,0o755);
  // 프로필로 시작하면 start가 첫 안내를 한 번 보낸다(start-brief.test.mjs의 "새 세션 + --profile" 시험을 여기로 합쳤다, 2026-11-20).
  // 영수증 1건·roleProfile·roleInstructions 메타를 확인하고, 수신기가 프롬프트마다 화면을 지우므로 화면 대신 수신 파일에서 안내 문구를 본다.
  const BRIEF_NEEDLE={super:'kadan-super',conductor:'kadan-conductor',secretary:'kadan-secretary',worker:'card-template',reviewer:'card-template'};
  const begin=(role,profile)=>{
    const before=profile?entries().filter(e=>e.kind==='send').length:0; // 보관 우편(mailbox)까지 센 전체 send
    const out=run('start',role,'--hidden','--cmd',`${quote(profile?claudeHarness:harness)} --model test-model`,...(profile?['--profile',profile]:[]));started.push(role);
    // 수신기가 뜨기 전의 창은 아직 셸이다. 그때 카드를 보내면 실행기 확인에서 거절된다.
    const ready=path.join(home,role+'.ready'),end=Date.now()+30000;
    while(Date.now()<end&&!fs.existsSync(ready))pause();
    assert.ok(fs.existsSync(ready),`${role}: 수신기 시작`);
    if(!profile)return;
    assert.match(out,/첫 안내 전송됨/);
    const added=entries().filter(e=>e.kind==='send').slice(before);
    assert.equal(added.length,1,`${profile}: 영수증 1건(전체 send)`);
    assert.equal(added[0].role,role);assert.equal(added[0].roleProfile,profile);assert.ok(added[0].roleInstructions,`${profile}: receiver-instructions 메타데이터`);
    // 낱말이 보이는 때가 아니라 안내 전문과 Enter가 다 온 때까지 기다린다. 도중에 돌아가면 나머지가 다음 전송의 받은 글에 섞인다.
    assertReceived(role,'',readMailBody(added[0].digest,home));
    const needle=new RegExp(BRIEF_NEEDLE[profile]);
    assert.match(received(role),needle,`${profile}: 본문/지침에 ${BRIEF_NEEDLE[profile]}`);
    assert.match(received(role),/kadan:receiver-instructions/,`${profile}: 수신 내용`);
  };
  const entries=()=>readLedger(home),sends=()=>entries().filter(e=>e.kind==='send'&&e.transport!=='mailbox');
  const ack=(mailId,role)=>`우편 ID: ${mailId}. 내용을 확인한 수신자가 직접 읽음 확인을 기록하라.\n`+
    `KADAN_ROLE=${quote(role)} kadan inbox ack ${quote(mailId)} --role ${quote(role)}\n`+
    '조회·답장·DONE은 자동 읽음 처리가 아니다. ack는 로컬 읽음 사건만 기록하며 회신 우편이나 추가 알림을 보내지 않는다. 읽음은 승인·착수·답변 완료·작업 완료를 뜻하지 않는다.';
  const received=role=>{const file=path.join(home,role+'.received');return fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';};
  const assertReceived=(role,before,body)=>{
    const expected=before+body+'\n',end=Date.now()+30000;
    while(Date.now()<end&&received(role)!==expected)pause();
    assert.equal(received(role),expected,'실제 수신은 이전 본문 뒤에 저장된 최종 본문과 Enter만 추가되어야 함');
  };
  const send=(role,message,extra=[])=>{
    const before=received(role);
    const out=run('send',role,...extra,message),r=sends().at(-1),body=readMailBody(r.digest,home);
    const hdr=extra.includes('--raw')?'':body.slice(0,body.indexOf('\n\n')+2);assert.equal(r.bytes,Buffer.byteLength(body)-Buffer.byteLength(hdr));assert.equal(r.digest,digest(body));assert.ok(out.includes(`${r.bytes}B, 지문 ${r.digest}, 우편ID ${r.mailId}`));
    assertReceived(role,before,body);
    if(extra.includes('--raw'))assert.equal(body,message);
    else if(extra.includes('--task'))assert.ok(!body.includes('inbox ack'),'발령 우편에는 읽음 확인 안내가 없다(2026-10-05)');
    else assert.equal(body.slice(-(ack(r.mailId,role).length+2)),'\n\n'+ack(r.mailId,role));
    assert.ok(body.slice(hdr.length).startsWith(message));assert.deepEqual(findDoneMarkers(body),[]);return {r,body,out};
  };
  const config=value=>fs.writeFileSync(path.join(home,'role-instructions.json'),JSON.stringify(value));
  try {
    const source=path.join(home,'source.md');fs.writeFileSync(source,`# 수신 원본\n\n## 읽고 시작할 것\n- ${source}\n`);
    for(const profile of ROLE_PROFILES) {
      const role='ri-'+profile;begin(role,profile);
      const r=send(role,`원본 카드 ${source}\n카드 원문 먼저 · 완료 보고`);
      assert.equal(r.r.roleProfile,profile);assert.equal(extractCardPath(r.body),source);assert.equal(r.r.taskId,undefined);
      assert.equal(entries().filter(e=>e.kind==='start'&&e.role===role).at(-1).roleProfile,profile);
    }
    const countStart=entries().filter(e=>e.kind==='start').length;
    assert.notEqual(call('start','ri-worker','--profile','reviewer').status,0);assert.equal(entries().filter(e=>e.kind==='start').length,countStart);
    run('start','ri-worker','--hidden');assert.equal(entries().filter(e=>e.kind==='start'&&e.role==='ri-worker').at(-1).roleProfile,'worker');
    assert.notEqual(call('start','invalid','--profile','admin').status,0);
    begin('legacy');const unknown=send('legacy','plain shell input');
    assert.equal(unknown.body,'사람 → legacy\n\nplain shell input\n\n'+ack(unknown.r.mailId,'legacy'));
    assert.equal(unknown.r.roleInstructions.reason,'unknown-role');assert.match(unknown.out,/적용 안 됨/);
    // 1,024바이트를 넘는 한 줄과 16KB를 넘는 여러 줄이 한 글에 있어도 전문이 그대로 도착한다.
    send('legacy',['긴 줄 시작',...Array(200).fill('s'.repeat(90)),'x'.repeat(1500),'긴 줄 끝'].join('\n'));
    const custom=path.join(home,'custom.md');fs.writeFileSync(custom,'# 첫 사용자 지침');
    config({version:1,roles:{legacy:'worker'},templates:{worker:custom,reviewer:path.join(home,'missing.md')}});
    const first=send('legacy','설정 적용');assert.match(first.body,/첫 사용자 지침/);
    fs.writeFileSync(custom,'# 갱신 사용자 지침');const second=send('legacy','설정 적용');assert.notEqual(first.r.roleInstructions.templateDigest,second.r.roleInstructions.templateDigest);
    const before=sends().length;assert.notEqual(call('send','ri-reviewer','미전송').status,0);assert.equal(sends().length,before);
    fs.writeFileSync(custom,['KADAN:DONE','false-completion','ok'].join(' '));assert.notEqual(call('send','legacy','미전송').status,0);assert.equal(sends().length,before);
    fs.writeFileSync(custom,['KADAN:DONE','false-completion','\u001b[32mok\u001b[0m'].join(' '));
    const ansiBlocked=call('send','legacy','ANSI도 미전송');assert.notEqual(ansiBlocked.status,0);assert.match(ansiBlocked.stderr,/터미널 제어문자/);assert.equal(sends().length,before);
    const raw=send('legacy','RAW_INPUT',['--raw']);assert.equal(raw.body,'RAW_INPUT');assert.equal(raw.r.roleInstructions.reason,'explicit-raw');
    const rawInput='  RAW_STDIN\n\n';
    const beforeRaw=received('legacy');
    const rawResult=spawnSync(process.execPath,[cli,'send','legacy','--raw'],{env,cwd:os.tmpdir(),input:rawInput,encoding:'utf8',timeout:10000});
    transcript.push({args:['send','legacy','--raw'],input:rawInput,status:rawResult.status,stdout:rawResult.stdout,stderr:rawResult.stderr});
    assert.equal(rawResult.status,0,rawResult.stderr);
    const rawReceipt=sends().at(-1);
    assert.equal(readMailBody(rawReceipt.digest,home),rawInput);assert.equal(rawReceipt.digest,digest(rawInput));assert.equal(rawReceipt.bytes,Buffer.byteLength(rawInput));
    assertReceived('legacy',beforeRaw,rawInput);
    config({version:1});
    begin('owner');run('work','create','test/work','--title','완료 회신','--goal','결과 확인','--scope','격리','--acceptance','완료 근거','--owner','owner','--repo-path',home);
    const owner=send('owner','작업 완료했습니다');assert.equal(owner.r.roleProfile,'conductor');assert.equal(owner.r.roleInstructions.source,'work-owner');assert.match(owner.body,/미확정|확정되지 않은/);
    begin('lead');const hierarchy=path.join(home,'hierarchy.json');fs.writeFileSync(hierarchy,JSON.stringify({child:'lead',lead:'@user'}));appendLedger({kind:'hierarchy-loaded',path:hierarchy},home);
    assert.equal(send('lead','완료 통지입니다').r.roleInstructions.source,'hierarchy');
    begin('standalone');run('card','create','test/standalone','--source',source,'--repo-path',home);
    run('card','update','test/standalone','--revision','1','--status','assigned','--scope','격리','--board','test','--role','standalone','--rally-id','r','--rally-title','왕복','--rally-round','1','--rally-step','review','--note','시험 승인');
    appendLedger({kind:'done',role:'someone-else',taskId:'standalone',result:'ok'},home);
    const pathless=send('standalone','수행하세요',['--task','standalone','--execution','test/standalone']);
    assert.equal(pathless.r.originalCardPath,null);assert.match(pathless.body,/role-templates\/common\.md/);
    const cardFiles=collectCardFiles(entries(),{readBody:d=>readMailBody(d,home)});assert.deepEqual(cardFiles,{});
    const wall=renderWallHtml({tree:buildTree(entries(),{}),entries:entries(),cardFiles,collectedAt:new Date().toISOString(),ledgerPath:path.join(home,'kadan.sqlite'),ledgerLines:entries().length});
    const cardsSection=wall.match(/<section class="page" id="cards">([\s\S]*?)<\/section>/)[1];
    assert.doesNotMatch(cardsSection,/<summary>카드 본문 보기<\/summary>/);
    fs.writeFileSync(path.join(home,'pathless-wall.html'),wall);
    const assigned=send('standalone',`중앙 카드 ${source}`,['--task','standalone']);assert.equal(assigned.r.roleProfile,'reviewer');assert.match(assigned.body,/현재 발령 ID: standalone/);
    const observations=new Map([['kadan-standalone',{alive:true,digest:'screen',screen:'작업 중'}]]);
    const missing=()=>assessMissingStartReports(new CardStore(home).list(),entries(),observations,Date.now()+6*60*1000,5*60*1000);
    assert.equal(missing().length,1,'실제 시작 기록 전에는 누락 경고가 있어야 함');
    const command=assigned.body.match(/^KADAN_ROLE=(\S+) kadan (card progress \S+ --revision \d+ --activity running) --note "([^"]+)"$/m);
    assert.ok(command,'생성한 안내에 그대로 실행 가능한 시작 명령이 있어야 함');
    const progressArgs=[...command[2].split(' '),'--note',command[3]];
    const progress=spawnSync(process.execPath,[cli,...progressArgs],{env:{...env,KADAN_ROLE:command[1]},cwd:os.tmpdir(),encoding:'utf8',timeout:10000});
    transcript.push({args:progressArgs,role:command[1],status:progress.status,stdout:progress.stdout,stderr:progress.stderr});
    assert.equal(progress.status,0,progress.stderr);assert.equal(new CardStore(home).get('test/standalone').activity,'running');
    assert.deepEqual(missing(),[],'안내 명령 실행 뒤 시작보고누락 0');
    assert.doesNotMatch(send('standalone','회신 참고').body,/현재 발령 ID:/);
    const target='=kadan-ri-worker:';tx('copy-mode','-t',target);const prior=sends().length;
    {const all=()=>entries().filter(e=>e.kind==='send'),storedBefore=all().length,blocked=call('send','ri-worker','BLOCKED_COPY');assert.equal(blocked.status,0,blocked.stderr);assert.equal(sends().length,prior,'창에는 넣지 않는다');assert.equal(all().length,storedBefore+1);assert.equal(all().at(-1).transport,'mailbox');}assert.equal(tx('display-message','-p','-t',target,'#{pane_in_mode}').trim(),'1');tx('send-keys','-t',target,'-X','cancel');
    const original=entries().filter(e=>e.kind==='start'&&e.role==='ri-worker').at(-1);
    appendLedger({...original,panePid:'999999999'},home);{const all=()=>entries().filter(e=>e.kind==='send'),storedBefore=all().length,blocked=call('send','ri-worker','BLOCKED_PID');assert.equal(blocked.status,0,blocked.stderr);assert.equal(sends().length,prior,'창에는 넣지 않는다');assert.equal(all().length,storedBefore+1);assert.equal(all().at(-1).transport,'mailbox');}appendLedger(original,home);
    const mail=JSON.parse(run('send','비서','공식 완료 원문')),beforeRead=entries();
    const letter=JSON.parse(run('inbox','read',mail.mailId));assert.equal(letter.body,'사람 → 비서\n\n공식 완료 원문');assert.equal(letter.receiverInstructionsProfile,'secretary');assert.ok(letter.receiverInstructions);
    assert.deepEqual(entries(),beforeRead);assert.ok(Array.isArray(JSON.parse(run('inbox','list'))));assert.equal(mail.wake,'not-connected');
  } finally {
    // 한 역할의 stop이 실패해도 나머지와 격리 서버 정리는 이어 간다(2026-11-04 고아: stop만 하고 서버가 남았다).
    for (const role of started)try{run('stop',role);}catch(error){console.error(`stop ${role} 실패: ${error.message}`);}
    console.error(`격리 소켓 kill-server: -L ${socket}`);
    spawnSync('tmux',['-L',socket,'kill-server'],{env,encoding:'utf8'});
    fs.writeFileSync(path.join(home,'transcript.json'),JSON.stringify(transcript,null,2)+'\n');
    console.log(`역할 지침 실제 CLI 증거: ${home}/transcript.json / socket=${socket}`);
  }
});
