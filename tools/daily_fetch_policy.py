"""Bounded daily concurrency; request pacing remains owned by the shared HTTP gate."""
class DailyFetchPolicy:
    def __init__(self, config):
        self.requested = min(3, max(1, int(config.get('max_workers', 2))))
        self.interval = max(.6, float(config.get('source_interval_seconds', .6)))
        settings = config.get('adaptive_workers', {})
        self.enabled = settings.get('enabled') is True and self.requested > 2
        self.baseline = min(2, self.requested)
        self.workers = self.baseline
        self.canary_stocks = min(100, max(10, int(settings.get('canary_stocks', 20))))
        self.checked = 0
        self.source_errors = 0
        self.fallback = False
        self.reason = ''

    def observe(self, result, metrics):
        self.source_errors = metrics.get('source_errors', 0)
        if self.source_errors:
            self.fallback = True
            self.reason = '本轮来源请求出现错误，回退保守并发；不在同轮重新升档'
            self.workers = self.baseline
        if result.get('state') == 'fresh' and not result.get('reused') and not result.get('provider_errors'):
            self.checked += 1
        if (self.enabled and not self.fallback and self.checked >= self.canary_stocks
                and metrics.get('requests', 0) >= self.canary_stocks):
            self.workers = self.requested
        return self.workers

    def snapshot(self):
        return {'requested_workers': self.requested, 'effective_workers': self.workers,
                'canary_required': self.canary_stocks, 'canary_verified': self.checked,
                'state': 'fallback' if self.fallback else 'expanded' if self.workers > self.baseline
                         else 'canary' if self.enabled else 'conservative',
                'source_errors': self.source_errors, 'reason': self.reason,
                'applied': True, 'global_interval_seconds': self.interval}
