import path from 'node:path';

export const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

// 원문에 적힌 문서 경로를 HTTP 서버 경로로 바꾸지 않는다.
export function documentLink(label,target,{sourcePath='',path:cardPath=''}={}) {
 const e=escapeHtml,raw=String(target).trim();
 if(/^https?:\/\//i.test(raw)&&!/[\u0000-\u0020\u007f\\]/u.test(raw)) {
  try {const url=new URL(raw);if(['http:','https:'].includes(url.protocol)&&!url.username&&!url.password)return `<a href="${e(url.href)}" target="_blank" rel="noopener noreferrer">${e(label)}</a>`;}catch { /* 파싱 실패한 링크는 아래에서 경로 또는 텍스트로 표시한다. */ }
 }
 if(!/^[a-z][a-z\d+.-]*:/i.test(raw)&&!raw.startsWith('//')&&!/[\u0000-\u001f\u007f]/u.test(raw)) {
  const source=sourcePath||cardPath;
  const resolved=source?path.resolve(path.dirname(source),raw.split('#')[0]||path.basename(source)):raw;
  return `<span class="dw-document-reference" title="${e(source?'원본 기준: '+resolved:'원본 경로 확인 필요')}">${e(label)} <code>${e(raw)}</code></span>`;
 }
 return `${e(label)} <code>${e(raw)}</code>`;
}
function inline(text,source) {
 const pattern=/(`[^`]+`|!?\[[^\]\n]+\]\([^\s)]+\)|\*\*[^*\n]+\*\*)/g;
 let html='',last=0;
 for(const m of text.matchAll(pattern)) {
  html+=escapeHtml(text.slice(last,m.index));const t=m[0];
  if(t.startsWith('`'))html+=`<code>${escapeHtml(t.slice(1,-1))}</code>`;
  else if(t.startsWith('**'))html+=`<strong>${escapeHtml(t.slice(2,-2))}</strong>`;
  // source.link가 함수면 그 문서 종류의 링크 표시를 쓴다(길잡이: 저장소 문서 경로를 글자로).
  // 카드 레코드를 통째로 넘기는 기존 호출부에 함수가 아닌 link 칸이 있어도 기존 표시를 쓴다.
  else {const link=t.match(/^(!?)\[([^\]]+)\]\((.+)\)$/);html+=(link[1]?'이미지: ':'')+(typeof source.link==='function'?source.link:documentLink)(link[2],link[3],source);}
  last=m.index+t.length;
 }
 return html+escapeHtml(text.slice(last));
}
const LIST_ITEM=/^(\s*)(?:[-*+]|(\d+)[.)]) (.+)$/;
// 이어진 목록 줄을 들여쓰기대로 중첩해 그린다. 윗항목보다 두 칸 이상 들어가면 그 항목 안의 목록이다(탭은 네 칸 자리).
// 열린 단계를 배열로 들고 한 줄씩 지나가므로 깊어도 재귀하지 않는다. 목록이 아닌 줄(빈 줄 포함)에서 모두 닫는다.
function renderList(lines,start,source) {
 const open=[];let html='',i=start;
 const close=()=>{html+=`</li></${open.pop().tag}>`;};
 for(;i<lines.length;i++) {
  const item=lines[i].match(LIST_ITEM);if(!item)break;
  let indent=0;for(const c of item[1])indent+=c==='\t'?4-indent%4:1;
  const tag=item[2]?'ol':'ul';
  while(open.length>1&&indent<open.at(-2).indent+2)close();
  const nested=!open.length||indent>=open.at(-1).indent+2;
  if(!nested&&open.at(-1).tag===tag){html+='</li>';open.at(-1).indent=indent;}
  else{if(!nested)close();html+=`<${tag}>`;open.push({tag,indent});}
  html+=`<li>${inline(item[3],source)}`;
 }
 while(open.length)close();
 return {html,next:i};
}
export function renderCardDocument(body,source={}) {
 const lines=String(body??'').replace(/\r\n?/g,'\n').split('\n');let i=0;const out=[];
 const cells=line=>line.trim().replace(/^\|/,'').replace(/\|$/,'').split('|').map(s=>s.trim());
 const tableRule=line=>line&&/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
 while(i<lines.length) {
  const line=lines[i];
  if(!line.trim()){i++;continue;}
  const fence=line.match(/^\s*(`{3,}|~{3,})/);
  if(fence){const body=[];i++;while(i<lines.length&&!lines[i].trim().startsWith(fence[1]))body.push(lines[i++]);if(i<lines.length)i++;out.push(`<pre><code>${escapeHtml(body.join('\n'))}</code></pre>`);continue;}
  const heading=line.match(/^\s*(#{1,6})\s+(.+)$/);
  if(heading){const level=Math.min(heading[1].length+1,6);out.push(`<h${level}>${inline(heading[2],source)}</h${level}>`);i++;continue;}
  if(tableRule(lines[i+1])) {
   const headers=cells(line);i+=2;const rows=[];while(i<lines.length&&lines[i].includes('|')&&lines[i].trim())rows.push(cells(lines[i++]));
   out.push(`<div class="dw-document-table"><table><thead><tr>${headers.map(c=>`<th scope="col">${inline(c,source)}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${headers.map((_,n)=>`<td>${inline(row[n]||'',source)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);continue;
  }
  if(LIST_ITEM.test(line)){const list=renderList(lines,i,source);out.push(list.html);i=list.next;continue;}
  if(/^\s*>/.test(line)){out.push(`<blockquote>${inline(line.replace(/^\s*>\s?/,''),source)}</blockquote>`);i++;continue;}
  const paragraph=[line];i++;while(i<lines.length&&lines[i].trim()&&!/^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|`{3}|~{3})/.test(lines[i])&&!tableRule(lines[i+1]))paragraph.push(lines[i++]);
  out.push(`<p>${paragraph.map(x=>inline(x,source)).join('<br>')}</p>`);
 }
 return out.join('')||'<p>작업 내용이 없습니다.</p>';
}
