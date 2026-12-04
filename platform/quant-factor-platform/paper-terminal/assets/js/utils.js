/* =========================================================
   0. 基础工具
   ---------------------------------------------------------
   · 纯函数，无副作用；所有进入 DOM 的文本先经 esc() 转义。
   ========================================================= */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fmt = (v, d = 2) => v == null || !Number.isFinite(Number(v)) ? '--' : Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtSigned = (v, d = 2) => (v > 0 ? '+' : '') + fmt(v, d);
const cls = v => (v > 1e-9 ? 'up' : v < -1e-9 ? 'down' : 'flat');
const pad2 = n => String(n).padStart(2, '0');
function dateWithWeekday(value) {
  const text=String(value),match=/^(\d{4}-\d{2}-\d{2})(.*)$/.exec(text);
  if(!match||!parseDay(match[1]))return text;
  return match[1]+' 星期'+'日一二三四五六'[parseDay(match[1]).getDay()]+match[2];
}
/* 所有来自数据层/存储的文本在进入 HTML 前统一转义，输入内容永不当作代码 */
const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ESC_MAP[c]);
const nowStr = () => { const t = new Date(); return pad2(t.getHours()) + ':' + pad2(t.getMinutes()) + ':' + pad2(t.getSeconds()); };

function fmtHand(v) {
  if (v == null) return "--";
  if (v >= 1e8) return fmt(v / 1e8, 2) + '亿手';
  if (v >= 1e4) return fmt(v / 1e4, 2) + '万手';
  return fmt(v, 0) + '手';
}
function fmtHandShort(v) {
  if (v == null) return "--";
  if (v >= 1e4) return (v / 1e4).toFixed(1) + '万';
  return String(Math.round(v));
}
function fmtMoney(v) {
  if (v == null) return "--";
  const a = Math.abs(v);
  if (a >= 1e12) return (v < 0 ? '-' : '') + fmt(a / 1e12, 2) + '万亿';
  if (a >= 1e8) return (v < 0 ? '-' : '') + fmt(a / 1e8, 2) + '亿';
  if (a >= 1e4) return (v < 0 ? '-' : '') + fmt(a / 1e4, 2) + '万';
  return fmt(v, 2);
}
function minLabel(i) {
  const total = i < 120 ? 9 * 60 + 30 + i : 13 * 60 + (i - 120);
  return pad2(Math.floor(total / 60)) + ':' + pad2(total % 60);
}
