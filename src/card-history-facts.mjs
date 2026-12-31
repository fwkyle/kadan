// Why: 감시의 상태·질문·완료 뒤 변경 판정에 필요한 과거 사실만 보관한다.
// 원래 인접 행을 비교한다. 요약 행을 이어 붙여 새로운 전환을 만들어서는 안 된다.
export function advanceCardHistoryFacts(previousFacts, previousRow, row) {
  const facts = {...(previousFacts ?? {transition:null, question:null, answer:null, changedAt:null,
    roleChange:null, holder:null})};
  if (previousRow && previousRow.status !== row.status) facts.transition = {at:row.at};
  // 저장할 때 담당을 실제로 바꿨다고 적은 줄(card-store). 인계는 카드에 저장되지 않아 선임으로 되돌린 줄은 앞 줄과 담당이 같다.
  const explicitRole = Number.isInteger(row.roleRevision) && row.roleRevision === row.revision;
  if (previousRow && (previousRow.status !== row.status || previousRow.role !== row.role || explicitRole)) {
    const at = Date.parse(row.at) || 0;
    // 마지막 변경이 그 표시 없이 담당만 바뀐 줄이면(인계 뒤 첫 저장, 또는 표시가 생기기 전의 재배정) 소비자(card-center)가 인계 시각과 대조하도록,
    // 새 담당·바로 앞 줄 시각(after)·이 줄 시각(at)·이 줄이 없었을 때의 changedAt(before)을 함께 남긴다.
    facts.roleChange = previousRow.status !== row.status || explicitRole ? null
      : {role:row.role, after:previousRow.at, at:row.at, before:facts.changedAt};
    facts.changedAt = facts.changedAt === null ? at : Math.max(facts.changedAt, at);
  }
  facts.holder = advanceHolder(facts.holder, previousRow, row, explicitRole);
  if (row.noteKind === 'question') facts.question = {revision:row.revision};
  if (row.noteKind === 'answer') facts.answer = {revision:row.revision};
  return facts;
}

// 지금 담당(role)과 그 담당의 실행으로 셀 시작 시각(since). 이보다 먼저 맡은 실행은 담당이 떠났다 돌아오기 전의 것이다.
// 담당을 실제로 바꾼 표시가 있는 줄은 그 줄의 시각이 시작이다. 표시 없이 이름만 바뀐 줄은 인계 뒤 첫 저장이거나 표시가 생기기 전의
// 재배정이다. 인계는 언제나 바로 앞 줄 뒤에 확정되므로 앞 줄의 시각을 쓰면 인계받은 실행은 남고 그 전 실행만 빠진다.
function advanceHolder(holder, previousRow, row, explicitRole) {
  if (!row.role) return holder ?? null;
  if (!holder) return {role: row.role, since: null};
  const returned = explicitRole && previousRow.role === row.role; // 인계한 카드를 선임으로 되돌린 줄은 앞 줄과 이름이 같다
  if (holder.role === row.role && !returned) return holder;
  const at = Date.parse(explicitRole ? row.at : previousRow.at) || 0;
  return {role: row.role, since: Math.max(holder.since ?? 0, at)};
}
