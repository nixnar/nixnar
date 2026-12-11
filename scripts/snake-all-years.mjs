// Draws the contribution snake over every year combined.
//
// GitHub only shows the last 12 months. This script fetches each year the
// account has contributions in, folds them onto one Jan -> Dec calendar
// (column = week of the year, row = weekday, value = the sum over all years),
// and hands that grid to Platane's snake renderer.
//
// Env: GITHUB_TOKEN (any token that can read the user's public profile),
//      GITHUB_USER (whose graph to draw), OUT_DIR (default "dist").

import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { generateSnakeAnimation } from "generate-snake-animation";

const user = process.env.GITHUB_USER;
const token = process.env.GITHUB_TOKEN;
const outDir = process.env.OUT_DIR || "dist";
if (!user || !token) throw new Error("Set GITHUB_USER and GITHUB_TOKEN");

const realFetch = globalThis.fetch;

const gql = async (query, variables) => {
  const res = await realFetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "profile-snake",
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${await res.text()}`);
  const { data, errors } = await res.json();
  if (errors?.length) throw new Error(errors.map((e) => e.message).join("; "));
  return data;
};

// 1. Which years have contributions.
const years = (
  await gql(
    `query ($login: String!) {
      user(login: $login) { contributionsCollection { contributionYears } }
    }`,
    { login: user },
  )
).user.contributionsCollection.contributionYears.sort((a, b) => a - b);

// 2. Fold every day of every year onto one calendar.
const DAY = 86_400_000;
const WEEKS = 53;
const sums = Array.from({ length: WEEKS }, () => Array(7).fill(0));
const perYear = [];

for (const year of years) {
  const { weeks } = (
    await gql(
      `query ($login: String!, $from: DateTime!, $to: DateTime!) {
        user(login: $login) {
          contributionsCollection(from: $from, to: $to) {
            contributionCalendar { weeks { contributionDays { date contributionCount } } }
          }
        }
      }`,
      { login: user, from: `${year}-01-01T00:00:00Z`, to: `${year}-12-31T23:59:59Z` },
    )
  ).user.contributionsCollection.contributionCalendar;

  const jan1 = Date.UTC(year, 0, 1);
  const jan1Weekday = new Date(jan1).getUTCDay();
  let yearTotal = 0;
  for (const { contributionDays } of weeks) {
    for (const { date, contributionCount } of contributionDays) {
      const t = Date.parse(`${date}T00:00:00Z`);
      if (new Date(t).getUTCFullYear() !== year) continue;
      const x = Math.min(Math.floor(((t - jan1) / DAY + jan1Weekday) / 7), WEEKS - 1);
      const y = new Date(t).getUTCDay();
      sums[x][y] += contributionCount;
      yearTotal += contributionCount;
    }
  }
  perYear.push({ year, total: yearTotal });
}

// 3. Shade like GitHub does: quartiles of the days that have any contributions.
const nonZero = sums.flat().filter((n) => n > 0).sort((a, b) => a - b);
const quantile = (q) => nonZero[Math.min(nonZero.length - 1, Math.floor(q * nonZero.length))] ?? 0;
const [q1, q2, q3] = [quantile(0.25), quantile(0.5), quantile(0.75)];
const LEVELS = ["NONE", "FIRST_QUARTILE", "SECOND_QUARTILE", "THIRD_QUARTILE", "FOURTH_QUARTILE"];
const levelOf = (n) => (n === 0 ? 0 : n <= q1 ? 1 : n <= q2 ? 2 : n <= q3 ? 3 : 4);

const combinedWeeks = sums.map((days, x) => ({
  contributionDays: days.map((count, y) => ({
    contributionCount: count,
    contributionLevel: LEVELS[levelOf(count)],
    weekday: y,
    date: new Date(Date.UTC(2000, 0, 2 + x * 7 + y)).toISOString().slice(0, 10), // placeholder, unused by the svg
  })),
}));

// 4. The renderer always fetches its own calendar; answer that one request
//    with the combined grid. Every other request goes out as normal.
const COMBINED = "https://combined.invalid";
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith(COMBINED)) {
    const body = { data: { user: { contributionsCollection: { contributionCalendar: { weeks: combinedWeeks } } } } };
    return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  }
  return realFetch(url, init);
};

const base = { sizeDotBorderRadius: 2, sizeCell: 16, sizeDot: 12 };
const animation = { frameByStep: 1, stepDurationMs: 100 };
const palettes = {
  "github-snake.svg": {
    colorDotBorder: "#1b1f230a",
    colorDots: ["#ebedf0", "#9be9a8", "#40c463", "#30a14e", "#216e39"],
    colorEmpty: "#ebedf0",
    colorSnake: "purple",
  },
  "github-snake-dark.svg": {
    colorDotBorder: "#1b1f230a",
    colorDots: ["#161b22", "#01311f", "#034525", "#0f6d31", "#00c647"],
    colorEmpty: "#161b22",
    colorSnake: "purple",
  },
};

const files = Object.keys(palettes);
const svgs = await generateSnakeAnimation(
  { platform: "github", username: user, githubToken: "unused", baseUrl: COMBINED },
  files.map((f) => ({ format: "svg", drawOptions: { ...base, ...palettes[f] }, animationOptions: animation })),
);

mkdirSync(outDir, { recursive: true });
files.forEach((f, i) => writeFileSync(join(outDir, f), svgs[i]));

// 5. Report what went in.
const grand = perYear.reduce((s, y) => s + y.total, 0);
const report = [
  `### ${user}: ${grand} contributions, ${years[0]}–${years.at(-1)} combined`,
  "",
  "| Year | Contributions |",
  "| ---: | ---: |",
  ...perYear.map(({ year, total }) => `| ${year} | ${total} |`),
  "",
  `Shading per calendar day, all years summed: level 1 up to ${q1}, level 2 up to ${q2}, level 3 up to ${q3}, level 4 above.`,
  "",
  "If this looks thin: private contributions only count when the profile setting",
  "\"Include private contributions on my profile\" is on.",
].join("\n");
console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + "\n");
