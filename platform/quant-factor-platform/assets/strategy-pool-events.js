export const STRATEGY_POOL_UPDATED = 'platform:strategy-pool-updated';
const storageKey = 'mquant:strategy-pool-updated';

export function notifyStrategyPoolUpdated(detail) {
  const update = { ...detail, updatedAt: new Date().toISOString() };
  window.dispatchEvent(new CustomEvent(STRATEGY_POOL_UPDATED, { detail: update }));
  try { localStorage.setItem(storageKey, JSON.stringify(update)); } catch { /* 当前页面仍可同步。 */ }
}

window.addEventListener('storage', event => {
  if (event.key !== storageKey || !event.newValue) return;
  try {
    const detail = JSON.parse(event.newValue);
    if (typeof detail.strategyId === 'string') window.dispatchEvent(new CustomEvent(STRATEGY_POOL_UPDATED, { detail }));
  } catch { /* 忽略损坏的跨标签页通知。 */ }
});
