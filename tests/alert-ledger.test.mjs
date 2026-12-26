import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { runWatch } from "./helpers/watch-runner.mjs";

// 수신자(감독·슈퍼) 세션은 살아 있어야 알림이 간다(HW-7-impl: 죽은 이름은 건너뛴다).
const recipients = ["kadan-p-감독", "kadan-qa-슈퍼감독"].map((session) => ({ session, pid: 1 }));
const withoutRoute=({route,...entry})=>entry;
const session = "kadan-p-작업자";
const start = { kind: "start", role: "p-작업자", session, panePid: 1, t: "2026-09-05T00:00:00.000Z" };
const death = { kind: "alert", id: `death:${session}`, alertKind: "죽음", level: "RED", role: start.role,
  session, taskId: undefined, recipient: "p-감독", delivered: true, by: "watch" };
async function exercise({ failure, superFails = false, stdout = false, recordFails = false,
  resolutionFails = false, screen = "healthy" } = {}) {
  let cycle = 0;
  const records = [], sent = [], lines = [], errors = [], events = [];
  const sentinel = new Error("card-64 cycle boundary");
  const oldLoad = os.loadavg, oldError = console.error;
  os.loadavg = () => [0, 0, 0];
  console.error = line => errors.push(line);
  try {
    await assert.rejects(() => runWatch({completionGraceMs:0,
      floor: { list: () => [...(stdout ? [] : recipients), ...(cycle === 1 || cycle === 2 ? [] : [{ session, pid: 1 }])], read: name => recipients.some(r => r.session === name) ? "healthy" : screen },
      readEntries: () => [start, ...(stdout ? [] : recipients).map(({ session: s }) => ({ kind: "start", role: s.slice(6), session: s, panePid: 1, t: start.t }))],
      record: entry => {
        if (entry.kind === "watch-cycle") return; // 주기 기록은 경보 원장 규칙과 별개다(watch-cycle.test.mjs)
        records.push(entry); events.push(["record", entry.recipient, entry.resolved ?? false]);
        if (recordFails) throw new Error("controlled append failure");
      },
      sendAlert: (role, message) => {
        sent.push({ role, message }); events.push(["send", role, message.includes("세션 종료 의심 - 해소됨")]);
        if ((failure && role === "p-감독" && !message.includes("세션 종료 의심 - 해소됨")) ||
            (superFails && role === "qa-슈퍼감독") || (resolutionFails && message.includes("세션 종료 의심 - 해소됨"))) {
          const error = new Error("controlled send failure");
          if (failure !== "unknown") error.delivery = failure;
          throw error;
        }
      },
      intervalMs: 1000, stallN: 100, routes: stdout ? {} : { p: "p-감독" },
      superRole: stdout ? null : "qa-슈퍼감독", now: () => Date.parse(start.t) + cycle * 1000,
      print: line => lines.push(line),
      spawn: command => {
        if (command === "sleep" && ++cycle === 5) throw sentinel;
        if (command === "memory_pressure") return { status: 0, stdout: "System-wide memory free percentage: 80%" };
        if (command === "sysctl") return { status: 0, stdout: "total = 0M used = 0M free = 0M" };
        return { status: 0, stdout: "" };
      },
    }), error => error === sentinel);
  } finally { os.loadavg = oldLoad; console.error = oldError; }
  assert.equal(cycle, 5);
  return { records, sent, lines, errors, events };
}

test("watch의 알림은 원장에도 남는다 — 화면에만 있어 관제 화면이 못 보였다(2026-09-05)(card-64)", async () => {
  const result = await exercise();
  // 해소는 우편 없이 기록만 남는다(2026-10-05 [kyle]): recipient는 받았던 사람, delivered는 false.
  assert.deepEqual(result.records.map(withoutRoute), [death, { ...death, delivered: false, resolved: true }]);
  assert.deepEqual(result.events, [["send", "p-감독", false], ["record", "p-감독", false], ["record", "p-감독", true]]);
  assert.equal(result.lines.length, result.records.length);
});

test("전달 실패 알림도 원장에 남는다 — 실패는 delivered:false다(card-64)", async () => {
  for (const superFails of [false, true]) {
    const result = await exercise({ failure: "not-sent", superFails });
    const escalation = { kind: "alert", id: `delivery-failed:death:${session}:p-감독`, alertKind: "전달실패", level: "RED", role: undefined,
      session: undefined, taskId: undefined, recipient: "qa-슈퍼감독", delivered: !superFails, by: "watch" };
    assert.deepEqual(result.records.map(withoutRoute), [escalation, { ...death, delivered: false },
      { ...death, recipient: superFails ? null : "qa-슈퍼감독", delivered: false, resolved: true }]);
    assert.equal(result.sent.length, 2);
    assert.equal(result.lines.length, result.records.length);
  }
  for (const failure of ["unknown", "sent"]) {
    const result = await exercise({ failure });
    assert.deepEqual(result.records.map(withoutRoute), [{ ...death, delivered: false },
      { ...death, recipient: failure === "sent" ? "p-감독" : null, delivered: false, resolved: true }]);
  }
});

