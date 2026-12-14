import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { expect, test, vi } from "vitest";
import manifest from "../package.json" with { type: "json" };
import { type Input, preview, resolveLaunch } from "../src/startup/index.js";
import { registerMenu, wire } from "../src/startup/wire.js";
import sample from "./fixtures/architect.json" with { type: "json" };

const input: Input = { ...sample, protocolVersion: 1 };
const pair = { model: "demo/alpha", thinking: "high" };
const version = {
	packageVersion: manifest.version,
	protocolVersion: 1,
	role: "architect",
};
const fields = {
	model: { scope: "project", source: "group", value: pair.model, preset: null },
	thinking: { scope: "project", source: "role", value: "high", preset: null },
};
const example = wire(async () => pair);
async function cli(args: string[], raw: string | Readable) {
	let stdout = "",
		stderr = "";
	const status = await example.cli(
		args,
		typeof raw === "string" ? Readable.from([raw]) : raw,
		(s) => {
			stdout += s;
		},
		(s) => {
			stderr += s;
		},
	);
	const response = JSON.parse(stdout);
	expect(stdout).toBe(`${JSON.stringify(response)}\n`);
	return { response, status, stderr };
}
test("all entries share the contract; only fresh authorization includes actions", async () => {
	const raw = JSON.stringify(input);
	const summary = await example.api.preview(input);
	expect(summary).toEqual({
		...version,
		kind: "preview",
		current: fields,
		proposed: null,
	});
	expect((await example.menu(input, "en")).response).toEqual(summary);
	expect(await cli(["preview"], raw)).toEqual({
		response: summary,
		status: 0,
		stderr: "",
	});
	const answer = await example.api.resolveLaunch(input);
	expect(answer).toEqual({
		...version,
		kind: "allowed",
		...fields,
		actions: {
			model: { action: "send", value: pair.model },
			thinking: { action: "send", value: "high" },
		},
	});
	expect(await cli(["resolve-launch"], raw)).toEqual({
		response: answer,
		status: 0,
		stderr: "",
	});
});
test("normal package and executable cannot authorize even the valid example", async () => {
	const answer = await resolveLaunch(input);
	expect(answer).toMatchObject({ ...version, kind: "denied", ...fields });
	expect(answer).not.toHaveProperty("actions");
	const built = spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`import { resolveLaunch } from 'pi-agent-models';
		console.log(JSON.stringify(await resolveLaunch(JSON.parse(process.argv[1]))));`,
			JSON.stringify(input),
		],
		{ encoding: "utf8" },
	);
	expect(built.status, built.stderr).toBe(0);
	expect(JSON.parse(built.stdout)).toEqual(answer);
	const summary = await preview(input);
	expect(summary).toMatchObject({
		...version,
		kind: "preview",
		current: fields,
	});
	for (const [command, response] of [
		["preview", summary],
		["resolve-launch", answer],
	] as const) {
		const child = spawnSync(
			process.execPath,
			[manifest.bin["pi-agent-models"], command],
			{ input: JSON.stringify(input), encoding: "utf8" },
		);
		expect(child.status).toBe(command === "preview" ? 0 : 1);
		expect(JSON.parse(child.stdout)).toEqual(response);
		expect(Boolean(child.stderr)).toBe(command !== "preview");
	}
});
test("invalid inputs never authorize or fall back", async () => {
	const invalid = [
		null,
		{},
		await example.api.preview(input),
		{ ...input, draft: {} },
		{ ...input, protocolVersion: 2 },
		{ ...input, role: "absent" },
		{ ...input, session: "" },
		{
			...input,
			assignments: { session: { roles: { architect: { model: null } } } },
		},
		{ ...input, extra: true },
	];
	const facts = vi.fn(async () => pair);
	const { api } = wire(facts);
	for (const data of invalid) {
		const answer = await api.resolveLaunch(data as Input);
		expect(answer).toMatchObject({
			kind: "denied",
			reason: expect.any(String),
			fix: expect.any(String),
		});
		expect(answer).not.toHaveProperty("actions");
		expect(
			(await cli(["resolve-launch"], JSON.stringify(data))).response,
		).toEqual(answer);
	}
	expect(facts).not.toHaveBeenCalled();
});
test.each([
	["model", "missing-provider"],
	["thinking", "not-a-level"],
])("reject invalid %s even with group defaults", async (key, value) => {
	const data = {
		...input,
		assignments: {
			project: {
				...sample.assignments.project,
				roles: { architect: { [key]: value } },
			},
		},
	};
	const result = await example.api.resolveLaunch(data);
	expect(result).toMatchObject({
		...version,
		kind: "denied",
		[key]: { source: "role", value, scope: "project" },
	});
	expect(result).not.toHaveProperty("actions");
	expect(
		(await cli(["resolve-launch"], JSON.stringify(data))).response,
	).toEqual(result);
});
test.each([
	[["preview"], "{"],
	[["resolve-launch"], "{}{}"],
])("CLI refuses %j with stderr only diagnostics", async (args, raw) => {
	const { response, status, stderr } = await cli(args, raw);
	expect(status).toBe(1);
	expect(stderr.length).toBeGreaterThan(0);
	expect(response).toMatchObject({
		kind: "denied",
		protocolVersion: 1,
		packageVersion: manifest.version,
	});
	expect(response).not.toHaveProperty("actions");
});
test.each([
	[["invalid"]],
	[["preview", "extra"]],
	[["resolve-launch", "extra"]],
])("CLI refuses %j without reading a valid request", async (args) => {
	const stdin = Readable.from([JSON.stringify(input)]);
	const read = vi.spyOn(stdin, Symbol.asyncIterator);
	const { response, status, stderr } = await cli(args, stdin);
	expect(read).not.toHaveBeenCalled();
	expect(status).toBe(1);
	expect(stderr.trim()).not.toBe("");
	expect(response).toMatchObject({
		kind: "denied",
		protocolVersion: 1,
		packageVersion: manifest.version,
	});
	expect(response).not.toHaveProperty("actions");
});
test.each(["ru", "en"] as const)(
	"read only %s menu: role -> group, personal -> project, Pi -> unknown",
	async (lang) => {
		const role = lang === "ru" ? "Роль" : "Role",
			project = lang === "ru" ? "Проект" : "Project",
			personal = lang === "ru" ? "Мои настройки" : "Personal";
		const roles = { architect: pair };
		const shared = { ...sample.assignments.project, roles };
		for (const [assignments, source] of [
			[
				{
					project: shared,
					personal: { roles: { architect: { model: pair.model } } },
				},
				`${personal} · ${role}`,
			],
			[{ project: shared }, `${project} · ${role}`],
			[input.assignments, `${project} · strong`],
		] as const) {
			const menu = await example.menu({ ...input, assignments }, lang);
			const close = vi.fn(),
				redraw = vi.fn();
			const screen = menu.component(redraw, close);
			const lines = screen.render(38);
			expect(lines.join("\n")).toContain(`demo/alpha\n  ${source}`);
			expect(lines.join("\n")).toContain(`high\n  ${project} · ${role}`);
			screen.handleInput("\r");
			expect(screen.render(38)).not.toEqual(lines);
			screen.handleInput("\x1b");
			expect(screen.render(38)).toEqual(lines);
			screen.handleInput("\x1b");
			expect(close).toHaveBeenCalledOnce();
		}
		const { component } = await wire().menu(
			{
				...input,
				assignments: { session: { roles: { architect: { model: "pi" } } } },
			},
			lang,
		);
		const text = component(
			() => {},
			() => {},
		)
			.render(38)
			.join("\n");
		expect(text).toContain(lang === "ru" ? "Неизвестно" : "Unknown");
		expect(text).toContain("Pi");
		expect(text).not.toContain("demo/alpha");
	},
);

