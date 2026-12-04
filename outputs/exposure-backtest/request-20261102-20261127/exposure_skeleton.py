import calendar
from datetime import datetime
import numpy as np
from scipy.optimize import linprog


def solve_exposure_skeleton(rows, factor_ids, decision_time, active_lower, active_upper, specification_confirmed=False):
    if not specification_confirmed:
        raise ValueError('Exposure convention and optimization specification must be confirmed')
    if not rows or not factor_ids or len(set(factor_ids)) != len(factor_ids):
        raise ValueError('Rows and unique factor identifiers are required')
    cutoff = datetime.fromisoformat(decision_time)
    symbols = [row['symbol'] for row in rows]
    if len(set(symbols)) != len(symbols):
        raise ValueError('Duplicate symbols')
    bounds = []
    for row in rows:
        if row['asset_type'] != 'A_SHARE' or row['exchange'] not in ('SSE', 'SZSE', 'BSE'):
            raise ValueError('Only mainland China A shares are supported')
        if datetime.fromisoformat(row['available_at']) > cutoff:
            raise ValueError('Future input detected')
        listed = datetime.fromisoformat(row['listing_date']).date()
        anniversary_day = min(listed.day, calendar.monthrange(listed.year + 1, listed.month)[1])
        anniversary = listed.replace(year=listed.year + 1, day=anniversary_day)
        eligible = not row['is_st'] and not row['delisting_risk'] and anniversary <= cutoff.date()
        upper = float(row['weight_upper']) if eligible else 0.0
        if not np.isfinite(upper) or not 0 <= upper <= 1:
            raise ValueError('Invalid stock weight bound')
        bounds.append((0.0, upper))
    r = np.asarray([row['expected_return'] for row in rows], dtype=float)
    b = np.asarray([row['benchmark_weight'] for row in rows], dtype=float)
    x = np.asarray([[row['exposures'][factor_id] for factor_id in factor_ids] for row in rows], dtype=float)
    lower = np.asarray(active_lower, dtype=float)
    upper = np.asarray(active_upper, dtype=float)
    if lower.shape != (len(factor_ids),) or upper.shape != lower.shape:
        raise ValueError('Explicit factor bounds are required for every factor')
    if not all(np.isfinite(value).all() for value in (r, b, x, lower, upper)):
        raise ValueError('Non-finite input')
    if (b < 0).any() or abs(b.sum() - 1.0) > 1e-8 or (lower > upper).any():
        raise ValueError('Invalid benchmark or factor bounds')
    if any(not row['industry'] for row in rows):
        raise ValueError('Point-in-time industry is required')
    industries = sorted({row['industry'] for row in rows})
    equality = [np.ones(len(rows))]
    targets = [1.0]
    for industry in industries:
        indicator = np.asarray([float(row['industry'] == industry) for row in rows])
        equality.append(indicator)
        targets.append(float(indicator @ b))
    base = x.T @ b
    a_ub = np.vstack((x.T, -x.T))
    b_ub = np.concatenate((base + upper, -base - lower))
    a_eq = np.asarray(equality)
    b_eq = np.asarray(targets)
    result = linprog(-r, A_ub=a_ub, b_ub=b_ub, A_eq=a_eq, b_eq=b_eq, bounds=bounds, method='highs')
    if not result.success:
        raise RuntimeError('Optimization failed: ' + result.message)
    w = result.x
    if np.max(a_ub @ w - b_ub) > 1e-7 or np.max(np.abs(a_eq @ w - b_eq)) > 1e-7:
        raise RuntimeError('Post-solve constraint verification failed')
    active = x.T @ (w - b)
    return {'symbols': symbols, 'target_weights': w.tolist(), 'active_exposures': dict(zip(factor_ids, active.tolist())), 'expected_objective': float(r @ w), 'status': 'research_target_only', 'orders': []}