test("원장 쓰기 실패가 watch를 죽이지 않는다 — 기록이 감시보다 앞서지 않는다(card-64)", async () => {
  for (const options of [{}, { failure: "not-sent" }, { stdout: true }]) {
    const result = await exercise({ ...options, recordFails: true });
    assert.ok(result.records.length >= 2);
    assert.deepEqual(result.errors, result.records.map(() => "원장 기록 실패: controlled append failure"));
    assert.equal(result.lines.length, result.records.length);
    assert.equal(result.sent.length, options.stdout ? 0 : options.failure ? 2 : 1);
  }
});

test("해소는 resolved:true로 남는다 — 같은 규칙의 다른 줄이다(card-64)", async () => {
  const stdout = await exercise({ stdout: true });
  assert.deepEqual(stdout.records.map(withoutRoute), [{ ...death, recipient: null, delivered: false },
    { ...death, recipient: null, delivered: false, resolved: true }]);
  // 해소 우편이 없으니 해소 전달 실패도 없다. 기록은 같다.
  const failed = await exercise({ resolutionFails: true });
  assert.deepEqual(failed.records.map(withoutRoute), [death, { ...death, delivered: false, resolved: true }]);
});

test("완료후보의 카드 id와 AMBER 수준도 그대로 기록한다(card-64)", async () => {
  const result = await exercise({ screen: "KADAN:DONE card-64 ok" });
  const completed = result.records.filter(e => e.alertKind === "완료후보");
  const open = { ...death, id: `complete-candidate:${session}:card-64|ok`, alertKind: "완료후보", level: "AMBER", taskId: "card-64" };
  // 세션이 죽은 주기에는 죽음에 흡수된 닫힘 한 줄이 남고(12-25 F13), 돌아오면 다시 열린다.
  assert.deepEqual(completed.map(withoutRoute), [open,
    { ...open, recipient: null, delivered: false, escalatedTo: `death:${session}`, resolved: true }, open]);
});

test('새 경보는 선택 당시 경로를 보존하고 해소 경로를 현재 관계로 소급 추정하지 않는다',async()=>{
 const result=await exercise();
 assert.deepEqual(result.records[0].route,{recipient:'p-감독',basis:'board-route',skipped:[]});
 assert.equal(result.records[1].route,undefined);
 const stdout=await exercise({stdout:true});
 assert.deepEqual(stdout.records[0].route,{recipient:null,basis:'none',skipped:[]});
});

test("완료후보는 codex 응답 머리표('• ')가 붙은 마커도 알아본다(2026-09-27)", async () => {
  const result = await exercise({ screen: "• KADAN:DONE card-64 ok" });
  assert.ok(result.records.some(e => e.alertKind === "완료후보" && e.taskId === "card-64"));
});

test('재시작 후 보류 경보는 재시도하지만 발송 도중 응답 유실 뒤에는 반복하지 않는다',async()=>{
 const rows=[start,...recipients.map(r=>({kind:'start',role:r.session.slice(6),session:r.session,panePid:1,t:start.t}))];
 rows.push({kind:'send',role:start.role,taskId:'t1',t:start.t});
 const alertId='supervisor-health:kadan-p-감독';
 const parents=new Map([['p-작업자','p-감독'],['p-감독','qa-슈퍼감독'],['qa-슈퍼감독','@user']]);
 let attempts=0,phase=0;
 const stop=new Error('one cycle');
 const oldLoad=os.loadavg;os.loadavg=()=>[0,0,0];
 try{
  const cycle=()=>assert.rejects(()=>runWatch({
   floor:{list:()=>[{session,pid:1},recipients[1]],read:()=> 'healthy'},readEntries:()=>rows,
   parents,readCards:()=>[{id:'t1',key:'repo/t1',role:start.role,status:'assigned',workType:'execution'}],
   record:e=>{
    if(phase===1&&e.id===alertId&&!e.held)throw new Error('예약 기록 실패');
    rows.push(e);
   },print:()=>{},now:()=>Date.parse(start.t),
   routes:{p:'p-감독'},superRole:'qa-슈퍼감독',stallN:100,
   sendAlert:()=>{
    attempts++;
    if(phase===0)throw Object.assign(new Error('작성 중'),{code:'KADAN_PANE_INPUT_PENDING',delivery:'not-sent'});
    assert.notEqual(rows.findLast(e=>e.id===alertId)?.held,true,'전송 전에 이전 보류 예약을 닫는다');
    throw Object.assign(new Error('응답 유실'),{delivery:'unknown'});
   },
   spawn:command=>{if(command==='sleep')throw stop;return {status:0,stdout:''};},
  }),e=>e===stop);
  await cycle();assert.equal(attempts,1);assert.equal(rows.findLast(e=>e.id===alertId).held,true);
  phase=1;await cycle();assert.equal(attempts,1,'예약 기록 실패 때는 보내지 않는다');
  phase=2;await cycle();assert.equal(attempts,2);
  await cycle();assert.equal(attempts,2,'전달 불명확을 자동 재전송하지 않는다');
 }finally{os.loadavg=oldLoad;}
});
