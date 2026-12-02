"""原公式重建的离线测试；变更副本仅用于测试，不发布为行情或收益。"""
import copy
import json
import tempfile
import unittest
from pathlib import Path
from core_backtest_factors import factor_schedule,original_formula

ROOT=Path(__file__).resolve().parents[1]
MANIFEST=json.loads((ROOT/'outputs/core-backtest/latest-snapshot.json').read_text(encoding='utf-8'))
DATA=json.loads((ROOT/'outputs/core-backtest/snapshots'/MANIFEST['snapshotId']/'data.json').read_text(encoding='utf-8'))
SOURCE=(ROOT/'outputs/core-backtest/preparation/formula/original-script.py').read_text(encoding='utf-8')

class CoreFactorTests(unittest.TestCase):
    def test_original_factor_expressions_are_retained_without_future_return_research(self):
        with tempfile.TemporaryDirectory() as temp:
            _,version=original_formula(Path(temp),SOURCE)
            text=(Path(temp)/'factor-formula.py').read_text(encoding='utf-8')
            self.assertNotIn('future_return',text)
            self.assertNotIn('shift(-',text)
            self.assertNotIn('get_price(',text)
            self.assertEqual(version['formulaSha256'],DATA['formula']['formulaSha256'])
            self.assertEqual(version['factorWeights']['crowding_risk'],-.2)

    def test_future_prices_and_future_adjustments_do_not_change_earlier_factors(self):
        changed=copy.deepcopy(DATA['stocks'])
        stock=changed['600000']
        for row in stock['bars']:
            if row['date']=='2026-11-27':
                for key in ['open','high','low','close']:
                    row[key]=str(float(row[key])*1.01)
        stock['adjustments'].append({'code':stock['security'],'dividOperateDate':'2026-11-20','backAdjustFactor':'20'})
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp)
            before,_=factor_schedule(DATA['stocks'],DATA['memberships'],DATA['calendar'],['2026-11-02','2026-11-27'],base/'a',source_script=SOURCE)
            after,_=factor_schedule(changed,DATA['memberships'],DATA['calendar'],['2026-11-02','2026-11-27'],base/'b',source_script=SOURCE)
            self.assertEqual(before['2026-11-02'],after['2026-11-02'])
            self.assertNotEqual(before['2026-11-27'],after['2026-11-27'])

    def test_missing_trading_day_volume_is_not_filled_with_zero(self):
        changed=copy.deepcopy(DATA['stocks'])
        row=next(r for r in changed['600000']['bars'] if r['date']=='2026-11-02')
        row['volume']=''
        self.assertEqual(row['tradestatus'],'1')
        with tempfile.TemporaryDirectory() as temp:
            with self.assertRaises(ValueError):
                factor_schedule(changed,DATA['memberships'],DATA['calendar'],['2026-11-02','2026-11-27'],Path(temp),source_script=SOURCE)

if __name__=='__main__':
    unittest.main()
