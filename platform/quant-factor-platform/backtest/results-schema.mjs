// 回测结果与原始行情分库存储；日净值保留用于跨年、跨年代复算。
export const RESULTS_SCHEMA_VERSION = 1;
export const RESULTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS result_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS backtest_runs (
  id TEXT PRIMARY KEY,
  engine TEXT NOT NULL CHECK(engine IN ('core','annual','short')),
  run_id TEXT NOT NULL,
  strategy_id TEXT NOT NULL,
  strategy_name TEXT NOT NULL,
  strategy_version TEXT NOT NULL,
  variant TEXT NOT NULL,
  universe_id TEXT NOT NULL,
  benchmark_id TEXT NOT NULL,
  benchmark_type TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  base_date TEXT NOT NULL,
  requested_start TEXT NOT NULL,
  requested_end TEXT NOT NULL,
  observations INTEGER NOT NULL CHECK(observations > 0),
  initial_cash REAL NOT NULL CHECK(initial_cash > 0),
  currency TEXT NOT NULL,
  created_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  archived_at TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  config_hash TEXT NOT NULL,
  comparison_key TEXT NOT NULL,
  report_hash TEXT NOT NULL,
  artifact_dir TEXT NOT NULL,
  metrics_json TEXT NOT NULL,
  availability_json TEXT NOT NULL,
  config_json TEXT NOT NULL,
  provenance_json TEXT NOT NULL,
  fees_json TEXT NOT NULL,
  report_json TEXT NOT NULL,
  UNIQUE(engine, run_id)
);
CREATE INDEX IF NOT EXISTS runs_by_strategy_date ON backtest_runs(strategy_id, start_date, end_date);
CREATE INDEX IF NOT EXISTS runs_by_finished ON backtest_runs(finished_at DESC, id);
CREATE TABLE IF NOT EXISTS daily_equity (
  result_id TEXT NOT NULL REFERENCES backtest_runs(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  date TEXT NOT NULL,
  is_initial INTEGER NOT NULL CHECK(is_initial IN (0,1)),
  nav REAL NOT NULL CHECK(nav >= 0),
  benchmark_nav REAL,
  equity REAL,
  cash REAL,
  market_value REAL,
  drawdown REAL NOT NULL,
  PRIMARY KEY(result_id, sequence)
);
CREATE INDEX IF NOT EXISTS equity_by_date ON daily_equity(result_id, date);
CREATE TABLE IF NOT EXISTS period_metrics (
  result_id TEXT NOT NULL REFERENCES backtest_runs(id) ON DELETE CASCADE,
  grain TEXT NOT NULL CHECK(grain IN ('full','year','month','decade')),
  period TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  base_date TEXT NOT NULL,
  observations INTEGER NOT NULL,
  partial INTEGER NOT NULL CHECK(partial IN (0,1)),
  metrics_json TEXT NOT NULL,
  availability_json TEXT NOT NULL,
  PRIMARY KEY(result_id, grain, period)
);
CREATE INDEX IF NOT EXISTS periods_by_grain ON period_metrics(grain, period, result_id);
`;
