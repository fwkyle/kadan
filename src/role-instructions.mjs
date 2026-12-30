import {taskIdentity,taskConnectionError} from './task-identity.mjs';
// 수신 책임을 매번 상기시키되 새 권한이나 발령을 만들지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {readLedger} from './ledger.mjs';
import {WorkStore} from './work-store.mjs';
import {CardStore} from './card-store.mjs';
import {readStream} from './storage.mjs';
import {activeHierarchyPath} from './hierarchy-register.mjs';
import {parseHierarchy} from './hierarchy.mjs';
import {effectiveCardRole,effectiveWorkOwner,workEntries} from './handover-state.mjs';
import {isMailTransfer} from './mail-routing.mjs';
import {shellQuote} from './mail-instructions.mjs';
import {createMailGenerations} from './mail-generation.mjs';
import {isRoleName as roleName} from './role-name.mjs';
import {SOLO_PROFILE} from './solo-profile.mjs';

export const ROLE_PROFILES = ['secretary','super','conductor','worker','reviewer'];
// 자유 세션(solo): 시작 기록에는 적지만 지침 틀·요약·설정 roles에는 없는 프로필이다(docs/role-instructions.md "자유 세션").
// 시작할 때 받는 값은 START_ROLE_PROFILES(6종), 지침 틀이 있는 값은 ROLE_PROFILES(5종) 그대로다.
export {SOLO_PROFILE};
export const START_ROLE_PROFILES = [...ROLE_PROFILES,SOLO_PROFILE];
const root = fileURLToPath(new URL('..',import.meta.url));
const templateRoot = path.join(root,'skills/kadan-conductor/references/role-templates');
const hash = value => createHash('sha256').update(value).digest('hex');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
// 요약 우편 대상: 5개 프로필 전체(ROLE_PROFILES). 일반 우편은 시간 경과만으로 전문을 다시 붙이지 않고
// 같은 세대 요약(same-generation) + 참고 파일 절대경로로 보낸다.
// 설정·환경변수 스위치는 두지 않는다(되돌리기는 PR 되돌리기). 요약 파일은 템플릿 지문에 들어가지 않으므로
// 나중에 고쳐도 전문 재전송이 일어나지 않는다(알려진 성질).
export const SUMMARY_PROFILES = new Set(ROLE_PROFILES);
const finishedMarker = /KADAN:DONE\s+\S+\s+(?:ok|failed)(?=\s|$)/u;
// Markdown의 탭·LF·CRLF만 허용한다. ANSI/C0/C1과 단독 CR은 터미널 표시를 바꿀 수 있다.
const terminalControl = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\r(?!\n)/u;

