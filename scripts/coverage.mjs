import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { relative } from "node:path";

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
const areas = {
	selection: ["domain"],
	application: ["application"],
	interfaces: ["api", "cli"],
	infrastructure: ["infrastructure", "startup"],
	ui: ["menu"],
};
function totals(report) {
	const result = { total: report.total };
	for (const [area, modules] of Object.entries(areas)) {
		const entries = Object.entries(report).filter(([file]) =>
			modules.some((m) => file.includes(`/src/${m}/`)),
		);
		result[area] = {};
		for (const metric of ["lines", "branches"]) {
			const sum = (key) =>
				entries.reduce((acc, [, entry]) => acc + entry[metric][key], 0);
			const total = sum("total"),
				covered = sum("covered");
			result[area][metric] = {
				total,
				covered,
				pct: total ? Math.floor((10000 * covered) / total) / 100 : 100,
			};
		}
	}
	return result;
}
const baseline = process.env.BASE_COVERAGE
	? totals(read(process.env.BASE_COVERAGE))
	: null;
console.log(
	baseline
		? "Coverage (delta in percentage points)"
		: "Initial coverage baseline; no prior report supplied",
);
for (const [area, row] of Object.entries(totals(summary))) {
	const value = (metric) => {
		const current = row[metric];
		const delta = baseline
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
