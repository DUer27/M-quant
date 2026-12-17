// 2023—2025 年首批可回测范围。只使用显式名单，避免把新增策略带入本批次。
export const READY_14_IDS = Object.freeze([
  'csi500_low_crowding_reversal_index_enhancement_v2',
  'csi500_low_crowding_reversal_index_enhancement_v2_1',
  'core_volume_price_trend_v1',
  'kline_assisted_confirmation',
  'csi500_low_crowding_reversal_index_enhancement_v0',
  'csi500_low_crowding_reversal_index_enhancement_v1',
  'ak_volume_trend_quality_combo',
  'ak_defensive_quality_combo',
  'ak_mean_reversion_quality_combo',
  'ak_anti_crowding_reversal_combo',
  'ak_contraction_breakout_combo',
  'ak_trend_pullback_reversal_combo',
  'akshare_regime_switch_contraction_mean_reversion_v1',
  'jq_quality_profit_liquidity_v1',
]);

export const EXCLUDED_2_IDS = Object.freeze([
  'capital_follow_v0',
  'money_flow_kline_confirmation_v0',
]);

// 固定原始批次。两条资金流仍须逐条核实输入，不因列入名单而认定就绪。
export const ORIGINAL_16_IDS = Object.freeze([...READY_14_IDS,...EXCLUDED_2_IDS]);

// 低内存配置以运行中服务的 V8 堆上限为准，资源工具同时核对当前检查进程。
export const LOW_MEMORY_MIN_HEAP_BYTES=320*2**20;
