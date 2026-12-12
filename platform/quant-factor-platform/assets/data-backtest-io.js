export const escapeXml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

export function csvText(rows) {
  const encode = (value) => {
    let text = value === null || value === undefined ? '' : String(value);
    if (typeof value === 'string' && /^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return '\uFEFF' + rows.map((r) => r.map(encode).join(',')).join('\r\n') + '\r\n';
}

export function metricsCsv(report, definitions) {
  return csvText([['指标', '字段', '数值（比例或金额原值）', '状态', '原因'], ...definitions.map((m) => [m.label, m.id,
    typeof report.metrics[m.id] === 'object' && report.metrics[m.id] ? JSON.stringify(report.metrics[m.id]) : report.metrics[m.id],
    report.metricAvailability[m.id].status, report.metricAvailability[m.id].reason])]);
}

export function createChartSvg(report, mode = 'return') {
  const width = 1100, height = 440, left = 76, right = 30, top = 82, bottom = 68;
  const series = report.series;
  const drawdown = mode === 'drawdown';
  const lines = drawdown
    ? [{ label: '策略回撤', color: '#146eb4', values: series.map((p) => -p.drawdown) }, { label: '超额回撤', color: '#389787', values: series.map((p) => p.excessDrawdown === null ? null : -p.excessDrawdown) }]
    : [{ label: '策略', color: '#146eb4', values: series.map((p) => p.nav - 1) }, { label: '基准', color: '#98a9ba', values: series.map((p) => p.benchmarkNav === null ? null : p.benchmarkNav - 1) }, { label: '超额', color: '#389787', values: series.map((p) => p.excessNav === null ? null : p.excessNav - 1) }];
  const visible = lines.filter((line) => line.values.some(Number.isFinite));
  const values = visible.flatMap((line) => line.values.filter(Number.isFinite));
  let low = values.reduce((m, v) => Math.min(m, v), 0), high = values.reduce((m, v) => Math.max(m, v), 0);
  const span = high - low || .02;
  low -= span * .08; high += span * .08;
  const tickPrecision=Math.max(1,Math.min(6,Math.ceil(-Math.log10((high-low)*25))));
  const x = (i) => left + i / Math.max(1, series.length - 1) * (width - left - right);
  const y = (v) => top + (high - v) / (high - low) * (height - top - bottom);
  const grid = Array.from({ length: 5 }, (_, i) => {
    const v = low + (high - low) * i / 4;
    return `<line x1="${left}" x2="${width - right}" y1="${y(v)}" y2="${y(v)}" stroke="#e6edf4"/><text x="${left - 12}" y="${y(v) + 4}" text-anchor="end" fill="#738599" font-size="11">${Number((v * 100).toFixed(tickPrecision)).toFixed(tickPrecision)}%</text>`;
  }).join('');
  const paths = visible.map((line) => `<polyline fill="none" stroke="${line.color}" stroke-width="2" stroke-linejoin="round" points="${line.values.map((v, i) => Number.isFinite(v) ? `${x(i).toFixed(2)},${y(v).toFixed(2)}` : '').filter(Boolean).join(' ')}"/>`).join('');
  const legend = visible.map((line, i) => `<rect x="${left + i * 115}" y="52" width="18" height="3" fill="${line.color}"/><text x="${left + 25 + i * 115}" y="57" fill="#53697f" font-size="12">${line.label}</text>`).join('');
  const dateLabels = [...new Set([0, Math.floor((series.length - 1) / 2), series.length - 1])].map((i) => `<text x="${x(i)}" y="${height - 42}" text-anchor="${i === 0 ? 'start' : i === series.length - 1 ? 'end' : 'middle'}" fill="#738599" font-size="11">${escapeXml(series[i].date)}</text>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${drawdown ? '回撤' : '累计收益'}图"><title>${escapeXml(report.name)} · ${drawdown ? '回撤' : '累计收益'}</title><rect width="100%" height="100%" fill="#fff"/><g font-family="Microsoft YaHei, PingFang SC, sans-serif"><text x="${left}" y="29" font-size="16" font-weight="600" fill="#263e55">${escapeXml(report.name.slice(0, 65))} · ${drawdown ? '回撤' : '累计收益'}</text>${legend}${grid}${paths}${dateLabels}<text x="${left}" y="${height - 12}" font-size="10" fill="#8193a5">${report.provisional?'运行中逐日状态（非最终结果）':report.provenance.source==='strategy_execution'?'策略重新执行':'净值复算'} · ${report.observations}个日收益观察 · ${escapeXml(report.provenance.sourceName.slice(0, 90))}</text></g></svg>`;
}
