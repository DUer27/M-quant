def clip01(value):
    return value.clip(lower=0, upper=1)

def bounded_peak_score(series, target, width):
    return clip01(1 - (series - target).abs() / width)

def safe_ratio(a, b):
    return a / b.replace(0, np.nan)

def rank_pct(series):
    return series.rank(pct=True)

def calculate_original_factors(price, universe_by_date):
    price = price.sort_values(['code', 'date']).copy()
    group = price.groupby('code', group_keys=False)
    price['prev_close'] = group['close'].shift(1)
    price['change_pct'] = (price['close'] / price['prev_close'] - 1) * 100
    price['amplitude'] = (price['high'] - price['low']) / price['prev_close'].replace(0, np.nan) * 100
    price['volume_ma20'] = group['volume'].rolling(20, min_periods=10).mean().reset_index(level=0, drop=True)
    price['volume_ratio'] = price['volume'] / price['volume_ma20'].replace(0, np.nan)
    for window in [5, 10, 13, 20, 30, 60, 120, 250]:
        price['ma%d' % window] = group['close'].rolling(window, min_periods=max(5, window // 2)).mean().reset_index(level=0, drop=True)
        price['ma%d_dir' % window] = price.groupby('code')['ma%d' % window].transform(lambda s: s.diff())
    for window in [5, 10]:
        price['mavol%d' % window] = group['volume'].rolling(window, min_periods=max(3, window // 2)).mean().reset_index(level=0, drop=True)
        price['mavol%d_dir' % window] = price.groupby('code')['mavol%d' % window].transform(lambda s: s.diff())
    rows = []
    _date_positions = price.groupby('date', sort=False).indices
    _raw_by_code = {_code: _group[['date', 'raw_close', 'raw_volume', 'adjustment_factor']].reset_index(drop=True) for _code, _group in price.groupby('code', sort=False)}
    for day, universe in universe_by_date.items():
        part = price.iloc[_date_positions[day]].loc[lambda frame: frame['code'].isin(universe)].copy()
        _anchor = part['adjustment_factor']
        for _field in ['open', 'high', 'low', 'close', 'volume']:
            part[_field] = part['raw_' + _field]
        part['prev_close'] = part['raw_previous_close'] * (part['previous_factor'] / _anchor)
        part['change_pct'] = (part['close'] / part['prev_close'] - 1) * 100
        part['amplitude'] = (part['high'] - part['low']) / part['prev_close'] * 100
        for _window in [5, 10, 13, 20, 30, 60, 120, 250]:
            part['ma%d' % _window] = part['ma%d' % _window] / _anchor
            part['ma%d_dir' % _window] = part['ma%d_dir' % _window] / _anchor
        part['volume_ma20'] = part['volume_ma20'] * _anchor
        part['volume_ratio'] = part['volume'] / part['volume_ma20'].replace(0, np.nan)
        for _window in [5, 10]:
            part['mavol%d' % _window] = part['mavol%d' % _window] * _anchor
            part['mavol%d_dir' % _window] = part['mavol%d_dir' % _window] * _anchor
        part = _restore_boundary_rows(part, _raw_by_code, day, _batch_stats)
        if len(part) < MIN_CROSS_SECTION:
            continue
        day_range = (part['high'] - part['low']).replace(0, np.nan)
        signed_body = (part['close'] - part['open']) / day_range
        body_ratio = ((part['close'] - part['open']).abs() / day_range).clip(0, 1).fillna(0)
        upper_ratio = ((part['high'] - np.maximum(part['open'], part['close'])) / day_range).clip(0, 1).fillna(0)
        lower_ratio = ((np.minimum(part['open'], part['close']) - part['low']) / day_range).clip(0, 1).fillna(0)
        close_position = ((part['close'] - part['low']) / day_range).clip(0, 1).fillna(0.5)
        change_rank = rank_pct(part['change_pct'])
        amplitude_rank = rank_pct(part['amplitude'])
        volume_ratio_rank = rank_pct(part['volume_ratio'])
        amount_rank = rank_pct(part['money'])
        bullish_body_score = clip01((signed_body + 1) / 2).fillna(0.5)
        candle_quality = clip01(0.45 * close_position + 0.25 * bullish_body_score + 0.2 * lower_ratio + 0.1 * (1 - upper_ratio))
        upper_shadow_pressure = clip01(0.65 * upper_ratio + 0.35 * ((upper_ratio > lower_ratio) & (close_position < 0.55)).astype(float))
        trend_dir_score = 0.22 * (part['ma5_dir'] > 0).astype(float) + 0.18 * (part['ma13_dir'] > 0).astype(float) + 0.16 * (part['ma20_dir'] > 0).astype(float) + 0.14 * (part['ma30_dir'] > 0).astype(float) + 0.12 * (part['ma60_dir'] > 0).astype(float) + 0.1 * (part['ma120_dir'] > 0).astype(float) + 0.08 * (part['ma250_dir'] > 0).astype(float)
        trend_position_score = 0.24 * (part['close'] > part['ma5']).astype(float) + 0.2 * (part['close'] > part['ma13']).astype(float) + 0.17 * (part['close'] > part['ma20']).astype(float) + 0.14 * (part['close'] > part['ma30']).astype(float) + 0.11 * (part['close'] > part['ma60']).astype(float) + 0.08 * (part['close'] > part['ma120']).astype(float) + 0.06 * (part['close'] > part['ma250']).astype(float)
        trend_stack_score = 0.35 * (part['ma5'] > part['ma20']).astype(float) + 0.3 * (part['ma20'] > part['ma60']).astype(float) + 0.2 * (part['ma60'] > part['ma120']).astype(float) + 0.15 * (part['ma120'] > part['ma250']).astype(float)
        short_medium_spread = safe_ratio(part['ma5'], part['ma20'])
        medium_long_spread = safe_ratio(part['ma20'], part['ma60'])
        trend_maturity = clip01(0.55 * bounded_peak_score(short_medium_spread, 1.035, 0.11) + 0.45 * bounded_peak_score(medium_long_spread, 1.045, 0.13))
        price_ma_distance = safe_ratio(part['close'], part['ma20']) - 1
        trend_extension_risk = clip01(((price_ma_distance.abs() - 0.035) / 0.14).fillna(0.5))
        trend_alignment = clip01(0.3 * trend_dir_score + 0.25 * trend_position_score + 0.2 * trend_stack_score + 0.15 * trend_maturity + 0.1 * (1 - trend_extension_risk))
        volume_quality = bounded_peak_score(part['volume_ratio'], 1.8, 2.2)
        volume_support = clip01(0.36 * (part['mavol5_dir'] > 0).astype(float) + 0.28 * (part['mavol10_dir'] > 0).astype(float) + 0.2 * volume_quality + 0.16 * amount_rank)
        price_action_quality = clip01(0.34 * change_rank + 0.3 * close_position + 0.22 * bullish_body_score + 0.14 * (1 - upper_shadow_pressure))
        volume_price_sync = clip01(0.35 * ((part['change_pct'] > 0) & (close_position >= 0.62)).astype(float) + 0.25 * ((part['volume_ratio'] >= 0.8) & (part['volume_ratio'] <= 3.2)).astype(float) + 0.2 * amount_rank + 0.2 * ((part['mavol5_dir'] > 0) | (part['mavol10_dir'] > 0)).astype(float))
        volume_price_divergence_risk = clip01(0.3 * ((part['change_pct'] <= 0) & (volume_ratio_rank >= 0.65)).astype(float) + 0.25 * ((close_position <= 0.42) & (volume_ratio_rank >= 0.65)).astype(float) + 0.22 * upper_shadow_pressure + 0.13 * ((part['volume_ratio'] > 3.5) & (part['change_pct'] < 2)).astype(float) + 0.1 * ((part['amplitude'] > 10) & (close_position < 0.55)).astype(float))
        blowoff_penalty = clip01(0.5 * (part['volume_ratio'] > 4).astype(float) + 0.25 * (upper_ratio > 0.45).astype(float) + 0.25 * (part['amplitude'] > 12).astype(float))
        volume_price_confirmation = clip01(0.24 * volume_support + 0.22 * price_action_quality + 0.2 * volume_price_sync + 0.18 * trend_alignment + 0.08 * amount_rank + 0.08 * candle_quality - 0.22 * volume_price_divergence_risk - 0.1 * blowoff_penalty)
        transaction_crowding_risk = clip01(0.46 * volume_ratio_rank + 0.42 * amount_rank + 0.12 * (part['volume_ratio'] >= 3).astype(float))
        price_heat_risk = clip01(0.34 * change_rank + 0.26 * amplitude_rank + 0.22 * trend_extension_risk + 0.18 * (close_position >= 0.9).astype(float))
        candle_distribution_risk = clip01(0.45 * upper_shadow_pressure + 0.22 * ((close_position < 0.45) & (volume_ratio_rank > 0.65)).astype(float) + 0.18 * ((body_ratio <= 0.18) & (amplitude_rank > 0.65)).astype(float) + 0.15 * ((lower_ratio < 0.12) & (close_position < 0.35)).astype(float))
        crowding_risk = clip01(0.34 * transaction_crowding_risk + 0.24 * price_heat_risk + 0.2 * candle_distribution_risk + 0.16 * volume_price_divergence_risk + 0.06 * (part['change_pct'] >= 9.5).astype(float))
        signed_return = (part['close'] - part['open']) / part['open'].replace(0, np.nan)
        up_context = (part['close'] > part['ma20']) & (part['ma20_dir'] > 0)
        spinning_top = (body_ratio > 0.08) & (body_ratio <= 0.35) & (upper_ratio >= 0.2) & (lower_ratio >= 0.2)
        high_volume = (part['volume_ratio'] >= 1.5) | (volume_ratio_rank >= 0.8)
        long_lower = (lower_ratio >= 0.55) & (upper_ratio <= 0.18) & (body_ratio <= 0.35)
        long_upper = (upper_ratio >= 0.55) & (lower_ratio <= 0.18) & (body_ratio <= 0.35)
        kline_event_score = pd.Series(0.0, index=part.index)
        kline_event_score += ((part['close'] > part['open']) & (upper_ratio <= 0.08) & (lower_ratio <= 0.08) & (body_ratio >= 0.82)).astype(float) * 2
        kline_event_score += ((part['close'] < part['open']) & (upper_ratio <= 0.08) & (lower_ratio <= 0.08) & (body_ratio >= 0.82)).astype(float) * -2
        kline_event_score += ((signed_return >= 0.05) & (body_ratio >= 0.65)).astype(float) * 2
        kline_event_score += ((signed_return <= -0.05) & (body_ratio >= 0.65)).astype(float) * 2
        kline_event_score += (long_lower & ~up_context).astype(float) * -3
        kline_event_score += (spinning_top & high_volume).astype(float) * -1
        kline_event_score += (long_lower & up_context).astype(float) * 2
        kline_event_score += (long_upper & up_context).astype(float) * 2
        doji = body_ratio <= 0.08
        kline_event_score += doji.astype(float) * 1
        kline_event_score += (doji & (lower_ratio >= 0.6) & (upper_ratio <= 0.12)).astype(float) * 2
        kline_event_score += (doji & (upper_ratio >= 0.6) & (lower_ratio <= 0.12)).astype(float) * -2
        intraday_strength = clip01(0.34 * change_rank + 0.26 * candle_quality + 0.16 * volume_quality + 0.14 * amount_rank + 0.1 * (1 - upper_ratio))
        technical_composite = clip01(0.3 * trend_alignment + 0.27 * volume_price_confirmation + 0.18 * intraday_strength + 0.1 * kline_event_score.rank(pct=True) - 0.15 * crowding_risk)
        out = part[['date', 'code', 'close']].copy()
        out['technical_composite'] = technical_composite
        out['trend_alignment'] = trend_alignment
        out['volume_price_confirmation'] = volume_price_confirmation
        out['crowding_risk'] = crowding_risk
        out['volume_price_divergence_risk'] = volume_price_divergence_risk
        out['trend_extension_risk'] = trend_extension_risk
        out['kline_event_score'] = kline_event_score
        rows.append(out)
    if not rows:
        raise ValueError('没有形成可用策略样本。')
    return pd.concat(rows, ignore_index=True)