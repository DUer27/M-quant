"""Offline factor rebuild. All prices and the original formula are frozen inputs."""
import argparse
import hashlib
import json
from pathlib import Path
from core_backtest_factors import factor_schedule


def rebuild(input_file, script_file, output_file, evidence_dir):
    snapshot = json.loads(Path(input_file).read_text('utf-8'))
    script = Path(script_file).read_text('utf-8-sig')
    digest = hashlib.sha256(script.encode()).hexdigest()
    if digest != snapshot['paperInput']['factorRebuild']['scriptSha256']:
        raise ValueError('冻结原脚本SHA-256不符，不调用网络或其他公式替代')
    sessions = [day for day in snapshot['calendar'] if snapshot['period']['start'] <= day <= snapshot['period']['end']]
    factors, formula = factor_schedule(snapshot['stocks'], snapshot['memberships'], snapshot['calendar'], sessions,
                                       Path(evidence_dir), source_script=script)
    if formula['formulaSha256'] != snapshot['formula']['formulaSha256']:
        raise ValueError('原公式重算SHA-256与已审计版本不一致')
    Path(output_file).write_text(json.dumps({'factors': factors, 'formula': formula}, ensure_ascii=False, allow_nan=False,
                                          separators=(',', ':')), encoding='utf-8')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', required=True)
    parser.add_argument('--source-script', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--evidence-dir', required=True)
    args = parser.parse_args()
    rebuild(args.input, args.source_script, args.output, args.evidence_dir)
