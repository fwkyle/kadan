// Why: 멈춤 글은 잠금 화면에도 뜬다. 고정 한국어 틀에 레포·역할 이름, 초기화 시각, 지난 시간만 넣는다.
// 우편 본문·계정 주소·명령 인자·파일 경로·오류 원문은 이 파일로 넘어오지 않는다. 이름도 안전한 글자만 남긴다.
import {wallClockIn} from './watch-stopped-reset.mjs';

const NAME_MAX = 40;
const LISTED = 4;
const DAY_MS = 86_400_000;

// 주소나 경로 꼴의 이름은 통째로 가린다. 그 밖에는 글자·숫자·`-`·`_`·`.`만 남긴다.
export function safeName(name) {
  const text = String(name ?? '');
  if (/[@/\\]/u.test(text)) return '이름 숨김';
  return text.replace(/[^\p{L}\p{N}_.-]+/gu, ' ').trim().slice(0, NAME_MAX) || '이름 모름';
}

export function durationText(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${Math.floor(minutes / 10) * 10}분`;
  const hours = Math.floor(minutes / 60), rest = Math.floor((minutes % 60) / 10) * 10;
  return rest ? `${hours}시간 ${rest}분` : `${hours}시간`;
}

const two = value => String(value).padStart(2, '0');
// 하루 넘게 남은 초기화 시각은 시·분만으로는 오늘로 읽히므로 날짜를 붙인다.
function resetText(resetsAt, {now, timeZone}) {
  if (!resetsAt) return '초기화 시각 모름';
  const at = Date.parse(resetsAt), clock = wallClockIn(at, timeZone);
  const day = at - now > DAY_MS ? `${clock.month}월 ${clock.day}일 ` : '';
  return `${day}${two(clock.hour)}:${two(clock.minute)} 초기화`;
}

// 실제 계정 선택 창이 보일 때만 '선택'이라고 적는다. 로그인 문제인지 계정 문제인지 모르는 멈춤은 둘 다 적는다.
const accountText = item => item.detail === 'dialog' ? '계정 선택 필요' : '로그인이나 계정 확인 필요';

// 레포 이름 뒤에 오는 짧은 설명.
function summary(item, context) {
  const role = item.roles[0] ? `${safeName(item.roles[0])} ` : '';
  switch (item.reason) {
    case 'usage-limit': return `${role}사용 한도 소진 (${resetText(item.resetsAt, context)})`;
    case 'login': return `${role}재로그인 필요`;
    case 'account': return `${role}${accountText(item)}`;
    case 'api-error': return `${role}오류로 멈춤`;
    case 'session-dead': return '일이 남았는데 켜진 역할 없음';
    case 'unread-mail': return `${role}미확인 우편 방치`;
    case 'no-progress': return '진행 없음';
    default: return '멈춤 (사유 모름)';
  }
}

// 이유만으로는 무엇을 할지 모르는 멈춤(진행 없음·사유 모름)에만 열어 볼 창을 붙인다. 역할을 모르면 붙이지 않는다.
const windowText = item => (['no-progress', 'unknown'].includes(item.reason) && item.roles[0]
  ? ` — ${safeName(item.roles[0])} 창 확인` : '');

const bareText = (item, context) => `${safeName(item.repo)} · ${summary(item, context)}`;
export const itemText = (item, context) => bareText(item, context) + windowText(item);

function listText(items, context) {
  const listed = items.slice(0, LISTED).map(item => `${safeName(item.repo)}: ${summary(item, context)}${windowText(item)}`);
  const rest = items.length - listed.length;
  return `${items.length}건 — ${listed.join(' / ')}${rest > 0 ? ` / 외 ${rest}건` : ''}`;
}

function limitGroupText(items, context) {
  const repos = [...new Set(items.map(item => safeName(item.repo)))];
  const listed = repos.slice(0, LISTED).join(' · ') + (repos.length > LISTED ? ` 외 ${repos.length - LISTED}개` : '');
  const times = [...new Set(items.map(item => item.resetsAt))].sort();
  const known = times.filter(Boolean);
  const reset = known.length === 0 ? resetText(null, context)
    : `${times.length > 1 ? '가장 빠른 ' : ''}${resetText(known[0], context)}`;
  return `${repos.length}개 레포 사용 한도 소진 — ${listed} (${reset})`;
}

function singleText(item, context) {
  const repo = safeName(item.repo), role = safeName(item.roles[0]), spent = durationText(item.stoppedMs);
  switch (item.reason) {
    case 'usage-limit': return itemText(item, context);
    case 'login': return `${repo} · ${role} 재로그인 필요 (${spent} 멈춤)`;
    case 'account': return `${repo} · ${role} ${accountText(item)} (${spent} 멈춤)`;
    case 'unread-mail': return `${repo} · ${role} 미확인 우편 30분 넘게 방치`;
    case 'unknown': return `${repo} · ${spent}째 멈춤 (사유 모름)${windowText(item)}`;
    case 'no-progress': return item.roles[0] ? itemText(item, context) : listText([item], context);
    default: return listText([item], context);
  }
}

// 한 순회의 알림은 한 통이다. fresh: 처음 알리는 항목, again: 2시간이 지나 다시 알리는 항목.
export function noticeText(fresh, again, context) {
  const items = [...fresh, ...again];
  if (!items.length) return null;
  if (!fresh.length) {
    const body = items.length === 1
      ? `${bareText(items[0], context)} (${durationText(items[0].stoppedMs)}째)${windowText(items[0])}`
      : listText(items, context);
    return `[카단 멈춤 · 재알림] ${body}`;
  }
  if (items.length === 1) return `[카단 멈춤] ${singleText(items[0], context)}`;
  const sameLimit = items.every(item => item.reason === 'usage-limit')
    && new Set(items.map(item => item.repo)).size > 1;
  return `[카단 멈춤] ${sameLimit ? limitGroupText(items, context) : listText(items, context)}`;
}
