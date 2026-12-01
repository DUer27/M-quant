import json,unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from annual_status_assemble import combine,positive_bar,suspension_on
from annual_collect_sources import assert_source_enabled
class AlternativeSourceTests(unittest.TestCase):
    def test_missing_bar_does_not_imply_suspension(self):
        self.assertEqual(combine({},None,False,False)[:2],(None,None))
    def test_observed_volume_only_confirms_trading(self):
        self.assertEqual(combine({},None,True,False)[:2],(None,'1'))
    def test_event_only_confirms_suspension(self):
        self.assertEqual(combine({},None,False,True)[:2],(None,'0'))
    def test_official_interval_fills_st(self):
        value=combine({}, {'isST':'1','source':'szse'},True,False)
        self.assertEqual(value[:2],('1','1'));self.assertEqual(value[2],'szse')
    def test_st_conflict_not_silently_overwritten(self):
        value=combine({'isST':'0'},{'isST':'1','source':'szse'},True,False)
        self.assertIsNone(value[0]);self.assertIn('st_source_conflict',value[-1])
    def test_trade_conflict_not_silently_overwritten(self):
        value=combine({'tradestatus':'0'},None,True,False)
        self.assertIsNone(value[1]);self.assertIn('trade_source_conflict',value[-1])
    def test_intraday_halt_not_full_day_suspension(self):
        event={'startStopDate':'20230103','endStopDate':'20230103','controlType':'TR','type':'LSTP','stopTime':'PM'}
        self.assertFalse(suspension_on(event,'2023-01-03'))
        event['stopTime']='WH';self.assertTrue(suspension_on(event,'2023-01-03'))
    def test_bonds_excluded(self):
        event={'startStopDate':'20230103','endStopDate':'20230110','controlType':'GB','type':'LXTP'}
        self.assertFalse(suspension_on(event,'2023-01-04'))
    def test_unverified_end_boundary_left_unresolved(self):
        event={'startStopDate':'20230103','endStopDate':'20230110','controlType':'TR','type':'LXTP'}
        self.assertTrue(suspension_on(event,'2023-01-03'));self.assertFalse(suspension_on(event,'2023-01-10'))
    def test_imputed_bar_cannot_confirm_trading(self):
        row={'open':10,'high':11,'low':9,'close':10,'volume':100,'amount':1000,'imputed':True}
        self.assertFalse(positive_bar(row))
    def test_disabled_source_cannot_retry(self):
        with TemporaryDirectory() as folder:
            base=Path(folder);(base/'source-access-policy.json').write_text(json.dumps({'disabled':{'baostock':{'retryAllowed':False}}}),encoding='utf-8')
            with patch('annual_collect_sources.BASE',base):
                with self.assertRaises(RuntimeError):assert_source_enabled()
if __name__=='__main__':unittest.main()