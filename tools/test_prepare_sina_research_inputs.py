"""仅使用合成样本核对新浪分档、缺口和停牌。"""
import unittest
from prepare_sina_research_inputs import affected, convert


class SinaResearch(unittest.TestCase):
    def test_bucket_and_units(self):
        # 总额10万元，超大净买1万元，大单净卖0.4万元，散单净卖0.2万元。
        self.assertEqual(convert([30000,20000,40000,10000,10000,-4000,2000,-2000,6000]),
                         (.6,6.,1.,10.,-.4,-4.,-.2,-2.))

    def test_invalid_raw(self):
        for values in ([0]*9,[1,1,1,1,2,0,0,0,2],[1,1,1,1,1,0,0,0,0],
                       [1,1,1,1,0,float('nan'),0,0,0]):
            with self.subTest(values=values), self.assertRaises(ValueError):
                convert(values)

    def test_no_carry_and_no_suspension_count(self):
        days=[f'2024-07-{x:02d}' for x in range(1,14)]
        code='600027'
        core={'calendar':days,'stocks':[code],'warmup':days[0],
              'bars':{(d,code):{'tradestatus':'0' if d in days[6:8] else '1'} for d in days}}
        active={d:{code} for d in days[4:]}
        keys={k for k,v in core['bars'].items() if v['tradestatus']=='1'}
        gap={(days[5],code)}
        self.assertEqual(affected(core,active,keys,gap),{d:[code] for d in days[5:12]})
        self.assertEqual(affected(core,active,keys,set()),{})
        with self.assertRaises(ValueError):
            affected(core,active,keys-gap,gap)


if __name__ == '__main__':
    unittest.main()
