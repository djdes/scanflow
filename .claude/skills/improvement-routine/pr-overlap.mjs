#!/usr/bin/env node
// Пересечения открытых PR: какие файлы правят сразу несколько PR, ждущих решения.
// Рутина копит неслитые PR (решает владелец), и новый PR в те же файлы даст конфликт
// у того, кто сольётся вторым. Запускать перед выбором идеи и перед открытием PR.
//   node .claude/skills/improvement-routine/pr-overlap.mjs                       # все репозитории
//   node .claude/skills/improvement-routine/pr-overlap.mjs ProjectsFlow a.ts b.ts  # мои файлы против открытых PR
import { execFileSync } from "node:child_process";

const REPOS = ["scanflow", "ProjectsFlow", "OrdersFlow", "yesbeatru", "TasksFlow", "HASSR-Online"];
const [onlyRepo, ...mine] = process.argv.slice(2);

function api(path) {
  try {
    return JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8" }));
  } catch (e) {
    console.error(`! ${path}: ${String(e.message).split("\n")[0]}`);
    return [];
  }
}

let waiting = 0;
for (const repo of onlyRepo ? [onlyRepo] : REPOS) {
  const prs = api(`repos/djdes/${repo}/pulls?state=open&per_page=100`).filter((p) => !/\[bot\]$/.test(p.user?.login ?? ""));
  waiting += prs.length;
  const byFile = new Map();
  for (const pr of prs) {
    for (const f of api(`repos/djdes/${repo}/pulls/${pr.number}/files?per_page=100`)) {
      byFile.set(f.filename, [...(byFile.get(f.filename) ?? []), `#${pr.number}`]);
    }
  }
  const rows = mine.length
    ? mine.filter((f) => byFile.has(f)).map((f) => `${f} ← уже правят ${byFile.get(f).join(", ")}`)
    : [...byFile].filter(([, n]) => n.length > 1).map(([f, n]) => `${f} ← ${n.join(", ")}`);
  console.log(`\n== ${repo}: открытых PR ${prs.length}${rows.length ? "" : ", пересечений нет"}`);
  for (const r of rows) console.log(`  ${r}`);
}
console.log(`\nВсего ждут решения: ${waiting}`);
