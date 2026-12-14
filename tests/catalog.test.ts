import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test } from "vitest";
import { readCatalog } from "../src/infrastructure/index.js";

let dir: string;
beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "catalog-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
test("matches Pi frontmatter and keeps repeated names before membership resolution", async () => {
	const inputs = [
		'\uFEFF---\r\nname: architect\r\ndescription: "first: test"\r\ngroup: strong\r\n---\r\nbody',
		"---\rname: architect\rdescription: >\r  second test\r---",
		'---\nname: "review: 1"\ndescription: ok\ngroup: "test #2"\n---\ntext',
	];
	const entries = inputs.map((input, i) => {
		writeFileSync(join(dir, `${i}.md`), input);
		const { name, group } = parseFrontmatter<{ name: string; group?: string }>(
			input,
		).frontmatter;
		return { name, group: group ?? null };
	});
	writeFileSync(join(dir, "ignored.txt"), "bad");
	mkdirSync(join(dir, "nested.md"));
	expect(await readCatalog(dir)).toEqual({ entries, malformed: [] });
});
test("invalid descriptions are diagnosed by filename, not by contents, without losing good ones", async () => {
	const invalid = [
		"",
		"name: ok",
		"description: x",
		'name: " "\ndescription: x',
		'name: ok\ndescription: "  "',
		"name: 5\ndescription: x",
		"name: ok\ndescription: []",
		"name: ok\ndescription: x\ngroup: false",
		'name: ok\ndescription: x\ngroup: " "',
		'name: "bad\\x1b"\ndescription: x',
		"name: [private",
		"name: one\nname: duplicate\ndescription: ok",
		"- 1",
	];
	const names = invalid.map((data, i) => {
		const file = `${i}.md`;
		writeFileSync(join(dir, file), `---\n${data}\n---`);
		return file;
	});
	names.push("invalid-utf8.md");
	writeFileSync(
		join(dir, "invalid-utf8.md"),
		Buffer.concat([
			Buffer.from("---\nname: invalid\ndescription: "),
			Buffer.from([0xff]),
			Buffer.from("\n---"),
		]),
	);
	writeFileSync(
		join(dir, "helper.md"),
		"---\nname: architect\ndescription: good\n---",
	);
	expect(await readCatalog(dir)).toEqual({
		entries: [{ name: "architect", group: null }],
		malformed: names.toSorted(),
	});
});
test("empty, unreadable and redirected catalogs are distinct, symlink entries are not read", async () => {
	expect(await readCatalog(dir)).toEqual({ entries: [], malformed: [] });
	await expect(readCatalog(join(dir, "missing"))).rejects.toThrow();
	const link = join(dir, "redirect.md");
	symlinkSync(dir, link);
	await expect(readCatalog(link)).rejects.toThrow();
	expect(await readCatalog(dir)).toEqual({
		entries: [],
		malformed: ["redirect.md"],
	});
});
test("a link to a valid external description cannot add a role", async () => {
	const catalog = join(dir, "project/agents");
	mkdirSync(catalog, { recursive: true });
	const external = join(dir, "outside.md");
	writeFileSync(external, "---\nname: external\ndescription: valid\n---");
	symlinkSync(external, join(catalog, "link.md"));
	expect(await readCatalog(catalog)).toEqual({
		entries: [],
		malformed: ["link.md"],
	});
});
