export function bindInvestorResearchNavigation({
  document = globalThis.document,
  window = globalThis.window,
  syncCollapsibleData,
  schedule = callback => window.requestAnimationFrame(callback),
}) {
  const tools = document.querySelector('#investor-advanced-tools');
  tools?.addEventListener('toggle', () => {
    if (tools.open) schedule(syncCollapsibleData);
  });
}
