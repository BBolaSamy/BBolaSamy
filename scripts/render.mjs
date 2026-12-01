#!/usr/bin/env node
// Renders the profile cards (activity + languages) as SVG into dist/.
//
//   node scripts/render.mjs                      render both cards
//   node scripts/render.mjs --refresh-languages  also rebuild data/languages.json
//
// Needs GITHUB_TOKEN (or GH_TOKEN). The activity card is built from the public
// contribution calendar, so the workflow's default token is enough. Language
// volume covers private repositories too, which only a personal token can see,
// so that snapshot is refreshed locally and committed:
//
//   GITHUB_TOKEN=$(gh auth token) node scripts/render.mjs --refresh-languages

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, process.env.OUT_DIR ?? 'dist');
const LANGUAGES_FILE = join(ROOT, 'data', 'languages.json');
const LOGIN = process.env.LOGIN ?? 'BBolaSamy';
const TOKEN = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;

// Scaffolding and vendored output (Flutter desktop runners, Unity exports,
// CocoaPods), not code written by hand.
const GENERATED_LANGUAGES = new Set([
  'CMake', 'C++', 'C', 'Makefile', 'ASP.NET', 'HTML', 'Objective-C', 'Ruby',
]);
const LANGUAGES_SHOWN = 6;

const COLOR = {
  panel: '#0d1117',
  raised: '#161b22',
  border: '#30363d',
  text: '#f0f6fc',
  body: '#c9d1d9',
  muted: '#8b949e',
  faint: '#6e7681',
  cyan: '#54c5f8',
  amber: '#f5a524',
};
const SANS = `-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif`;
const MONO = `ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const WIDTH = 1200;
const PAD = 48;

async function graphql(query, variables = {}) {
  const response = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      authorization: `bearer ${TOKEN}`,
      'content-type': 'application/json',
      'user-agent': 'profile-readme-render',
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) {
    throw new Error(`GitHub GraphQL responded ${response.status}: ${await response.text()}`);
  }
  const payload = await response.json();
  if (payload.errors?.length) {
    throw new Error(`GitHub GraphQL errors: ${JSON.stringify(payload.errors)}`);
  }
  return payload.data;
}

async function fetchCalendar() {
  const data = await graphql(
    `query ($login: String!) {
      user(login: $login) {
        contributionsCollection {
          contributionCalendar {
            totalContributions
            weeks { contributionDays { date contributionCount } }
          }
        }
      }
    }`,
    { login: LOGIN },
  );
  if (!data.user) throw new Error(`No GitHub user named ${LOGIN}`);
  return data.user.contributionsCollection.contributionCalendar;
}

async function fetchLanguageVolume() {
  const bytesByLanguage = new Map();
  let cursor = null;
  do {
    const data = await graphql(
      `query ($cursor: String) {
        viewer {
          repositories(first: 100, after: $cursor, ownerAffiliations: OWNER, isFork: false) {
            pageInfo { hasNextPage endCursor }
            nodes {
              languages(first: 20, orderBy: { field: SIZE, direction: DESC }) {
                edges { size node { name color } }
              }
            }
          }
        }
      }`,
      { cursor },
    );
    const page = data.viewer.repositories;
    for (const repository of page.nodes) {
      for (const { size, node } of repository.languages.edges) {
        const entry = bytesByLanguage.get(node.name) ?? { name: node.name, bytes: 0, color: node.color };
        entry.bytes += size;
        bytesByLanguage.set(node.name, entry);
      }
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);

  return {
    updated: new Date().toISOString().slice(0, 10),
    languages: [...bytesByLanguage.values()].sort((a, b) => b.bytes - a.bytes),
  };
}

function summarize(calendar) {
  const weeks = calendar.weeks.map((week) => ({
    start: week.contributionDays[0].date,
    total: week.contributionDays.reduce((sum, day) => sum + day.contributionCount, 0),
  }));
  const days = calendar.weeks.flatMap((week) => week.contributionDays);

  let longestStreak = 0;
  let streak = 0;
  for (const day of days) {
    streak = day.contributionCount > 0 ? streak + 1 : 0;
    longestStreak = Math.max(longestStreak, streak);
  }

  return {
    total: calendar.totalContributions,
    activeDays: days.filter((day) => day.contributionCount > 0).length,
    longestStreak,
    busiestWeek: Math.max(0, ...weeks.map((week) => week.total)),
    weeks,
  };
}

const escapeXml = (value) =>
  String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const formatCount = (value) => value.toLocaleString('en-US');
const round = (value) => Math.round(value * 10) / 10;

function panel(height, title, description, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${height}" width="${WIDTH}" height="${height}" role="img" aria-labelledby="t d">
  <title id="t">${escapeXml(title)}</title>
  <desc id="d">${escapeXml(description)}</desc>
  <style>
    .sans { font-family: ${SANS}; }
    .mono { font-family: ${MONO}; }
    .bar { transform-box: fill-box; transform-origin: bottom; animation: grow .7s cubic-bezier(.2, .7, .2, 1) both; }
    @keyframes grow { from { transform: scaleY(0); } to { transform: scaleY(1); } }
    @media (prefers-reduced-motion: reduce) { .bar { animation: none; } }
  </style>
  <rect x="0.75" y="0.75" width="${WIDTH - 1.5}" height="${height - 1.5}" rx="15.25" fill="${COLOR.panel}" stroke="${COLOR.border}" stroke-width="1.5"/>
${body}
</svg>
`;
}

