// 사용자(사람)로 인정하는 행위자 이름. 원장 by 값은 스스로 밝힌 신분이라 인증이 아니다.
// 기본은 '사람'·'사용자'·'@user'이고, 기계마다 추가 이름은 KADAN_USER_NAMES(쉼표 구분)로 준다.
export function userActorNames(env=process.env){
 const extra=String(env.KADAN_USER_NAMES||'').split(',').map(s=>s.trim()).filter(Boolean);
 return ['사람','사용자','@user',...extra];
}
export function isUserActor(by,env=process.env){return userActorNames(env).includes(by);}
// 행위자 판정 공용 함수: 이름 규칙에 걸리거나, 그 이름의 최신 프로필 기록 start가 allowed 안에 있으면 참이다(docs/hierarchy.md 27절).
// profiles: superProfiles(entries) 결과(Map), 그 Map을 돌려주는 함수(이름 규칙에 걸리지 않을 때만 부른다), 또는 null/없음.
// null이면(원장을 못 읽음·원장 없는 호출처) 이름 규칙만 쓴다. super-role.mjs의 isSuperRole과 달리 "상위가 @user" 폴백은 쓰지 않는다.
// 사용자 행위자(사람·사용자·@user·KADAN_USER_NAMES)는 프로필 기록이 있어도 이 판정에 걸리지 않는다. 인증이 아니라 스스로 밝힌 이름이다.
function actorByName(by,nameRule,profiles,allowed){
 if(typeof by!=='string')return false;
 if(nameRule.test(by))return true;
 if(profiles==null||isUserActor(by))return false;
 const table=typeof profiles==='function'?profiles():profiles;
 return allowed.includes(table?.get(by));
}
// 슈퍼감독 행위자: 이름(…슈퍼감독, …슈퍼감독-2) 또는 프로필 super. 결정 요청 작성과 Autopilot 명령이 쓴다.
export function isSupervisorActor(by,profiles=null){return actorByName(by,/(^|-)슈퍼감독(?:-\d+)?$/,profiles,['super']);}
// 감독 이름 규칙(…감독, …슈퍼감독, 뒤에 -N 가능. `감독보조`는 아님). watch-roles.mjs도 이 상수를 쓴다.
export const CONDUCTOR_NAME=/(^|-)(슈퍼)?감독(?:-\d+)?$/u;
// 감독 행위자(일반감독·슈퍼감독): 이름(CONDUCTOR_NAME) 또는 프로필 super·conductor. 시니어(자문·세션 정리)가 쓴다.
export function isConductorActor(by,profiles=null){
 return actorByName(by,CONDUCTOR_NAME,profiles,['super','conductor']);
}
// 디코 다리(kadan discord watch --to-mail)가 저장하는 우편의 보낸이. 받는이는 우편마다 다르다(비서 또는 레포 슈퍼). 원장의 by로만 판별한다(본문 문자열 금지).
export const DISCORD_BY='디코';
// 설명 AI(explain-ai.mjs)가 brief 줄에 남기는 쓴 사람. 사용자 행위자(isUserActor)가 아니므로 알림·사람 판단으로 읽히지 않는다.
export const EXPLAIN_BY='설명AI';
