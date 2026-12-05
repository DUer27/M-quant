import copy
import json
import unittest

from complete_unified_history_fields import enrich, parse_tencent, verify_unchanged


class HistoryFieldTests(unittest.TestCase):
    def saved(self):
        row=lambda d,**extra:dict(d=d,o=10,h=11,l=9,c=10,volume_shares=10029,amount=None,turnoverRate=None,source='original',**extra)
        return dict(code='000001',target_start='2023-01-03',as_of='2024-01-03',rows=[row('2023-01-03'),row('2024-01-03')],stats={})

    def test_extended_response_accepts_more_than_640_bars_with_explicit_units(self):
        from datetime import date,timedelta
        dates=[(date(2021,1,1)+timedelta(days=i)).isoformat() for i in range(1000)]
        payload=dict(data={'sz000001':{'day':[[d,'10','10','11','9','100.29',{},'1.25','10.03'] for d in dates]}})
        records,bad=parse_tencent(json.dumps(payload).encode(),'000001','2024-01-03',set(dates))
        self.assertEqual(len(records),1000);self.assertEqual(records[dates[0]]['volume_shares'],10029)
        self.assertEqual(records[dates[0]]['amount'],100300);self.assertEqual(records[dates[0]]['turnoverRate'],1.25);self.assertEqual(bad,[])

    def test_same_date_price_and_volume_gate_preserves_all_known_fields(self):
        saved=self.saved();saved['rows'][0]['amount']=100290
        candidates={d:dict(d=d,o=10,h=11,l=9,c=10,volume_shares=10000,amount=100300,turnoverRate=1.2) for d in ['2023-01-03','2024-01-03']}
        new,counts,_=enrich(saved,candidates,[],{'2023-01-03','2024-01-03'})
        self.assertEqual(new['rows'][0]['amount'],100290);self.assertEqual(new['rows'][1]['amount'],100300)
        self.assertEqual(counts['amount_filled'],1);self.assertEqual(counts['turnoverRate_filled'],2)
        self.assertEqual(new['rows'][1]['volume_shares'],10029);verify_unchanged(saved['rows'],new['rows'])

    def test_conflicting_ordinary_volume_does_not_block_independently_verified_after_hours(self):
        saved=self.saved();candidates={'2023-01-03':dict(d='2023-01-03',o=10,h=11,l=9,c=10,volume_shares=999999,amount=9999990,turnoverRate=2)}
        sina=[dict(d='2023-01-03',c='10',v='10029',pv='29',pa='290'),dict(d='2024-01-03',c='10',v='10029',pv=None,pa=None)]
        new,counts,conflicts=enrich(saved,candidates,sina,{'2023-01-03','2024-01-03'})
        self.assertIsNone(new['rows'][0]['amount']);self.assertEqual(new['rows'][0]['after_hours_volume_shares'],29)
        self.assertNotIn('afterHoursAmount',new['rows'][1]);self.assertEqual(conflicts[0]['kind'],'daily_ohlcv_mismatch')

    def test_returns_allow_negative_changes_and_first_bar_uses_real_earlier_close(self):
        saved=self.saved();saved['rows'][0]['c']=9
        sina=[dict(d='2022-12-30',c='10',v='100',pv=None,pa=None),dict(d='2023-01-03',c='9',v='10029',pv=None,pa=None)]
        new,_,_=enrich(saved,{},sina,{'2022-12-30','2023-01-03','2024-01-03'})
        self.assertEqual(new['rows'][0]['previous_close'],10);self.assertEqual(new['rows'][0]['change_amount'],-1)
        self.assertAlmostEqual(new['rows'][0]['change_pct'],-10);self.assertAlmostEqual(new['rows'][0]['amplitude_pct'],20)
        self.assertEqual(new['rows'][1]['previous_close'],9)

    def test_wrong_code_and_adjusted_only_data_cannot_supply_fields(self):
        for block in [{'sh600519':{'day':[]}}, {'sz000001':{'qfqday':[]}}]:
            with self.assertRaisesRegex(ValueError,'unadjusted'):
                parse_tencent(json.dumps({'data':block}).encode(),'000001','2024-01-03',set())

    def test_verifier_rejects_known_field_or_bar_count_changes(self):
        old=self.saved()['rows'];new=copy.deepcopy(old);new[0]['volume_shares']=10000
        with self.assertRaisesRegex(ValueError,'Existing field'):
            verify_unchanged(old,new)
        with self.assertRaisesRegex(ValueError,'count'):
            verify_unchanged(old,new[:-1])


if __name__=='__main__':unittest.main()
