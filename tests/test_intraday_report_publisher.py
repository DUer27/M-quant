"""Progress coalescing must retain immediate quotes and terminal failure states."""
import copy
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
from intraday_storage import ReportPublisher


class ReportPublisherTests(unittest.TestCase):
    def test_progress_coalesces_but_quotes_and_failures_flush_immediately(self):
        clock = [0.0]
        writes = []
        publisher = ReportPublisher('unused', lambda path, value: writes.append((path.name, copy.deepcopy(value))), clock=lambda: clock[0])
        report = {'state': 'running', 'rounds': []}
        self.assertTrue(publisher.publish(report))
        for value in [.1, .8]:
            clock[0] = value
            self.assertFalse(publisher.publish(report))
        clock[0] = 1.0
        report['progress'] = 20
        self.assertTrue(publisher.publish(report))
        self.assertEqual(writes[-1][1]['progress'], 20)
        clock[0] = 1.01
        report['quotes'] = ['immediate']
        self.assertTrue(publisher.publish(report, force=True))
        report['state'] = 'failed'
        report['error'] = 'source unavailable'
        self.assertTrue(publisher.publish(report))
        self.assertEqual(writes[-1][1]['state'], 'failed')
        self.assertEqual(writes[-1][1]['metrics']['status_writes'], 4)
        self.assertEqual(writes[-1][1]['metrics']['status_coalesced'], 2)
        self.assertEqual([name for name, _ in writes], ['status.json', 'status-light.json'] * 4)


if __name__ == '__main__':
    unittest.main()
