"""合成代码用于边界测试，不是证券名单或回测收益样本。"""
from copy import deepcopy
from datetime import date,timedelta
import unittest
from annual_symbol_history import apply_verified_history,canonical_code,symbol_at,date_from_notice
from annual_symbol_audit import fingerprint

def fixture():
    full={str(830000+i):str(920000+i) for i in range(248)};pilot=dict(list(full.items())[:6])
    evidence={'fullMap':full,'pilotMap':pilot,'pilotDate':'2025-05-06','batchDate':'2025-10-09','pilotSource':'synthetic-pilot-notice','batchSource':'synthetic-batch-notice','pilotSha256':'a'*64,'batchSha256':'b'*64,'pilotListSource':'synthetic-attachment'}
    aliases=[{'oldCode':old,'newCode':new,'source':'synthetic-mapping'} for old,new in full.items()]+[{'oldCode':'300114','newCode':'302132','effectiveDate':'2025-02-17','source':'synthetic-issuer'}]
    records=[{'code':a['newCode'],'name':'合成代码测试','listed_date':'2010-08-27' if a['newCode']=='302132' else '2021-11-15','delisted_date':None} for a in aliases]
    return {'records':records,'aliases':aliases,'targetCodes':[s['code'] for s in records],'identityComplete':True,'unresolvedListingDates':[]},evidence

class SymbolHistoryTests(unittest.TestCase):
    def setUp(self):self.master,self.evidence=fixture()
    def build(self):return apply_verified_history(self.master,self.evidence)
    def test_two_batches_and_issuer_all_verified(self):
        master,audit=self.build();self.assertEqual(audit['pilotAliases'],6);self.assertEqual(audit['batchAliases'],242);self.assertEqual(audit['allAliases'],249);self.assertTrue(master['complete']);self.assertEqual(audit['missingEffectiveDates'],0)
    def test_each_switch_boundary_and_stable_identity(self):
        master,_=self.build()
        for alias in master['aliases']:
            old,new,day=alias['oldCode'],alias['newCode'],alias['effectiveDate'];before=(date.fromisoformat(day)-timedelta(days=1)).isoformat()
            self.assertEqual(symbol_at(master,new,before),old);self.assertEqual(symbol_at(master,old,day),new);self.assertEqual(canonical_code(master,old),canonical_code(master,new))
    def test_vendor_new_code_does_not_become_early_order_code(self):
        master,_=self.build();alias=master['aliases'][20];self.assertEqual(canonical_code(master,alias['newCode']),alias['newCode']);self.assertEqual(symbol_at(master,alias['newCode'],'2023-01-03'),alias['oldCode'])
    def test_reject_conflicting_existing_date(self):
        self.master['aliases'][0]['effectiveDate']='2025-05-05'
        with self.assertRaises(ValueError):self.build()
    def test_reject_wrong_official_pair(self):
        self.evidence['fullMap']['830000']='920777'
        with self.assertRaises(ValueError):self.build()
    def test_reject_duplicate_alias(self):
        self.master['aliases'].append(deepcopy(self.master['aliases'][0]))
        with self.assertRaises(ValueError):self.build()
    def test_reject_old_and_new_as_two_targets(self):
        self.master['targetCodes'].append(self.master['aliases'][0]['oldCode'])
        with self.assertRaises(ValueError):self.build()
    def test_reject_duplicate_target_ids(self):
        self.master['targetCodes'].append(self.master['targetCodes'][0])
        with self.assertRaises(ValueError):self.build()
    def test_outside_lifecycle_has_no_order_symbol(self):
        master,_=self.build()
        with self.assertRaises(ValueError):symbol_at(master,'920000','2021-11-14')
    def test_unknown_symbol_rejected(self):
        master,_=self.build()
        with self.assertRaises(ValueError):canonical_code(master,'999999')
    def test_switch_cannot_occur_after_security_exit(self):
        self.master['records'][0]['delisted_date']='2025-05-06'
        with self.assertRaises(ValueError):self.build()
    def test_notice_parser_uses_enable_clause_not_test_dates(self):
        text='2025年5月1日至2025年5月5日测试，自2025年5月6日起，本所为试点股票启用新证券代码。'
        self.assertEqual(date_from_notice({'status':200,'text':text},True),'2025-05-06')
        with self.assertRaises(ValueError):date_from_notice({'status':200,'text':'2025年5月3日开展通关测试'},True)
    def test_reapplication_is_stable_and_preserves_original(self):
        master,_=self.build();again,_=apply_verified_history(master,self.evidence);self.assertEqual(fingerprint(master),fingerprint(again));self.assertNotIn('effectiveDate',self.master['aliases'][0])
    def test_code_switch_keeps_one_position_identity(self):
        master,_=self.build();alias=master['aliases'][0];position={'shares':300,'cost':10000,'cash':12345};positions={canonical_code(master,alias['oldCode']):position};after=positions[canonical_code(master,alias['newCode'])];self.assertIs(after,position);self.assertEqual(after,{'shares':300,'cost':10000,'cash':12345})
if __name__=='__main__':unittest.main()