function failure(message) {
  const error = new Error(`역할 지침: ${message}`);
  error.code = 'KADAN_ROLE_INSTRUCTIONS'; error.delivery = 'not-sent';
  return error;
}
export function validateRoleProfile(profile) {
  if (!ROLE_PROFILES.includes(profile)) throw failure(`profile은 ${ROLE_PROFILES.join('|')} 중 하나여야 합니다`);
  return profile;
}
// 시작 기록에 적을 수 있는 프로필(6종). 설정 파일 roles·지침 틀 이름은 위 5종 검사를 그대로 쓴다.
export function validateStartProfile(profile) {
  if (!START_ROLE_PROFILES.includes(profile)) throw failure(`profile은 ${START_ROLE_PROFILES.join('|')} 중 하나여야 합니다`);
  return profile;
}
function readFile(file, {template=false}={}) {
  let fd;
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('실제 파일의 절대경로 필요');
    fd = fs.openSync(file,fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 64*1024) throw new Error('64KiB 이하 일반 파일 필요');
    const bytes = fs.readFileSync(fd);
    if (bytes.length > 64*1024) throw new Error('64KiB 초과');
    const text = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    if (!text.trim() || text.includes('\0')) throw new Error('비어 있거나 잘못된 텍스트');
    if (template && terminalControl.test(text)) throw new Error('Markdown 템플릿의 터미널 제어문자 금지 (탭·줄바꿈은 허용)');
    if (template && finishedMarker.test(text)) throw new Error('완성된 DONE 마커 금지: 형식과 ID를 분리하세요');
    return {path:fs.realpathSync(file),text,digest:hash(bytes)};
  } catch (error) { throw failure(`${file}: ${error.message}`); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
export function readRoleInstructionsConfig(home) {
  const file = path.join(home,'role-instructions.json');
  let exists;
  try { fs.lstatSync(file); exists=true; }
  catch (error) { if (error.code !== 'ENOENT') throw failure(`${file}: ${error.message}`); }
  if (!exists) return {roles:{},templates:{}};
  const source = readFile(file);
  let value;
  try { value=JSON.parse(source.text); } catch (error) { throw failure(`${file}: JSON 오류: ${error.message}`); }
  if (!object(value) || value.version !== 1 || Object.keys(value).some(k=>!['version','roles','templates'].includes(k))) throw failure(`${file}: version:1 및 roles/templates만 지원합니다`);
  for (const key of ['roles','templates']) if (value[key] !== undefined && !object(value[key])) throw failure(`${file}: ${key}는 객체여야 합니다`);
  const roles=value.roles||{},templates={};
  for (const [role,profile] of Object.entries(roles)) {
    if (!roleName(role)) throw failure(`${file}: 잘못된 역할 이름 ${role}`);
    validateRoleProfile(profile);
  }
  for (const [profile,template] of Object.entries(value.templates||{})) {
    if (!['common',...ROLE_PROFILES].includes(profile)) throw failure(`${file}: 잘못된 템플릿 이름 ${profile}`);
    if (typeof template !== 'string' || !path.isAbsolute(template)) throw failure(`${file}: ${profile} 템플릿 절대경로 필요`);
    templates[profile]=template;
  }
  return {roles,templates,configPath:source.path,configDigest:source.digest};
}

// 재사용은 같은 시작 세대의 명시 프로필을 보존한다. 프로필이 없던 세대에 소급 등록하지 않는다.
export function startRoleProfile({home,role,profile,previous,reusing=false}) {
  const config=readRoleInstructionsConfig(home);
  if (profile !== undefined) validateStartProfile(profile);
  if (reusing) {
    if (profile !== undefined && profile !== previous?.roleProfile) throw failure('재사용 세션의 profile을 바꿀 수 없습니다. 기존 세대를 보존하세요');
    return previous?.roleProfile == null ? undefined : validateStartProfile(previous.roleProfile);
  }
  return profile ?? (Object.hasOwn(config.roles,role) ? config.roles[role] : undefined);
}

// snapshot: 전송 길이 이미 읽은 카드·업무 목록(send-snapshot.mjs). 없으면 새로 읽는다.
function facts(home,entries,{taskId,mailContext={},infer=false,cards:providedCards,snapshot,historical=false}) {
  const unavailable=[];
  const read=(label,fn,fallback)=>{try{return fn();}catch(error){unavailable.push(`${label}: ${error.message}`);return fallback;}};
  const works=infer?read('업무 조회',()=>snapshot?[...snapshot.works]:new WorkStore(home).listLatest(),[]):[];
  const cards=providedCards?[...providedCards]
    :read('카드 조회',()=>snapshot?[...snapshot.cards]:new CardStore(home).listSummaries(),[]);
  const identity=taskIdentity(cards);
  const {workKey,executionKey}=mailContext;
  let card=executionKey ? read('연결 실행',()=>new CardStore(home).get(executionKey),null) : null;
  if (taskId) {
    const found=identity.resolve(taskId,executionKey),matches=found.card?[found.card]:[];
    if (card && identity.resolve(taskId,executionKey).key !== card.key) throw failure('task와 실행 연결 불일치');
    if (!card && matches.length===1) card=read('연결 실행',()=>new CardStore(home).get(matches[0].key),null);
  }
  const linked=card ? works.filter(w=>w.executions.some(e=>e.key===card.key)) : [];
  let work=workKey ? read('연결 업무',()=>new WorkStore(home).get(workKey),null) : linked.length===1 ? linked[0] : null;
  // 이미 저장된 우편 읽기(historical)와 발령이 아닌 답장만 보낼 때의 옛 연결을 잇는다. 새 우편·자동 통지·발령은 현재 연결이어야 한다.
  const keepsOldLink=historical || (!taskId && Boolean(mailContext.replyTo));
  if (!keepsOldLink && work && card && !work.executions.some(e=>e.key===card.key)) throw failure('업무와 실행 연결 불일치');
  if (work && !works.some(w=>w.key===work.key)) works.push(work);
  // 업무 책임도 확정된 인계를 따라간다. 목록의 업무에는 책임이 붙은 시각(이력)이 없어 인계 뒤에 고친 업무가 옛 감독으로 돌아간다.
  // 그래서 저장된 책임자가 인계한 업무만 이력째 다시 읽는다. 업무가 10배여도 읽는 것은 인계한 감독의 업무뿐이다.
  const transfers=entries.filter(isMailTransfer),owners=new Map();
  const ownerOf=w=>{
    if (!transfers.some(e=>e.from===w.owner)) return w.owner;
    if (!owners.has(w.key)) owners.set(w.key,effectiveWorkOwner(
      w.history||w.workFacts?w:read('업무 책임',()=>new WorkStore(home).get(w.key),w),transfers));
    return owners.get(w.key);
  };
  // 이 역할이 지금 책임인가. 이 역할이 끼지 않은 인계로는 답이 바뀌지 않으므로 이력을 읽지 않는다.
  const owns=(w,role)=>(w.owner===role||transfers.some(e=>e.to===role))&&ownerOf(w)===role;
  if (work) work={...work,owner:ownerOf(work)};
  if (card && !cards.some(c=>c.key===card.key)) cards.push(card);
  const hierarchyPath=activeHierarchyPath(entries);
  const parents=hierarchyPath?read('현재 hierarchy',()=>parseHierarchy(JSON.parse(fs.readFileSync(hierarchyPath,'utf8'))),new Map()):new Map();
  const broken=entries.some(e=>e.broken);
  if (broken) unavailable.push('원장 손상: 현재 담당·완료 상태 모름');
  const projected=workEntries(entries,identity);
  // (실행, 역할) → 마지막 send/done 종류. 카드마다 원장을 다시 훑지 않도록 처음 필요할 때 한 번만 만든다.
  let lastKinds=null;
  const lastKindOf=(executionKey,role)=>{
    if (!lastKinds) {
      lastKinds=new Map();
      for (const e of projected) {
        if (taskConnectionError(e) || !['send','done'].includes(e.kind)) continue;
        if (!lastKinds.has(e.executionKey)) lastKinds.set(e.executionKey,new Map());
        lastKinds.get(e.executionKey).set(e.role,e.kind);
      }
    }
    return lastKinds.get(executionKey)?.get(role);
  };
  const active=c=>{
    if (c.status!=='assigned' || broken) return false;
    const owner=effectiveCardRole(c,entries,identity);
    // 동일 ID를 쓴 다른 역할의 완료는 이 담당의 완료가 아니다. 확정 인계는 투영한다.
    return lastKindOf(c.key,owner)!=='done';
  };
  return {works,cards,card,work,owns,parents,hierarchyPath,active,unavailable,identity};
}
// 자유 세션(solo)은 지침을 붙이지 않는다: 프로필 없음 + 근거 'solo'로 돌려 기존 "적용 안 됨" 길을 탄다.
// 보내는 쪽이 다른 프로필을 넘겨도 받는 역할의 지금 시작 기록이 solo면 solo가 먼저다(직접 전송·저장 우편 읽기 공통).
const SOLO_SELECTED={profile:null,source:SOLO_PROFILE};
function explicitProfile({role,profile,entries,config}) {
  if (profile !== undefined) validateStartProfile(profile);
  const latest=entries.filter(e=>e.role===role&&['start','stop'].includes(e.kind)).at(-1);
  const started=latest?.kind==='start' && latest.roleProfile != null ? validateStartProfile(latest.roleProfile) : null;
  // 꺼진 뒤에도 solo다: 마지막 사건이 stop이어도 가장 최근 시작 기록이 solo면 설정 roles의 프로필로 넘어가지 않는다
  // (끈 solo가 저장 우편을 읽을 때 조직 지침이 붙던 길). 판정은 배정 입구와 같다(solo-guard.mjs isSoloRole과 같은 규칙).
  const lastStart=entries.findLast(e=>e.role===role&&e.kind==='start');
  if (profile === SOLO_PROFILE || started === SOLO_PROFILE || lastStart?.roleProfile === SOLO_PROFILE) return SOLO_SELECTED;
  if (profile !== undefined) return {profile,source:'explicit'};
  if (started) return {profile:started,source:'start'};
  if (Object.hasOwn(config.roles,role)) return {profile:config.roles[role],source:'roles'};
  if (role==='비서') return {profile:'secretary',source:'mailbox-role'};
  return null;
}
// 카드 단계(card.rallyStep, 업무 실행 연결의 phase)로 정하는 프로필. 단계가 엇갈리면 ambiguous-executions, 단계 정보가 없으면 null.
function phaseProfile({role,entries,context}) {
  const {identity}=context;
  const phases=new Set();
  const addPhase=phase=>{
    if (phase==='review') phases.add('reviewer');
    else if (['implementation','fix','release','research','other'].includes(phase)) phases.add('worker');
  };
  const candidates=context.card ? [context.card] : context.cards;
  for (const c of candidates) {
    if (!context.active(c) || effectiveCardRole(c,entries,identity)!==role) continue;
    addPhase(c.rallyStep);
  }
  for (const work of context.works.filter(w=>['open','hold'].includes(w.status))) {
    for (const link of work.executions) {
      const c=context.cards.find(c=>c.key===link.key);
      if (!c || !candidates.some(candidate=>candidate.key===c.key) || !context.active(c) || effectiveCardRole(c,entries,identity)!==role) continue;
      addPhase(link.phase);
    }
  }
  if (phases.size===1) return {profile:[...phases][0],source:'execution-phase'};
  if (phases.size>1) return {profile:null,source:'ambiguous-executions'};
  return null;
}
function selectProfile({role,entries,context}) {
  if (context.works.some(w=>['open','hold'].includes(w.status)&&context.owns(w,role))) {
    return {profile:'conductor',source:'work-owner'};
  }
  const byPhase=phaseProfile({role,entries,context});
  if (byPhase) return byPhase;
  const children=[...context.parents].filter(([,parent])=>parent===role).map(([child])=>child);
  if (children.length) return {profile:children.some(c=>[...context.parents.values()].includes(c))?'super':'conductor',source:'hierarchy'};
  return {profile:null,source:'unknown-role'};
}
function referencePaths(profile) {
  const details = [
    path.join(templateRoot,'reference','common-details.md'),
    path.join(templateRoot,'reference',`${profile}-details.md`),
  ];
  // 작업자·검수자는 공통/자기 상세와 카드 양식만 본다. 발령·대기, 감독 결정 범위, 슈퍼감독 교대 문서는 감독용이라
  // 읽으면 자기 역할을 넘는 판단을 부를 수 있다. 완료 절차는 역할 틀에 이미 있다(2026-09-24 [kyle]).
  if (['worker','reviewer'].includes(profile)) {
    return [...details,path.join(root,'skills/kadan-conductor/references/card-template.md')]
      .filter(file=>fs.existsSync(file)&&fs.statSync(file).isFile());
  }
  const skill=profile==='secretary'?'kadan-secretary':profile==='super'?'kadan-super':'kadan-conductor';
  // 감독·슈퍼감독·비서는 역할·소통·감시 흐름 한 장(docs/flows.md)을 먼저 본다(2026-10-05 [kyle]: 흩어진 흐름을 일부만 읽고 틀린 판단).
  return [...details,path.join(root,'docs/flows.md'),path.join(root,`skills/${skill}/SKILL.md`),path.join(root,'skills/kadan-conductor/references/dispatch-wait.md'),
    path.join(root,'skills/kadan-conductor/references/operating-contract.md'),path.join(root,'skills/kadan-super/references/handover.md')]
    .filter(file=>fs.existsSync(file)&&fs.statSync(file).isFile());
}

// --raw는 역할 지침을 붙이지 않을 뿐 받는 역할의 프로필까지 없애지 않는다. 옛 세션 발령 막기(dispatch-runner-guard)가
// raw 발령에서도 작업자·검수자를 알아보도록, 지침 없이 프로필 판정만 composeRoleInstructions와 같은 규칙으로 한다.
export function inferDispatchProfile({home,role,profile,taskId,mailContext,entries=readLedger(home),cards,snapshot}) {
  try {
    const explicit=explicitProfile({role,profile,entries,config:readRoleInstructionsConfig(home)});
    const context=facts(home,entries,{taskId,mailContext,infer:!explicit,cards,snapshot});
    return explicit||selectProfile({role,entries,context});
  } catch (error) {
    if (!error.delivery) error.delivery='not-sent';
    throw error;
  }
}

// 발령하는 카드 자체가 요구하는 프로필(review→reviewer, 구현·수정 등→worker). 세션 시작 프로필과 상관없이
// 카드 단계만 본다 — 작업자로 띄운 세션에 검수 카드가 가는 일을 발령 막기가 알아보게 한다(2026-10-02 [kyle]).
// 판정이 안 되거나 자료가 어긋나면 null — 호출부는 기존 동작을 그대로 둔다.
export function inferCardPhaseProfile({home,role,taskId,mailContext,entries=readLedger(home),cards,snapshot}) {
  try {
    const context=facts(home,entries,{taskId,mailContext,infer:true,cards,snapshot});
    // 이 카드를 못 찾으면 그 역할의 다른 카드 단계로 대신 정하지 않는다
    if (!context.card) return null;
    const phase=phaseProfile({role,entries,context});
    // 발령 기록의 난이도: 이미 찾은 카드의 값을 그대로 돌려준다(새 조회 없음). hard일 때만 붙는다.
    return phase&&context.card.difficulty==='hard' ? {...phase,cardDifficulty:'hard'} : phase;
  } catch { return null; }
}

// 전문(full)을 보낼지 요약(summary)을 보낼지 정한다. 이미 읽은 entries만 거르고 원장을 새로 읽지 않는다.
// '전달 성공'은 keyDelivery==='sent'만이다. 세대는 mail-generation의 start 경계를 그대로 쓴다.
// 일반 우편은 시간 경과만으로 전문을 다시 붙이지 않고 같은 세대 요약(same-generation)으로 보낸다.
function decideInstructionsMode({role,profile,templateDigest,entries,current,unavailable}) {
  const gens=createMailGenerations();
  entries.forEach((e,i)=>gens.apply(e,i));
  const generation=gens.generationOf(role);
  const full=reason=>({mode:'full',reason,generation});
  if (unavailable.length) return full('facts-unavailable');
  let last=null,lastIndex=-1;
  for (let i=entries.length-1;i>=0;i--) {
    const e=entries[i];
    if ((e.kind==='send'||e.kind==='send-failed')&&e.role===role&&e.instructions?.mode==='full'&&!gens.isPrevious(role,i)) {
      last=e; lastIndex=i; break;
    }
  }
  // 이어 연 start(restart·resume·inherit 등)가 마지막 전문 시도보다 늦으면 압축 뒤 규칙 기억을 모르므로 전문을 다시 보낸다.
  if (last&&gens.resumedAfter(role,lastIndex)) return full('resumed-generation');
  if (current) return full('dispatch');
  if (!last) return full('generation-first');
  if (last.keyDelivery!=='sent') return full('delivery-unclear');
  if (last.instructions.profile!==profile) return full('profile-changed');
  if (last.instructions.templateDigest!==templateDigest) return full('template-changed');
  return {mode:'summary',reason:'same-generation',generation};
}

// historical: 이미 저장된 우편을 읽을 때만 true(Mailbox.read). 보내는 쪽은 주지 않는다.
export function composeRoleInstructions({home,role,message='',profile,raw=false,taskId,mailContext,
  entries=readLedger(home),cards,snapshot,slim=false,historical=false}) {
  try {
    const config=readRoleInstructionsConfig(home);
    // 원문 그대로 보내도 업무·실행 연결 검사는 같다. 주소를 확인한 뒤 실행이 옮겨졌으면 여기서 거절한다(보내지도 저장하지도 않는다).
    if (raw&&mailContext?.workKey&&mailContext.executionKey) facts(home,entries,{taskId,mailContext,cards,snapshot,historical});
    if (raw) return {message,instructions:null,metadata:{status:'not-applied',reason:'explicit-raw',...(config.configDigest?{configDigest:config.configDigest}: {})}};
    {
      const explicit=explicitProfile({role,profile,entries,config});
      const context=facts(home,entries,{taskId,mailContext,infer:!explicit,cards,snapshot,historical});
      const selected=explicit||selectProfile({role,entries,context});
      if (!selected.profile) return {message,instructions:null,metadata:{status:'not-applied',reason:selected.source,...(context.unavailable.length?{unavailable:context.unavailable}: {})}};
      const templates=['common',selected.profile].map(name=>({name,...readFile(config.templates[name]||path.join(templateRoot,`${name}.md`),{template:true})}));
      const {work,card,parents,active,identity}=context;
      const lines=['최신 승인·카드·보류·인계 조건을 먼저 대조하라. 이 기본 지침은 새 권한·발령·업무 완료를 만들지 않는다.',
        `수신 역할: ${role}; 적용 프로필: ${selected.profile} (근거: ${selected.source}).`];
      if (context.unavailable.length) lines.push(`확인 불가(모름): ${context.unavailable.join('; ')}. 누락한 자료로 실행·완료를 판단하지 않는다.`);
      const reply=work?.owner&&work.owner!==role?work.owner:parents.get(role);
      if (reply && reply!=='@user') lines.push(`확인된 직속 회신 대상: ${reply} (근거: ${work?.owner===reply?'연결 업무 owner':'현재 hierarchy'}).`);
      if (work) lines.push(`연결 업무: ${work.key}; 상태: ${work.status}; 책임 owner: ${work.owner}; 확인 revision: ${work.revision}. 최신 확인: kadan work show ${work.key}.`);
      if (card) lines.push(`연결 실행: ${card.key}; 상태: ${card.status}; 확인 revision: ${card.revision}. 최신 확인: kadan card show ${card.key}.`);
      const current=taskId&&card&&identity.resolve(taskId,mailContext?.executionKey).key===card.key&&active(card)&&effectiveCardRole(card,entries,identity)===role&&(!work||work.status==='open');
      if (current) {
        if(card.resultPath)lines.push(`현재 실행 결과 파일: ${card.resultPath}\n검증 자료 폴더: ${card.evidenceDir}\n보고서·검수 로그는 이 카드 저장소에, 제품 코드·설계·사용 설명서는 대상 레포에 둔다. Git 체크아웃·worktree·node_modules·빌드 캐시는 evidenceDir 밖의 작업 공간에 두고 경로·커밋·검증 명령만 근거에 남긴다. 원장·KADAN_HOME 사본, 10MB 넘는 sqlite, .env·.git·venv도 evidenceDir에 두지 않는다(사본은 카드 밖 임시 폴더). 원본 카드나 이전 실행의 결과 파일을 덮어쓰지 않는다.`);
        const questionRecipient = reply && reply !== '@user' ? shellQuote(reply) : '<확인된 직속 상위>';
        lines.push(
          `현재 실행에 관한 질문으로 답변을 기다릴 때는 기존 질문에 --execution ${shellQuote(card.key)} ` +
          `--expect-reply를 붙인다: kadan mail ${questionRecipient} --execution ${shellQuote(card.key)} ` +
          '--expect-reply <질문>. 긴 본문은 위치 인자 없이 `--expect-reply < 파일`(파일 첫 줄에 질문)로 보낸다. 일반 대화를 억지로 연결하거나 다른 실행을 추정하지 않는다.'
        );
        lines.push(`현재 발령 ID: ${identity.taskIdFor(card)}. 실제 착수 시 최신 kadan card show ${card.key}의 revision을 사용해 한 번 기록하라. 아래 명령의 ${card.revision}은 이 지침 생성 시점의 revision이므로 실행 전에 최신 값과 대조한다.\n\n`+
          `KADAN_ROLE=${role} kadan card progress ${card.key} --revision ${card.revision} --activity running --note "시작: 현재 실행 착수"\n\n`+
          '같은 시작을 이미 기록했으면 중복하지 않는다. 실제 대기 전환은 같은 card progress 명령에서 최신 revision과 --activity waiting, 대기 이유를 사용한다.');
        const auto=work?readStream(home,`automatic-review/${work.key}/events.jsonl`,{optional:true}).at(-1):null;
        if (auto?.current?.key===card.key && auto.current.role===role && ['sending','waiting'].includes(auto.status)) {
          lines.push(`완료 방식: 자동. 결과파일 → kadan work auto-report ${work.key} --execution ${card.key} --outcome ${auto.phase==='review'?'pass|changes|exception':'implemented|exception'}${card.resultPath?'':' --result-file <기존 지정 절대경로>'} → 현재 ID의 자기 DONE. 정상 중간 완료 편지를 감독에게 중복 전송하지 않는다.`);
        } else if(card.resultPath) {
          lines.push(`완료 방식: 수동. 결과파일 → kadan card report ${shellQuote(card.key)} --revision <최신 revision> --outcome <implemented|pass|changes|exception|ok|failed> → 확인된 직속 감독에게 완료 통지 1회 → 현재 ID의 자기 DONE. 기존 완료 통지에 --execution ${shellQuote(card.key)}를 붙인다. 추가 카드나 중복 send를 만들지 않는다. 결과 등록은 done·검수 승인·업무 완료가 아니다. 회신 대상이 모르면 추측하지 말고 최신 카드의 지정 수신자를 확인한다.`);
        } else lines.push(`완료 방식: 수동. 결과파일 → 확인된 직속 감독에게 완료 통지 1회 → 현재 ID의 자기 DONE. 기존 완료 통지에 --execution ${shellQuote(card.key)}를 붙여 현재 실행에 연결한다. 추가 카드나 중복 send를 만들지 않는다. 회신 대상이 모르면 추측하지 말고 최신 카드의 지정 수신자를 확인한다.`);
        lines.push('마커 형식: KADAN:DONE <현재카드id> <ok|failed>. ID와 결과는 완료 시 조립한다.');
      } else lines.push('이 편지만으로 새 실행을 시작하거나 과거 완료 ID의 DONE을 다시 출력하지 않는다. 연결 ID는 조회 근거이며 현재 발령을 뜻하지 않는다.');
      if (['super','conductor'].includes(selected.profile)) lines.push('완료 수신 다음 행동: 근거 확인 → 아직 확정되지 않은 실행만 done 기록 → 빠진 검수·후속 연결. 전체 완료 조건 충족을 확인한 책임 owner만 최신 work show revision으로 work complete한다. PASS만으로 업무를 자동 종료하지 않는다.');
      const templateDigest=hash(JSON.stringify(templates.map(t=>[t.name,t.digest])));
      const decision=slim?decideInstructionsMode({role,profile:selected.profile,templateDigest,entries,unavailable:context.unavailable,
        current:Boolean(current)}):{mode:'full',reason:'not-slim',generation:null};
      // 요약일 때도 템플릿은 위에서 읽었다(지문 비교용). 줄어드는 것은 메시지뿐이다.
      const body=decision.mode==='summary'?[readFile(path.join(templateRoot,`${selected.profile}-summary.md`),{template:true}).text]:templates.map(t=>t.text);
      const instructions=['<!-- kadan:receiver-instructions -->',...body,...lines,
        '참고할 실제 파일 (이번 역할과 행동에 필요한 절만 적용):',...templates.map(t=>t.path),...referencePaths(selected.profile),'<!-- /kadan:receiver-instructions -->'].join('\n\n');
      if (finishedMarker.test(instructions)) throw failure('생성된 지침에 완성된 DONE 마커가 있습니다');
      const metadata={status:'applied',profile:selected.profile,source:selected.source,digest:hash(instructions),
        ...(context.unavailable.length?{unavailable:context.unavailable}: {}),
        templateDigest,instructionsMode:decision.mode,instructionsReason:decision.reason,generation:decision.generation,templates:templates.map(({name,path,digest})=>({name,path,digest})),
        ...(config.configDigest?{configPath:config.configPath,configDigest:config.configDigest}: {})};
      return {message:message+'\n\n'+instructions,instructions,metadata};
    }
  } catch (error) {
    if (!error.delivery) error.delivery='not-sent';
    throw error;
  }
}
