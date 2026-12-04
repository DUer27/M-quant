"""Deterministic synthetic fixtures; application never loads these as market data."""
import copy
import importlib.util
import json
import subprocess
from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
try:
    import factor_activity_engine as engine
except ModuleNotFoundError:
    engine = None


class FactorActivityTests(unittest.TestCase):
    def setUp(self):
        self.assertIsNotNone(engine, 'factor activity numeric engine is not implemented')
        self.calendar = pd.bdate_range('2024-01-02', periods=180)

    def fixture(self, dates=None, assets=8, constant=False):
        dates = self.calendar if dates is None else dates
        rows = []
        for i, d in enumerate(dates):
            for j in range(assets):
                close = 20.0 if constant else 10 + j + i * (.01 + j * .003) + .2 * np.sin(i / 3 + j)
                rows.append(dict(date=d, code=f'{j:06d}', open=close * (1 + .001 * np.cos(i+j)), close=close,
                                 high=close*1.01, low=close*.99, volume=1000. if constant else 1000 + i + j*70,
                                 amount=10000. if constant else close*(1000+i+j*70)))
        return pd.DataFrame(rows)

    def config(self):
        return engine.validated_config(dict(windows=[20,40], minPeriods=20, minCrossSection=5,
                                            trainPeriods=60, holdoutPeriods=20))

    def project(self, frame, calendar=None):
        root = Path(tempfile.mkdtemp(prefix='factor-activity-fixture-'))
        runtime = root/'outputs/live-market-data'
        runtime.mkdir(parents=True)
        snapshot=runtime/'snapshot.csv'
        frame.to_csv(snapshot, index=False)
        dates=self.calendar if calendar is None else calendar
        (runtime/'calendar.json').write_text(json.dumps({'dates':[str(x.date()) for x in dates]}))
        (runtime/'status.json').write_text(json.dumps({'last_success': {'snapshot':str(snapshot),'adjust':'qfq'}}))
        return root

    def test_labels_use_market_calendar_and_require_complete_future_path(self):
        frame=self.fixture()
        frame=frame[~((frame.code=='000000') & (frame.date==self.calendar[7]))]
        fields=engine._aligned_fields(frame,self.calendar)
        labels=engine._forward_labels(fields,10)
        self.assertTrue(np.isnan(labels.iloc[0,0]))
        expected=fields['close'].iloc[10,1]/fields['open'].iloc[1,1]-1
        self.assertAlmostEqual(labels.iloc[0,1],expected)
        self.assertTrue(labels.iloc[-10:].isna().all().all())
        self.assertTrue(np.isnan(fields['close'].iloc[7,0]))

    def test_strategy_evidence_is_attached_to_each_independent_portfolio(self):
        config = self.config()
        config['simulation']['initialCapital'] = 100000
        report = engine.analyze(self.project(self.fixture()), config)
        self.assertEqual(len(report['simulation']['groups']), 4)
        for group in report['simulation']['groups']:
            evidence = group.get('strategyEvidence')
            self.assertIsInstance(evidence, dict)
            self.assertEqual(evidence['schemaVersion'], 'strategy-evidence.v1')
            self.assertIsNone(evidence['futureSuccessProbability'])
            self.assertEqual(evidence['observations'], len(group['curve']))

    def test_constant_factor_and_constant_label_are_missing_evidence(self):
        fields=engine._aligned_fields(self.fixture(constant=True), self.calendar)
        exposures=engine._factor_exposures(fields,self.config())
        self.assertTrue(exposures['momentum'].isna().all().all())
        ic=engine._rank_ic(exposures['momentum'],engine._forward_labels(fields,10),5)
        self.assertTrue(ic.isna().all())
        summary=engine._hac_summary(ic,20,10)
        self.assertEqual(summary['count'],0)
        self.assertIsNone(summary['mean'])

    def test_direction_is_applied_once_without_adaptive_flip(self):
        fields=engine._aligned_fields(self.fixture(),self.calendar)
        config=self.config()
        positive=engine._factor_exposures(fields,config)['reversal']
        changed=copy.deepcopy(config)
        next(x for x in changed['factors'] if x['id']=='reversal')['direction']=1
        negative=engine._factor_exposures(fields,changed)['reversal']
        np.testing.assert_allclose(positive.to_numpy(),-negative.to_numpy(),equal_nan=True)

    def test_hac_uses_calendar_lags_without_compressing_missing_observations(self):
        values=pd.Series([1.,np.nan,np.nan,-1.,np.nan,np.nan,1.,np.nan,np.nan,-1.],index=self.calendar[:10])
        summary=engine._hac_summary(values,10,2)
        self.assertEqual(summary['count'],4)
        self.assertAlmostEqual(summary['standardError'],.5)
        self.assertNotAlmostEqual(summary['standardError'],engine._hac_summary(values.dropna(),10,2)['standardError'])

    def test_asof_applies_before_rolling_training_or_selection(self):
        frame=self.fixture()
        root=self.project(frame)
        config=self.config(); config['asOf']=str(self.calendar[139].date())
        first=engine.analyze(root,config)
        future=frame.date>self.calendar[139]
        frame.loc[future,['open','close','high','low','volume','amount']]*=10000
        frame.to_csv(root/'outputs/live-market-data/snapshot.csv',index=False)
        second=engine.analyze(root,config)
        self.assertEqual(first,second)
        self.assertLessEqual(first['factors'][0]['lastMaturedDate'],str(self.calendar[129].date()))
        self.assertLess(first['training']['labelEnd'],first['training']['holdoutStart'])
        self.assertEqual(first['simulation']['status'],'needs_capital')
        json.dumps(first,allow_nan=False)

    def test_training_selection_is_unchanged_by_holdout_and_later_rows(self):
        root=self.project(self.fixture())
        first=engine.analyze(root,self.config())
        frame=self.fixture()
        later=frame.date>=pd.Timestamp(first['training']['holdoutStart'])
        frame.loc[later,'close']*=1+frame.loc[later,'date'].map({d:i*.1 for i,d in enumerate(self.calendar)})
        frame.to_csv(root/'outputs/live-market-data/snapshot.csv',index=False)
        second=engine.analyze(root,self.config())
        self.assertEqual(first['training'],second['training'])
        self.assertEqual([f['baseWeight'] for f in first['factors']],[f['baseWeight'] for f in second['factors']])

    def test_weekly_changes_are_bounded_confirmed_and_do_not_use_unmatured_values(self):
        dates=self.calendar[:100]
        ic=pd.Series(-.5,index=dates)
        config=self.config()
        base={'momentum':1.}
        decisions, weights, states=engine._weekly_replay({'momentum':ic},base,config,dates,str(dates[30].date()))
        changes=[x for x in decisions if x['beforeMultiplier']!=x['afterMultiplier']]
        self.assertTrue(changes)
        for change in changes:
            self.assertLessEqual(change['beforeMultiplier']-change['afterMultiplier'],.2+1e-12)
            self.assertLessEqual(change['afterMultiplier']-change['beforeMultiplier'],.1+1e-12)
            self.assertGreaterEqual(change['afterMultiplier'],0)
            self.assertLessEqual(change['afterMultiplier'],1)
            self.assertLessEqual(pd.Timestamp(change['labelEndDate']),pd.Timestamp(change['date']))
        self.assertEqual(decisions[0]['beforeMultiplier'],decisions[0]['afterMultiplier'])
        missing=pd.Series(np.nan,index=dates)
        d,w,s=engine._weekly_replay({'momentum':missing},base,config,dates,str(dates[30].date()))
        self.assertTrue(all(x['state']=='insufficient' for x in d))
        self.assertTrue(all(x['afterMultiplier']==1 for x in d))

    def test_unadmitted_and_disabled_factors_are_not_mislabeled_recently_insufficient(self):
        report=engine.analyze(self.project(self.fixture()),self.config())
        factors={f['id']:f for f in report['factors']}
        self.assertEqual(factors['momentum']['eligibility']['status'],'rejected')
        self.assertEqual(factors['momentum']['state'],'not_admitted')
        self.assertEqual(factors['liquidity']['state'],'disabled')
        self.assertEqual(factors['momentum']['effectiveWeight'],0.)
        self.assertIsNotNone(factors['momentum']['windows'][0]['mean'])
        self.assertNotEqual(factors['reversal']['state'],'not_admitted')

    def test_friday_holdout_start_does_not_create_an_extra_weekly_confirmation(self):
        dates=pd.bdate_range('2025-01-02','2025-04-07')
        friday=pd.Timestamp('2025-03-21')
        config=self.config()
        config['policy']['weakConfirmations']=2
        ic=pd.Series(-.5,index=dates)
        decisions,weights,_=engine._weekly_replay({'momentum':ic},{'momentum':1.},config,dates,str(friday.date()))
        self.assertNotIn(str(friday.date()),[d['date'] for d in decisions])
        self.assertNotIn(str(friday.date()),weights)
        self.assertEqual(decisions[0]['date'],'2025-03-24')
        self.assertEqual(decisions[0]['beforeMultiplier'],1.)
        self.assertEqual(decisions[0]['afterMultiplier'],1.)
        self.assertEqual(decisions[1]['date'],'2025-03-31')
        self.assertAlmostEqual(decisions[1]['afterMultiplier'],.8)

    def test_stopped_matured_ic_cannot_repeat_recovery_confirmations(self):
        dates=self.calendar
        config=self.config()
        config['windows']=[60]
        ic=pd.Series(np.r_[np.full(60,-.5),np.full(len(dates)-60,.5)],index=dates)
        base={'momentum':1.}
        continuous,_,_=engine._weekly_replay({'momentum':ic},base,config,dates,str(dates[30].date()))
        first_recovery=next(d for d in continuous if d['afterMultiplier']>d['beforeMultiplier'])
        self.assertLess(first_recovery['afterMultiplier'],1.)
        self.assertTrue(any(d['afterMultiplier']<d['beforeMultiplier'] for d in continuous
                            if d['date']<first_recovery['date']))
        last_good_signal=pd.Timestamp(first_recovery['lastMaturedSignalDate'])
        ic.loc[ic.index>last_good_signal]=np.nan
        decisions,_,_=engine._weekly_replay({'momentum':ic},base,config,dates,str(dates[30].date()))
        stale=[d for d in decisions if d['date']>first_recovery['date']]
        self.assertGreaterEqual(len(stale),3)
        for decision in stale:
            self.assertEqual(decision['afterMultiplier'],first_recovery['afterMultiplier'])
            self.assertEqual(decision['beforeMultiplier'],decision['afterMultiplier'])
            self.assertEqual(decision['state'],'insufficient')
            expected=dates[dates.get_loc(pd.Timestamp(decision['date']))-engine.HORIZON]
            self.assertEqual(decision['expectedMaturedSignalDate'],str(expected.date()))
            self.assertEqual(decision['actualMaturedSignalDate'],str(last_good_signal.date()))
            self.assertIn('断供',decision['reason'])

    def test_recent_positive_evidence_does_not_relabel_unadmitted_factor_as_insufficient(self):
        frame=self.fixture()
        positions={day:i for i,day in enumerate(self.calendar)}
        for index,row in frame.iterrows():
            position=positions[row['date']]
            phase=(np.sin(position*2*np.pi/30) if position<=100
                   else np.sin(100*2*np.pi/30)+(position-100)*.05)
            close=100*np.exp((int(row['code'])+1)*.02*phase)
            frame.loc[index,['open','close','high','low']]=[close,close,close*1.01,close*.99]
        config=self.config()
        config['factors']=[{'id':'momentum','lookback':20,'direction':1,'enabled':True},
                           {'id':'liquidity','lookback':20,'direction':1,'enabled':False}]
        report=engine.analyze(self.project(frame),config)
        momentum=next(f for f in report['factors'] if f['id']=='momentum')
        self.assertEqual(momentum['eligibility']['status'],'rejected')
        self.assertGreater(momentum['windows'][0]['ciLow'],0)
        self.assertEqual(momentum['baseWeight'],0)
        self.assertEqual(momentum['effectiveWeight'],0)
        self.assertEqual(momentum['state'],'not_admitted')
        self.assertEqual(momentum['stateLabel'],'未入池（训练未通过）')
        self.assertIn('不代表近期无预测力',' '.join(momentum['evidence']))
        self.assertIn('独立研究',' '.join(momentum['evidence']))
        disabled=next(f for f in report['factors'] if f['id']=='liquidity')
        self.assertEqual(disabled['state'],'disabled')
        self.assertEqual(disabled['stateLabel'],'未启用')
        self.assertEqual(report['training']['eligibleFactors'],[])

    def test_invalid_config_rejects_bool_nan_unknown_and_unbounded(self):
        for config in ({'minCrossSection':True},{'maxCorrelation':float('nan')},{'mystery':1},
                       {'policy':{'stepDown':1.1}},{'windows':[60,20]},
                       {'simulation':{'riskBudget':.2}}, {'factors':[{'id':'legacy_alpha','lookback':5,'direction':1,'enabled':True}]}):
            with self.subTest(config=config),self.assertRaises(ValueError): engine.validated_config(config)

    def test_config_requires_an_enabled_factor_and_normalizes_empty_asof(self):
        config=self.config()
        for factor in config['factors']: factor['enabled']=False
        with self.assertRaises(ValueError): engine.validated_config(config)
        self.assertIsNone(engine.validated_config({'asOf':''})['asOf'])

    def test_initial_weights_are_frozen_before_first_holdout_open(self):
        report=engine.analyze(self.project(self.fixture()),self.config())
        first=min(report['weightsByDate'])
        self.assertEqual(first,report['training']['labelEnd'])
        self.assertLess(first,report['training']['holdoutStart'])
        self.assertEqual(report['weightsByDate'][first],{f['id']:f['baseWeight'] for f in report['factors']})

    def test_cli_rejects_explicit_empty_market_data_with_valid_legacy_input(self):
        root = self.project(self.fixture())
        for reference in (None, {}, {'snapshotId':'../../other', 'source':'sina'}):
            request = {'projectRoot':str(root), 'config':self.config(), 'marketData':reference}
            completed = subprocess.run([sys.executable, engine.__file__], input=json.dumps(request),
                                       capture_output=True, text=True, check=False)
            self.assertNotEqual(completed.returncode, 0)
            self.assertIn('快照', json.loads(completed.stdout)['error'])

    def test_snapshot_path_cannot_escape_project_outputs(self):
        root=self.project(self.fixture())
        path=root/'outside.csv'; self.fixture().to_csv(path,index=False)
        (root/'outputs/live-market-data/status.json').write_text(json.dumps({'last_success':{'snapshot':str(path)}}))
        with self.assertRaisesRegex(ValueError,'outputs'): engine.analyze(root,self.config())


if __name__=='__main__': unittest.main()