function renderActivity(summary) {
  const height = 300;
  const chart = { left: 452, right: WIDTH - PAD, top: 84, bottom: 232 };
  const slot = (chart.right - chart.left) / summary.weeks.length;
  const barWidth = Math.max(3, Math.min(11, slot - 4));
  const scale = (chart.bottom - chart.top) / Math.max(1, summary.busiestWeek);

  const bars = summary.weeks
    .map((week, index) => {
      const barHeight = week.total === 0 ? 2 : Math.max(4, week.total * scale);
      const x = chart.left + index * slot + (slot - barWidth) / 2;
      const isPeak = week.total > 0 && week.total === summary.busiestWeek;
      const fill = week.total === 0 ? COLOR.border : isPeak ? COLOR.amber : COLOR.cyan;
      const opacity = week.total === 0 || isPeak ? 1 : round(0.45 + 0.55 * (week.total / summary.busiestWeek));
      return `    <rect class="bar" style="animation-delay:${index * 14}ms" x="${round(x)}" y="${round(chart.bottom - barHeight)}" width="${round(barWidth)}" height="${round(barHeight)}" rx="${round(Math.min(3, barWidth / 2))}" fill="${fill}" opacity="${opacity}"><title>Week of ${week.start}: ${week.total}</title></rect>`;
    })
    .join('\n');

  // One label per month, at the first week that starts in it. The opening
  // partial month is skipped when it would collide with the next label.
  const labels = [];
  summary.weeks.forEach((week, index) => {
    const month = Number(week.start.slice(5, 7)) - 1;
    const previous = index === 0 ? -1 : Number(summary.weeks[index - 1].start.slice(5, 7)) - 1;
    if (month !== previous) labels.push({ index, month });
  });
  if (labels.length > 1 && labels[1].index - labels[0].index < 3) labels.shift();
  const monthLabels = labels
    .map(({ index, month }) => `    <text class="mono" x="${round(chart.left + index * slot)}" y="${chart.bottom + 28}" font-size="12" fill="${COLOR.faint}">${MONTHS[month]}</text>`)
    .join('\n');

  const stats = [
    { value: formatCount(summary.activeDays), label: 'active days' },
    { value: `${formatCount(summary.longestStreak)}d`, label: 'longest streak' },
    { value: formatCount(summary.busiestWeek), label: 'busiest week', accent: true },
  ]
    .map(({ value, label, accent }, index) => {
      const x = PAD + index * 128;
      return `    <text class="sans" x="${x}" y="226" font-size="28" font-weight="700" fill="${accent ? COLOR.amber : COLOR.text}">${value}</text>
    <text class="sans" x="${x}" y="250" font-size="13.5" fill="${COLOR.muted}">${label}</text>`;
    })
    .join('\n');

  const body = `  <g>
    <text class="mono" x="${PAD}" y="60" font-size="13" letter-spacing="1.4" fill="${COLOR.muted}">LAST 12 MONTHS</text>
    <text class="sans" x="${PAD - 3}" y="128" font-size="64" font-weight="800" letter-spacing="-2" fill="${COLOR.text}">${formatCount(summary.total)}</text>
    <text class="sans" x="${PAD}" y="158" font-size="18" fill="${COLOR.body}">contributions</text>
    <path d="M${PAD} 186 H388" stroke="${COLOR.border}"/>
${stats}
  </g>
  <g>
    <text class="mono" x="${chart.left}" y="60" font-size="13" letter-spacing="1.4" fill="${COLOR.muted}">PER WEEK</text>
    <path d="M${chart.left} ${chart.bottom + 6.5} H${chart.right}" stroke="${COLOR.border}"/>
${bars}
${monthLabels}
  </g>`;

  return panel(
    height,
    `${formatCount(summary.total)} contributions in the last 12 months`,
    `${summary.activeDays} active days, longest streak ${summary.longestStreak} days, busiest week ${summary.busiestWeek} contributions.`,
    body,
  );
}

