import copy
import json
import unittest
from repair_after_hours_alias import verified_pairs, repair


class AliasRepairTests(unittest.TestCase):
    def source(self, **extra):
        row = dict(d='2023-09-14', o='10', h='11', l='9', c='10', v='28639', pv='100', pa='1000')
        row.update(extra)
        return ('var _sz3001142026_12_05=(' + json.dumps([row]) + ');').encode()

    def saved(self):
        return dict(code='302132', adjust='none', rows=[dict(d='2023-09-14', o=10, h=11, l=9, c=10, volume_shares=28639, amount=286390)])

    def test_identity_units_and_effective_date_are_required(self):
        self.assertRaises(ValueError, verified_pairs, self.source(), '300001')
        self.assertRaises(ValueError, verified_pairs, self.source().replace(b'sz300114', b'sz300001'))
        self.assertRaises(ValueError, verified_pairs, self.source(pv='.5', pa='5'))
        self.assertEqual(verified_pairs(self.source(d='2025-02-17')), {})

    def test_fills_only_missing_pair_and_preserves_ohlcv_and_known_fields(self):
        saved = self.saved(); original = copy.deepcopy(saved)
        result, counts = repair(saved, verified_pairs(self.source()))
        self.assertEqual(saved, original)
        self.assertEqual(counts, {'2023': 1})
        for key, value in saved['rows'][0].items():
            self.assertEqual(result['rows'][0][key], value)
        self.assertEqual(result['rows'][0]['after_hours_volume_shares'], 100)
        self.assertEqual(repair(result, verified_pairs(self.source()))[1], {})
        saved['rows'][0]['afterHoursAmount'] = 2
        self.assertRaises(ValueError, repair, saved, verified_pairs(self.source()))

    def test_price_or_daily_volume_mismatch_is_rejected(self):
        saved = self.saved(); saved['rows'][0]['c'] = 9.9
        self.assertRaises(ValueError, repair, saved, verified_pairs(self.source()))
        saved = self.saved(); saved['rows'][0]['volume_shares'] += 200
        self.assertRaises(ValueError, repair, saved, verified_pairs(self.source()))


if __name__ == '__main__':
    unittest.main()