test("bin routes a real refusal through its stdin and separate output streams", async () => {
	const stdout = vi.fn(),
		stderr = vi.fn();
	const prior = process.exitCode;
	vi.doMock("node:process", () => ({
		argv: ["node", "pi-agent-models", "resolve-launch"],
		stdin: Readable.from([JSON.stringify(input)]),
		stdout: { write: stdout },
		stderr: { write: stderr },
	}));
	try {
		await import("../src/startup/bin.js");
		expect(process.exitCode).toBe(1);
		expect(stdout).toHaveBeenCalledExactlyOnceWith(
			`${JSON.stringify(await resolveLaunch(input))}\n`,
		);
		expect(stderr).toHaveBeenCalledOnce();
	} finally {
		process.exitCode = prior;
		vi.doUnmock("node:process");
	}
});

test("invalid previews and hidden defaults remain readable", async () => {
	const invalid = await example.menu({ ...input, role: "absent" }, "en");
	const close = vi.fn(),
		redraw = vi.fn();
	const denied = invalid.component(redraw, close);
	expect(denied.render(38)).toContain("Invalid request");
	denied.handleInput("\r");
	expect(close).not.toHaveBeenCalled();
	denied.handleInput("\x1b");
	expect(close).toHaveBeenCalledOnce();
	expect(redraw).not.toHaveBeenCalled();
	const defaults = await wire().menu({ ...input, assignments: {} }, "en");
	const screen = defaults.component(vi.fn(), vi.fn());
	expect(
		screen.render(38).filter((x) => x === "  Pi · No assignment"),
	).toHaveLength(2);
	screen.handleInput("z");
	expect(screen.render(38)).toContain("Thinking: Unknown");
});