function renderLanguages(snapshot) {
  const height = 150;
  const written = snapshot.languages.filter((language) => !GENERATED_LANGUAGES.has(language.name));
  const totalBytes = written.reduce((sum, language) => sum + language.bytes, 0);
  const top = written.slice(0, LANGUAGES_SHOWN);
  const otherBytes = totalBytes - top.reduce((sum, language) => sum + language.bytes, 0);
  const segments = [...top];
  if (otherBytes > 0) segments.push({ name: 'Other', bytes: otherBytes, color: COLOR.faint });

  const bar = { left: PAD, width: WIDTH - PAD * 2, top: 76, height: 14 };
  let cursor = bar.left;
  const rects = segments
    .map((segment) => {
      const width = (segment.bytes / totalBytes) * bar.width;
      const rect = `    <rect x="${round(cursor)}" y="${bar.top}" width="${round(Math.max(width - 2, 1))}" height="${bar.height}" fill="${segment.color ?? COLOR.faint}"/>`;
      cursor += width;
      return rect;
    })
    .join('\n');

  const column = bar.width / segments.length;
  const legend = segments
    .map((segment, index) => {
      const x = bar.left + index * column;
      const share = (segment.bytes / totalBytes) * 100;
      const percent = share >= 10 ? share.toFixed(0) : share.toFixed(1);
      return `    <circle cx="${round(x + 6)}" cy="121" r="5" fill="${segment.color ?? COLOR.faint}"/>
    <text class="sans" x="${round(x + 20)}" y="126" font-size="15" fill="${COLOR.body}">${escapeXml(segment.name)} <tspan class="mono" font-size="13" fill="${COLOR.muted}" dx="4">${percent}%</tspan></text>`;
    })
    .join('\n');

  const body = `  <defs><clipPath id="bar"><rect x="${bar.left}" y="${bar.top}" width="${bar.width}" height="${bar.height}" rx="${bar.height / 2}"/></clipPath></defs>
  <text class="mono" x="${PAD}" y="50" font-size="13" letter-spacing="1.4" fill="${COLOR.muted}">LANGUAGES BY CODE VOLUME</text>
  <text class="mono" x="${WIDTH - PAD}" y="50" font-size="12" fill="${COLOR.faint}" text-anchor="end">public + private repos · scaffolding excluded</text>
  <g clip-path="url(#bar)">
    <rect x="${bar.left}" y="${bar.top}" width="${bar.width}" height="${bar.height}" fill="${COLOR.raised}"/>
${rects}
  </g>
  <g>
${legend}
  </g>`;

  return panel(
    height,
    'Languages by code volume',
    segments.map((segment) => `${segment.name} ${((segment.bytes / totalBytes) * 100).toFixed(1)}%`).join(', '),
    body,
  );
}

async function main() {
  if (!TOKEN) throw new Error('Set GITHUB_TOKEN (or GH_TOKEN) before running.');

  if (process.argv.includes('--refresh-languages')) {
    const snapshot = await fetchLanguageVolume();
    await mkdir(dirname(LANGUAGES_FILE), { recursive: true });
    await writeFile(LANGUAGES_FILE, `${JSON.stringify(snapshot, null, 2)}\n`);
    console.log(`languages.json: ${snapshot.languages.length} languages`);
  }

  const languages = JSON.parse(await readFile(LANGUAGES_FILE, 'utf8'));
  const summary = summarize(await fetchCalendar());

  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(join(OUT_DIR, 'activity.svg'), renderActivity(summary));
  await writeFile(join(OUT_DIR, 'languages.svg'), renderLanguages(languages));
  console.log(`activity.svg: ${summary.total} contributions, ${summary.activeDays} active days`);
  console.log(`languages.svg: snapshot from ${languages.updated}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
