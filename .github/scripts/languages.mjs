import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

function graphql(query, ...args) {
  try {
    return JSON.parse(execFileSync('gh', ['api', 'graphql', '-f', `query=${query}`, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }));
  } catch {
    throw new Error('GitHub GraphQL request failed');
  }
}

function languageTotals() {
  const pages = graphql(`query($endCursor: String) {
    user(login: "Himan-D") {
      repositories(first: 50, after: $endCursor, privacy: PUBLIC,
                   ownerAffiliations: [OWNER], isFork: false, isArchived: false) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {
          defaultBranchRef { target { ... on Commit { tree { oid } } } }
          languages(first: 100) { totalSize edges { size node { name } } }
        }
      }
    }
  }`, '--paginate', '--slurp');
  const repos = pages.flatMap(page => page.data.user.repositories.nodes);
  if (pages.some(page => page.errors?.length || page.data.user.repositories.totalCount !== repos.length)) {
    throw new Error('Incomplete repository data');
  }

  const seen = new Set();
  const totals = new Map();
  for (const { defaultBranchRef, languages: { totalSize, edges } } of repos) {
    if (edges.reduce((sum, edge) => sum + edge.size, 0) !== totalSize) {
      throw new Error('Incomplete language data');
    }
    if (totalSize === 0) continue;
    const tree = defaultBranchRef?.target.tree.oid;
    if (!tree) throw new Error('Missing default branch tree');
    if (seen.has(tree)) continue;
    seen.add(tree);
    for (const { node: { name }, size } of edges) {
      totals.set(name, (totals.get(name) ?? 0) + size);
    }
  }
  return totals;
}

const day = 86_400_000;
const commitQuery = `query($from: DateTime!, $to: DateTime!) {
  user(login: "Himan-D") {
    contributionsCollection(from: $from, to: $to) {
      totalRepositoriesWithContributedCommits
      commitContributionsByRepository(maxRepositories: 100) {
        repository { id nameWithOwner visibility }
        contributions(first: 100) { pageInfo { hasNextPage } nodes { commitCount } }
      }
    }
  }
}`;

function commitTotals() {
  const repos = new Map();
  // Keep half-open UTC windows internally. GitHub's "to" is inclusive.
  function collect(start, end) {
    const response = graphql(commitQuery,
      '-f', `from=${new Date(start).toISOString()}`, '-f', `to=${new Date(end - 1000).toISOString()}`);
    if (response.errors?.length) throw new Error('Incomplete commit query');
    const collection = response.data.user.contributionsCollection;
    const groups = collection.commitContributionsByRepository;
    if (groups.length !== collection.totalRepositoriesWithContributedCommits ||
        groups.some(group => group.contributions.pageInfo.hasNextPage)) {
      const middle = start + Math.floor((end - start) / (2 * day)) * day;
      if (middle === start) throw new Error('Incomplete daily commit data');
      collect(start, middle);
      collect(middle, end);
      return;
    }

    for (const { repository, contributions } of groups) {
      if (repository.visibility !== 'PUBLIC') continue;
      const { id, nameWithOwner: name } = repository;
      if (!id || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(name)) {
        throw new Error('Invalid public repository');
      }
      let count = repos.get(id)?.count ?? 0;
      // Each node represents a day, which can include multiple commits.
      for (const { commitCount } of contributions.nodes) {
        if (!Number.isSafeInteger(commitCount) || commitCount < 0) throw new Error('Invalid commit count');
        count += commitCount;
      }
      repos.set(id, { name, count });
    }
  }

  const tomorrow = new Date();
  tomorrow.setUTCHours(24, 0, 0, 0);
  const end = tomorrow.getTime();
  const start = tomorrow.setUTCFullYear(tomorrow.getUTCFullYear() - 1);
  for (let from = start; from < end; from += 90 * day) {
    collect(from, Math.min(from + 90 * day, end));
  }
  return [...repos.values()].map(({ name, count }) => [name, count]);
}

function rank(entries) {
  const ranked = [...entries].sort(([a, x], [b, y]) => y - x || a.localeCompare(b, 'en'));
  const total = ranked.reduce((sum, [, n]) => sum + n, 0);
  if (!Number.isSafeInteger(total) || total <= 0) throw new Error('Missing or invalid profile totals');
  const top = ranked.slice(0, 5);
  if (ranked.length > 5) top.push(['Other', ranked.slice(5).reduce((sum, [, n]) => sum + n, 0)]);

  // Allocate leftover tenths by largest remainder so the percentages sum to 100.0%.
  const rows = top.map(([name, value]) => ({
    name, value, tenths: Math.floor(value * 1000 / total), remainder: (value * 1000) % total,
  }));
  const left = 1000 - rows.reduce((sum, row) => sum + row.tenths, 0);
  for (const row of [...rows].sort((a, b) => b.remainder - a.remainder).slice(0, left)) {
    row.tenths++;
  }
  return { rows, total };
}

function languageChart() {
  const { rows, total } = rank(languageTotals());
  const width = Math.max(...rows.map(row => row.name.length));
  const lines = rows.map(({ name, value, tenths }) => {
    if (/[\r\n`]/.test(name)) throw new Error('Invalid language name');
    const units = Math.round(value / total * 24 * 8);
    const bar = '█'.repeat(Math.floor(units / 8)) + ' ▏▎▍▌▋▊▉'[units % 8].trim();
    return `${name.padEnd(width)}  ${bar.padEnd(24, '░')}  ${(tenths / 10).toFixed(1).padStart(5)}%`;
  });
  return ['```', ...lines, '```'].join('\n');
}

function commitTable() {
  const { rows, total } = rank(commitTotals());
  const lines = rows.map(({ name, value, tenths }) => {
    const label = name === 'Other' ? name : `[${name}](https://github.com/${name})`;
    return `| ${label} | ${value.toLocaleString('en-US')} | ${(tenths / 10).toFixed(1)}% |`;
  });
  return [
    '| Repository | Commits | Share |',
    '| --- | ---: | ---: |',
    ...lines,
    `| **Total** | **${total.toLocaleString('en-US')}** | **100%** |`,
  ].join('\n');
}

const readme = readFileSync('README.md', 'utf8');
function section(key, render) {
  const start = `<!-- ${key}:start -->`;
  const end = `<!-- ${key}:end -->`;
  const from = readme.indexOf(start) + start.length;
  const to = readme.indexOf(end);
  if (readme.split(start).length !== 2 || readme.split(end).length !== 2 || from > to) {
    throw new Error(`Expected one ordered pair of ${key} markers`);
  }
  return { from, to, render };
}

// Replace from right to left to preserve the original marker offsets.
const sections = [section('languages', languageChart), section('commits', commitTable)]
  .sort((a, b) => b.from - a.from);
if (sections[1].to >= sections[0].from) throw new Error('Overlapping profile sections');
let updated = readme;
for (const { from, to, render } of sections) {
  updated = updated.slice(0, from) + `\n\n${render()}\n\n` + updated.slice(to);
}
if (updated !== readme) writeFileSync('README.md', updated);