test("draft refusal retains the current assignments", async () => {
	const raw = { ...input, draft: {} };
	expect(await example.api.resolveLaunch(raw)).toMatchObject({
		kind: "denied",
		...fields,
	});
});

test("Pi command opens a read-only preview and returns focus on escape", async () => {
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	registerMenu({ registerCommand }, () => example.menu(input, "en"));
	const command = registerCommand.mock.calls[0];
	if (!command) throw Error("Missing command");
	expect(command[0]).toBe("agent-models");
	const requestRender = vi.fn(),
		done = vi.fn();
	const custom = async (
		factory: (
			tui: { requestRender: typeof requestRender },
			theme: unknown,
			keys: unknown,
			close: typeof done,
		) => Component,
	) => {
		const screen = factory({ requestRender }, null, null, done);
		expect(screen.render(38)).toContain("Model: demo/alpha");
		screen.handleInput?.("\r");
		expect(requestRender).toHaveBeenCalledOnce();
		screen.handleInput?.("\x1b");
		screen.handleInput?.("\x1b");
	};
	await command[1].handler("", {
		ui: { custom },
	} as unknown as ExtensionCommandContext);
	expect(done).toHaveBeenCalledOnce();
});

test.each([
	["model", null],
	["thinking", false],
])(
	"non-string %s retains its role source and cannot fall through to the group",
	async (key, value) => {
		const raw = {
			...input,
			assignments: {
				project: {
					...sample.assignments.project,
					roles: { architect: { [String(key)]: value } },
				},
			},
		};
		const { response, status } = await cli(
			["resolve-launch"],
			JSON.stringify(raw),
		);
		expect(status).toBe(1);
		expect(response).toMatchObject({
			kind: "denied",
			[String(key)]: { value: null, source: "role", scope: "project" },
		});
		expect(response).not.toHaveProperty("actions");
	},
);

test("malformed catalog or assignments never opens an executable fallback", async () => {
	for (const raw of [
		{ ...input, catalog: null },
		{ ...input, assignments: { other: {} } },
		{ ...input, assignments: { project: [] } },
		{ ...input, assignments: { personal: { groups: null } } },
		{
			...input,
			assignments: { session: { roles: { architect: { extra: 1 } } } },
		},
	]) {
		const denied = await example.api.resolveLaunch(raw as Input);
		expect(denied.kind).toBe("denied");
		const menu = await example.menu(raw as Input, "en");
		expect(menu.response).toEqual(denied);
		expect(menu.component(vi.fn(), vi.fn()).render(38)).toContain(
			"Invalid request",
		);
	}
});
