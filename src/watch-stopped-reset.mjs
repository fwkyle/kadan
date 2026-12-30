// Why: 사용 한도가 언제 풀리는지를 화면 글자에서 읽어 한 시각(UTC)으로 바꾼다. 못 읽으면 null(모름)이다.
// 화면에는 날짜 없이 "3pm"만 적힌 경우가 많다. 그 시각이 지난 뒤 다시 계산하면 내일로 넘어가므로,
// 처음 읽은 값을 pinReset으로 붙잡아 같은 글자가 보이는 동안 그대로 쓴다.
import {isMoment} from './watch-stopped-store.mjs';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const LEAD = '(?:resets?(?:\\s+at)?|continu(?:e|ing)\\s+automatically\\s+at|try\\s+again\\s+at)';
const DAY = `(?:(${MONTHS.join('|')})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?,?\\s+(?:at\\s+)?)?`;
const CLOCK = '(\\d{1,2})(?::(\\d{2}))?(?::\\d{2})?\\s*([ap]m)?(?![\\d:])';
const ABSOLUTE = new RegExp(`${LEAD}\\s+${DAY}${CLOCK}(?:\\s*\\(([A-Za-z_]+(?:/[A-Za-z_+-]+)*)\\))?`, 'iu');
const RELATIVE = /(?:resets?|try\s+again)\s+in\s+((?:\d+\s*[a-z]+[\s,]*(?:and\s+)?)+)/iu;
const FIRST_RESETS = /\bresets\b/iu;
const RETRY_AFTER = /Retry-After[^\S\n]*:[^\S\n]*([^\n]+)/iu;
const UNIT_MS = {d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000};
// 한도 줄이 시각 직전에 찍히고 직후에 읽힌 경우를 "방금 지난 시각"으로 본다.
const JUST_PASSED_MS = 10 * 60_000;
// 이보다 먼 초기화는 잘못 읽은 값으로 본다.
const MAX_SPAN_MS = 365 * 86_400_000;
// 남은 시간 바로 뒤에 올 수 있는 것: 끝·빈칸·문장 부호. `20m:garbage`처럼 붙은 글이 있으면 시각이 아니다.
const SPAN_END = /^[.,;)\]!]*(?:\s|·|$)/u;
// 한도 줄에서 접혀 내려온 줄은 글자·숫자·괄호·`·`·`/`로 시작한다. 빈 줄이나 다른 기호로 시작하면 새 항목이다.
const CONTINUED = /^\s*[\p{L}\p{N}(·/]/u;
const JOINED_ROWS = 8;

const formatters = new Map();
function wallClock(ms, timeZone) {
  if (!formatters.has(timeZone)) {
    formatters.set(timeZone, new Intl.DateTimeFormat('en-US', {timeZone, hourCycle: 'h23', year: 'numeric',
      month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric'}));
  }
  const parts = Object.fromEntries(formatters.get(timeZone).formatToParts(ms).map(p => [p.type, Number(p.value)]));
  return {year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute};
}
export const wallClockIn = wallClock;

function knownZone(name, fallback) {
  try { new Intl.DateTimeFormat('en-US', {timeZone: name}); return name; } catch { return fallback; }
}

// 그 시간대의 벽시계 시각을 UTC로 바꾼다. 서머타임 경계 때문에 두 번 맞춘다.
function zonedMs(year, month, day, hour, minute, timeZone) {
  const wanted = Date.UTC(year, month - 1, day, hour, minute);
  let ms = wanted;
  for (let i = 0; i < 2; i++) {
    const seen = wallClock(ms, timeZone);
    ms += wanted - Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute);
  }
  return ms;
}

function hourOf(text, half) {
  const hour = Number(text);
  if (!half) return hour <= 23 ? hour : null;
  if (hour < 1 || hour > 12) return null;
  return (hour % 12) + (half.toLowerCase() === 'pm' ? 12 : 0);
}

// first: 글 맨 앞에서 시작한 시각만 받는다.
function absolute(text, base, timeZone, {first = false} = {}) {
  const hit = ABSOLUTE.exec(text);
  if (!hit || (first && hit.index !== 0)) return null;
  const [, monthName, dayText, yearText, hourText, minuteText, half, zoneText] = hit;
  // "3" 하나만 있는 줄은 시각인지 알 수 없다.
  if (!half && !minuteText) return null;
  const hour = hourOf(hourText, half), minute = Number(minuteText ?? 0);
  if (hour === null || minute > 59) return null;
  const zone = zoneText ? knownZone(zoneText, timeZone) : timeZone;
  const today = wallClock(base, zone);
  const key = `${monthName ? `${monthName.toLowerCase()} ${dayText} ${yearText ?? ''} ` : ''}${hour}:${minute}`;
  if (!monthName) {
    const at = zonedMs(today.year, today.month, today.day, hour, minute, zone);
    const passed = at < base - JUST_PASSED_MS;
    return {key, relative: false,
      at: passed ? zonedMs(today.year, today.month, today.day + 1, hour, minute, zone) : at};
  }
  const month = MONTHS.indexOf(monthName.toLowerCase()) + 1, day = Number(dayText);
  const daysInMonth = new Date(Date.UTC(Number(yearText ?? 2024), month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return null;
  // 해가 없으면 가장 가까운 해로 읽는다(12월 말에 본 "Jan 2"는 다음 해다).
  const years = yearText ? [Number(yearText)] : [today.year - 1, today.year, today.year + 1];
  const choices = years.map(year => zonedMs(year, month, day, hour, minute, zone));
  return {key, relative: false, at: choices.sort((a, b) => Math.abs(a - base) - Math.abs(b - base))[0]};
}

function relativeMs(text, {first = false} = {}) {
  const hit = RELATIVE.exec(text), span = hit?.[1];
  if (!span || (first && hit.index !== 0)) return null;
  if (!/[\s,]$/u.test(span) && !SPAN_END.test(text.slice(hit.index + hit[0].length))) return null;
  let total = 0;
  for (const [, amount, unit] of span.matchAll(/(\d+)\s*([a-z]+)/giu)) {
    const ms = /^(?:d(?:ays?)?|h(?:(?:ou)?rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)$/iu.test(unit)
      ? UNIT_MS[unit[0].toLowerCase()] : null;
    if (ms === null) return null;
    total += Number(amount) * ms;
  }
  return total > 0 && total <= MAX_SPAN_MS ? total : null;
}

// base: 이 한도가 시작된 것으로 보는 시각. 날짜 없는 시각은 base 다음에 오는 첫 시각이다.
// 접힌 한도 줄은 한 줄로 이어져 올 수 있어 시각이 여럿일 수 있다. `resets`가 있으면 첫 `resets` 바로 뒤만 읽는다:
// 그 앞뒤의 자동 계속 시각이나 뒤에 또 나오는 `resets`로 넘어가지 않고, 첫 자리를 못 읽으면 모름이다.
export function parseReset(text, {now, base = now, timeZone}) {
  const at = text.search(FIRST_RESETS);
  if (at >= 0) {
    const tail = text.slice(at), fixed = absolute(tail, base, timeZone, {first: true});
    if (fixed) return fixed;
    const span = relativeMs(tail, {first: true});
    return span === null ? null : {key: `in ${span}`, relative: true, at: now + span};
  }
  const retry = RETRY_AFTER.exec(text)?.[1].trim();
  if (retry !== undefined) {
    if (/^\d+(?:\.\d+)?$/u.test(retry)) {
      const span = Number(retry) * 1000;
      return span <= MAX_SPAN_MS ? {key: `after ${retry}`, relative: true, at: now + span} : null;
    }
    const at = Date.parse(retry);
    if (Number.isFinite(at)) return {key: `after ${at}`, relative: false, at};
  }
  const fixed = absolute(text, base, timeZone);
  if (fixed) return fixed;
  const span = relativeMs(text);
  return span === null ? null : {key: `in ${span}`, relative: true, at: now + span};
}

// 지금 한도 줄과 거기서 접혀 내려온 줄만 읽는다. 위쪽이나 떨어진 줄의 시각은 다른 한도의 것일 수 있어 쓰지 않는다.
// 기존 판독기가 이미 이어 붙인 줄이면 화면에 그대로 있지 않으므로(at < 0) 그 줄만 본다.
export function findReset(screen, line, options) {
  const lines = String(screen ?? '').split('\n'), at = lines.findLastIndex(text => text.trim() === line);
  let end = at + 1;
  while (at >= 0 && end <= at + JOINED_ROWS && CONTINUED.test(lines[end] ?? '')) end++;
  const joined = at < 0 ? line : lines.slice(at, end).map(text => text.trim()).join(' ');
  const found = parseReset(joined, options);
  // 이어 붙인 글을 못 읽었으면 한도 줄만 다시 본다. `resets`가 다음 줄에 있으면 그것이 첫 자리이므로 모름이다.
  return found || FIRST_RESETS.test(line) !== FIRST_RESETS.test(joined) ? found : parseReset(line, options);
}

// pinned·반환: {resetSourceLine, resetsAt} 또는 null. resetSourceLine에는 시각 부분만 담는다(화면 원문을 저장하지 않는다).
export function pinReset(pinned, found, now) {
  if (!found || !isMoment(found.at)) return pinned ?? null;
  const fresh = {resetSourceLine: found.key, resetsAt: new Date(found.at).toISOString()};
  if (!pinned) return fresh;
  if (pinned.resetSourceLine === found.key) return pinned;
  const before = Date.parse(pinned.resetsAt);
  if (!found.relative) return fresh;
  // "2시간 남음"은 순회마다 글자가 줄어든다. 풀릴 시각이 지난 뒤 훨씬 뒤의 시각이 새로 나올 때만 새 한도다.
  if (now >= before && found.at - before > JUST_PASSED_MS) return fresh;
  return {...pinned, resetSourceLine: found.key};
}
