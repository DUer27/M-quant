import unittest
from annual_security_identity import merge_identity
class SecurityIdentityTests(unittest.TestCase):
    def test_code_switch_is_one_security(self):
        source={'records':[{'code':'300114','exchange':'sz','listed_date':'2010-08-27','delisted_date':'2025-02-17','evidence':[]},{'code':'302132','exchange':'sz','listed_date':'2010-08-27','delisted_date':None,'evidence':[]}],'targetCodes':['300114','302132'],'aliases':[]}
        out=merge_identity(source,'300114','302132','2025-02-17','issuer','中航电测','中航成飞')
        self.assertEqual(out['targetCodes'],['302132']);rows={r['code']:r for r in out['records']}
        self.assertIsNone(rows['300114']['delisted_date']);self.assertEqual(rows['300114']['sourceReportedOutDate'],'2025-02-17');self.assertEqual(rows['302132']['symbolHistory'][1]['validFrom'],'2025-02-17');self.assertEqual(source['targetCodes'],['300114','302132'])
        again=merge_identity(out,'300114','302132','2025-02-17','issuer','中航电测','中航成飞');self.assertEqual(len(again['aliases']),1);self.assertEqual(len(again['identityCorrections']),1)
if __name__=='__main__':unittest.main()