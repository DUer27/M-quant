import unittest
from annual_status_events import name_intervals,state_at,st_flag
class HistoricalStatusTests(unittest.TestCase):
    def test_effective_day(self):
        rows,_=name_intervals([{'effectiveDate':'2022-05-06','before':'国华网安','after':'ST国华'},{'effectiveDate':'2023-06-28','before':'ST国华','after':'国华网安'}],'1991-01-14','2023-01-01','2025-12-31')
        self.assertEqual(state_at(rows,'2023-06-27')['isST'],'1');self.assertEqual(state_at(rows,'2023-06-28')['isST'],'0')
    def test_current_name_never_used(self):
        rows,_=name_intervals([{'effectiveDate':'2024-05-06','before':'正常股份','after':'*ST股份','currentName':'退市股份'}],'2000-01-01','2023-01-01','2025-12-31')
        self.assertIsNone(state_at(rows,'2023-01-03'));self.assertEqual(state_at(rows,'2024-05-06')['isST'],'1')
    def test_broken_chain_keeps_unknown(self):
        rows,bad=name_intervals([{'effectiveDate':'2022-01-01','before':'A','after':'B'},{'effectiveDate':'2024-01-01','before':'C','after':'STC'}],'2000-01-01','2023-01-01','2025-12-31')
        self.assertTrue(bad);self.assertIsNone(state_at(rows,'2023-01-03'))
    def test_same_day_conflict(self):
        rows,bad=name_intervals([{'effectiveDate':'2023-01-03','before':'A','after':'B'},{'effectiveDate':'2023-01-03','before':'A','after':'STB'}],'2000-01-01','2023-01-01','2025-12-31')
        self.assertFalse(rows);self.assertTrue(bad)
    def test_deduplicate(self):
        event={'effectiveDate':'2023-01-03','before':'A','after':'STB'}
        rows,bad=name_intervals([event,event],'2000-01-01','2023-01-01','2025-12-31');self.assertEqual(len(rows),1);self.assertFalse(bad)
    def test_flags(self):
        for name in ('ST 国华','*ST中安','S*ST测试','G*ST测试','∗ST博信','S∗ST佳通','⋆ST测试','XR∗ST榕','XDST测试','DR*ST测试'):self.assertEqual(st_flag(name),'1')
        self.assertEqual(st_flag('国华网安'),'0');self.assertIsNone(st_flag(''))
    def test_delisting_name_is_not_normal(self):
        self.assertIsNone(st_flag('退市泽达'));self.assertIsNone(st_flag('泽达退'))
    def test_no_future_event_backfill(self):
        rows,_=name_intervals([{'effectiveDate':'2026-01-01','before':'A','after':'STA'}],'2000-01-01','2023-01-01','2025-12-31');self.assertFalse(rows)
if __name__=='__main__':unittest.main()
