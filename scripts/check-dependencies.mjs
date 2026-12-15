import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const lock = "package-lock.json";
const current = JSON.parse(readFileSync(lock, "utf8")).packages;
const revision = process.env.BASE_REVISION || "HEAD";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const base =
	/^0+$/.test(revision) || !git("ls-tree", "--name-only", revision, "--", lock)
		? {}
		: JSON.parse(git("show", `${revision}:${lock}`)).packages;
function validIntegrity(value) {
	if (typeof value !== "string" || !value.trim()) return false;
	const lengths = { sha1: 20, sha256: 32, sha384: 48, sha512: 64 };
	return value
		.trim()
		.split(/\s+/)
		.every((token) => {
			const match = /^(sha1|sha256|sha384|sha512)-([A-Za-z0-9+/]+=*)$/.exec(
				token,
			);
			if (!match) return false;
			const bytes = Buffer.from(match[2], "base64");
			return (
				bytes.length === lengths[match[1]] &&
				bytes.toString("base64") === match[2]
			);
		});
}

let changes = 0;
for (const key of new Set([...Object.keys(current), ...Object.keys(base)])) {
	const entry = current[key];
	if (
		key &&
		entry &&
		(!entry.resolved?.startsWith("https://registry.npmjs.org/") ||
			!validIntegrity(entry.integrity) ||
			typeof entry.license !== "string" ||
			!entry.license.trim())
	)
		throw Error(
			"Review lockfile: public npm source, integrity and license required",
		);
	if (isDeepStrictEqual(entry, base[key])) continue;
	changes++;
	const describe = (dep) =>
		dep ? `${dep.version} (${dep.license})` : "absent";
	const fields = Object.keys({ ...base[key], ...entry }).filter(
		(field) => !isDeepStrictEqual(base[key]?.[field], entry?.[field]),
	);
	console.log(
		`${key || "root"}: ${describe(base[key])} -> ${describe(entry)}; changed: ${fields.join(", ")}`,
	);
}
console.log(`Dependency review: ${changes} changed lock entries`);
