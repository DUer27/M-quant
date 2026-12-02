import unittest
from copy import deepcopy
from annual_gap_policy import fill_numeric_gaps
class MeanGapTests(unittest.TestCase):
    def rows(self):
        return [{'date':d,'code':'600000','open':v,'high':v+1,'low':v-1,'close':v,'volume':v*100,'amount':v*1000,'tradestatus':'1','isST':'0'}
          for d,v in [('2023-01-03',10),('2023-01-06',16)]]
    def run_fill(self,rows=None,dates=None,**kwargs):
        return fill_numeric_gaps('600000',self.rows() if rows is None else rows,
          dates or ['2023-01-03','2023-01-04','2023-01-05','2023-01-06'],alternate_sources_exhausted=True,**kwargs)
    def test_mean_uses_original_anchors_without_recursive_fake_observations(self):
        result=self.run_fill()
        self.assertEqual([r['close'] for r in result['rows']],[10,13,13,16])
        self.assertTrue(all(r['leftDate']=='2023-01-03' and r['rightDate']=='2023-01-06' for r in result['audit']))
    def test_originals_are_preserved_and_every_value_is_audited(self):
        rows=self.rows();saved=deepcopy(rows);r=self.run_fill(rows)
        self.assertEqual(rows,saved);self.assertEqual(len(r['audit']),12)
        self.assertFalse(r['strictHistoricalPerformanceEligible'])
        self.assertEqual(r['rows'][1]['dataAvailableAt'],'2023-01-06T18:30:00+08:00')
    def test_categorical_states_are_not_generated(self):
        r=self.run_fill();self.assertIsNone(r['rows'][1]['tradestatus']);self.assertIsNone(r['rows'][1]['isST'])
        self.assertFalse(r['rows'][1]['allowTradingOnEstimate'])
        with self.assertRaises(ValueError):self.run_fill(fields=('isST',))
    def test_edges_without_two_observed_neighbors_remain_missing(self):
        r=self.run_fill(dates=['2023-01-02','2023-01-03','2023-01-06','2023-01-09'])
        self.assertIsNone(r['rows'][0].get('close'));self.assertIsNone(r['rows'][-1].get('close'))
        self.assertEqual(len(r['unresolved']),12)
    def test_company_action_boundary_is_not_averaged(self):
        r=self.run_fill(corporate_event_dates=['2023-01-05'])
        self.assertEqual(r['audit'],[]);self.assertEqual(len(r['unresolved']),12)
    def test_real_status_and_real_values_are_never_overwritten(self):
        rows=self.rows()+[{'date':'2023-01-04','code':'600000','close':12,'tradestatus':'0','isST':'1'}]
        r=self.run_fill(rows)
        self.assertEqual(r['rows'][1]['close'],12);self.assertEqual(r['rows'][1]['tradestatus'],'0');self.assertEqual(r['rows'][1]['isST'],'1')
    def test_requires_real_source_attempts_and_valid_unique_dates(self):
        with self.assertRaises(ValueError):fill_numeric_gaps('600000',self.rows(),['2023-01-04'])
        with self.assertRaises(ValueError):self.run_fill(dates=['2023-01-04','2023-01-03'])
if __name__=='__main__':unittest.main()
