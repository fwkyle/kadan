import {watchCardEntries, watchLedgerHandle} from './watch-ledger-handle.mjs';
import {watchScopeFacts} from './watch-scope-facts.mjs';
import fs from 'node:fs';
import {taskIdentity} from './task-identity.mjs';
import {effectiveCardRole,openTaskIds} from './handover-state.mjs';
import {superProfiles} from './super-role.mjs';

export const WORKER_RECHECK_MS=30*60_000;
const INTERVAL=WORKER_RECHECK_MS;
// 시작 프로필로 가른다. 프로필 기록이 없는 옛 역할만 이름으로 본다.
const superRole=(role,profiles)=>profiles.has(role)?profiles.get(role)==='super'
  :role==='슈퍼감독'||/^[^-]+-슈퍼감독(?:-|$)/u.test(role);
// 감시 경로의 카드는 본문이 없는 요약이다. 후보로 고른 카드 한 장만 본문을 읽는다.
const cardBody=card=>{try{return fs.readFileSync(card.path,'utf8');}catch{return undefined;}};
// 시간과 대상만 고른다. 판정·기록·상신은 감시AI의 watch-report가 맡는다.
// 원장이 10배여도 정상 감시 수집은 카드별 현재 미완 발령을 상태표에서 읽는다.
export class ProgressWatch {
  states=new Map();
  lastJudged=new Map();
  started(session,screen,now) {
    this.lastJudged.set(session,now);
    for(const s of this.states.values())if(s.session===session){s.at=now;s.screen=screen.slice(-8000);}
  }
  // waiting: 명확히 연결된 답 대기에 걸린 카드 key. 판정 후보에서만 빼고 시간 상태는 그대로 둔다(답이 온 뒤 바로 다시 판정한다).
  select({cards,entries,observations,now,enabled,blockedSessions=new Set(),waiting=new Set()}) {
    const identity = taskIdentity(cards);
    const facts = watchLedgerHandle(entries)?.facts.mailboxTask ? null : watchScopeFacts(entries, cards);
    // 아래에서 entries를 카드 사건으로 바꾸면 start가 빠지므로 그 전에 읽는다. 감시 손잡이면 역할 수 크기의 접힌 표 한 번이다.
    const profiles = superProfiles(entries);
    // 저장한 사실을 못 쓰는 경우: 판정 대상(배정·실행 중) 카드를 가리키는 사건과 인계만 읽는다.
    // 원장이 10배면 인계 건수와 그 카드들의 사건 수만큼 는다(전체 순회가 아니다).
    if (!facts) entries=identity.project(watchCardEntries(entries,cards.filter(card =>
      card.status === 'assigned' && card.workType !== 'coordination' && card.activity === 'running')));
    const active=new Set();let selected=null;
    for(const card of cards){
      if (card.status !== 'assigned' || card.workType === 'coordination' || card.activity !== 'running') continue;
      const fact = facts?.cards.get(card);
      const role = fact ? fact.role : effectiveCardRole(card, entries, identity);
      const session = 'kadan-' + role, seen = observations.get(session);
      if (!role || superRole(role, profiles) || !seen?.alive || !seen.screen ||
          (seen.expectedPid != null && String(seen.pid) !== String(seen.expectedPid))) continue;
      if (!(fact ? fact.sent : openTaskIds(entries,role).includes(identity.taskIdFor(card)))) continue;
      const key=card.key+'\0'+role+'\0'+seen.pid;active.add(key);
      let s=this.states.get(key);
      if(!s){s={at:now,screen:seen.screen.slice(-8000),session};this.states.set(key,s);}
      if(enabled&&!selected&&!blockedSessions.has(session)&&!waiting.has(card.key)&&now-s.at>=INTERVAL&&now-(this.lastJudged.get(session)??-Infinity)>=INTERVAL){
        selected={source:'progress',role,session,taskId:identity.taskIdFor(card),executionKey:card.key,input:{title:card.title,scope:card.scope,goal:(card.body??cardBody(card))?.slice(0,6000),
          minutes:Math.floor((now-s.at)/60000),previous:s.screen,current:seen.screen.slice(-8000)}};
      }
    }
    for(const key of this.states.keys())if(!active.has(key))this.states.delete(key);
    return selected;
  }
}
