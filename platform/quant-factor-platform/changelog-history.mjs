import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const repository = new URL('../../', import.meta.url);
const snapshot = new URL('./assets/changelog.json', import.meta.url);
const clock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

// One calendar version per Beijing commit date. Later merges never renumber older days.
export function groupChangelog(log, previous) {
  const notes = new Map(previous.map(day => [day.date, day]));
  const groups = new Map();
  for (const line of log.trimEnd().split('\n')) {
    const [id, seconds, parents, subject] = line.split('\0');
    const [date, time] = clock.format(Number(seconds) * 1000).split(' ');
    const commit = { id, time, subject };
    if (parents.includes(' ')) commit.merge = true;
    if (!groups.has(date)) groups.set(date, []);
    groups.get(date).push(commit);
  }

  return [...groups.keys()].sort().reverse().map(date => {
    const commits = groups.get(date).sort((a, b) => b.time.localeCompare(a.time));
    const old = notes.get(date);
    const known = new Set(old?.commits.map(commit => commit.id));
    const onlyMerges = commits.every(row => row.merge);
    const changes = new Set(old?.changes);
    // New work stays in the author's own words until its summary is reviewed.
    for (const { id, merge, subject } of commits) {
      if (!known.has(id) && (!merge || onlyMerges)) changes.add(subject);
    }
    const title = old?.title || (onlyMerges ? '分支合并' : '主分支更新');
    return { date, version: 'v' + date.replaceAll('-', '.'), title, changes: [...changes], commits };
  });
}

export async function readMainChangelog(previous, root = repository) {
  await access(new URL('.git', root));
  const git = async (...args) => (await run('git', args, {
    cwd: root, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  })).stdout;
  if ((await git('rev-parse', '--is-shallow-repository')).trim() !== 'false') {
    throw new Error('需要完整的仓库历史才能更新日志。');
  }
  const log = await git('log', '--no-show-signature', '--format=%H%x00%ct%x00%P%x00%s', 'refs/remotes/origin/main', '--');
  const days = groupChangelog(log, previous);
  const ids = new Set(days.flatMap(day => day.commits.map(commit => commit.id)));
  if (previous.some(day => day.commits.some(commit => !ids.has(commit.id)))) {
    throw new Error('本机 origin/main 不含完整的已归档提交，请先核对仓库和主分支。');
  }
  return days;
}

// A deployment without Git or a complete remote-tracking branch can use the bundled log.
export async function loadChangelog(root = repository) {
  const previous = JSON.parse(await readFile(snapshot, 'utf8'));
  try {
    return { days: await readMainChangelog(previous, root), source: 'origin/main' };
  } catch {
    return { days: previous, source: 'snapshot' };
  }
}
