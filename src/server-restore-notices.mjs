// Why: 요약이 없는 서버 손실에서도 기반 알림을 보존하고, 울림은 즉시 보낸다.
// 시작 기록은 받는 즉시 원장에 쓴다. 감독 복원이 도중에 죽어도(최악 약 75분) 무엇을 되살렸는지는 남는다(KDN-TODO-231).
// 원장은 뒤에만 추가하므로 알림 결과는 새 줄(result: 'notice', startedAt = 그 시작 줄의 시각)로 덧붙인다.
// result를 'started'로 두지 않는다: 되살린 기록을 찾는 곳(session-ownership·status)이 한 번 더 되살린 것으로 읽는다.
export function bufferBaseNotices(warn = console.error) {
  const pending = [];
  return {
    wrap: ops => ({...ops,
      notify: (message, options = {}) => {
        if (options.ring) return ops.notify(message, options);
        pending.push({message, options, ops});
        // 아직 전송 결과가 아니다. finishRevive가 실패 로그나 가짜 영수증을 만들지 않게 한다.
        return {};
      },
      record: entry => {
        const item = pending.find(item => !item.started);
        if (!item || entry.kind !== 'revive' || entry.result !== 'started') return ops.record(entry);
        item.started = {...entry, t: new Date().toISOString()};
        return ops.record(item.started);
      },
    }),
    lines: () => pending.map(item => item.message),
    flush: summary => {
      for (const item of pending.splice(0)) {
        let receipt = summary?.receipt;
        if (!summary) {
          try { receipt = item.ops.notify(item.message, item.options); }
          catch { receipt = {via: 'none', reason: '기반 알림 전달 실패'}; }
        }
        if (!item.started) continue;
        const notice = receipt?.error ? 'none' : receipt?.via ?? 'none';
        const reason = receipt?.error ?? receipt?.reason;
        const {target, by, t: startedAt} = item.started;
        try {
          item.ops.record({kind: 'revive', target, reason: 'base-notice', result: 'notice', by, startedAt, notice,
            ...(reason ? {noticeReason: reason} : {}),
            ...(summary ? {noticeSummary: summary.id} : {})});
        } catch { warn('기반 되살리기 알림 결과 기록 실패'); }
      }
    },
  };
}
