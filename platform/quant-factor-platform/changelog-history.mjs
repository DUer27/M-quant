import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const repository = new URL('../../', import.meta.url);
const snapshot = new URL('./assets/changelog-versions.json', import.meta.url);
const clock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

// This commit added the engineer workspace alongside backtesting and paper trading.
const engineerMilestone = '98bba4937abd7ab5d17603ed5aac7c8ac8ed2173';
const supportingChange = /^(?:docs?|test|merge)(?:\([^)]*\))?:\s/i;

export function groupChangelog(log, previous = []) {
  const pending = new Map();
  for (const line of log.trimEnd().split('\n')) {
    if (!line) continue;
    const [id, seconds, parents, subject] = line.split('\0');
    const [date, time] = clock.format(Number(seconds) * 1000).split(' ');
    const commit = { id, date, time, subject };
    if (parents.includes(' ')) commit.merge = true;
    pending.set(id, commit);
  }

  // Reviewed groups own their commit IDs, even for work spanning days or merged later.
  const groups = previous.slice().reverse().map(({ title, changes, commits }) => ({
    title, changes,
    commits: commits.map(({ id }) => {
      const commit = pending.get(id);
      if (!commit) throw new Error('已归档提交缺失或重复，请核对本机 origin/main 和离线快照。');
      pending.delete(id);
      return commit;
    }),
  }));

  // Git returns children before parents. Append new work without moving reviewed entries.
  for (const commit of [...pending.values()].reverse()) {
    const last = groups.at(-1);
    if (last && (commit.merge || supportingChange.test(commit.subject))) {
      last.commits.push(commit);
    } else {
      groups.push({ title: '主分支更新', changes: [commit.subject], commits: [commit] });
    }
  }

  let minor = 0;
  let patch = 0;
  return groups.map(({ title, changes, commits }) => {
    if (commits.some(commit => commit.id === engineerMilestone)) {
      minor = 1;
      patch = 0;
    } else {
      patch++;
    }
    commits.sort((a, b) => b.date.localeCompare(a.date) || b.time.localeCompare(a.time));
    return { version: `v0.${minor}.${patch}`, date: commits[0].date, title, changes, commits };
  }).reverse();
}

export async function readMainChangelog(previous, root = repository) {
  await access(new URL('.git', root));
  const git = async (...args) => (await run('git', args, {
    cwd: root, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  })).stdout;
  if ((await git('rev-parse', '--is-shallow-repository')).trim() !== 'false') {
    throw new Error('需要完整的仓库历史才能更新日志。');
  }
  const log = await git('log', '--topo-order', '--no-show-signature', '--format=%H%x00%ct%x00%P%x00%s', 'refs/remotes/origin/main', '--');
  return groupChangelog(log, previous);
}

// A deployment without Git or a complete remote-tracking branch can use the bundled log.
export async function loadChangelog(root = repository) {
  const previous = JSON.parse(await readFile(snapshot, 'utf8'));
  try {
    return { versions: await readMainChangelog(previous, root), source: 'origin/main' };
  } catch {
    return { versions: previous, source: 'snapshot' };
  }
}
