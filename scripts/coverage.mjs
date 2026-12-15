import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, matchesGlob, relative } from "node:path";
import { areas, decisions, project } from "../vitest.config.ts";

if (process.argv.includes("--run")) {
	for (const name of ["coverage-summary", "coverage-final"])
		rmSync(`coverage/${name}.json`, { force: true });
	const tests = spawnSync("vitest", ["run", "--coverage"], {
		stdio: "inherit",
	});
	if (tests.error) throw tests.error;
	process.exitCode = tests.status ?? 1;
}

const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const summary = read("coverage/coverage-summary.json");
const details = read("coverage/coverage-final.json");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const revision = process.env.BASE_REVISION || "HEAD";
const filesAtBase = new Set(
	/^0+$/.test(revision)
		? []
		: git("ls-tree", "-r", "--name-only", revision, "--", "src").split("\n"),
);
function changed(file) {
	if (!filesAtBase.has(file)) return () => true;
	const diff = git("diff", "--no-ext-diff", "-U0", revision, "--", file);
	const hunks = [...diff.matchAll(/^@@ .*?\+(\d+)(?:,(\d+))? @@/gm)];
	return (line) =>
		hunks.some(
			([, start, length = 1]) =>
				line >= Number(start) && line < Number(start) + Number(length),
		);
}
function score(covered, total) {
	return {
		total,
		covered,
		pct: total ? Math.floor((10000 * covered) / total) / 100 : 100,
	};
}
function hits(data, includes) {
	const lines = new Map(),
		branches = [];
	for (const [id, { start }] of Object.entries(data.statementMap)) {
		if (includes(start.line))
			lines.set(start.line, lines.get(start.line) || data.s[id]);
	}
	for (const [id, branch] of Object.entries(data.branchMap)) {
		for (const [index, count] of data.b[id].entries()) {
			const line = branch.locations[index]?.start.line ?? branch.line;
			if (includes(line) || includes(branch.line)) branches.push([line, count]);
		}
	}
	return { lines, branches };
}
function decisionCoverage(data, name) {
	const fn = Object.values(data.fnMap).find((f) => f.name === name);
	if (!fn) return;
	const inside = (line) => line >= fn.loc.start.line && line <= fn.loc.end.line;
	const { lines, branches } = hits(data, inside);
	return {
		lines: score([...lines.values()].filter(Boolean).length, lines.size),
		branches: score(
			branches.filter(([, count]) => count).length,
			branches.length,
		),
	};
}
function totals(report, files) {
	const result = { total: report.total };
	for (const [area, { glob }] of Object.entries(areas)) {
		const entries = Object.entries(report).filter(([file]) =>
			matchesGlob(file.slice(file.lastIndexOf("/src/") + 1), glob),
		);
		if (!entries.length) continue;
		result[area] = {};
		for (const metric of ["lines", "branches"]) {
			const sum = (key) =>
				entries.reduce((acc, [, entry]) => acc + entry[metric][key], 0);
			result[area][metric] = score(sum("covered"), sum("total"));
		}
	}
	const domain = Object.entries(files).find(([file]) =>
		file.endsWith("/src/domain/index.ts"),
	)?.[1];
	if (domain)
		for (const [area, { name }] of Object.entries(decisions))
			result[area] = decisionCoverage(domain, name);
	return result;
}
function prior(path) {
	const raw = join(dirname(path), "coverage-final.json");
	return totals(read(path), existsSync(raw) ? read(raw) : {});
}
const baseline = process.env.BASE_COVERAGE
	? prior(process.env.BASE_COVERAGE)
	: null;
const current = totals(summary, details);
console.log(
	baseline
		? "Coverage (delta in percentage points)"
		: "Initial coverage baseline; no prior report supplied",
);
for (const [area, limits] of Object.entries({
	total: project,
	...areas,
	...decisions,
})) {
	const row = current[area];
	if (!row) {
		console.error(`Missing coverage for ${area}`);
		process.exitCode = 1;
		continue;
	}
	const value = (metric) => {
		const current = row[metric];
		if (current.pct < limits[metric] || (area in decisions && !current.total)) {
			console.error(
				`${area} ${metric}: ${current.pct}% does not meet ${limits[metric]}% coverage`,
			);
			process.exitCode = 1;
		}
		const delta = baseline?.[area]
			? ` (${(current.pct - baseline[area][metric].pct).toFixed(2)} pp)`
			: "";
		return `${metric}: ${current.covered}/${current.total} ${current.pct}%${delta}`;
	};
	console.log(`${area}: ${value("lines")}, ${value("branches")}`);
}
console.log("Changed product code:");
for (const [path, data] of Object.entries(details)) {
	const file = relative(".", path);
	const includes = changed(file);
	const { lines, branches } = hits(data, includes);
	if (!lines.size && !branches.length) continue;
	const misses = (entries) =>
		entries
			.filter(([, hits]) => !hits)
			.map(([line]) => line)
			.join(",") || "none";
	console.log(
		`${file}: ${lines.size} lines, ${branches.length} branches; uncovered lines: ${misses([...lines])}; missed branches at: ${misses(branches)}`,
	);
}
