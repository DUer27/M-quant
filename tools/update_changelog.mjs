// Refresh the offline changelog after fetching main in GitHub Desktop.
// The editorial title and notes belong to each day. Git owns the commit rows.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const file = new URL('platform/quant-factor-platform/assets/changelog.json', root);
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trimEnd();
if (git('rev-parse', '--is-shallow-repository') !== 'false') {
  throw new Error('需要完整的仓库历史才能更新日志。');
}

const original = readFileSync(file, 'utf8');
const notes = new Map(JSON.parse(original).map(day => [day.date, day]));
const clock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const log = git('log', '--format=%H%x00%ct%x00%P%x00%s', 'refs/remotes/origin/main', '--');
const groups = new Map();
for (const line of log.split('\n')) {
  const [id, seconds, parents, subject] = line.split('\0');
  const [date, time] = clock.format(Number(seconds) * 1000).split(' ');
  if (!groups.has(date)) groups.set(date, []);
  const commit = { id, time, subject };
  if (parents.includes(' ')) commit.merge = true;
  groups.get(date).push(commit);
}

const days = [...groups.keys()].sort().reverse().map(date => {
  const commits = groups.get(date).sort((a, b) => b.time.localeCompare(a.time));
  const previous = notes.get(date);
  const headline = commits.find(commit => !commit.merge) ?? commits[0];
  return { date, title: previous?.title || headline.subject, changes: previous?.changes ?? [], commits };
});
const output = JSON.stringify(days, null, 2) + '\n';
if (process.argv.includes('--check')) {
  if (original !== output) throw new Error('更新日志与本机 origin/main 的提交记录不一致。');
} else {
  writeFileSync(file, output);
}
console.log(`更新日志包含 ${days.length} 个日期、${log.split('\n').length} 次提交，最近更新于 ${days[0].date}。`);
