(() => {
  const panel = document.querySelector('#annual-backtest-panel');
  if (!panel) return;
  const fail = () => {
    if (panel.dataset.annualReady === 'true') return;
    const status = panel.querySelector('[data-annual="message"]');
    status.textContent = '年度回测组件加载失败，运行按钮尚未启用。请强制刷新页面；若仍失败，请核对服务器静态文件是否完整更新。';
    status.dataset.tone = 'error';
    const run = panel.querySelector('[data-annual="run"]');
    run.disabled = true;
    run.title = '年度回测组件尚未加载成功，请强制刷新页面。';
  };
  const timer = setTimeout(fail, 15000);
  import('./annual-backtest.js?v=20261204-feedback').then(() => {
    clearTimeout(timer);
    fail();
  }).catch(() => {
    clearTimeout(timer);
    fail();
  });
})();
