import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";

test.each([
	[
		'import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";',
		"",
		"startup",
		"loader.ts",
	],
	[
		'import { SettingsManager } from "@earendil-works/pi-coding-agent";',
		"",
		"startup",
		"setup.ts",
	],
	[
		'import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";',
		"external dependency",
		"startup",
		"wire.ts",
	],
	[
		'import { AgentSession } from "@earendil-works/pi-coding-agent";',
		"external dependency",
		"startup",
		"loader.ts",
	],
	[
		'import("@earendil-works/pi-coding-agent");',
		"external dependency",
		"startup",
		"setup.ts",
	],
	["import(path);", "dynamic dependency", "startup", "loader.ts"],
	[
		"async function locate(){} async function run(){ const target=await locate(); return import(target.menu); }",
		"dynamic dependency",
		"startup",
		"setup.ts",
	],
	[
		"async function run(locate){ const target=await locate(); return import(target.menu); }",
		"dynamic dependency",
		"startup",
		"loader.ts",
	],
	[
		"async function locate(){} async function run(){ const target=await locate(); return import(target.cli); }",
		"dynamic dependency",
		"startup",
		"loader.ts",
	],
	[
		"async function locate(){} async function run(){ let target=await locate(); return import(target.menu); }",
		"dynamic dependency",
		"startup",
		"loader.ts",
	],
	[
		"async function locate(){} async function run(){ const target=await locate(); await import(target.menu); return import(target.menu); }",
		"dynamic dependency",
		"startup",
		"loader.ts",
	],
	['import "yaml";', "", "infrastructure", "catalog.ts"],
	['import "yaml";', "external dependency yaml", "infrastructure"],
	['import "yaml";', "external dependency yaml", "domain", "catalog.ts"],
	['export * from "yaml";', "external dependency yaml", "menu"],
	[
		'import "other";',
		"external dependency other",
		"infrastructure",
		"catalog.ts",
	],
	["const process = {env: 1}; export const ok = process.env;", ""],
	['import "node:fs";', "builtin node:fs"],
	['export const fs = import("node:fs");', "builtin node:fs"],
	[
		'export const fs = process.getBuiltinModule("node:fs");',
		"external global process",
		"api",
	],
	[
		'export const fs = process.getBuiltinModule("fs");',
		"external global process",
		"menu",
	],
	[
		'const process = {getBuiltinModule: String}; export const name = process.getBuiltinModule("fs");',
		"",
		"api",
	],
	["export const x = process.env;", "external global process"],
	["export const x = globalThis.process.env;", "external global globalThis"],
	['export * from "#app";', "forbidden domain -> application"],
	['export * from "./inside";', "cycle"],
	["export const ok=1;", "internal bypass"],
])("boundary: %s", (body, reason, layer = "domain", file = "index.ts") => {
	const cwd = mkdtempSync(join(tmpdir(), "boundary-"));
	try {
		for (const name of ["domain", "application", layer])
			mkdirSync(join(cwd, "src", name), { recursive: true });
		writeFileSync(
			join(cwd, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: {
					types: [],
					paths: {
						"#app": ["./src/application/index.ts"],
						"#private": ["./src/domain/inside.ts"],
					},
				},
			}),
		);
		if (layer !== "domain")
			writeFileSync(join(cwd, "src/domain/index.ts"), "export {};");
		writeFileSync(join(cwd, "src", layer, file), body);
		writeFileSync(join(cwd, "src/domain/inside.ts"), 'import "./index";');
		writeFileSync(
			join(cwd, "src/application/index.ts"),
			reason === "internal bypass" ? 'export * from "#private";' : "export {};",
		);
		const result = spawnSync(
			process.execPath,
			[resolve("scripts/check-boundaries.mjs")],
			{ cwd, encoding: "utf8" },
		);
		expect(result.stderr).toContain(reason);
		expect(result.status).toBe(reason ? 1 : 0);
	} finally {
		rmSync(cwd, { recursive: true });
	}
});
