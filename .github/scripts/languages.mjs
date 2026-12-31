import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const readme = readFileSync('README.md', 'utf8');
const start = '<!-- languages:start -->';
const end = '<!-- languages:end -->';
const from = readme.indexOf(start) + start.length;
const to = readme.indexOf(end);
if (readme.split(start).length !== 2 || readme.split(end).length !== 2 || from > to) {
  throw new Error('Expected one ordered pair of language markers');
}

const query = `query($endCursor: String) {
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
}`;
const pages = JSON.parse(execFileSync('gh', [
  'api', 'graphql', '--paginate', '--slurp', '-f', `query=${query}`,
], { encoding: 'utf8' }));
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

const ranked = [...totals].sort(([a, x], [b, y]) => y - x || a.localeCompare(b, 'en'));
const total = ranked.reduce((sum, [, bytes]) => sum + bytes, 0);
if (!total) throw new Error('No language bytes found');
const top = ranked.slice(0, 5);
if (ranked.length > 5) top.push(['Other', ranked.slice(5).reduce((sum, [, n]) => sum + n, 0)]);

// Allocate leftover tenths by largest remainder so the percentages sum to 100.0%.
const rows = top.map(([name, bytes]) => ({
  name, bytes, tenths: Math.floor(bytes * 1000 / total), remainder: (bytes * 1000) % total,
}));
const left = 1000 - rows.reduce((sum, row) => sum + row.tenths, 0);
for (const row of [...rows].sort((a, b) => b.remainder - a.remainder).slice(0, left)) {
  row.tenths++;
}

const width = Math.max(...rows.map(row => row.name.length));
const lines = rows.map(({ name, bytes, tenths }) => {
  if (/[\r\n`]/.test(name)) throw new Error('Invalid language name');
  const units = Math.round(bytes / total * 24 * 8);
  const bar = '█'.repeat(Math.floor(units / 8)) + ' ▏▎▍▌▋▊▉'[units % 8].trim();
  return `${name.padEnd(width)}  ${bar.padEnd(24, '░')}  ${(tenths / 10).toFixed(1).padStart(5)}%`;
});
const block = ['', '', '```', ...lines, '```', '', ''].join('\n');
const updated = readme.slice(0, from) + block + readme.slice(to);
if (updated !== readme) writeFileSync('README.md', updated);
