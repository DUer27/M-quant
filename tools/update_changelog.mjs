// Refresh the offline snapshot after fetching main in GitHub Desktop.
import { readFileSync, writeFileSync } from 'node:fs';
import { readMainChangelog } from '../platform/quant-factor-platform/changelog-history.mjs';

const file = new URL('../platform/quant-factor-platform/assets/changelog.json', import.meta.url);
const original = readFileSync(file, 'utf8');
const days = await readMainChangelog(JSON.parse(original));
const output = JSON.stringify(days, null, 2) + '\n';
if (process.argv.includes('--check')) {
  if (original !== output) throw new Error('更新日志与本机 origin/main 的提交记录不一致。');
} else {
  writeFileSync(file, output);
}
const count = days.reduce((sum, day) => sum + day.commits.length, 0);
console.log('更新日志共 ' + days.length + ' 个日期版本、' + count + ' 次提交，最新版本为 ' + days[0].version + '。');
