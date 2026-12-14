// 前后端共用。元旦假期后的 1 月 3 日是本次三年交易日历的首日。
export function defaultFractionalPolicy(period) {
  return /^2023-01-0[123]$/.test(period?.start) && period?.end === '2025-12-31'
    ? 'floor_with_audit' : 'block';
}

export function describeFractionalAllocation(summary) {
  if (!summary) return '';
  if (summary.policy === 'block') return '零碎送转股采用严格模式，缺少分配明细时停止。';
  if (summary.policy !== 'floor_with_audit') return '';
  return `本次回测全期按模拟规则向下取整零碎送转股 ${summary.count} 笔，共舍去 ${summary.discardedFractionalQuantity} 股。按发生日收盘价计算的估值差合计 ${summary.estimatedValueDifference} 元。实际结算和期末收益差异可能不同。`;
}

// 日期变化时跟随区间默认值，手动选择始终优先。回看历史记录时显示当次真实配置。
export function bindFractionalPolicy(select, notice, readPeriod) {
  let manual = false;
  function show() {
    if (notice) notice.textContent = select.value === 'floor_with_audit'
      ? '零碎送转股将向下取整，按发生日收盘价披露估值差。此为回测近似，实际结算可能不同。'
      : '零碎送转股采用严格模式。缺少分配明细时停止回测。';
  }
  function refresh() {
    if (!manual) select.value = defaultFractionalPolicy(readPeriod());
    show();
  }
  select.addEventListener('input', () => { manual = true; show(); });
  refresh();
  return {
    refresh,
    load(policy) {
      const fallback = defaultFractionalPolicy(readPeriod());
      select.value = policy ?? fallback;
      manual = select.value !== fallback;
      show();
    },
  };
}
