const root = document.querySelector('#data-backtest-view');

// 切换面板时保留已填写的参数、进行中的任务和未保存的对比结果。
export function showPage(page) {
  for (const button of root.querySelectorAll('[data-db-page]')) {
    button.setAttribute('aria-pressed', String(button.dataset.dbPage === page));
  }
  for (const pane of root.querySelectorAll('[data-db-pane]')) {
    pane.hidden = !pane.dataset.dbPane.split(' ').includes(page);
  }
}
root.querySelector('.db-switch')?.addEventListener('click', event => {
  const button = event.target.closest('[data-db-page]');
  if (button) showPage(button.dataset.dbPage);
});
document.addEventListener('backtest-compare-reference', event => {
  if (event.detail?.record) showPage('compare');
});
for (const id of ['archive-new', 'archive-refresh', 'paper-open-archive']) {
  root.querySelector(`#db-${id}`)?.addEventListener('click', () => showPage('archive'));
}
