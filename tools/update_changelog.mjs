// Refresh the offline snapshot after fetching main in GitHub Desktop.
import { readFileSync, writeFileSync } from 'node:fs';
import { readMainChangelog } from '../platform/quant-factor-platform/changelog-history.mjs';

const file = new URL('../platform/quant-factor-platform/assets/changelog-versions.json', import.meta.url);
const original = readFileSync(file, 'utf8');
const versions = await readMainChangelog(JSON.parse(original));
const output = JSON.stringify(versions, null, 2) + '\n';
if (process.argv.includes('--check')) {
  if (original !== output) throw new Error('更新日志与本机 origin/main 的提交记录不一致。');
} else {
  writeFileSync(file, output);
}
const count = versions.reduce((sum, entry) => sum + entry.commits.length, 0);
console.log('更新日志共 ' + versions.length + ' 个平台版本、' + count + ' 次提交，最新版本为 ' + versions[0].version + '。');
