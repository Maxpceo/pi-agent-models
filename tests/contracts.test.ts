import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { type Component, visibleWidth } from "@earendil-works/pi-tui";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import manifest from "../package.json" with { type: "json" };
import {
	type DiscoveryInput,
	type Input,
	preview,
	resolveLaunch,
} from "../src/startup/index.js";
import { wire as compose, registerMenu } from "../src/startup/wire.js";
import { mockFacts } from "./facts.js";
import sample from "./fixtures/architect.json" with { type: "json" };

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "contract-")));
const cwd = join(sandbox, "root");
mkdirSync(join(cwd, ".pi/agents"), { recursive: true });
beforeEach(() => {
	vi.stubEnv("HOME", sandbox);
	vi.stubEnv("PI_CODING_AGENT_DIR", join(sandbox, "profile"));
});
const views = new Set<() => void>();
function wire(...args: Parameters<typeof compose>) {
	const app = compose(...args);
	return {
		...app,
		async menu(...input: Parameters<typeof app.menu>) {
			const view = await app.menu(...input);
			views.add(view.dispose);
			return view;
		},
	};
}
afterEach(() => {
	for (const dispose of views) dispose();
	views.clear();
	vi.unstubAllEnvs();
});
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));
const input: Input = { ...sample, cwd, protocolVersion: 1 };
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
const example = wire(mockFacts(pair));
// Inspect content independently of the centered V2 border; geometry and ANSI
// assertions below use the unmodified Pi frames.
function content(lines: readonly string[]) {
	return lines.flatMap((line) => {
		const match = /^ *│ (.*) │ *$/.exec(line);
		if (!match)
			return line.trim() && !/^ *[╭╰]/.test(line) ? [line.trimEnd()] : [];
		return [
			(visibleWidth(line) >= 66 ? match[1]?.slice(1) : match[1])?.trimEnd() ??
				"",
		];
	});
}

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
test("without discovery, project and catalog are both required by TS and the executable", async () => {
	const { project, catalog, ...base } = input;
	for (const raw of [base, { ...base, project }, { ...base, catalog }]) {
		for (const [command, operation] of [
			["preview", preview],
			["resolve-launch", resolveLaunch],
		] as const) {
			const answer = await operation(raw as Input);
			expect(answer).toMatchObject({
				kind: "denied",
				reason: "Invalid request",
			});
			expect(answer).not.toHaveProperty("actions");
			const child = spawnSync(
				process.execPath,
				[manifest.bin["pi-agent-models"], command],
				{ input: JSON.stringify(raw), encoding: "utf8" },
			);
			expect(child.status).toBe(1);
			expect(child.stdout).toBe(`${JSON.stringify(answer)}\n`);
		}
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
	const facts = vi.fn(mockFacts(pair));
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
			[
				input.assignments,
				`${project} · ${lang === "ru" ? "Группа" : "Group"}: strong`,
			],
		] as const) {
			const menu = await example.menu({ ...input, assignments }, lang);
			const close = vi.fn(),
				redraw = vi.fn();
			const screen = menu.component(redraw, close);
			const lines = content(screen.render(38));
			expect(lines.join("\n")).toContain(`demo/alpha\n  ${source}`);
			expect(lines.join("\n")).toContain(`high\n  ${project} · ${role}`);
			screen.handleInput("\r");
			expect(content(screen.render(38))).not.toEqual(lines);
			screen.handleInput("\x1b");
			expect(content(screen.render(38))).toEqual(lines);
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
	expect(content(denied.render(38))).toContain("Invalid request");
	denied.handleInput("\r");
	expect(close).not.toHaveBeenCalled();
	denied.handleInput("\x1b");
	expect(close).toHaveBeenCalledOnce();
	expect(redraw).not.toHaveBeenCalled();
	const defaults = await wire().menu({ ...input, assignments: {} }, "en");
	const screen = defaults.component(vi.fn(), vi.fn());
	expect(
		content(screen.render(38)).filter((x) => x === "  Pi · No assignment"),
	).toHaveLength(2);
	screen.handleInput("z");
	expect(content(screen.render(38))).toContain("Thinking: Unknown");
});

test("draft refusal retains the current assignments", async () => {
	const raw = { ...input, draft: {} };
	expect(await example.api.resolveLaunch(raw)).toMatchObject({
		kind: "denied",
		...fields,
	});
});

test.each(["ru", "en"] as const)(
	"%s launch table keeps independent columns, selection and sources across resizes",
	async (lang) => {
		const ru = lang === "ru";
		const { role, ...base } = input;
		const { app } = editing();
		const menu = await app.menu(
			{
				...base,
				catalog: { [role]: "strong", "code-reviewer": "strong", solo: null },
				assignments: {
					project: sample.assignments.project,
					personal: { roles: { "code-reviewer": { model: "demo/beta" } } },
				},
			},
			lang,
		);
		let height = 27;
		const panel = menu.component(vi.fn(), vi.fn(), () => height);
		const frame = (width: number) => {
			const lines = content(panel.render(width));
			expect(lines.length).toBeLessThanOrEqual(height);
			for (const line of lines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			return lines;
		};
		const wide = frame(83);
		expect(wide[0]).toMatch(
			ru ? /^Агенты .*Tab Разделы$/ : /^Agents .*Tab Sections$/,
		);
		expect(visibleWidth(wide[0] ?? "")).toBe(73);
		const labels = wide.findIndex((x) => x.includes("Thinking"));
		const col = 27,
			thinking = 51;
		expect(wide[labels]?.slice(col, thinking).trim()).toBe(
			ru ? "Модель" : "Model",
		);
		expect(wide[labels]?.slice(thinking)).toBe("Thinking");
		const group = ru ? "Проект · Группа: strong" : "Project · Group: strong",
			personal = ru ? "Мои настройки · Роль" : "Personal · Role",
			owner = ru ? "Проект · Роль" : "Project · Role";
		for (const [index, [who, model, level, from, source]] of [
			[
				ru ? "  ▾ strong · 2 агента" : "  ▾ strong · 2 agents",
				pair.model,
				"low",
				group,
				group,
			],
			["›   architect", pair.model, "high ◆", group, owner],
			["code-reviewer", "demo/beta ◆", "low", personal, group],
		].entries()) {
			const at = wide.findIndex((x) => x.includes(who ?? ""));
			expect(at).toBeGreaterThan(labels);
			expect(wide[at]?.slice(0, col).trim()).toContain(who?.trim());
			expect(wide[at]?.slice(col, thinking).trimEnd()).toBe(model);
			expect(wide[at]?.slice(thinking)).toBe(level);
			expect(wide[at + 1]?.slice(col, thinking).trimEnd()).toBe(from);
			expect(
				wide[at + 1]?.slice(thinking) +
					(index === 0 || index === 2
						? (wide[at + 2]?.slice(thinking) ?? "")
						: ""),
			).toBe(source);
		}
		expect(wide.join("")).toContain(ru ? "Без группы · 1" : "Ungrouped · 1");
		expect(wide.some((x) => x.includes("──"))).toBe(true);
		await panel.handleInput("\x1b[B");
		const narrow = frame(38);
		const at = narrow.indexOf("›   code-reviewer");
		expect(at).toBeGreaterThan(0);
		expect(narrow[at + 1]).toMatch(/^ {2}demo\/beta ◆ +low$/);
		expect(narrow.join("")).toContain(personal);
		expect(narrow.join("")).toContain(group);

		for (height of [7, 12, 27])
			for (const width of [8, 24, 37, 38, 60, 72, 83, 120]) frame(width);
		expect(frame(83).join("\n")).toContain("›   code-reviewer");
		await panel.handleInput("\x1b[D");
		expect(frame(83).join("\n")).toMatch(
			/› ▸ strong · 2 (agents|агента) +demo\/alpha +low/,
		);
	},
);

test("decomposed accents preserve both column offsets and the typed query tail", async () => {
	const { role, ...base } = input;
	const name = "cafe\u0301";
	const model = "demo/cafe\u0301";
	const view = await wire().menu(
		{
			...base,
			catalog: { [name]: "strong" },
			assignments: {
				project: { groups: { strong: { model, thinking: "low" } } },
			},
		},
		"en",
	);
	const panel = view.component(vi.fn(), vi.fn());
	const row =
		panel
			.render(83)
			.find((line) => line.includes(name) && line.includes("›")) ?? "";
	expect(row).toContain(model);
	expect(visibleWidth(row.slice(0, row.indexOf(model)))).toBe(32);
	expect(visibleWidth(row.slice(0, row.indexOf("low")))).toBe(56);
	panel.handleInput(`${"x".repeat(60)}-last${name}`);
	const line =
		content(panel.render(38)).find((line) => line.startsWith("⌕")) ?? "";
	expect(line).toMatch(/…x+-lastcafé▏$/);
	expect(visibleWidth(line)).toBe(33);
});

test.each(["ru", "en"] as const)(
	"%s compact conflict preserves focused group and folded query",
	async (lang) => {
		const { app } = editing();
		const root = mkdtempSync(join(sandbox, "compact-group-"));
		const dir = join(root, ".pi/agents");
		mkdirSync(dir, { recursive: true });
		for (const id of ["writer", "duplicate-1", "duplicate-2"]) {
			const name = id === "writer" ? id : "duplicate";
			writeFileSync(
				join(dir, `${id}.md`),
				`---\nname: ${name}\ndescription: valid\ngroup: strong\n---`,
			);
		}
		const menu = await app.menu(
			{
				protocolVersion: 1,
				discovery: true,
				cwd: root,
				user: "demo",
				session: "sample",
				assignments: input.assignments,
			},
			lang,
		);
		let height = 8;
		const panel = menu.component(vi.fn(), vi.fn(), () => height);
		await panel.handleInput("wri");
		await panel.handleInput("\x1b[A");
		const frame = (width: number) => {
			const lines = content(panel.render(width));
			expect(lines.length).toBeLessThanOrEqual(height);
			for (const line of lines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			const text = lines.join("\n");
			expect(text.match(/›/g)).toHaveLength(1);
			expect(text).toContain("⌕ wri▏");
			return text;
		};
		expect(frame(35)).toContain("› ▾ strong · 1 / 1");
		expect(frame(35)).toContain(
			lang === "ru" ? "Конфликт имён" : "Name conflict",
		);
		await panel.handleInput("\x1b[D");
		height = 5;
		expect(frame(35)).toContain("› ▸ strong · 1 / 1");
		expect(frame(38)).toContain(
			lang === "ru" ? "Конфликт имён" : "Name conflict",
		);
		height = 6;
		expect(frame(38)).toContain("› ▸ strong · 1 / 1");
		height = 3;
		expect(frame(83)).toContain("› ▸ strong · 1 / 1");
	},
);

test("short wide lists prioritize column labels and complete records over decoration", async () => {
	const { role, ...base } = input;
	const { app } = editing();
	let height = 6;
	const view = await app.menu(
		{ ...base, catalog: { [role]: "strong", second: "strong" } },
		"en",
	);
	const panel = view.component(vi.fn(), vi.fn(), () => height);
	expect(content(panel.render(83))[0]).toMatch(
		/^ {2}Groups and agents +Model +Thinking$/,
	);
	height = 18;
	const lines = content(panel.render(83));
	expect(panel.render(83)).toHaveLength(height);
	expect(lines.join("\n")).toContain("second");
	expect(lines.join("\n")).toContain("──");
});

test.each(["ru", "en"] as const)(
	"%s compact group names cannot mimic role inheritance",
	async (lang) => {
		const { role, ...base } = input;
		const ru = lang === "ru";
		const owner = ru ? "Роль" : "Role";
		const group = `${owner} · Pi`;
		const menu = await example.menu(
			{
				...base,
				catalog: { [role]: group },
				assignments: {
					project: {
						groups: { [group]: { model: pair.model, thinking: "low" } },
						roles: { [role]: { thinking: "pi" } },
					},
				},
			},
			lang,
		);
		const lines = content(menu.component(vi.fn(), vi.fn()).render(48)).join(
			"\n",
		);
		expect(lines).toContain(
			`${ru ? "Проект · Группа" : "Project · Group"}: ${group}`,
		);
		expect(lines).toContain(`${ru ? "Проект" : "Project"} · ${owner} · Pi`);
	},
);

test("long selected model keeps its check and cursor when scrolled without color", async () => {
	const id = `demo/${"x".repeat(410)}-last`;
	const app = wire(mockFacts({ model: id, thinking: "off" }), async () => [id]);
	const { press, frame } = terminal(
		await app.menu(
			{
				...input,
				assignments: { personal: { roles: { architect: { model: id } } } },
			},
			"en",
		),
		38,
		12,
	);
	const top = await press(enter, "m");
	expect(top).toContain("› ✓ demo/");
	expect(top).toContain("PgUp/PgDn");
	for (let i = 0; i < 10; i++) await press(pgDown);
	expect(frame()).toContain("-last");
	expect(frame()).toContain("Enter Show focus");
	expect(await press(enter)).toBe(top);
	expect(await press(`${"x".repeat(60)}-last`)).toMatch(/…x+-last▏/);
});
test("Pi theme styles the active row and secondary sources after layout", async () => {
	const { role: _, ...list } = input;
	const menu = await wire().menu(list, "en");
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	registerMenu({ registerCommand }, async () => menu);
	const command = registerCommand.mock.calls[0];
	if (!command) throw Error("Missing command");
	const theme = {
		fg: vi.fn((token: string, text: string) => {
			const colors: Record<string, number> = {
				accent: 35,
				muted: 90,
				success: 32,
				customMessageLabel: 34,
				mdLink: 33,
			};
			return `\x1b[${colors[token] ?? 36}m${text}\x1b[39m`;
		}),
		bg: vi.fn((_token: string, text: string) => `\x1b[44m${text}\x1b[49m`),
		bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
	};
	const custom = async (factory: (...args: unknown[]) => Component) => {
		const screen = factory(
			{ requestRender: vi.fn(), terminal: { rows: 21 } },
			theme,
			null,
			vi.fn(),
		);
		await vi.waitFor(() =>
			expect(screen.render(83).join("")).toContain("architect"),
		);
		const plain = menu.component(vi.fn(), vi.fn(), () => 21);
		for (const width of [83, 38]) {
			const lines = screen.render(width);
			expect(lines.map(stripVTControlCharacters)).toEqual(plain.render(width));
			for (const line of lines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
		const styled = screen.render(83).join("\n");
		expect(styled).toContain("\x1b[48;2;26;59;61m");
		expect(styled).toContain("\x1b[38;2;120;234;208m\x1b[1m›   architect");
		expect(styled).toContain("\x1b[38;2;255;210;138m");
		expect(styled).toContain("\x1b[38;2;165;175;195m");
		expect(styled).toContain("\x1b[48;2;19;23;32m  \x1b[48;2;19;23;32m");
		const { app } = editing();
		for (const lang of ["ru", "en"] as const) {
			const mixed = await app.menu(
				{
					...list,
					catalog: { architect: "strong", review: "strong" },
					assignments: {
						...list.assignments,
						session: { roles: { architect: { model: "demo/beta" } } },
						personal: { roles: { review: { thinking: "high" } } },
					},
				},
				lang,
			);
			const panel = mixed.component(
				vi.fn(),
				vi.fn(),
				() => 30,
				theme as unknown as Parameters<typeof mixed.component>[3],
			);
			const ru = lang === "ru";
			const view = (width: number) =>
				content(panel.render(width).map(stripVTControlCharacters)).join("\n");
			const wide = view(83);
			expect(wide).toContain(
				ru ? "Проект · Группа: strong" : "Project · Group: strong",
			);
			expect(wide).toContain(ru ? "Эта сессия · Роль" : "Session · Role");
			expect(wide).toContain(ru ? "Мои настройки · Роль" : "Personal · Role");
			expect(wide).toContain("demo/beta ◆");
			expect(view(38)).toMatch(
				ru
					? /Модель +Эта сессия · Роль\nThinking +Проект · Роль/
					: /Model +Session · Role\nThinking +Project · Role/,
			);
			await panel.handleInput("\r");
			expect(view(83)).toContain(ru ? "Сейчас" : "Current");
			expect(view(83)).toContain(ru ? "› Модель" : "› Model");
			await panel.handleInput("t");
			await panel.handleInput("\x1b[F");
			await panel.handleInput("\r");
			expect(view(83)).toContain(ru ? "После сохранения" : "After saving");
			expect(view(83)).toContain(ru ? "Черновик" : "Draft");
			panel.dispose();
		}
	};
	await command[1].handler("", {
		ui: { custom },
	} as unknown as ExtensionCommandContext);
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
		expect(content(screen.render(38)).join(" ")).toContain("Loading");
		await vi.waitFor(() =>
			expect(content(screen.render(38))).toContain("Model: demo/alpha"),
		);
		requestRender.mockClear();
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

test("the registered command uses terminal height when navigating a group", async () => {
	const { role, ...base } = input;
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	registerMenu({ registerCommand }, () =>
		example.menu(
			{
				...base,
				catalog: { [role]: "strong", second: "strong", third: "strong" },
			},
			"en",
		),
	);
	const command = registerCommand.mock.calls[0];
	if (!command) throw Error("Missing command");
	const custom = async (
		factory: (
			tui: unknown,
			theme: unknown,
			keys: unknown,
			done: () => void,
		) => Component,
	) => {
		const screen = factory(
			{ requestRender: vi.fn(), terminal: { rows: 17 } },
			null,
			null,
			vi.fn(),
		);
		await vi.waitFor(() =>
			expect(content(screen.render(38))).toContain("›   architect"),
		);
		screen.handleInput?.("\x1b[B");
		screen.handleInput?.("\x1b[B");
		const lines = content(screen.render(38));
		expect(lines.length).toBeLessThanOrEqual(17);
		expect(lines).toContain("  ▾ strong · 3 agents");
		expect(lines).toContain("›   third");
	};
	await command[1].handler("", {
		ui: { custom },
	} as unknown as ExtensionCommandContext);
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
		expect(content(menu.component(vi.fn(), vi.fn()).render(38))).toContain(
			"Invalid request",
		);
	}
});

test("a replacement map never reads or validates the unused personal catalog directory", async () => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "personal-")));
	try {
		const cwd = join(home, "project");
		const profile = join(cwd, ".pi/agents");
		mkdirSync(profile, { recursive: true });
		writeFileSync(
			join(cwd, ".pi/agent-models.json"),
			JSON.stringify(emptyPersonal),
		);
		vi.stubEnv("HOME", home);
		vi.stubEnv("PI_CODING_AGENT_DIR", profile);
		const list = {
			protocolVersion: 1,
			discovery: true,
			cwd,
			user: "demo",
			session: "sample",
			assignments: {},
			catalog: { manual: null },
		} as const;
		expect((await example.menu(list, "en")).response).toMatchObject({
			kind: "list",
			groups: [{ roles: [{ role: "manual" }] }],
		});
		expect(
			await example.api.resolveLaunch({ ...list, role: "manual" }),
		).toMatchObject({ kind: "allowed", role: "manual" });
	} finally {
		vi.unstubAllEnvs();
		rmSync(home, { recursive: true, force: true });
	}
});
test("discovery via menu, package and executable uses declared membership and reports ambiguity in either order", async () => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "contracts-")));
	try {
		vi.stubEnv("HOME", home);
		vi.stubEnv("PI_CODING_AGENT_DIR", join(home, "profile"));
		const cwd = join(home, "project/sub"),
			dir = join(home, "project/.pi/agents");
		mkdirSync(dir, { recursive: true });
		mkdirSync(cwd);
		const data: DiscoveryInput = {
			protocolVersion: 1,
			discovery: true,
			cwd,
			session: "sample",
			user: "demo",
			role: "architect",
			assignments: {
				project: {
					...sample.assignments.project,
					roles: {
						...sample.assignments.project.roles,
						stale: { thinking: "high" },
					},
				},
			},
		};
		const { role, ...list } = data;
		const executable = (
			command: string,
			request: DiscoveryInput,
			expected: unknown,
		) => {
			const child = spawnSync(
				process.execPath,
				[resolve(manifest.bin["pi-agent-models"]), command],
				{
					cwd,
					input: JSON.stringify(request),
					encoding: "utf8",
					env: {
						HOME: home,
						PI_CODING_AGENT_DIR: join(home, "profile"),
						PATH: process.env.PATH,
					},
				},
			);
			expect(child.stdout).toBe(`${JSON.stringify(expected)}\n`);
			return child.status;
		};
		const file = (name: string, group: string) =>
			writeFileSync(
				join(dir, name),
				`---\nname: architect\ndescription: example\ngroup: ${group}\n---`,
			);
		file("helper.md", "strong");
		for (const catalog of [{ manual: null }, {}]) {
			const request = { ...data, catalog };
			const answer = await example.api.resolveLaunch(request);
			expect(answer).toMatchObject({
				kind: "denied",
				reason: "Unknown launch name",
			});
			expect(answer).not.toHaveProperty("actions");
			expect(executable("resolve-launch", request, answer)).toBe(1);
		}
		writeFileSync(join(dir, "broken.md"), "no frontmatter");
		const view = await wire().menu(list, "en");
		const compact = view.component(vi.fn(), vi.fn(), () => 7);
		compact.handleInput("arch");
		const wide = content(compact.render(83));
		expect(wide).toHaveLength(7);
		expect(wide.join("\n")).toContain("Invalid description: broken.md");
		expect(wide.join("\n")).toContain("⌕ arch▏");
		expect(wide.join("\n").match(/Launch not verified/g)).toHaveLength(2);
		expect(wide).toContainEqual(
			expect.stringMatching(/^ {2}▾ strong · 1 \/ 1 +demo\/alpha +low$/),
		);
		expect(wide).toContainEqual(
			expect.stringMatching(/^› {3}architect +demo\/alpha +high ◆$/),
		);
		for (const line of wide) expect(visibleWidth(line)).toBeLessThanOrEqual(83);
		const summary = await preview(data);
		expect(summary).toMatchObject({ kind: "preview", role, current: fields });
		expect((await wire().menu(data, "en")).response).toEqual(summary);
		expect(view.response).toMatchObject({
			kind: "list",
			malformed: ["broken.md"],
			groups: [{ roles: [{ role, current: fields }] }],
		});
		for (const lang of ["ru", "en"] as const) {
			const single = (await wire().menu(data, lang)).component(
				vi.fn(),
				vi.fn(),
			);
			const owner =
				lang === "ru"
					? "  Проект · Группа: strong"
					: "  Project · Group: strong";
			expect(content(single.render(38))).toContain(owner);
			single.handleInput("\r");
			expect(content(single.render(38))).toContain(owner);
			const screen = (await wire().menu(list, lang)).component(
				vi.fn(),
				vi.fn(),
				() => 30,
			);
			const lines = content(screen.render(38));
			expect(lines).toContain(
				`${lang === "ru" ? "Ошибка описания" : "Invalid description"}: broken.md`,
			);
			expect(lines).toContain("›   architect");
			const warning =
				lang === "ru" ? "Запуск не подтверждён" : "Launch not verified";
			expect.soft(lines.filter((line) => line === warning)).toHaveLength(2);
			screen.handleInput("\r");
			expect(content(screen.render(38))).toContain(warning);
		}
		const unsafe = join(dir, "a\nb.md");
		writeFileSync(unsafe, "broken");
		const notices = (await wire().menu(list, "en"))
			.component(vi.fn(), vi.fn())
			.render(38);
		expect.soft(content(notices)).toContain("Invalid description: a?b.md");
		rmSync(unsafe);
		for (let i = 0; i < 20; i++)
			writeFileSync(join(dir, `invalid-${i}-${"x".repeat(60)}.md`), "bad");
		const crowded = content(
			(await wire().menu(list, "en"))
				.component(vi.fn(), vi.fn(), () => 20)
				.render(38),
		);
		const crowdedWide = (await wire().menu(list, "en")).component(
			vi.fn(),
			vi.fn(),
			() => 10,
		);
		crowdedWide.handleInput("arch");
		const top = content(crowdedWide.render(83)).filter(
			(x) => !x.includes("──") && !x.includes("Next launch"),
		);
		expect(top[0]).toContain("⌕ arch▏");
		expect(top[1]).toContain("Invalid description: broken.md");
		expect(top[1]).toContain("Hidden: 20");
		expect(top[2]).toMatch(/^ {2}Groups and agents +Model +Thinking$/);
		expect(crowded.length).toBeLessThanOrEqual(20);
		expect(crowded).toContain("  ▾ strong · 1 agent");
		expect(crowded).toContain("›   architect");
		expect(crowded.join(" ")).toContain("Invalid description");
		expect(crowded[0]).toMatch(/^Agents +Tab Sections$/);
		for (const lang of ["en", "ru"] as const) {
			const screen = (await wire().menu(list, lang)).component(
				vi.fn(),
				vi.fn(),
				() => 17,
			);
			screen.handleInput("arch");
			const lines = content(screen.render(38));
			expect(lines).toContainEqual(expect.stringMatching(/^⌕ arch▏$/));
			const count = lines.filter((line) =>
				line.startsWith(
					lang === "ru" ? "Ошибка описания:" : "Invalid description:",
				),
			).length;
			expect
				.soft(lines)
				.toContain(
					(lang === "ru" ? "Скрыто сообщений: " : "Hidden notices: ") +
						(21 - count),
				);
			expect(lines).toContain("›   architect");
			expect(lines.length).toBeLessThanOrEqual(17);
			screen.handleInput("\x15");
			expect(content(screen.render(38))).toContain(
				lang === "ru" ? "  ▾ strong · 1 агент" : "  ▾ strong · 1 agent",
			);
			const narrow = (await wire().menu(list, lang))
				.component(vi.fn(), vi.fn(), () => 25)
				.render(18);
			const visible = content(narrow).filter((line) =>
				line.startsWith(lang === "ru" ? "Ошибка" : "Invalid"),
			).length;
			expect
				.soft(
					content(narrow).some(
						(line) =>
							line.startsWith(lang === "ru" ? "Скрыто" : "Hidden") &&
							line.endsWith(`: ${21 - visible}`),
					),
				)
				.toBe(true);
		}
		expect(executable("preview", data, summary)).toBe(0);
		const draft = {
			...data,
			draft: {
				personal: {
					groups: { strong: { model: "demo/beta" } },
					roles: { architect: { thinking: "off" } },
				},
			},
		};
		const comparison = await preview(draft);
		expect(comparison).toMatchObject({
			kind: "preview",
			role,
			current: fields,
			proposed: {
				model: {
					scope: "personal",
					source: "group",
					value: "demo/beta",
					preset: null,
				},
				thinking: {
					scope: "personal",
					source: "role",
					value: "off",
					preset: null,
				},
			},
		});
		expect(executable("preview", draft, comparison)).toBe(0);
		for (const unknown of ["helper", "stale"])
			expect(await resolveLaunch({ ...data, role: unknown })).toMatchObject({
				kind: "denied",
				reason: "Unknown launch name",
			});
		const facts = vi.fn(mockFacts(sample.assignments.project.groups.strong));
		const bound = wire(facts);
		for (const [a, b] of [
			["strong", "other"],
			["other", "strong"],
			["strong", "strong"],
		] as const) {
			file("helper.md", a);
			file("second.md", b);
			const answer = await bound.api.resolveLaunch(data);
			expect(answer).toMatchObject({
				kind: "denied",
				reason: "Ambiguous launch name",
				role,
			});
			expect(answer).not.toHaveProperty("actions");
			expect((await bound.menu(list, "en")).response).toMatchObject({
				groups: [],
				conflicts: [role],
			});
			expect((await bound.menu(data, "en")).response).toEqual(answer);
			expect(await resolveLaunch(data)).toEqual(answer);
			expect(executable("resolve-launch", data, answer)).toBe(1);
		}
		expect(facts).not.toHaveBeenCalled();
		writeFileSync(
			join(dir, "review.md"),
			"---\nname: review\ndescription: valid\ngroup: strong\n---",
		);
		const unique = { ...data, role: "review" };
		expect(await bound.api.preview(unique)).toMatchObject({
			kind: "preview",
			role: "review",
		});
		expect(await bound.api.resolveLaunch(unique)).toMatchObject({
			kind: "allowed",
			role: "review",
		});
		expect(await bound.api.resolveLaunch(data)).toMatchObject({
			kind: "denied",
			reason: "Ambiguous launch name",
		});
		for (const lang of ["ru", "en"] as const) {
			const conflict = lang === "ru" ? "Конфликт имён" : "Name conflict";
			const card = (await wire().menu(data, lang)).component(vi.fn(), vi.fn());
			expect(content(card.render(38))).toContain(`${conflict}: architect`);
			const mixed = await wire().menu(list, lang);
			for (const height of [12, 13, 14, 15, 16]) {
				const screen = mixed.component(vi.fn(), vi.fn(), () => height);
				for (const query of ["", "rev"]) {
					if (query) screen.handleInput(query);
					const lines = content(screen.render(38));
					const text = lines.join("\n");
					expect.soft(text).toContain(conflict);
					expect.soft(text).toContain("›   review");
					if (query) expect.soft(text).toContain("⌕ rev▏");
					const visible = lines.filter(
						(line) =>
							line.startsWith(`${conflict}:`) ||
							line.startsWith(
								lang === "ru" ? "Ошибка описания:" : "Invalid description:",
							),
					).length;
					expect(text).toContain(
						`${lang === "ru" ? "Скрыто сообщений" : "Hidden notices"}: ${22 - visible}`,
					);
					expect(lines.length).toBeLessThanOrEqual(height);
					for (const line of lines)
						expect(visibleWidth(line)).toBeLessThanOrEqual(38);
				}
			}
			const short = content(
				(await wire().menu(list, lang))
					.component(vi.fn(), vi.fn(), () => 12)
					.render(38),
			);
			expect
				.soft(short[0])
				.toContain(lang === "ru" ? "Конфликт имён" : "Name conflict");
			expect(short).toContain(
				lang === "ru" ? "  ▾ strong · 1 агент" : "  ▾ strong · 1 agent",
			);
			expect(short).toContain("›   review");
			expect(short.length).toBeLessThanOrEqual(12);
			const lines = content(
				(await wire().menu(list, lang))
					.component(vi.fn(), vi.fn(), () => 17)
					.render(38),
			);
			expect(lines.length).toBeLessThanOrEqual(17);
			expect
				.soft(lines)
				.toContain(
					`${lang === "ru" ? "Конфликт имён" : "Name conflict"}: architect`,
				);
			expect(lines).toContain(
				lang === "ru" ? "  ▾ strong · 1 агент" : "  ▾ strong · 1 agent",
			);
			expect(lines).toContain("›   review");
			expect(lines.at(-1)).toContain(
				lang === "ru" ? "Esc Закрыть" : "Esc Close",
			);
		}
	} finally {
		vi.unstubAllEnvs();
		rmSync(home, { force: true, recursive: true });
	}
}, 15000);

test.each(["ru", "en"] as const)(
	"group list, independent differences, selection, filter, reset and loading states in %s",
	async (lang) => {
		const ru = lang === "ru";
		const { role, ...base } = input;
		const request = {
			...base,
			catalog: { solo: null, architect: "strong", "Code-Review": "strong" },
			assignments: {
				project: {
					...sample.assignments.project,
					roles: {
						architect: { model: "demo/alpha", thinking: "high" },
						"Code-Review": { model: "demo/beta", thinking: "low" },
					},
				},
			},
		};
		const { menu } = wire();
		const close = vi.fn();
		const screen = (await menu(request, lang)).component(vi.fn(), close);
		const lines = () => content(screen.render(38));
		const initial = lines();
		expect(initial).toContain(
			ru ? "  ▾ strong · 2 агента" : "  ▾ strong · 2 agents",
		);
		expect(initial.at(-1)).toContain(ru ? "Esc Закрыть" : "Esc Close");
		expect(initial.join("")).toContain(ru ? "Без группы · 1" : "Ungrouped · 1");
		expect(
			initial.indexOf(ru ? "  ▾ strong · 2 агента" : "  ▾ strong · 2 agents"),
		).toBeLessThan(initial.indexOf("›   architect"));
		expect(
			initial.filter(
				(x) =>
					x.includes(" ◆") &&
					!x.includes("Differs") &&
					!x.includes("Отличается"),
			),
		).toEqual([
			"  demo/alpha                high ◆",
			"  demo/beta ◆                  low",
		]);
		screen.handleInput("\x1b[B");
		screen.handleInput("\r");
		expect(lines()).toContain(`${ru ? "Агент" : "Agent"}: Code-Review`);
		screen.handleInput("\x1b");
		screen.handleInput("\x1b[A");
		expect(lines()).toEqual(initial);
		for (const key of "rev co") screen.handleInput(key);
		expect(lines()).toContain("  ▾ strong · 1 / 2");
		expect(lines()).toContain("›   Code-Review");
		expect(lines().join(" ")).not.toContain(role);
		expect(lines()).toContain("  demo/alpha                   low");
		screen.handleInput("\r");
		expect(lines()).toContain(`${ru ? "Агент" : "Agent"}: Code-Review`);
		screen.handleInput("\x1b");
		expect(lines()).toContain("  ▾ strong · 1 / 2");
		screen.handleInput("z");
		expect(lines()).toContain(ru ? "Нет совпадений" : "No matches");
		screen.handleInput("\x7f");
		expect(lines()).toContain("›   Code-Review");
		screen.handleInput("\x15");
		expect(lines()).toEqual(initial);
		screen.handleInput("\x1b");
		expect(close).toHaveBeenCalledOnce();
		const empty = await menu({ ...request, catalog: {} }, lang);
		expect(content(empty.component(vi.fn(), vi.fn()).render(38))).toContain(
			ru ? "Агенты не найдены" : "No agents found",
		);
	},
);

test("a broken directory is not an empty catalog, and an explicit map replaces it without reading it", async () => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "replace-")));
	try {
		vi.stubEnv("HOME", home);
		vi.stubEnv("PI_CODING_AGENT_DIR", join(home, "profile"));
		const cwd = join(home, "project");
		const pi = join(cwd, ".pi");
		mkdirSync(pi, { recursive: true });
		writeFileSync(join(pi, "agent-models.json"), JSON.stringify(emptyPersonal));
		writeFileSync(join(pi, "agents"), "invalid");
		const list = {
			discovery: true,
			cwd,
			protocolVersion: 1,
			user: "demo",
			session: "sample",
			assignments: {},
		} as const;
		const facts = vi.fn(mockFacts(pair));
		const { menu, api } = wire(facts);
		for (const lang of ["ru", "en"] as const) {
			const view = await menu(list, lang);
			expect(view.response).toMatchObject({
				kind: "denied",
				reason: "Catalog read failed",
			});
			expect(content(view.component(vi.fn(), vi.fn()).render(38))).toContain(
				lang === "ru" ? "Ошибка чтения каталога" : "Catalog read failed",
			);
		}
		expect(facts).not.toHaveBeenCalled();
		const explicit = { ...list, catalog: { manual: null } };
		expect((await menu(explicit, "en")).response).toMatchObject({
			kind: "list",
			groups: [{ name: null, roles: [{ role: "manual" }] }],
		});
		expect(
			await api.resolveLaunch({ ...explicit, role: "manual" }),
		).toMatchObject({ kind: "allowed", role: "manual" });
	} finally {
		vi.unstubAllEnvs();
		rmSync(home, { recursive: true, force: true });
	}
});
test.each(["ru", "en"] as const)(
	"%s distinguishes a group named Role and warns on its own unverified pair",
	async (lang) => {
		const { role, ...base } = input;
		const ru = lang === "ru";
		const name = ru ? "Роль" : "Role";
		const warning = ru ? "Запуск не подтверждён" : "Launch not verified";
		const { menu } = wire(async (actions, context) =>
			context.role ? mockFacts(pair)(actions, context) : null,
		);
		const view = await menu(
			{
				...base,
				catalog: { [role]: name },
				assignments: {
					project: {
						groups: { [name]: { model: pair.model } },
						roles: { [role]: { thinking: "high" } },
					},
				},
			},
			lang,
		);
		expect(view.response).toMatchObject({
			groups: [{ header: { reason: "Unverified child pair" } }],
		});
		const lines = content(view.component(vi.fn(), vi.fn()).render(38));
		expect.soft(lines.indexOf(warning)).toBeGreaterThan(0);
		expect(lines.indexOf(warning)).toBeLessThan(lines.indexOf("›   architect"));
		expect(lines.slice(lines.indexOf("›   architect"))).not.toContain(warning);
		const scope = ru ? "Проект" : "Project";
		expect(lines.join("")).toContain(
			`${scope} · ${ru ? "Группа" : "Group"}: ${name}`,
		);
		expect(lines.join("")).toContain(`${scope} · ${name}`);
	},
);
test.each(["ru", "en"] as const)(
	"%s preserves an invalid group diagnosis when a role exception is valid",
	async (lang) => {
		const { role, ...base } = input;
		const view = await example.menu(
			{
				...base,
				assignments: {
					project: {
						groups: { strong: { model: "bad" } },
						roles: { [role]: pair },
					},
				},
			},
			lang,
		);
		const lines = content(view.component(vi.fn(), vi.fn()).render(38));
		const at = lines.indexOf(`›   ${role}`);
		expect(at).toBeGreaterThan(0);
		expect(lines[at - 1]).toBe(
			lang === "ru" ? "Неверная модель" : "Invalid model",
		);
		expect(lines.slice(at)).not.toContain(
			lang === "ru" ? "Запуск не подтверждён" : "Launch not verified",
		);
	},
);
test("unknown values on either side cannot establish a difference", async () => {
	const { role, ...base } = input;
	const view = await wire().menu(
		{
			...base,
			assignments: {
				project: {
					groups: { strong: { model: pair.model } },
					roles: { [role]: { model: "pi", thinking: "high" } },
				},
			},
		},
		"en",
	);
	expect(
		view
			.component(vi.fn(), vi.fn())
			.render(38)
			.filter(
				(x) =>
					x.includes(" ◆") &&
					!x.includes("Differs") &&
					!x.includes("Отличается"),
			),
	).toEqual([]);
});
test.each(["ru", "en"] as const)(
	"top-level Esc closes denied, empty and unmatched %s lists",
	async (lang) => {
		const { role, ...base } = input;
		const hint = lang === "ru" ? "Esc Закрыть" : "Esc Close";
		for (const request of [
			{ ...input, role: "missing" },
			{ ...base, catalog: {} },
			base,
		]) {
			const close = vi.fn();
			const screen = (await example.menu(request, lang)).component(
				vi.fn(),
				close,
			);
			if (request === base) screen.handleInput("z");
			if (request === base) {
				expect(content(screen.render(38)).join("")).toContain(
					lang === "ru" ? "Esc Очистить" : "Esc Clear",
				);
				screen.handleInput("\x1b");
				expect(close).not.toHaveBeenCalled();
			}
			expect(content(screen.render(38)).join("")).toContain(hint);
			screen.handleInput("\x1b");
			expect(close).toHaveBeenCalledOnce();
		}
	},
);
test.each(["ru", "en"] as const)(
	"%s active filter takes priority over a wrapped launch name",
	async (lang) => {
		const { role, ...base } = input;
		const view = await wire().menu(
			{ ...base, catalog: { ["a".repeat(154)]: "strong" } },
			lang,
		);
		const screen = view.component(vi.fn(), vi.fn(), () => 17);
		screen.handleInput("a");
		const lines = content(screen.render(38));
		expect(lines).toContainEqual(expect.stringMatching(/^⌕ a▏$/));
		expect(lines.length).toBeLessThanOrEqual(17);
	},
);
test.each(["ru", "en"] as const)(
	"%s compact sources keep explicit inheritance in list and details",
	async (lang) => {
		const { role, ...base } = input;
		const group = "g".repeat(300);
		const view = await example.menu(
			{
				...base,
				catalog: { [role]: group },
				assignments: {
					project: { groups: { [group]: { model: "pi", thinking: "high" } } },
				},
			},
			lang,
		);
		const screen = view.component(vi.fn(), vi.fn(), () => 17);
		for (const details of [false, true]) {
			if (details) screen.handleInput("\r");
			const lines = content(screen.render(38));
			const source = lines.findIndex((x) => x.endsWith("… · Pi"));
			expect(source).toBeGreaterThan(0);
			expect(lines.filter((x) => x.endsWith("… · Pi"))).toHaveLength(1);
			if (details) {
				expect(lines[source - 1]).toBe(
					lang === "ru" ? "Модель: demo/alpha" : "Model: demo/alpha",
				);
			} else {
				expect(lines[source - 1]).toMatch(
					lang === "ru"
						? /^Модель +Проект · Группа: g/
						: /^Model +Project · Group: g/,
				);
				expect(lines[source + 1]).toMatch(/^Thinking +/);
				expect(lines.filter((x) => x.includes("demo/alpha"))).toHaveLength(2);
			}
			for (const line of lines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(38);
		}
	},
);
test.each(["ru", "en"] as const)(
	"%s long identifiers preserve selection, sources and warnings",
	async (lang) => {
		const name = `agent-${"a".repeat(300)}`,
			group = `team-${"g".repeat(300)}`;
		const { role, ...base } = input;
		const view = await wire().menu(
			{
				...base,
				catalog: { [name]: group },
				assignments: { project: { groups: { [group]: pair } } },
			},
			lang,
		);
		expect(view.response).toMatchObject({
			groups: [{ name: group, roles: [{ role: name }] }],
		});
		const screen = view.component(vi.fn(), vi.fn(), () => 17);
		for (const details of [false, true]) {
			if (details) screen.handleInput("\r");
			const lines = content(screen.render(38));
			expect(lines.length).toBeLessThanOrEqual(17);
			expect
				.soft(lines.some((x) => x.includes("agent-") && x.endsWith("…")))
				.toBe(true);
			expect
				.soft(
					lines.some((x) =>
						x.includes(
							lang === "ru"
								? "Проект · Группа: team-"
								: "Project · Group: team-",
						),
					),
				)
				.toBe(true);
			expect
				.soft(lines.join("\n"))
				.toMatch(details ? /Thinking: high/ : /demo\/alpha +high/);
			expect
				.soft(lines)
				.toContain(
					lang === "ru" ? "Запуск не подтверждён" : "Launch not verified",
				);
			expect.soft(lines.at(-1)).toContain("Esc");
			if (!details)
				expect
					.soft(
						lines.some(
							(x) =>
								x.trimStart().startsWith("▾ team-") && x.includes("… · 1 "),
						),
					)
					.toBe(true);
		}
	},
);
test.each([
	"＋".repeat(32),
	"設計".repeat(13),
	"កាា".repeat(15),
	"🧑‍🎨".repeat(26),
])(
	"38 terminal cells: wide launch name %s wraps without hiding the selection or group",
	async (wide) => {
		const { role, ...base } = input;
		const view = await example.menu(
			{ ...base, catalog: { [role]: "strong", [wide]: "strong" } },
			"en",
		);
		const screen = view.component(vi.fn(), vi.fn(), () => 17);
		screen.handleInput("\x1b[B");
		for (const key of ["", "\r", "\x1b", wide]) {
			if (key) screen.handleInput(key);
			const raw = screen.render(38);
			for (const line of raw)
				expect(visibleWidth(line)).toBeLessThanOrEqual(38);
			const lines = content(raw);
			expect(lines.length).toBeLessThanOrEqual(17);
			for (const line of lines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(38);
			expect(lines.join("")).toContain(
				`${key === "\r" ? "Agent:" : "›  "} ${wide}`,
			);
			if (key !== "\r")
				expect(lines).toContain(
					key === wide ? "  ▾ strong · 1 / 2" : "  ▾ strong · 2 agents",
				);
		}
	},
);
test.each(["ru", "en"] as const)(
	"%s retains sources, warnings, Thinking and navigation with a long model",
	async (lang) => {
		const { role, ...base } = input;
		const ru = lang === "ru";
		const model = `demo/${"x".repeat(295)}`;
		const view = await wire().menu(
			{
				...base,
				assignments: {
					project: {
						groups: { strong: { model, thinking: "low" } },
						roles: { [role]: { thinking: "high" } },
					},
				},
			},
			lang,
		);
		let height = 17;
		const screen = view.component(vi.fn(), vi.fn(), () => height);
		const group = ru
			? "  Проект · Группа: strong"
			: "  Project · Group: strong";
		const owner = ru ? "  Проект · Роль" : "  Project · Role";
		const warning = ru ? "Запуск не подтверждён" : "Launch not verified";
		const lines = content(screen.render(38));
		expect(lines.length).toBeLessThanOrEqual(height);
		expect(lines).toContain(
			lang === "ru" ? "  ▾ strong · 1 агент" : "  ▾ strong · 1 agent",
		);
		expect(lines).toContain(`›   ${role}`);
		expect(lines.filter((line) => line === warning)).toHaveLength(2);
		expect(lines.join("\n")).toContain(group.trim());
		expect(lines.join("\n")).toContain(owner.trim());
		expect(lines).toContain("  low");
		expect(lines).toContain("  high ◆");
		screen.handleInput(up);
		const groupFooter = content(screen.render(38));
		expect(
			groupFooter.filter((line) => line.includes(group.trim())),
		).toHaveLength(2);
		screen.handleInput(down);
		expect(lines.at(-1)).toContain(ru ? "Esc Закрыть" : "Esc Close");
		expect(lines.join("")).toMatch(/demo\/x+…/);
		for (const line of lines)
			expect(visibleWidth(line)).toBeLessThanOrEqual(38);
		screen.handleInput("\r");
		for (height of [17, 10]) {
			const card = content(screen.render(38));
			expect(card.length).toBeLessThanOrEqual(height);
			expect(card).toContain(`${ru ? "Агент" : "Agent"}: ${role}`);
			expect(card).toContain(group);
			expect(card.join(" ")).toContain("Thinking: high");
			expect(card).toContain(owner);
			expect(card).toContain(warning);
			expect(card.at(-1)).toBe(ru ? "Esc Назад" : "Esc Back");
			expect(card.join("")).toMatch(/demo\/x+…/);
			if (height === 17) {
				screen.handleInput(pgDown);
				expect(content(screen.render(38)).join("")).toContain(model);
				screen.handleInput(pgUp);
			}
			for (const line of card)
				expect(visibleWidth(line)).toBeLessThanOrEqual(38);
		}
	},
);
test("a wrapped model cannot displace the heading or selected role on a short terminal", async () => {
	const { role, ...base } = input;
	const view = await wire().menu(
		{
			...base,
			assignments: {
				project: { groups: { strong: { model: `demo/${"x".repeat(300)}` } } },
			},
		},
		"en",
	);
	const screen = view.component(vi.fn(), vi.fn(), () => 12);
	const lines = content(screen.render(38));
	expect(screen.render(38)).toHaveLength(12);
	expect(lines.join("")).toContain("▾ strong · 1 agent");
	expect(lines).toContain(`›   ${role}`);
});
test("backspace removes the entire last displayed character", async () => {
	const { role, ...base } = input;
	const screen = (await example.menu(base, "en")).component(vi.fn(), vi.fn());
	for (const symbol of ["👨‍💻", "e\u0301"]) {
		screen.handleInput(`arch${symbol}`);
		screen.handleInput("\x7f");
		expect.soft(content(screen.render(38))).toContain("⌕ arch▏");
		expect.soft(content(screen.render(38))).toContain(`›   ${role}`);
		screen.handleInput("\x15");
	}
});
test("height-limited navigation keeps the selected launch ID and group header visible", async () => {
	const { role, ...base } = input;
	const view = await example.menu(
		{
			...base,
			catalog: { [role]: "strong", second: "strong", third: "strong" },
		},
		"en",
	);
	const screen = view.component(vi.fn(), vi.fn(), () => 17);
	expect(content(screen.render(38))).toContain("›   architect");
	screen.handleInput("\x1b[B");
	screen.handleInput("\x1b[B");
	expect(content(screen.render(38))).toContain("  ▾ strong · 3 agents");
	expect(content(screen.render(38))).toContain("›   third");
	screen.handleInput("\r");
	expect(content(screen.render(38))).toContain("Agent: third");
	screen.handleInput("\x1b");
	expect(content(screen.render(38))).toContain("›   third");
});

test.each(["ru", "en"] as const)(
	"%s launch diagnosis keeps scope, reason and a recovery action on narrow cards",
	async (lang) => {
		const ru = lang === "ru";
		const rules = join(input.cwd, ".pi/agent-models.rules.json");
		const show = async (
			reason: string,
			fix: string | string[],
			state: "available" | "offline" | "untrusted" = "available",
			supported = ["off", "high"],
		) => {
			const { menu, api } = wire(async (actions, target) => ({
				actions,
				target,
				piVersion: "1.10.0",
				trusted: state !== "untrusted",
				...pair,
				availability: state === "offline" ? "offline" : "available",
				supported,
			}));
			const view = await menu(input, lang);
			expect(view.response).toEqual(await api.preview(input));
			const close = vi.fn();
			const card = view.component(vi.fn(), close, () => 15);
			for (const key of ["", "\r", "\x1b"]) {
				if (key) card.handleInput(key);
				const lines = content(card.render(38));
				const text = lines.join("");
				for (const expected of [
					"architect",
					"demo/alpha",
					ru ? "Проект · Группа: strong" : "Project · Group: strong",
					"Thinking: high",
					reason,
					...(Array.isArray(fix) ? fix : [fix]),
				])
					expect(text.replaceAll(" ", "")).toContain(
						expected.replaceAll(" ", ""),
					);
				expect(lines.at(-1)).toContain("Esc");
				for (const line of lines)
					expect(visibleWidth(line)).toBeLessThanOrEqual(38);
			}
			card.handleInput("\x1b");
			expect(close).toHaveBeenCalledOnce();
		};
		try {
			await show(
				ru
					? "Модель недоступна: нет связи"
					: "Model unavailable: provider offline",
				ru
					? ["Восстановите доступ и повторите запуск", "выберите другую модель"]
					: ["Restore access and retry", "choose another model"],
				"offline",
			);
			await show(
				ru
					? "Доверие к проекту не подтверждено"
					: "Child project trust not verified",
				ru
					? "Подтвердите доверие для дочернего Pi."
					: "Confirm trust for the child project.",
				"untrusted",
			);
			await show(
				ru ? "Несовместимый Thinking" : "Incompatible Thinking",
				"off, low",
				"available",
				["off", "low"],
			);
			writeFileSync(rules, "{");
			await show(
				ru ? "Ошибка в правилах проекта" : "Invalid project rules",
				".pi/agent-models.rules.json",
			);
			writeFileSync(
				rules,
				JSON.stringify({
					version: 1,
					deniedModels: [],
					deniedProviders: ["demo"],
				}),
			);
			await show(
				ru ? "Провайдер запрещён" : "Provider denied",
				ru ? "Выберите другого провайдера" : "Choose an allowed provider",
			);
		} finally {
			rmSync(rules, { force: true });
		}
	},
);

test("a very short refusal card keeps its navigation hint", async () => {
	const { component } = await wire().menu(input, "en");
	const screen = component(vi.fn(), vi.fn(), () => 7);
	expect(content(screen.render(38))).toHaveLength(6);
	expect(content(screen.render(38)).at(-1)).toContain("Esc Close");
	screen.handleInput("\r");
	expect(content(screen.render(38)).at(-1)).toBe("Esc Back");
});

test.each(["ru", "en"] as const)(
	"%s: 38×7 rule details keep the path and repair advice",
	async (lang) => {
		const rules = join(input.cwd, ".pi/agent-models.rules.json");
		try {
			writeFileSync(rules, "{");
			const view = await example.menu(input, lang);
			const card = view.component(vi.fn(), vi.fn(), () => 7);
			const reason =
				lang === "ru" ? "Ошибка в правилах проекта" : "Invalid project rules";
			expect(content(card.render(38))).toContain(reason);
			card.handleInput("\r");
			const lines = content(card.render(38));
			expect(lines).toContain(reason);
			expect(lines).toContain(".pi/agent-models.rules.json");
			expect(lines).toContain(
				lang === "ru"
					? "Исправьте правила в основной копии."
					: "Repair the main worktree rules.",
			);
			expect(lines.at(-1)).toContain("Esc");
			expect(lines.length).toBeLessThanOrEqual(7);
		} finally {
			rmSync(rules, { force: true });
		}
	},
);

test.each(["ru", "en"] as const)(
	"%s: 38×7 keeps the refusal and exposes recovery in details",
	async (lang) => {
		const ru = lang === "ru";
		const { menu } = wire(async (actions, target) => ({
			actions,
			target,
			piVersion: "1.10.0",
			trusted: true,
			...pair,
			availability: "offline",
			supported: ["high"],
		}));
		const { role, ...list } = input;
		for (const request of [input, list]) {
			const close = vi.fn();
			let height = 7;
			const screen = (await menu(request, lang)).component(
				vi.fn(),
				close,
				() => height,
			);
			for (const key of ["", "\r", "\x1b"]) {
				if (key) screen.handleInput(key);
				const lines = content(screen.render(38));
				expect(lines.length).toBeLessThanOrEqual(height);
				for (const line of lines)
					expect(visibleWidth(line)).toBeLessThanOrEqual(38);
				const text = lines.join("");
				expect(text).toContain(role);
				expect(text).toContain(pair.model);
				expect(text).toContain("Thinking: high");
				expect(text).toContain(ru ? "нет связи" : "provider offline");
				expect(lines.at(-1)).toContain("Esc");
				if (key === "\r") {
					expect(text).toContain(ru ? "Восстановите доступ" : "Restore access");
					expect(text).toContain(
						ru ? "выберите другую модель" : "choose another model",
					);
				} else expect(text).toContain("Enter");
			}
			for (height of [8, 9, 10, 11, 12]) {
				const lines = content(screen.render(38));
				expect(lines.length).toBeLessThanOrEqual(height);
				expect(lines.join("")).toContain(ru ? "нет связи" : "provider offline");
				expect(lines.at(-1)).toContain("Esc");
			}
			for (const [width, rows] of [
				[24, 7],
				[38, 4],
				[38, 2],
			] as const) {
				height = rows;
				for (const key of ["", "\r", "\x1b"]) {
					if (key) screen.handleInput(key);
					const lines = content(screen.render(width));
					expect(lines.length).toBeLessThanOrEqual(rows);
					for (const line of lines)
						expect(visibleWidth(line)).toBeLessThanOrEqual(width);
					expect(lines.join("")).toContain(
						ru ? "нет связи" : "provider offline",
					);
					expect(lines.at(-1)).toContain("Esc");
				}
			}
			height = 0;
			expect(content(screen.render(38))).toEqual([]);
			screen.handleInput("\x1b");
			expect(close).toHaveBeenCalledOnce();
		}
	},
);

test.each(["ru", "en"] as const)(
	"%s: a root refusal includes a remedy before Esc",
	async (lang) => {
		const view = await example.menu(
			{
				protocolVersion: 1,
				discovery: true,
				cwd: sandbox,
				user: "demo",
				session: "sample",
				assignments: {},
			},
			lang,
		);
		const close = vi.fn();
		const screen = view.component(vi.fn(), close, () => 7);
		const lines = content(screen.render(38));
		expect(lines).toContain(
			lang === "ru"
				? "Не подтверждён корень проекта"
				: "Project root not verified",
		);
		expect(lines.join("")).toContain(
			lang === "ru" ? "Проверьте Git" : "Check Git",
		);
		expect(lines.at(-1)).toContain("Esc");
		screen.handleInput("\x1b");
		expect(close).toHaveBeenCalledOnce();
	},
);

test.each([true, false])(
	"personal file wins after first edit through last reset, not over complete draft (discovery=%s)",
	async (discovery) => {
		const home = realpathSync(mkdtempSync(join(sandbox, "edit-")));
		vi.stubEnv("PI_CODING_AGENT_DIR", home);
		const { project, ...base } = input;
		const personal = {
			roles: { architect: { thinking: "off" }, hidden: { model: "pi" } },
		};
		const request = {
			...base,
			...(discovery ? { discovery: true as const } : { project }),
			assignments: { ...input.assignments, personal },
		};
		const app = wire(
			async (actions, target) =>
				mockFacts({
					model:
						actions.model.action === "send"
							? actions.model.value
							: "demo/alpha",
					thinking:
						actions.thinking.action === "send" ? actions.thinking.value : "low",
				})(actions, target),
			async () => ["demo/beta"],
		);
		async function open() {
			const screen = (await app.menu(request, "en")).component(
				vi.fn(),
				vi.fn(),
			);
			await screen.handleInput("\r");
			return screen;
		}
		const screen = await open();
		for (const key of ["m", "beta", "\r", "s", enter, enter]) {
			await screen.handleInput(key);
			screen.render(80);
		}
		expect(content(screen.render(80)).join("\n")).toContain("Saved");
		const path = join(
			home,
			"agent-models/projects",
			`${createHash("sha256").update(cwd).digest("hex")}.json`,
		);
		const read = () => JSON.parse(readFileSync(path, "utf8"));
		expect(read()).toEqual({
			version: 1,
			groups: {},
			roles: {
				architect: { model: "demo/beta", thinking: "off" },
				hidden: { model: "pi" },
			},
		});
		expect(
			await app.api.preview({ ...request, draft: input.assignments }),
		).toMatchObject({
			current: {
				model: { scope: "personal", value: "demo/beta" },
				thinking: { value: "off" },
			},
			proposed: fields,
		});
		screen.dispose();
		const reset = await open();
		await reset.handleInput("r");
		await reset.handleInput("s");
		await reset.handleInput(enter);
		reset.render(80);
		await reset.handleInput("\r");
		expect(read().roles).toEqual({ hidden: { model: "pi" } });
		reset.dispose();
		const hidden = (
			await app.menu(
				{ ...request, role: "hidden", catalog: { hidden: null } },
				"en",
			)
		).component(vi.fn(), vi.fn());
		for (const k of ["\r", "r", "s", enter]) await hidden.handleInput(k);
		hidden.render(80);
		await hidden.handleInput("\r");
		expect(read()).toEqual({ version: 1, roles: {}, groups: {} });
		expect(await app.api.resolveLaunch(request)).toMatchObject({
			kind: "allowed",
			...fields,
		});
	},
);

function editing() {
	const profile = mkdtempSync(join(sandbox, "profile-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", profile);
	const dir = join(profile, "agent-models/projects");
	mkdirSync(dir, { recursive: true });
	const file = join(
		dir,
		`${createHash("sha256").update(cwd).digest("hex")}.json`,
	);
	const app = wire(
		async (actions, target) => {
			const model =
				actions.model.action === "send" ? actions.model.value : "demo/alpha";
			const thinking =
				actions.thinking.action === "send" ? actions.thinking.value : "low";
			const proof = await mockFacts({ model, thinking })(actions, target);
			return proof && model === "demo/extended"
				? { ...proof, supported: [...proof.supported, "max"] }
				: proof;
		},
		async () => ["demo/alpha", "demo/beta", "demo/extended"],
	);
	const card = async (data: Input = input, group = false) => {
		const screen = (await app.menu(data, "en")).component(vi.fn(), vi.fn());
		const keys = async (...keys: string[]) => {
			for (const key of keys) {
				await screen.handleInput(key);
				screen.render(100);
			}
			return content(screen.render(100)).join("\n");
		};
		await keys(group ? "g" : "\r");
		return Object.assign(keys, { dispose: screen.dispose });
	};
	return { file, app, card, profile, backup: `${file}.bak` };
}
const selectBeta = ["m", "\x15", "beta", "\r"];
const emptyPersonal = { version: 1, roles: {}, groups: {} };
test.each([6, 24])(
	"single preview at height %i reaches the same group with Down Enter and g",
	async (height) => {
		const { app, file } = editing();
		const panel = (await app.menu(input, "en")).component(
			vi.fn(),
			vi.fn(),
			() => height,
		);
		const key = async (...keys: string[]) => {
			for (const key of keys) {
				await panel.handleInput(key);
				content(panel.render(38));
			}
			const text = content(panel.render(38)).join("\n");
			expect(text.match(/›/g)).toHaveLength(1);
			return text;
		};
		const esc = "\x1b",
			enter = "\r",
			down = "\x1b[B",
			up = "\x1b[A";
		expect(await key()).toContain("› architect");
		expect(await key(down)).toContain("› Group: strong");
		expect(await key(up)).toContain("› architect");
		const group = await key(down, enter);
		expect(group).toContain("› Model");
		expect(await key(esc)).toContain("› Group: strong");
		expect(await key(up, "g")).toBe(group);
		expect(existsSync(file)).toBe(false);
	},
);

test("arrow-only personal assignment, Follow Pi, field reset and Reset both match the draft and disk", async () => {
	const { card, file } = editing();
	const edit = await card();
	const enter = "\r",
		down = "\x1b[B",
		up = "\x1b[A";
	expect(await edit(enter, down, enter)).toContain("Follow Pi");
	const draft = await edit(down, enter, down, down, enter);
	expect(draft).toMatch(/› Thinking +high +off/);
	expect(draft).toMatch(
		/Model +demo\/alpha +demo\/alpha\n +Project · Group: strong +Personal · Role · Pi/,
	);
	expect(draft).toMatch(/Project · Role +Personal · Role/);
	expect(await edit(down, down)).toContain("› Save changes");
	expect(existsSync(file)).toBe(false);
	expect(await edit(enter, enter)).toContain("Saved · My settings");
	const read = () => JSON.parse(readFileSync(file, "utf8")).roles.architect;
	expect(read()).toEqual({ model: "pi", thinking: "off" });
	const reset = await edit(enter, up, enter);
	expect(reset).toMatch(/Personal · Role · Pi +Project · Group: strong/);
	expect(reset).toMatch(
		/Thinking +off +off\n +Personal · Role +Personal · Role/,
	);
	await edit(endKey, up, enter, enter);
	expect(read()).toEqual({ thinking: "off" });
	const both = await edit(down, down, enter, down, down, enter);
	expect(both).toMatch(
		/Thinking +off +high\n +Personal · Role +Project · Role/,
	);
	await edit(endKey, up, enter, enter);
	expect(read()).toBeUndefined();
});

test("group member reset by arrows changes only the chosen scope and member after explicit confirmation", async () => {
	const { card, file } = editing();
	const path = join(cwd, ".pi/agent-models.json");
	const roles = {
		architect: { model: "demo/alpha" },
		writer: { thinking: "off" },
	};
	const groups = { strong: { model: "demo/alpha", thinking: "low" } };
	const original = JSON.stringify({ version: 1, roles, groups });
	writeFileSync(path, original);
	writeFileSync(
		file,
		JSON.stringify({
			...emptyPersonal,
			roles: { writer: { thinking: "high" } },
		}),
	);
	const personal = readFileSync(file);
	try {
		const edit = await card({
			...input,
			catalog: { architect: "strong", writer: "strong" },
		});
		const enter = "\r",
			down = "\x1b[B",
			up = "\x1b[A",
			esc = "\x1b";
		await edit(esc, down, enter, up, enter, down, enter);
		expect(await edit(down, down, down, enter, endKey, enter)).toContain(
			"› Remove override · architect",
		);
		expect(await edit(esc)).toContain("› Reset and Pi defaults");
		await edit(enter, endKey);
		expect(await edit(enter, enter)).toContain("› Reset and Pi defaults");
		const draft = await edit();
		expect(draft).toContain(
			"After saving · Model: demo/alpha · Project · Group: strong",
		);
		expect(draft).toContain("Current · Model: demo/alpha · Project · Role");
		expect(draft).toContain("Remove project role override · Model: demo/alpha");
		expect(draft).toContain("Thinking: high ◆ · Personal · Role");
		expect(await edit(endKey, up)).toContain("› Save changes");
		expect(await edit(up)).toContain("writer");
		expect(readFileSync(path, "utf8")).toBe(original);
		expect(await edit(down, enter, enter)).toContain(
			"Saved · Project settings",
		);

		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
			version: 1,
			roles: { writer: roles.writer },
			groups,
		});
		expect(readFileSync(file)).toEqual(personal);
	} finally {
		rmSync(path, { force: true });
	}
});

test("scrolling a filtered group shows every member and source change both ways; disabled Save never writes", async () => {
	const { app, file } = editing();
	const { role: _, ...list } = input;
	const names = Array.from(
		{ length: 15 },
		(_, i) => `writer-${String(i).padStart(2, "0")}`,
	);
	const panel = (
		await app.menu(
			{
				...list,
				catalog: Object.fromEntries(names.map((role) => [role, "strong"])),
				assignments: {
					personal: { roles: { "writer-12": { model: "demo/extended" } } },
					project: {
						roles: {
							"writer-14": { thinking: "max" },
							"writer-11": { model: "demo/beta" },
						},
						groups: { strong: { model: "demo/extended", thinking: "low" } },
					},
				},
			},
			"en",
		)
	).component(vi.fn(), vi.fn(), () => 9);
	let width = 35;
	const key = async (...keys: string[]) => {
		for (const key of keys) await panel.handleInput(key);
		const lines = content(panel.render(width));
		expect(lines.length).toBeLessThanOrEqual(9);
		for (const line of lines)
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		const text = lines.join("\n");
		expect(text.match(/›/g)).toHaveLength(1);
		return text;
	};
	const enter = "\r",
		down = "\x1b[B",
		up = "\x1b[A",
		esc = "\x1b";
	await key("writer-01", up, enter);
	await key(enter, down, enter);
	const traverse = async (direction: string, end: string) => {
		const frames = [await key()];
		for (let i = 0; i < 100; i++) {
			const frame = await key(direction);
			frames.push(frame);
			if (frame.includes(end)) break;
		}
		expect(frames.at(-1)).toContain(end);
		const all = frames.map((frame) => frame.replaceAll("\n", "")).join("\n");
		for (const role of names) expect(all).toContain(role);
		expect(all).toContain("Incompatible Thinking");
		expect(all).toContain("off, low, high");
		expect(all).toContain("Unchanged");
		expect(all).toContain("Personal · Group: strong");
		expect(all).toContain("Project · Group: strong");
	};
	await panel.handleInput(pgDown);
	const scrolled = content(panel.render(width)).join("\n");
	expect(scrolled).toContain("Enter Show focus");
	expect(scrolled).not.toContain("› Model");
	expect(await key(enter)).toContain("› Model");
	await traverse(down, "› Save disabled");
	await key(enter);
	await key("s");
	expect(existsSync(file)).toBe(false);
	width = 83;
	await traverse(up, "› Model");
	expect(await key(esc)).toContain("lost");
	await key(down);
	expect(await key(enter)).toContain("1 / 15");
});

test.each([
	["en", 88, 24, "\r", "\x1b[A", "\x1b[B", "\x1b"],
	["ru", 35, 12, "\x1b[13u", "\x1bOA", "\x1bOB", "\x1b[27u"],
] as const)(
	"%s writer and group: Down Enter opens Thinking and restores card focus",
	async (lang, width, rows, enter, up, down, esc) => {
		const { app, file } = editing();
		const { role: _, ...request } = input;
		const panel = (
			await app.menu({ ...request, catalog: { writer: "strong" } }, lang)
		).component(vi.fn(), vi.fn(), () => rows - 3);
		const key = async (...keys: string[]) => {
			let frame = "";
			for (const key of keys) {
				await panel.handleInput(key);
				const view = content(panel.render(width));
				expect(view.length).toBeLessThanOrEqual(rows - 3);
				for (const line of view)
					expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				frame = view.join("\n");
				expect(frame.match(/›/g)).toHaveLength(1);
			}
			return frame;
		};
		const model = lang === "ru" ? "› Модель" : "› Model";
		const picker = lang === "ru" ? "Выбор модели" : "Choose model";
		for (const group of [false, true]) {
			if (group) await key(up);
			const card = await key(enter);
			expect(card).toContain(group ? "strong" : "writer");
			const levels = await key(down, enter);
			expect(levels).toContain(
				lang === "ru" ? "› ✓ Наследовать" : "› ✓ Inherit",
			);
			expect(levels).toContain(
				lang === "ru" ? "Enter Выбрать  Esc Назад" : "Enter Select  Esc Back",
			);
			expect(await key(esc, up)).toContain(model);
			expect(card).toContain(model);
			for (const hint of ["↑↓", "Enter", "Esc"]) expect(card).toContain(hint);
			expect(await key(enter)).toContain(picker);
			expect(await key(esc)).toContain(model);
			expect(await key(down, enter)).toContain(
				lang === "ru" ? "› ✓ Наследовать" : "› ✓ Inherit",
			);
			expect(await key(down, down, enter)).toMatch(/› Thinking +.*off/);
			expect(await key(up, enter)).toContain(picker);
			expect(await key(esc, esc, down, enter)).toContain(
				group ? "› ▾ strong" : "›   writer",
			);
		}
		expect(existsSync(file)).toBe(false);
	},
);

test("registered shared confirmation rejects narrowing columns before repaint", async () => {
	const { app } = editing();
	const path = join(cwd, ".pi/agent-models.json");
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	registerMenu({ registerCommand }, () => app.menu(input, "en"));
	const command = registerCommand.mock.calls[0];
	if (!command) throw Error("Missing command");
	const custom = async (factory: (...args: unknown[]) => Component) => {
		const terminal = { rows: 33, columns: 120 };
		const screen = factory(
			{ requestRender: vi.fn(), terminal },
			null,
			null,
			vi.fn(),
		);
		const view = () => screen.render(terminal.columns).join("");
		await vi.waitFor(() => expect(view()).toContain("architect"));
		for (const key of ["\r", "p", "\x1b[B", "\r", ...selectBeta, "s", enter]) {
			await screen.handleInput?.(key);
			view();
		}
		expect(view()).toContain(path);
		expect(view()).toContain("› Save changes");
		terminal.columns = 35;
		await screen.handleInput?.("\r");
		expect(existsSync(path)).toBe(false);
		expect(view()).toContain("Enlarge");
		await screen.handleInput?.("\r");
		expect(existsSync(path)).toBe(false);
		terminal.columns = 120;
		expect(view()).toContain(path);
		await screen.handleInput?.("\r");
		expect(view()).toContain("Saved · Project settings");
	};
	try {
		await command[1].handler("", {
			ui: { custom },
		} as unknown as ExtensionCommandContext);
	} finally {
		rmSync(path, { force: true });
	}
});

test.each(["ru", "en"] as const)(
	"%s Save and Review name the focused action and never write from unpainted movement",
	async (lang) => {
		const { app, file } = editing();
		const screen = (await app.menu(input, lang)).component(vi.fn(), vi.fn());
		const press = async (...keys: string[]) => {
			for (const key of keys) {
				await screen.handleInput(key);
				content(screen.render(88));
			}
			return content(screen.render(88)).join("\n");
		};
		const enter = "\r",
			down = "\x1b[B",
			esc = "\x1b";
		const save = lang === "ru" ? "Enter Сохранить" : "Enter Save";
		const review = lang === "ru" ? "Enter Проверить" : "Enter Review";
		expect(await press(enter, ...selectBeta, down, down)).toContain(
			lang === "ru" ? "› Возврат и настройки Pi" : "› Reset and Pi defaults",
		);
		await screen.handleInput(down);
		await screen.handleInput(enter);
		expect(existsSync(file)).toBe(false);
		const personal = await press();
		expect(personal).toContain(save);
		expect(personal).not.toContain(review);
		const project = await press(
			esc,
			esc,
			down,
			enter,
			enter,
			"p",
			down,
			enter,
			...selectBeta,
			down,
			down,
			down,
			enter,
		);
		expect(project).toContain(save);
		expect(project).toContain("Git");
		expect(project).toContain(
			lang === "ru" ? "Общие настройки проекта" : "Project settings",
		);
		expect(existsSync(join(cwd, ".pi/agent-models.json"))).toBe(false);
	},
);

test.each([4, 7])(
	"35 columns, %i menu rows: a clipped shared destination cannot be confirmed",
	async (initialHeight) => {
		const { app } = editing();
		const root = mkdtempSync(join(sandbox, "shared-project-with-a-long-name-"));
		const neighbor = `${root}-neighbor`;
		mkdirSync(join(neighbor, ".pi"), { recursive: true });
		const other = join(neighbor, ".pi/agent-models.json");
		writeFileSync(other, "untouched");
		const sub = join(root, "sub");
		mkdirSync(join(root, ".pi/agents"), { recursive: true });
		mkdirSync(sub);
		const path = join(root, ".pi/agent-models.json");
		let height = initialHeight,
			width = 35;
		const screen = (await app.menu({ ...input, cwd: sub }, "en")).component(
			vi.fn(),
			vi.fn(),
			() => height,
		);
		const press = async (...keys: string[]) => {
			let view = "";
			for (const key of keys) {
				await screen.handleInput(key);
				const lines = content(screen.render(width));
				expect(lines.length).toBeLessThanOrEqual(height);
				view = lines.join("");
			}
			return view;
		};
		const down = "\x1b[B",
			enter = "\r";
		const clipped = await press(
			enter,
			"p",
			down,
			enter,
			...selectBeta,
			"s",
			enter,
		);
		expect(clipped).not.toContain(path);
		await press(enter);
		expect(existsSync(path)).toBe(false);
		expect(clipped).toContain("Enlarge");
		expect(clipped).not.toContain("Enter Save");
		await press(pgDown, "s", enter);
		expect(existsSync(path)).toBe(false);
		height = 50;
		width = 83;
		expect(await press(up)).toContain("demo/beta");
		const full = await press("s");
		for (const text of [path, "Git shows", "after publication", "Enter Save"])
			expect(full).toContain(text);
		height = initialHeight;
		await press(enter);
		expect(existsSync(path)).toBe(false);
		height = 50;
		expect(await press(up, "s", enter)).toContain("Saved · Project settings");
		expect(readFileSync(other, "utf8")).toBe("untouched");
		expect(JSON.parse(readFileSync(path, "utf8")).roles.architect.model).toBe(
			"demo/beta",
		);
	},
);

test("bad personal data stops dependent fields only, never seeds, authorizes or replaces either file", async () => {
	const { file, app, backup, card } = editing();
	writeFileSync(backup, "unchanged");
	const stale = {
		...input,
		assignments: {
			...input.assignments,
			personal: { roles: { architect: pair } },
		},
	};
	for (const [doc, reason] of [
		["{", "Invalid personal settings JSON"],
		[
			JSON.stringify({ ...emptyPersonal, version: 2 }),
			"Unsupported personal settings version",
		],
		[
			JSON.stringify({ ...emptyPersonal, roles: [] }),
			"Invalid personal assignment",
		],
		[
			JSON.stringify({
				...emptyPersonal,
				roles: { hidden: { model: "alpha" } },
			}),
			"Invalid personal assignment",
		],
		[
			JSON.stringify({
				...emptyPersonal,
				groups: { hidden: { thinking: "never" } },
			}),
			"Invalid personal assignment",
		],
		[
			JSON.stringify({
				...emptyPersonal,
				groups: { hidden: { model: false } },
			}),
			"Invalid personal assignment",
		],
		[
			JSON.stringify({ ...emptyPersonal, extra: true }),
			"Invalid personal assignment",
		],
		[
			JSON.stringify({ ...emptyPersonal, roles: { hidden: { other: "pi" } } }),
			"Invalid personal assignment",
		],
		[null, "Cannot read personal settings"],
	] as const) {
		if (doc === null) {
			rmSync(file);
			mkdirSync(file);
		} else writeFileSync(file, doc);
		const denied = await app.api.resolveLaunch(stale);
		expect(denied).toMatchObject({
			kind: "denied",
			reason: expect.stringContaining(reason),
			model: { value: null },
			thinking: { value: null },
		});
		expect(denied).not.toHaveProperty("actions");
		expect(
			await app.api.preview({ ...stale, draft: input.assignments }),
		).toMatchObject({
			current: { reason: expect.stringContaining(reason) },
			proposed: fields,
		});
		const session = (values: object) =>
			app.api.resolveLaunch({
				...input,
				assignments: { session: { roles: { architect: values } } },
			});
		expect(await session({ model: pair.model })).toMatchObject({
			kind: "denied",
			model: { value: pair.model, scope: "session" },
		});
		expect(await session({ thinking: "off" })).toMatchObject({
			kind: "denied",
			thinking: { value: "off", scope: "session" },
			model: { value: null },
		});
		expect(await session({ model: "pi", thinking: "off" })).toMatchObject({
			kind: "allowed",
			actions: {
				model: { action: "omit" },
				thinking: { action: "send", value: "off" },
			},
		});
		const screen = await card();
		expect(await screen("s", "\r")).toContain(reason);
		expect(await screen()).toContain("architect");
		screen.dispose();
		if (doc !== null) expect(readFileSync(file, "utf8")).toBe(doc);
		expect(readFileSync(backup, "utf8")).toBe("unchanged");
	}
});
test("member reset previews the group draft; cancel keeps the group edit and leaves exceptions intact", async () => {
	const { file, card, app } = editing();
	const personal = {
		roles: {
			architect: { thinking: "high" },
			"code-reviewer": { model: "demo/alpha", thinking: "off" },
		},
		groups: { strong: { model: "demo/alpha", thinking: "low" } },
	};
	const data = {
		...input,
		catalog: { architect: "strong", "code-reviewer": "strong" },
		assignments: { ...input.assignments, personal },
	};
	const edit = await card(data, true);
	const after = await edit(...selectBeta, "u", "\x1b[B");
	expect(after).toContain("› Remove override · code-reviewer");
	expect(after).toContain("Model: demo/beta");
	expect(after).toContain("Thinking: low");
	const kept = await edit("\x1b");
	expect(kept).toContain("After saving · Model: demo/alpha ◆");
	expect(kept).toContain("Model: demo/beta");
	expect(existsSync(file)).toBe(false);
	expect(await edit("u", "\x1b[B", "\r", "s", enter, enter)).toContain(
		"Saved · My settings",
	);
	expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
		version: 1,
		roles: { architect: { thinking: "high" } },
		groups: { strong: { model: "demo/beta", thinking: "low" } },
	});
	await edit("m", "alpha", "\r", "s", enter, enter);
	expect(
		await app.api.resolveLaunch({ ...data, role: "code-reviewer" }),
	).toMatchObject({
		kind: "allowed",
		model: { source: "group", scope: "personal", value: "demo/alpha" },
		thinking: { source: "group", scope: "personal", value: "low" },
	});
});
test("incompatible exception blocks the whole group until the affected pair is explicitly repaired", async () => {
	const { card, file } = editing();
	const data = {
		...input,
		catalog: { architect: "strong", "code-reviewer": "strong" },
		assignments: {
			project: {
				roles: { "code-reviewer": { thinking: "max" } },
				groups: { strong: { model: "demo/extended", thinking: "low" } },
			},
		},
	};
	const edit = await card(data, true);
	const blocked = await edit(...selectBeta, "s", "\r");
	expect(blocked).toContain("After saving · Model: demo/beta");
	expect(blocked).toContain("max");
	expect(blocked).toContain("Choose a supported level: off, low, high");
	expect(blocked).toContain("Save disabled");
	expect(existsSync(file)).toBe(false);
	const repaired = await edit("t", endKey, "\r", "s", enter, enter);
	expect(repaired).toContain("Saved");
	expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
		version: 1,
		roles: {},
		groups: { strong: { model: "demo/beta", thinking: "high" } },
	});
});
test("access refusal retains the draft and a lost reply rereads without rotating a second time", async () => {
	const { file, backup, app, card } = editing();
	const original = JSON.stringify({
		...emptyPersonal,
		roles: { architect: { model: "pi" } },
	});
	writeFileSync(file, original);
	const one = await card();
	await one(...selectBeta);

	chmodSync(file, 0o400);
	try {
		const refusal = await one("s", enter, enter);
		expect(refusal).toContain("No write access");
		expect(refusal).toContain("My settings");
		expect(refusal).toContain("demo/beta");
		expect(await app.api.resolveLaunch(input)).toMatchObject({
			model: { source: "role-pi", value: "demo/alpha" },
		});
	} finally {
		chmodSync(file, 0o600);
	}
	const { storage } = await import("../src/infrastructure/index.js");
	const replace = storage.replace;
	const writes = vi
		.spyOn(storage, "replace")
		.mockImplementationOnce(async (...args) => {
			await replace(...args);
			throw Error("lost acknowledgement");
		});
	try {
		expect(await one(enter)).toContain("Saved · My settings");
		expect(await app.api.resolveLaunch(input)).toMatchObject({
			model: { source: "role", value: "demo/beta" },
		});
		expect(writes).toHaveBeenCalledTimes(1);
		expect(readFileSync(backup, "utf8")).toBe(original);
	} finally {
		writes.mockRestore();
	}
});
test("validation under lock never accepts an invalid or externally changed personal file", async () => {
	const { file, card, app } = editing();
	const edit = await card();
	const forecast = await edit(...selectBeta);
	expect(forecast).toMatch(/Current +After saving/);
	expect(forecast).toMatch(
		/› Model +demo\/alpha +demo\/beta\n +Project · Group: strong +Personal · Role/,
	);
	expect(forecast).toMatch(
		/Thinking +high +high\n +Project · Role +Project · Role/,
	);
	expect(forecast).toContain("Where to save changes? My settings");
	expect(forecast).toContain("Only me in this project · until reset");
	expect(forecast).toContain("Reset and Pi defaults");
	expect(forecast).toContain("Draft");
	const invalid = JSON.stringify({ ...emptyPersonal, version: 0 });
	writeFileSync(file, invalid);
	expect(await edit("s", enter, enter)).toContain(
		"Unsupported personal settings version",
	);
	expect(readFileSync(file, "utf8")).toBe(invalid);
	const incoming = JSON.stringify({
		...emptyPersonal,
		groups: { strong: { model: "demo/extended", thinking: "max" } },
	});
	writeFileSync(file, incoming);
	const blocked = await edit("s", enter, enter);
	expect(blocked).toContain(externalChange.en);
	expect(blocked).toContain("demo/beta");
	expect(blocked).toContain("Save disabled");
	expect(readFileSync(file, "utf8")).toBe(incoming);
	expect(await app.api.resolveLaunch(input)).toMatchObject({
		kind: "allowed",
		model: { value: "demo/extended" },
		thinking: { value: "max" },
	});
	expect(await edit("t", endKey, "\r", "s", "\r")).toContain(externalChange.en);
	expect(readFileSync(file, "utf8")).toBe(incoming);
});
test("narrow editor scrolls the complete group even under a filter, then returns without writing", async () => {
	const { app, file } = editing();
	const { role: _, ...request } = input;
	const panel = (
		await app.menu(
			{
				...request,
				catalog: { architect: "strong", "code-reviewer": "strong" },
			},
			"en",
		)
	).component(vi.fn(), vi.fn(), () => 13);
	panel.handleInput("arch");
	await panel.handleInput("\x1b[A");
	await panel.handleInput("\r");
	expect(content(panel.render(38)).join("")).toContain("Group: strong");
	await panel.handleInput(endKey);
	await panel.handleInput(up);
	await panel.handleInput(up);
	expect(content(panel.render(38)).join("")).toContain("code-reviewer");
	await panel.handleInput("\x1b[A");
	await panel.handleInput("\x1b");
	expect(content(panel.render(38)).join(" ")).toContain("1 / 2");
	expect(existsSync(file)).toBe(false);
});

test("redirecting the Pi profile after opening cannot move the write or discard the draft", async () => {
	const { card, file, profile: first } = editing();
	const second = mkdtempSync(join(sandbox, "second-"));
	const alias = join(sandbox, "redirected-profile");
	symlinkSync(first, alias);
	vi.stubEnv("PI_CODING_AGENT_DIR", alias);
	const { findProject } = await import("../src/infrastructure/index.js");
	const location = await findProject({ cwd });
	expect(location).toMatchObject({ profile: alias });
	const edit = await card();
	await edit(...selectBeta);
	rmSync(alias);
	symlinkSync(second, alias);
	const refusal = await edit("s", enter, enter);
	expect(refusal).toContain("Project root not verified");
	expect(refusal).toContain("demo/beta");
	expect(existsSync(file)).toBe(false);
	expect(existsSync(file.replace(first, second))).toBe(false);
	expect(location).toMatchObject({ personalFile: file });
});

test("save refreshes the same filtered group on return without dropping the search", async () => {
	const { app } = editing();
	const { role: _, ...request } = input;
	const screen = (
		await app.menu(
			{
				...request,
				catalog: { architect: "strong", "code-reviewer": "strong" },
			},
			"en",
		)
	).component(vi.fn(), vi.fn());
	for (const key of [
		"arch",
		"\x1b[A",
		"\r",
		...selectBeta,
		"s",
		enter,
		"\r",
		"\x1b[B",
	]) {
		await screen.handleInput(key);
		screen.render(104);
	}
	const rows = content(screen.render(104)).join("\n");
	expect(rows).toContain("⌕ arch▏");
	expect(rows).toMatch(
		/▾ strong · 1 \/ 2 +demo\/beta +low\n +Personal · Group: strong +Project · Group: strong/,
	);
	expect(rows).toMatch(
		/› {3}architect +demo\/beta +high ◆\n +Personal · Group: strong +Project · Role/,
	);
	expect(rows).not.toContain("code-reviewer");
});

test.each(["model", "thinking"])(
	"removing only %s keeps the other personal override and its source",
	async (field) => {
		const { card, file, app } = editing();
		const role = "code-reviewer";
		const data = {
			...input,
			role,
			catalog: { [role]: "strong" },
			assignments: {
				project: { roles: { [role]: pair } },
				personal: {
					roles: { [role]: { model: "demo/beta", thinking: "off" } },
				},
			},
		};
		const edit = await card(data);
		const model = field === "model";
		expect(
			await edit(model ? "m" : "t", homeKey, "\r", "s", enter, enter),
		).toContain("Saved");
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			...emptyPersonal,
			roles: { [role]: model ? { thinking: "off" } : { model: "demo/beta" } },
		});
		expect(await app.api.resolveLaunch(data)).toMatchObject({
			kind: "allowed",
			model: {
				value: model ? "demo/alpha" : "demo/beta",
				scope: model ? "project" : "personal",
				source: "role",
			},
			thinking: {
				value: model ? "off" : "high",
				scope: model ? "personal" : "project",
				source: "role",
			},
		});
	},
);

test("editing after a membership conflict never reports an external file change", async () => {
	const { app, file } = editing();
	const path = join(cwd, ".pi/agents/moved.md");
	const role = "---\nname: architect\ndescription: example\ngroup: ";
	writeFileSync(path, `${role}strong\n---`);
	try {
		const { press } = terminal(
			await app.menu(
				{
					protocolVersion: 1,
					discovery: true,
					cwd,
					role: "architect",
					user: "demo",
					session: "sample",
					assignments: {},
				},
				"en",
			),
			104,
			36,
		);
		await press(enter, ...selectBeta, "s", enter);
		writeFileSync(path, `${role}other\n---`);
		expect(await press(enter)).toContain("Conflicting edit. Reopen to review.");
		const edited = await press(
			"t",
			homeKey,
			down,
			down,
			enter,
			"s",
			enter,
			enter,
		);
		expect(edited).toContain("Conflicting edit. Reopen to review.");
		expect(edited).not.toContain(externalChange.en);
		expect(existsSync(file)).toBe(false);
	} finally {
		rmSync(path, { force: true });
	}
});
test("save rejects a changed group member before rotating files", async () => {
	const { card, file, backup } = editing();
	const group = { strong: { model: "demo/extended", thinking: "low" } };
	writeFileSync(file, JSON.stringify({ ...emptyPersonal, groups: group }));
	writeFileSync(backup, "untouched");
	const edit = await card(
		{ ...input, catalog: { architect: "strong", "code-reviewer": "strong" } },
		true,
	);
	expect(await edit(...selectBeta)).toContain("Save changes");
	const other = JSON.stringify({
		version: 1,
		groups: group,
		roles: { "code-reviewer": { thinking: "max" } },
	});
	writeFileSync(file, other);
	const refusal = await edit("s", enter, enter);
	expect(refusal).toContain(externalChange.en);
	expect(refusal).toContain("demo/beta");
	expect(
		(await edit("t", homeKey, down, down, "\r")).match(
			/Current +After saving/g,
		),
	).toHaveLength(1);
	expect(refusal).toContain("Save disabled");
	expect(readFileSync(file, "utf8")).toBe(other);
	expect(readFileSync(backup, "utf8")).toBe("untouched");
});

test("busy feedback, retryable verification and a confirmed save survive an unsuccessful refresh", async () => {
	const { file } = editing();
	let failure = false;
	const reopening = Promise.withResolvers<void>(),
		resume = Promise.withResolvers<void>();
	const app = wire(
		async (actions, target) => {
			if (failure) throw Error();
			return mockFacts({
				model:
					actions.model.action === "send" ? actions.model.value : "demo/alpha",
				thinking: "high",
			})(actions, target);
		},
		vi
			.fn(async () => ["demo/alpha", "demo/beta"])
			.mockResolvedValueOnce(["demo/alpha", "demo/beta"])
			.mockImplementationOnce(async () => {
				reopening.resolve();
				await resume.promise;
				throw Error();
			}),
	);
	const screen = (await app.menu(input, "en")).component(vi.fn(), vi.fn());
	const show = () => screen.render(80).join("\n");
	for (const key of ["\r", ...selectBeta]) await screen.handleInput(key);
	await screen.handleInput("s");
	await screen.handleInput(enter);
	show();
	failure = true;
	const pending = screen.handleInput(enter);
	screen.handleInput("s");
	const during = show();
	await pending;
	expect(during).toContain("Working");
	expect(show()).toContain("Child verification failed");
	expect(show()).toContain("Save changes");
	expect(show()).toContain("demo/beta");
	expect(existsSync(file)).toBe(false);
	failure = false;
	const saving = screen.handleInput(enter);
	try {
		await reopening.promise;
		const progress = show();
		expect(progress).toContain("Saved · My settings · architect");
		expect(progress).toContain("Working");
		expect(progress).not.toMatch(/Draft|Save changes|Current/);
	} finally {
		resume.resolve();
		await saving;
	}
	expect(show()).toContain("Saved · My settings");
	expect(show()).toContain("Child verification failed");
	expect(JSON.parse(readFileSync(file, "utf8")).roles.architect).toEqual({
		model: "demo/beta",
	});
});

test("a personal read refusal names dependent group members, not independent ones", async () => {
	const { app, file } = editing();
	writeFileSync(file, "{");
	const { role: _, ...request } = input;
	const screen = (
		await app.menu(
			{
				...request,
				catalog: {
					architect: "strong",
					"code-reviewer": "strong",
					solo: "strong",
				},
				assignments: { session: { roles: { solo: pair } } },
			},
			"ru",
		)
	).component(vi.fn(), vi.fn());
	await screen.handleInput("\x1b[A");
	await screen.handleInput("\r");
	const shown = content(screen.render(80)).join("\n");
	expect(shown).toContain("Неверный JSON личных настроек");
	expect(shown).toContain("Затронутые агенты: architect, code-reviewer");
	expect(shown).not.toContain("solo");
});

test("the shared group review shows a removed project exception even when both fields are masked", async () => {
	const { card, file } = editing();
	writeFileSync(
		file,
		JSON.stringify({ ...emptyPersonal, groups: { strong: pair } }),
	);
	const edit = await card(input, true);
	const initial = await edit("p", "\x1b[B", "\r");
	expect(initial).toContain("Project role override · Thinking: high");
	const summary = await edit("u", enter, "s", enter);
	expect(summary).toContain("= architect · Personal · −Thinking");
	const review = await edit(pgDown);
	expect(review).toContain("architect");
	expect(review).toContain("Model: demo/alpha · Personal · Group: strong");
	expect(review).toContain("Thinking: high · Personal · Group: strong");
	expect(review).toContain("Remove project role override · Thinking: high");
	expect(review).not.toContain("Role overrides group");
	await edit("\x1b");
	expect(existsSync(join(cwd, ".pi/agent-models.json"))).toBe(false);
});

test("a forbidden shared assignment is diagnosed separately from the personal forecast", async () => {
	const { card, file } = editing();
	writeFileSync(
		file,
		JSON.stringify({ ...emptyPersonal, roles: { architect: pair } }),
	);
	const path = join(cwd, ".pi/agent-models.rules.json");
	writeFileSync(
		path,
		JSON.stringify({
			version: 1,
			deniedModels: ["demo/beta"],
			deniedProviders: [],
		}),
	);
	try {
		const edit = await card();
		const view = await edit("p", "\x1b[B", "\r", ...selectBeta);
		expect(view).toContain("Model denied");
		expect(view).toContain("demo/beta");
		const kept = await edit(esc, esc);
		expect(kept).toMatch(/Model +demo\/alpha +demo\/alpha\n +Personal · Role/);
		expect(kept).toContain("Save disabled");
	} finally {
		rmSync(path);
	}
});

test.each(["ru", "en"] as const)(
	"%s compact scope keeps the cursor and warning visible; resize or unrendered selection cannot discard",
	async (lang) => {
		const { app } = editing();
		const ru = lang === "ru",
			down = "\x1b[B",
			enter = "\r",
			esc = "\x1b";
		let height = 20;
		const screen = (await app.menu(input, lang)).component(
			vi.fn(),
			vi.fn(),
			() => height,
		);
		async function press(...keys: string[]) {
			let view: string[] = [];
			for (const key of keys) {
				await screen.handleInput(key);
				view = content(screen.render(38));
				expect(view.length).toBeLessThanOrEqual(height);
			}
			return view.join("\n");
		}
		const scope = await press(enter, ...selectBeta, "p", down);
		expect(scope).toContain(
			ru ? "› Общие настройки проекта" : "› Project settings",
		);
		const discard = (await press(enter, down)).replaceAll("\n", "");
		expect(discard).toContain(ru ? "Мои настройки" : "My settings");
		expect(discard).toContain(
			ru ? "Общие настройки проекта" : "Project settings",
		);
		expect(discard).toContain(
			ru
				? "Несохранённые правки будут потеряны."
				: "Unsaved changes will be lost.",
		);
		expect(discard).toContain(
			ru ? "› Отменить правки и перейти" : "› Discard changes and switch",
		);
		height = 2;
		expect(content(screen.render(38)).join("\n")).toContain(
			ru ? "Увеличьте" : "Enlarge",
		);
		await press(enter);
		height = 80;
		expect(await press(esc)).toContain("demo/beta");
		await press("p", down, enter);
		await screen.handleInput(down);
		await screen.handleInput(enter);
		expect(await press(esc)).toContain("demo/beta");
	},
);

test.each(["ru", "en"] as const)(
	"%s shared save requires visible confirmation, permits scrolling and discloses supplied assignments only on first save",
	async (lang) => {
		const { app } = editing();
		const path = join(cwd, ".pi/agent-models.json");
		const request = {
			...input,
			assignments: {
				project: {
					...input.assignments.project,
					roles: {
						architect: { thinking: "high" },
						other: { model: "demo/alpha" },
					},
				},
			},
		};
		let height = 30;
		const screen = (await app.menu(request, lang)).component(
			vi.fn(),
			vi.fn(),
			() => height,
		);
		const press = async (...keys: string[]) => {
			for (const key of keys) await screen.handleInput(key);
		};
		const view = () => content(screen.render(38)).join("");
		const confirm = lang === "ru" ? "› Сохранить изменения" : "› Save changes";
		const imported =
			lang === "ru"
				? "Первая запись включит и другие переданные назначения проекта."
				: "First save includes other supplied project assignments.";
		try {
			await press("\r", "p", "\x1b[B", "\r", ...selectBeta, "s", "\r");
			expect(existsSync(path)).toBe(false);
			expect(view()).toContain(imported);
			expect(view()).toContain(confirm);
			height = 1;
			await press("\r");
			expect(existsSync(path)).toBe(false);
			expect(view()).not.toContain(confirm);
			await press("\r");
			expect(existsSync(path)).toBe(false);
			height = 6;
			expect(view()).toContain(lang === "ru" ? "Увеличьте" : "Enlarge");
			await press(pgDown, enter);
			expect(existsSync(path)).toBe(false);
			height = 15;
			expect(view()).toContain(lang === "ru" ? "Увеличьте" : "Enlarge");
			await press(enter);
			expect(existsSync(path)).toBe(false);
			height = 30;
			const top = view();
			expect(top).toContain(path);
			expect(top).toContain(imported);
			expect(top).toContain(confirm);
			await press(pgDown);
			expect(view()).not.toBe(top);
			expect(view()).not.toContain(confirm);
			await press(enter, enter);
			expect(existsSync(path)).toBe(false);
			expect(view()).toBe(top);
			await press("\r");
			expect(JSON.parse(readFileSync(path, "utf8")).roles).toEqual({
				architect: { model: "demo/beta", thinking: "high" },
				other: { model: "demo/alpha" },
			});
			height = 30;
			await press("r", "s", enter);
			expect(view()).toContain(confirm);
			expect(view()).not.toContain(imported);
		} finally {
			rmSync(path, { force: true });
		}
	},
);

test("personal draft stays retryable when a required shared field becomes unreadable, while an empty draft previews Pi defaults", async () => {
	const { card, file, app } = editing();
	const path = join(cwd, ".pi/agent-models.json");
	const source = JSON.stringify({ version: 1, ...input.assignments.project });
	writeFileSync(path, source);
	try {
		const edit = await card();
		await edit(...selectBeta);
		writeFileSync(path, '{\n"missing":\n}');
		const preview = await app.api.preview({ ...input, draft: {} });
		expect(preview).toMatchObject({
			kind: "preview",
			current: {
				reason: "Invalid project settings JSON",
				fix: expect.stringContaining(`${path}:3`),
			},
		});
		if (preview.kind !== "preview") throw Error();
		expect(preview.proposed).toEqual({
			model: {
				scope: null,
				source: "unset",
				value: "demo/alpha",
				preset: null,
			},
			thinking: { scope: null, source: "unset", value: "low", preset: null },
		});
		const refused = await edit("s", enter, enter);
		expect(refused).toContain("Invalid project settings JSON");
		expect(refused.replaceAll("\n", "")).toContain(`${path}:3`);
		expect(refused).toContain("demo/beta");
		expect(refused).toContain("Save changes");
		expect(existsSync(file)).toBe(false);
		writeFileSync(path, source);
		expect(await edit(enter)).toContain("Saved · My settings");
		expect(JSON.parse(readFileSync(file, "utf8")).roles.architect).toEqual({
			model: "demo/beta",
		});
	} finally {
		rmSync(path, { force: true });
	}
});

test("exhausted shared read retries show the source and reason without losing the draft", async () => {
	const { card } = editing();
	const path = join(cwd, ".pi/agent-models.json");
	const edit = await card();
	await edit("p", "\x1b[B", "\r", ...selectBeta);
	const { storage } = await import("../src/infrastructure/index.js");
	const read = storage.read;
	const reads = vi
		.spyOn(storage, "read")
		.mockImplementation(async (file) =>
			file === path ? { error: "changed" } : read(file),
		);
	try {
		const refusal = await edit("s", enter, enter);
		expect(reads.mock.calls.filter(([file]) => file === path)).toHaveLength(3);
		expect(refusal).toContain("Project settings changed during read");
		expect(refusal.replaceAll("\n", "")).toContain(path);
		expect(refusal).toContain("demo/beta");
		expect(existsSync(path)).toBe(false);
	} finally {
		reads.mockRestore();
		rmSync(path, { force: true });
	}
});

test("shared reopen after save retains the success and diagnoses a newly malformed file", async () => {
	const { card } = editing();
	const edit = await card();
	const path = join(cwd, ".pi/agent-models.json");
	const { storage } = await import("../src/infrastructure/index.js");
	const replace = storage.replace;
	const save = vi
		.spyOn(storage, "replace")
		.mockImplementationOnce(async (...args) => {
			const result = await replace(...args);
			writeFileSync(path, '{\n"missing":\n}');
			return result;
		});
	try {
		const view = await edit(
			"p",
			"\x1b[B",
			"\r",
			...selectBeta,
			"s",
			enter,
			"\r",
		);
		expect(view).toContain("Saved · Project settings");
		expect(view).toContain("Invalid project settings JSON");
		expect(view.replaceAll("\n", "")).toContain(`${path}:3`);
	} finally {
		save.mockRestore();
		rmSync(path, { force: true });
	}
});

test("a short panel prioritizes the launch refusal above a copy warning", async () => {
	const { storage } = await import("../src/infrastructure/index.js");
	const remember = vi.spyOn(storage, "remember").mockResolvedValue(false);
	const path = join(cwd, ".pi/agent-models.json");
	writeFileSync(
		path,
		JSON.stringify({ version: 1, ...input.assignments.project }),
	);
	try {
		const { role: _, ...list } = input;
		for (const request of [input, list]) {
			const screen = (await wire().menu(request, "en")).component(
				vi.fn(),
				vi.fn(),
				() => 4,
			);
			const view = content(screen.render(38)).join("");
			expect(view).toContain("Launch not verified");
			expect(view).toContain("Esc");
		}
	} finally {
		remember.mockRestore();
		rmSync(path);
	}
});

test("scope switch reports a missing catalog role instead of a child check failure", async () => {
	const { app } = editing();
	const path = join(cwd, ".pi/agents/moved.md");
	writeFileSync(path, "---\nname: architect\ndescription: example\n---");
	try {
		const screen = (
			await app.menu(
				{
					protocolVersion: 1,
					discovery: true,
					cwd,
					role: "architect",
					user: "demo",
					session: "sample",
					assignments: {},
				},
				"en",
			)
		).component(vi.fn(), vi.fn());
		await screen.handleInput("\r");
		rmSync(path);
		for (const key of ["p", "\x1b[B", "\r"]) await screen.handleInput(key);
		const shown = content(screen.render(100)).join("\n");
		expect(shown).toContain("Unknown launch name");
		expect(shown).not.toContain("Verify the child");
	} finally {
		rmSync(path, { force: true });
	}
});

test("a roomy narrow list wraps the entire project path and error line", async () => {
	const { app } = editing();
	const path = join(cwd, ".pi/agent-models.json");
	writeFileSync(path, '{\n"missing":\n}');
	try {
		const { role: _, ...list } = input;
		const screen = (await app.menu(list, "en")).component(
			vi.fn(),
			vi.fn(),
			() => 30,
		);
		expect(content(screen.render(38)).join("")).toContain(`${path}:3`);
	} finally {
		rmSync(path);
	}
});

test("short panels retain project file diagnostics for an independent personal selection", async () => {
	const { app, file } = editing();
	writeFileSync(
		file,
		JSON.stringify({ ...emptyPersonal, roles: { architect: pair } }),
	);
	const path = join(cwd, ".pi/agent-models.json");
	writeFileSync(path, '{\n"missing":\n}');
	try {
		const { role: _, ...list } = input;
		for (const request of [input, list]) {
			const screen = (await app.menu(request, "en")).component(
				vi.fn(),
				vi.fn(),
				() => 6,
			);
			const shown = content(screen.render(38)).join("");
			expect(shown).toContain("Invalid project settings JSON");
			expect(shown).toContain(`${path}:3`);
			screen.dispose();
			expect(shown).toContain("Esc");
		}
	} finally {
		rmSync(path);
	}
});

test.each([false, true])(
	"shared scope in the same card (group=%s): keep or explicitly discard, review and confirm",
	async (group) => {
		const { card, file } = editing();
		const path = join(cwd, ".pi/agent-models.json");
		const edit = await card(input, group);
		const down = "\x1b[B",
			enter = "\r",
			esc = "\x1b";
		try {
			await edit(...selectBeta);
			for (const stay of [esc, enter]) {
				const confirm = await edit("p", down, enter);
				expect(confirm).toContain("My settings");
				expect(confirm).toContain("Project settings");
				expect(confirm).toContain("› Stay");
				expect(await edit(stay)).toContain("demo/beta");
			}
			const switched = await edit("p", down, enter, down, enter);
			expect(switched).toContain(group ? "Group: strong" : "Agent: architect");
			expect(switched).toContain("demo/alpha");
			expect(switched).toContain("› Where to save changes? Project settings");
			expect(switched).not.toContain("Draft");
			expect(switched).not.toContain("demo/beta");
			expect(switched).toContain("Save disabled");
			const review = await edit(...selectBeta, "s", enter);
			expect(review).toContain("Project file changes. Git shows the change.");
			expect(review.replaceAll("\n", "")).toContain(path);
			expect(review).toContain("after publication");
			expect(await edit(up, "s")).toEqual(review);
			expect(existsSync(path)).toBe(false);
			expect(await edit(enter)).toContain("Saved · Project settings");
			expect(
				JSON.parse(readFileSync(path, "utf8"))[group ? "groups" : "roles"][
					group ? "strong" : "architect"
				].model,
			).toBe("demo/beta");
			expect(existsSync(file)).toBe(false);
		} finally {
			rmSync(path, { force: true });
		}
	},
);

test("shared conflicts and permission failures retain the card, assignment and forecast; an unreadable source never seeds from input or copy", async () => {
	const { card, app, file, profile } = editing();
	const path = join(cwd, ".pi/agent-models.json");
	const copy = join(
		profile,
		"agent-models/shared",
		`${createHash("sha256").update(cwd).digest("hex")}.json`,
	);
	const source = JSON.stringify({ version: 1, ...input.assignments.project });
	const down = "\x1b[B",
		enter = "\r",
		shared = ["p", down, enter];
	try {
		writeFileSync(path, source);
		const a = await card();
		await a(...shared, ...selectBeta);

		chmodSync(path, 0o400);
		const refusal = await a("s", enter, enter);
		expect(refusal).toContain("No write access");
		expect(refusal).toContain("Project settings");
		expect(refusal).toContain("demo/beta");
		chmodSync(path, 0o600);
		expect(readFileSync(path, "utf8")).toBe(source);
		const incoming = JSON.stringify({
			version: 1,
			...input.assignments.project,
			roles: { architect: { thinking: "off" } },
		});
		writeFileSync(path, incoming);
		expect(await a("s", enter, enter)).toContain(externalChange.en);
		expect(readFileSync(path, "utf8")).toBe(incoming);
		expect(readFileSync(copy, "utf8")).toBe(incoming);
		a.dispose();
		const b = await card();
		expect(await b(...shared, ...selectBeta, "s", enter, enter)).toContain(
			"Saved · Project settings",
		);
		const current = readFileSync(path, "utf8");
		expect(JSON.parse(current).roles.architect).toEqual({
			model: "demo/beta",
			thinking: "off",
		});
		expect(readFileSync(copy, "utf8")).toBe(current);
		await b("r");
		writeFileSync(path, '{\n"missing":\n}');
		const broken = await b("s", enter, enter);
		b.dispose();
		expect(broken).toContain("Invalid project settings JSON");
		expect(broken.replaceAll("\n", "")).toContain(`${path}:3`);
		const damaged = await card();
		expect(await damaged(...shared)).toContain("Invalid project settings JSON");
		damaged.dispose();
		expect(readFileSync(copy, "utf8")).toBe(current);
		rmSync(path);
		symlinkSync(copy, path);
		expect(await app.api.resolveLaunch(input)).toMatchObject({
			kind: "denied",
			reason: "Cannot read project settings",
		});
		expect(
			await app.api.resolveLaunch({
				...input,
				assignments: { personal: { roles: { architect: pair } } },
			}),
		).toMatchObject({
			kind: "allowed",
			model: { scope: "personal" },
			thinking: { scope: "personal" },
		});
		expect(existsSync(file)).toBe(false);
		rmSync(path);
		writeFileSync(path, source);
		chmodSync(copy, 0o400);
		const screen = (await app.menu(input, "en")).component(vi.fn(), vi.fn());
		expect(content(screen.render(100)).join("\n")).toContain(
			"Cannot update the local copy",
		);
		expect(await app.api.resolveLaunch(input)).toMatchObject({
			kind: "allowed",
			...fields,
		});
		expect(readFileSync(copy, "utf8")).toBe(current);
		expect(readFileSync(path, "utf8")).toBe(source);
	} finally {
		rmSync(path, { force: true });
	}
});

test("project to personal: cancel scope selection or stay, then explicitly discard without transferring the group draft", async () => {
	const { card, file } = editing();
	const edit = await card(input, true);
	const enter = "\r",
		up = "\x1b[A",
		down = "\x1b[B",
		esc = "\x1b";
	await edit("p", down, enter, ...selectBeta);
	expect(await edit("p")).toContain("› ✓ Project settings");
	expect(await edit(esc)).toContain("demo/beta");
	expect(await edit("p", enter)).toContain("Project settings");
	expect(await edit("p", up, enter)).toContain(
		"Project settings\n→ My settings",
	);
	expect(await edit(enter)).toContain("demo/beta");
	expect(await edit("p", up, enter, down, enter)).toContain("demo/alpha");
	expect(await edit()).toContain("› Where to save changes? My settings");
	expect(await edit()).not.toContain("Draft");
	expect(await edit()).not.toContain("demo/beta");
	expect(existsSync(file)).toBe(false);
	expect(existsSync(join(cwd, ".pi/agent-models.json"))).toBe(false);
});

test.each(["ru", "en"] as const)(
	"%s narrow group refusal preserves the draft and scope",
	async (lang) => {
		const { app, file } = editing();
		const { panel, press, size } = terminal(
			await app.menu(input, lang),
			38,
			18,
		);
		await press(
			"g",
			"m",
			down,
			enter,
			"t",
			homeKey,
			down,
			down,
			enter,
			"s",
			enter,
		);
		const before = JSON.stringify({
			...emptyPersonal,
			groups: { strong: { model: "demo/beta" } },
		});
		writeFileSync(file, before);
		await press(enter);
		expect(content(panel.render(38)).join(" ")).toContain(externalChange[lang]);
		size.height = 2;
		await press(enter);
		size.height = 18;
		expect(await press("m")).toContain(
			lang === "ru" ? "✓ Следовать Pi" : "✓ Follow Pi",
		);
		expect(await press(esc, "t")).toContain("✓ off");
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(await app.api.resolveLaunch(input)).toMatchObject({
			model: { source: "group", value: "demo/beta" },
			thinking: { value: "high" },
		});
	},
);
test.each([false, true])(
	"first personal save to a missing profile, linked parent=%s",
	async (linked) => {
		const { app } = editing();
		const real = mkdtempSync(join(sandbox, "parent-"));
		const alias = `${real}-link`;
		symlinkSync(real, alias);
		vi.stubEnv("PI_CODING_AGENT_DIR", join(linked ? alias : real, "new"));
		const sub = mkdtempSync(join(cwd, "sub-"));
		const panel = (await app.menu({ ...input, cwd: sub }, "en")).component(
			vi.fn(),
			vi.fn(),
		);
		for (const key of ["\r", ...selectBeta, "s", enter, enter]) {
			await panel.handleInput(key);
			panel.render(80);
		}
		expect(content(panel.render(80)).join("\n")).toContain("Saved");
		expect(await app.api.preview(input)).toMatchObject({
			current: { model: { scope: "personal", value: "demo/beta" } },
		});
	},
);

test.each(["ru", "en"] as const)(
	"%s long assignment refusal stays readable and non-destructive at 38 columns",
	async (lang) => {
		const { file } = editing();
		const role = `review-${"x".repeat(250)}-end`;
		const draft = `demo/${"a".repeat(3200)}-draft`,
			saved = `demo/${"a".repeat(3200)}-saved`;
		const app = wire(
			(actions, target) =>
				mockFacts({
					model:
						actions.model.action === "send"
							? actions.model.value
							: "demo/alpha",
					thinking: "off",
				})(actions, target),
			async () => [draft, saved],
		);
		const { press, panel, frame, size } = terminal(
			await app.menu(
				{ ...input, role, catalog: { [role]: null }, assignments: {} },
				lang,
			),
			38,
			27,
		);
		await press(enter, "m", "draft", enter, "s", enter);
		const external = JSON.stringify({
			...emptyPersonal,
			roles: { [role]: { model: saved } },
		});
		writeFileSync(file, external);
		const pages = async () => {
			const views = [];
			for (let i = 0; i < 60; i++) {
				const view = await press(pgDown);
				views.push(content(view.split("\n")).join(""));
				if (/PgUp\/PgDn (\d+)\/\1\b/.test(view)) break;
			}
			return views;
		};
		expect((await pages()).join("")).toContain(role);
		await press(enter);
		const start = await press(enter);
		expect(content(start.split("\n")).join(" ")).toContain(
			externalChange[lang],
		);
		expect(start).toContain("review-");
		await press(pgDown, enter, enter);
		size.height = 15;
		await panel.handleInput(enter);
		frame();
		expect(readFileSync(file, "utf8")).toBe(external);
	},
);
test.each([false, true])(
	"disappeared shared file: never import hidden supplied settings after a stale save, independent edit=%s",
	async (independent) => {
		const { card } = editing();
		const path = join(cwd, ".pi/agent-models.json");
		writeFileSync(
			path,
			JSON.stringify({
				...emptyPersonal,
				roles: { architect: { model: "demo/alpha", thinking: "high" } },
			}),
		);
		try {
			const edit = await card();
			const warning = "First save includes other supplied project assignments.";
			await edit("p", "\x1b[B", "\r", ...selectBeta);
			if (independent) await edit("t", homeKey, down, down, "\r");
			expect(await edit("s", enter)).not.toContain(warning);
			rmSync(path);
			expect(await edit("\r")).toContain(externalChange.en);
			expect(await edit("\r")).not.toContain(warning);
			expect(existsSync(path)).toBe(false);
		} finally {
			rmSync(path, { force: true });
		}
	},
);

test("equal Thinking removals on two group members both survive an external change", async () => {
	const { file, card } = editing();
	const data = {
		...input,
		catalog: { architect: "strong", "code-reviewer": "strong" },
	};
	const write = (thinking: string) =>
		writeFileSync(
			file,
			JSON.stringify({
				...emptyPersonal,
				roles: { architect: { thinking }, "code-reviewer": { thinking } },
			}),
		);
	write("high");
	const edit = await card(data, true);
	const draft = await edit("u", "\r", "u", "\x1b[B", "\r");
	write("off");
	const bytes = readFileSync(file);
	expect(draft).toContain("Thinking");
	expect(await edit("s", enter, enter)).toContain(externalChange.en);
	expect(await edit("u")).toContain("› Undo reset · architect");
	expect(await edit(down)).toContain("› Undo reset · code-reviewer");
	expect(readFileSync(file)).toEqual(bytes);
});
test.each(["personal", "project"])(
	"incompatible second save after %s wins leaves both files intact and a repairable card",
	async (first) => {
		const { file, card } = editing();
		const shared = join(cwd, ".pi/agent-models.json");
		const original = JSON.stringify({
			...emptyPersonal,
			groups: { strong: { model: "demo/extended", thinking: "low" } },
		});
		writeFileSync(shared, original);
		try {
			const mine = first === "personal";
			const edit = await card();
			if (mine) {
				expect(await edit("p", down, enter, ...selectBeta)).toContain(
					"demo/beta",
				);
				writeFileSync(
					file,
					JSON.stringify({
						...emptyPersonal,
						roles: { architect: { thinking: "max" } },
					}),
				);
			} else {
				expect(await edit("t", endKey, enter)).toContain("max");
				writeFileSync(shared, original.replace("demo/extended", "demo/beta"));
			}
			const previous = readFileSync(shared);
			const saved = mine ? readFileSync(file) : null;
			const refused = await edit("s", enter, enter);
			for (const text of [
				"Incompatible Thinking",
				"Choose a supported level: off, low, high",
				"Save disabled",
				"max",
				"demo/beta",
			])
				expect(refused).toContain(text);
			expect(readFileSync(shared)).toEqual(previous);
			expect(existsSync(file) ? readFileSync(file) : null).toEqual(saved);
			expect(
				await (mine
					? edit("m", "\x15", "extended", enter, "s", enter, enter)
					: edit("t", endKey, enter, "s", enter, enter)),
			).toContain("Saved");
		} finally {
			rmSync(shared, { force: true });
		}
	},
);

test.each(["ru", "en"] as const)(
	"%s hidden role search opens a full folded group, then preserves both lists and alternate Esc",
	async (lang) => {
		const { app, file } = editing();
		const { role: _, ...list } = input;
		const close = vi.fn();
		const panel = (
			await app.menu(
				{
					...list,
					assignments: {
						project: {
							groups: { strong: { model: "demo/extended", thinking: "off" } },
							roles: { architect: { model: "demo/beta", thinking: "high" } },
						},
					},
					catalog: {
						solo: null,
						architect: "strong",
						"code-reviewer": "strong",
					},
				},
				lang,
			)
		).component(vi.fn(), close, () => 27);
		const press = async (...keys: string[]) => {
			for (const key of keys) {
				await panel.handleInput(key);
				content(panel.render(38));
			}
			return content(panel.render(38)).join("\n");
		};
		const esc = "\x1b[27u",
			enter = "\x1b[13u";
		const folded = await press("\x1bOD");
		expect(folded).not.toContain("architect");
		expect(folded).toContain("demo/extended");
		expect(folded).toMatch(/demo\/extended +off/);
		expect(folded).not.toContain("demo/beta");
		expect(folded).not.toContain("high");
		expect(await press("rev")).toContain("›   code-reviewer");
		expect(await press("\x1b[D")).toContain("› ▸ strong · 1 / 2");
		const group = await press(enter);
		expect(group).toContain("architect");
		expect(group).toContain("code-reviewer");
		const one = await press(esc, "\x1bOC", "\x1bOB", enter);
		expect(one).toContain("code-reviewer");
		expect(one).not.toContain("architect");
		const picker = await press("m", "demo", "\x1b[1;1B");
		expect(picker).toContain("› demo/beta");
		expect(await press(esc)).toContain("› ✓");
		expect(await press("demo", nextOption)).toBe(picker);
		expect(await press("\x15", "zzz")).toContain(
			lang === "ru" ? "Нет совпадений" : "No matches",
		);
		expect(await press(enter, "\x15")).toContain("demo/alpha");
		const only = await press("eta");
		expect(only).toContain("› demo/beta");
		expect(only).not.toContain("demo/alpha");
		expect(only).not.toContain("demo/extended");
		expect(await press(enter)).toContain("demo/beta");
		expect(await press("m")).toContain("⌕ eta▏");
		expect(await press(esc)).toContain("› ✓ demo/beta");
		const back = await press(esc, esc, down, enter);
		expect(back).toContain("›   code-reviewer");
		expect(back).toContain("⌕ rev▏");
		expect(await press("\x15")).not.toContain("architect");
		expect(await press("\x1b[C")).toContain("architect");
		const second = await press("e", "\x1bOB");
		expect(second).toContain("strong · 2 / 2");
		expect(second).toContain("›   code-reviewer");
		expect(await press(enter, "m", esc, esc)).toBe(second);
		await press(esc);
		expect(close).not.toHaveBeenCalled();
		await press(esc);
		expect(close).toHaveBeenCalledOnce();
		expect(existsSync(file)).toBe(false);
	},
);

test("English and Russian have a complete matching dictionary", async () => {
	const { default: en } = await import("../src/menu/en.js");
	const { default: ru } = await import("../src/menu/ru.js");
	expect(Object.keys(en).sort()).toEqual(Object.keys(ru).sort());
	for (const table of [en, ru])
		expect(Object.values(table).every((value) => value.trim())).toBe(true);
});

const configureKeys = ["\t", "\x1b[B", "\r"];
const nextOption = "\x1b[B",
	previousOption = "\x1b[A";
test("language selection and refusal must be rendered after movement and remain visible", async () => {
	const { app, profile } = editing();
	vi.stubEnv("LC_ALL", "ru");
	const path = join(profile, "agent-models/settings.json");
	let height = 20;
	const panel = (await app.menu(input, "en")).component(
		vi.fn(),
		vi.fn(),
		() => height,
	);
	const show = () => content(panel.render(38)).join("\n");
	for (const key of configureKeys) panel.handleInput(key);
	expect(show()).toContain("› ✓ Auto — English");
	panel.handleInput(nextOption);
	panel.handleInput(nextOption);
	await panel.handleInput("\r");
	expect(existsSync(path)).toBe(false);
	expect(show()).toContain("› Русский");
	height = 4;
	await panel.handleInput("\r");
	expect(show()).toContain("Enlarge");
	await panel.handleInput("\r");
	expect(existsSync(path)).toBe(false);
	height = 20;
	const original = '{"version":1,"language":"en"}';
	writeFileSync(path, original);
	expect(show()).toContain("› Русский");
	await panel.handleInput("\r");
	expect(show().replaceAll("\n", " ")).toContain(externalChange.en);
	expect(show()).toContain("› Русский");
	height = 3;
	await panel.handleInput("\r");
	expect(show()).toContain("Enlarge");
	expect(readFileSync(path, "utf8")).toBe(original);
	height = 20;
	expect(show()).toContain("› Русский");
});
test.each([
	["\x1b", "\r", nextOption],
	["\t", ...configureKeys, nextOption],
	[previousOption, nextOption],
])(
	"leaving a failed language choice with %j never rebases",
	async (...leave) => {
		const { app, profile } = editing();
		vi.stubEnv("LC_ALL", "en");
		const path = join(profile, "agent-models/settings.json");
		const press = await profilePanel(app);
		const original = '{"version":1,"language":"ru"}';
		writeFileSync(path, original);
		expect(
			(await press(...configureKeys, nextOption, enter)).replaceAll("\n", " "),
		).toContain(externalChange.en);
		expect((await press(...leave, enter)).replaceAll("\n", " ")).toContain(
			externalChange.en,
		);
		expect(readFileSync(path, "utf8")).toBe(original);
	},
);
async function profilePanel(app: ReturnType<typeof wire>, directory = cwd) {
	const { role: _, ...list } = input;
	const panel = (await app.menu({ ...list, cwd: directory })).component(
		vi.fn(),
		vi.fn(),
		() => 27,
	);
	return Object.assign(
		async (...keys: string[]) => {
			for (const key of keys) {
				await panel.handleInput(key);
				content(panel.render(38));
			}
			const lines = content(panel.render(38));
			for (const line of lines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(38);
			return lines.join("\n");
		},
		{ dispose: panel.dispose },
	);
}
test.each([
	["ru_RU.UTF-8", undefined, undefined, "Русский"],
	["ru-RU", "en_US", undefined, "English"],
	["ru_RU", "en", "ru", "Русский"],
	["en_GB", undefined, undefined, "English"],
	["de_DE", undefined, undefined, "English"],
	["rust", undefined, undefined, "English"],
	[undefined, undefined, undefined, "English"],
] as const)(
	"Auto: LANG=%s LC_MESSAGES=%s LC_ALL=%s shows %s without writing",
	async (lang, messages, all, name) => {
		const { app, profile } = editing();
		vi.stubEnv("LANG", lang);
		vi.stubEnv("LC_MESSAGES", messages);
		vi.stubEnv("LC_ALL", all);
		const panel = await profilePanel(app);
		expect(await panel(...configureKeys)).toContain(`› ✓ Auto — ${name}`);
		expect(await panel("\x1b[27;1;27~")).toContain("› Language / Язык");
		expect(await panel("\x1b")).not.toContain("› Language / Язык");
		expect(existsSync(join(profile, "agent-models/settings.json"))).toBe(false);
	},
);
test.each([true, false])(
	"language saved in another project refuses a stale profile, identical=%s",
	async (identical) => {
		const { app, profile, file } = editing();
		vi.stubEnv("LC_ALL", "ru_RU.UTF-8");
		const path = join(profile, "agent-models/settings.json");
		const other = mkdtempSync(join(sandbox, "project-"));
		mkdirSync(join(other, ".pi/agents"), { recursive: true });
		const nested = join(other, "sub");
		mkdirSync(nested);
		const a = await profilePanel(app),
			b = await profilePanel(app, nested);
		const russian = [...configureKeys, nextOption, nextOption, enter];
		expect(await a(...russian)).toContain("Язык профиля сохранён");
		const original = readFileSync(path, "utf8");
		expect(JSON.parse(original)).toEqual({ version: 1, language: "ru" });
		expect(existsSync(`${path}.bak`)).toBe(false);
		const failed = await b(
			...configureKeys,
			nextOption,
			...(identical ? [nextOption] : []),
			enter,
		);
		expect(failed.replaceAll("\n", " ")).toContain(externalChange.ru);
		expect(failed).toContain(identical ? "› Русский" : "› English");
		expect(await b(enter)).toBe(failed);
		expect(readFileSync(path, "utf8")).toBe(original);
		a.dispose();
		b.dispose();
		for (const dir of [cwd, other, nested]) {
			const next = await profilePanel(app, dir);
			expect(await next()).toContain("Tab Разделы");
			next.dispose();
		}
		vi.stubEnv("LC_ALL", "en");
		vi.stubEnv("PI_CODING_AGENT_DIR", join(sandbox, "unrelated"));
		expect(await (await profilePanel(app))()).toContain("Tab Sections");
		expect(existsSync(file)).toBe(false);
		expect(existsSync(join(other, ".pi/agent-models.json"))).toBe(false);
	},
);
test("malformed, changed and read-only language files are never replaced until repaired", async () => {
	const { app, profile } = editing();
	vi.stubEnv("LC_ALL", "en");
	const path = join(profile, "agent-models/settings.json");
	for (const raw of [
		"{",
		"{}",
		'{"language":"de","version":1}',
		'{"language":"ru","version":2}',
		'{"language":"en","version":1,"other":1}',
		'{"language":"ru","version":1,"language":"en"}',
	]) {
		writeFileSync(path, raw);
		const panel = await profilePanel(app);
		expect(await panel()).toContain("agent-models/settings.json");
		expect(await panel(...configureKeys)).toContain(
			"agent-models/settings.json",
		);
		await panel(nextOption, "\r");
		expect(readFileSync(path, "utf8")).toBe(raw);
		panel.dispose();
	}
	const panel = await profilePanel(app);
	await panel(...configureKeys, "\x1b");
	rmSync(path);
	expect(await panel("\r")).toContain("› ✓ Auto — English");
	writeFileSync(path, "{");
	expect(await panel(nextOption, nextOption, "\r")).toContain(
		"agent-models/settings.json",
	);
	writeFileSync(path, '{"version":1,"language":"auto"}');
	chmodSync(path, 0o400);
	expect((await panel(enter)).replaceAll("\n", " ")).toContain(
		externalChange.en,
	);
	panel.dispose();
	const retry = await profilePanel(app);
	const failed = await retry(...configureKeys, nextOption, nextOption, enter);
	expect(failed).toContain("No write access");
	expect(failed).toContain("› Русский");
	expect(failed).not.toContain("language saved");
	chmodSync(path, 0o600);
	expect(await retry(enter)).toContain("Язык профиля сохранён");
});
test.each(["ru", "en"] as const)(
	"%s long launch and provider IDs: narrow failed save is visible before a successful retry",
	async (lang) => {
		const { profile, file } = editing();
		vi.stubEnv("LC_ALL", lang);
		const ru = lang === "ru";
		const role = `review-${"x".repeat(250)}-last`,
			id = `provider-${"a".repeat(90)}/model-${"b".repeat(220)}-last`;
		const app = wire(
			async (actions, target) =>
				mockFacts({
					model:
						actions.model.action === "send"
							? actions.model.value
							: "demo/alpha",
					thinking: "off",
				})(actions, target),
			async () => [id],
		);
		const { role: _, ...base } = input;
		const screen = (
			await app.menu({ ...base, catalog: { [role]: null }, assignments: {} })
		).component(vi.fn(), vi.fn(), () => 20);
		const press = async (...keys: string[]) => {
			for (const key of keys) {
				await screen.handleInput(key);
				content(screen.render(38));
			}
			const lines = content(screen.render(38));
			for (const line of lines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(38);
			return lines.join("");
		};
		expect(await press("last", "\r", "m", "provider")).toContain(id);
		const draft = await press("\r");
		expect(draft).toContain("review-");
		expect(draft).toContain(ru ? "Мои настройки" : "My settings");
		const review = async () => {
			const start = await press("s", enter);
			expect(start).toContain(ru ? "Сохранить изменения" : "Save changes");
			const pages = [];
			for (let i = 0; i < 10; i++) {
				const text = await press(pgDown);
				pages.push(text);
				if (/PgUp\/PgDn (\d+)\/\1\b/.test(text)) break;
			}
			expect(pages.join("")).toContain(role);
			await press(enter);
			return press(enter);
		};
		const dir = join(profile, "agent-models/projects");
		chmodSync(dir, 0o500);
		try {
			const failed = await review();
			expect(failed).toContain(ru ? "Нет права записи" : "No write access");
			expect(failed).not.toContain(ru ? "Сохранено" : "Saved");
			expect(existsSync(file)).toBe(false);
		} finally {
			chmodSync(dir, 0o700);
		}
		expect(await review()).toContain(
			ru ? "Сохранено · Мои настройки" : "Saved · My settings",
		);
		expect(JSON.parse(readFileSync(file, "utf8")).roles[role]).toEqual({
			model: id,
		});
	},
);

test("catalog read failure, empty catalog and zero matches have separate keyboard recovery", async () => {
	const { app } = editing();
	const root = mkdtempSync(join(sandbox, "repair-"));
	const folder = join(root, ".pi/agents");
	mkdirSync(join(root, ".pi"));
	writeFileSync(
		join(root, ".pi/agent-models.json"),
		JSON.stringify(emptyPersonal),
	);
	writeFileSync(folder, "not a directory");
	const screen = (
		await app.menu(
			{
				protocolVersion: 1,
				discovery: true,
				cwd: root,
				user: "demo",
				session: "sample",
				assignments: {},
			},
			"en",
		)
	).component(vi.fn(), vi.fn());
	const show = () => content(screen.render(38)).join("\n");
	expect(show()).toContain("Catalog read failed");
	expect(show()).toContain("Enter Reload");
	rmSync(folder);
	mkdirSync(folder);
	await screen.handleInput("\x1b[57414u");
	expect(show()).toContain("No agents found");
	writeFileSync(
		join(folder, "role.md"),
		"---\nname: architect\ndescription: test\n---",
	);
	const reload = screen.handleInput("\n");
	const progress = show();
	await reload;
	expect(progress).toContain("No agents found");
	expect(progress).toContain("Working");
	expect(progress).not.toContain("Enter Reload");
	expect(show()).toContain("›   architect");
	screen.handleInput("zzz");
	expect(show()).toContain("No matches");
	expect(show()).toContain("Esc Clear");
	screen.handleInput("\x1b[117;5u");
	expect(show()).toContain("›   architect");
});

test("oversize model IDs remain readable across alternate keys; release events are not presses", async () => {
	editing();
	const id = `demo/${"x".repeat(700)}-tail`;
	const app = wire(mockFacts(pair), async () => [id]);
	const panel = (await app.menu(input, "en")).component(
		vi.fn(),
		vi.fn(),
		() => 15,
	);
	const key = async (data: string) => {
		await panel.handleInput(data);
		return content(panel.render(32)).join("");
	};
	expect(await key("\x1b[13;1:3u")).not.toContain("Current");
	expect(await key("\x1b[13;65:3u")).not.toContain("Current");
	expect(await key("\x1b[13;129:1u")).toContain("Current");
	expect(await key("\x1b[27;193u")).not.toContain("Current");
	await key("\x1bOM");
	await key("m");
	expect(await key(endKey)).toContain("PgUp/PgDn");
	for (let i = 0; i < 30; i++) await key("\x1b[[6;65~");
	expect(content(panel.render(32)).join("")).toContain("-tail");
	await key("\x1b");
	expect(await key("m")).toContain("› ✓ Inherit");
	await key(endKey);
	await key(pgDown);
	for (let i = 0; i < 30; i++) await key("\x1b[5;129~");
	expect(content(panel.render(32)).join("")).toContain("✓ Inherit");
	expect(content(panel.render(32)).join("")).toContain("› demo/");
	await key("zzz");
	for (const line of content(panel.render(8)))
		expect(visibleWidth(line)).toBeLessThanOrEqual(8);
	expect(await key("\x1b[117;5:3u")).toContain("No matches");
	for (const clear of ["\x1b[117;5:1u", "\x1b[117;5:2u", "\x1b[117;197:1u"]) {
		expect(await key(clear)).toContain("› ✓ Inherit");
		await key("zzz");
	}
	expect(await key("\x1b[27;5;117~")).toContain("› ✓ Inherit");
	expect(await key("\x1b[27;1;27~")).toContain("Current");
});

test("changing language re-renders a failed save without replacing its draft or translating Pi levels", async () => {
	const { profile, file } = editing();
	vi.stubEnv("LC_ALL", "en");
	const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	const app = wire(
		async (actions, target) => {
			const facts = await mockFacts({
				model: "demo/alpha",
				thinking:
					actions.thinking.action === "send" ? actions.thinking.value : "off",
			})(actions, target);
			return facts && { ...facts, supported: levels };
		},
		async () => ["demo/alpha"],
	);
	const press = await profilePanel(app);
	const list = await press("\r", "t");
	for (const level of levels) expect(list).toContain(level);
	const dir = join(profile, "agent-models/projects");
	chmodSync(dir, 0o500);
	try {
		const failed = await press(down, down, enter, "s", enter, enter);
		expect(failed).toContain("No write access");
		expect(failed).toContain("· off");
		expect(await press("\t")).toEqual(failed);
		const changed = await press(
			esc,
			"\t",
			enter,
			nextOption,
			nextOption,
			enter,
		);
		expect(changed).toContain("Нет права записи");
		expect(changed).not.toContain("No write access");
		expect(changed).toContain("high → off");
		expect(await press(enter)).toContain("· off");
		expect(existsSync(file)).toBe(false);
		const options = await press(esc, "t");
		for (const level of levels) expect(options).toContain(level);
		expect(options).toContain("› ✓ off");
		expect(options).toContain("Следовать Pi");
	} finally {
		chmodSync(dir, 0o700);
	}
	expect(await press("\x1b", "s", enter, enter)).toContain(
		"Сохранено · Мои настройки",
	);
	expect(JSON.parse(readFileSync(file, "utf8")).roles.architect).toEqual({
		thinking: "off",
	});
});

test("compact editable preview and expanded list keep their own navigation actions", async () => {
	const { app } = editing();
	const { role, ...list } = input;
	for (const [request, hint] of [
		[input, "g Group"],
		[list, "←→"],
	] as const) {
		const panel = (await app.menu(request, "en")).component(
			vi.fn(),
			vi.fn(),
			() => 6,
		);
		const lines = content(panel.render(38));
		expect(lines.join("")).toContain(role);
		expect(lines.join("")).toContain(hint);
		expect(lines.at(-1)).toContain(
			request === input ? "Enter Agent" : "Enter Open",
		);
		await panel.handleInput("\t");
		const focused = content(panel.render(38));
		expect(focused.join("").match(/›/g)).toHaveLength(1);
		expect(focused[0]).toContain("Sections · Settings");
		expect(focused[1]).toContain("› Agents");
		expect(focused.at(-1)).toContain("Enter Open  Esc Back");
		panel.dispose();
	}
});
test("a read-only group can fold with lock modifiers without opening its hidden first member", async () => {
	const { role, ...list } = input;
	const panel = (await example.menu(list, "en")).component(vi.fn(), vi.fn());
	const press = (key: string) => {
		panel.handleInput(key);
		return content(panel.render(38)).join("\n");
	};
	expect(press("\x1b[1;65:3D")).toContain(`›   ${role}`);
	expect(press("\x1b[1;193:1D")).not.toContain(role);
	expect(press("\r")).toContain("› ▾ strong");
	expect(press("\x1b[1;129:2C")).toContain(`    ${role}`);
	press(down);
	expect(press("\r")).toContain(`Agent: ${role}`);
});
test.each(["ru", "en"] as const)(
	"%s 35×12 member reset keeps controls and exposes the entire warning and long IDs",
	async (lang) => {
		const { app, file } = editing();
		const role = `review-${"x".repeat(120)}-tail`;
		let height = 9;
		const model = `demo/${"z".repeat(135)}-last`;
		const panel = (
			await app.menu(
				{
					...input,
					role,
					catalog: { [role]: "strong" },
					assignments: {
						personal: { roles: { [role]: { model: "demo/extended" } } },
						project: {
							groups: { strong: { model, thinking: "low" } },
							roles: { [role]: { thinking: "max" } },
						},
					},
				},
				lang,
			)
		).component(vi.fn(), vi.fn(), () => height);
		for (const key of ["g", "u"]) await panel.handleInput(key);
		const frame = () => {
			const lines = content(panel.render(35));
			expect(lines.length).toBeLessThanOrEqual(9);
			for (const line of lines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(35);
			const text = lines.join("");
			expect(text).toContain("PgUp/PgDn");
			expect(text).toContain("Esc");
			return text;
		};
		const first = frame();
		const frames = [first];
		for (let i = 0; i < 24; i++) {
			await panel.handleInput(pgDown);
			frames.push(frame());
		}
		const all = frames.join("\n");
		for (const text of [
			"-tail",
			"-last",
			"max",
			lang === "ru" ? "Несовместимый Thinking" : "Incompatible Thinking",
			"off, low, high",
		])
			expect(all).toContain(text);
		for (let i = 0; i < 24; i++) await panel.handleInput(pgUp);
		expect(frame()).toContain("›");
		expect(frame()).toContain(lang === "ru" ? "Увеличьте" : "Enlarge");
		expect(frame()).not.toContain("Enter");
		height = 3;
		expect(content(panel.render(35)).join("")).toContain(
			lang === "ru" ? "Увеличьте" : "Enlarge",
		);
		await panel.handleInput("\r");
		height = 9;
		expect(frame()).toBe(first);
		await panel.handleInput("\x1b");
		expect(existsSync(file)).toBe(false);
	},
);

test("a long member reset choice can scroll to its end and still preview the correct role", async () => {
	const { app } = editing();
	const name = `review-${"x".repeat(500)}-tail`;
	const panel = (
		await app.menu(
			{ ...input, catalog: { architect: "strong", [name]: "strong" } },
			"en",
		)
	).component(vi.fn(), vi.fn(), () => 14);
	for (const key of ["g", "u", nextOption]) await panel.handleInput(key);
	expect(content(panel.render(38)).join("\n")).toContain("PgUp/PgDn");
	expect(content(panel.render(38)).join("\n").match(/›/g)).toHaveLength(1);
	const pages = [];
	for (let i = 0; i < 20; i++) {
		await panel.handleInput(pgDown);
		pages.push(content(panel.render(38)).join(""));
	}
	const tail = content(panel.render(38)).join("");
	expect(pages.join("")).toContain("-tail");
	expect(tail).toContain("Modeldemo/alpha");
	await panel.handleInput(previousOption);
	expect(content(panel.render(38))).toContain("› Remove override · architect");
});
test("folded headings, adjacent groups and ungrouped agents remain keyboard reachable", async () => {
	const { app, file } = editing();
	const { role: _, ...list } = input;
	let height = 32;
	const panel = (
		await app.menu(
			{
				...list,
				catalog: {
					architect: "strong",
					review: "strong",
					helper: "tools",
					solo: null,
				},
			},
			"en",
		)
	).component(vi.fn(), vi.fn(), () => height);
	const key = async (...keys: string[]) => {
		for (const key of keys) await panel.handleInput(key);
		return content(panel.render(38)).join("\n");
	};
	expect(await key("\x1b[C", "\x1b[B")).toContain("›   review");
	expect(await key("\x1b[B")).toContain("› ▾ tools · 1");
	expect(await key("\x1b[D", "\x1b[D")).not.toContain("helper");
	expect(await key("\x1b[B", "\x1b[D", "\r", "\x1b[B")).toContain("›   solo");
	expect(await key("\r")).toContain("Agent: solo");
	expect(await key("\x1b", "\x1b[A", "\x1b[A")).toContain("› ▸ tools · 1");
	height = 5;
	expect(await key()).toContain("› ▸ tools · 1");
	height = 32;
	expect(await key("\x1b[A", "\x1b[B")).toContain("› ▸ tools · 1");
	expect(await key("\x1b[C", "\x1b[B", "\t", "\x1b[A", esc)).toContain(
		"›   helper",
	);
	expect(await key("\x1b[99999999u", "\x1b[57345u")).toContain("›   helper");
	expect(existsSync(file)).toBe(false);
});
test("closing a loading command suppresses late redraw; a read failure never leaves an active picker", async () => {
	for (const cancel of [true, false]) {
		const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
		const pending = Promise.withResolvers<never>();
		registerMenu({ registerCommand }, () => pending.promise);
		const command = registerCommand.mock.calls[0];
		if (!command) throw Error();
		const requestRender = vi.fn(),
			done = vi.fn();
		const custom = async (
			factory: (
				tui: {
					terminal: { rows: number };
					requestRender: typeof requestRender;
				},
				theme: unknown,
				keys: unknown,
				close: typeof done,
			) => Component,
		) => {
			const terminal = { rows: 49 };
			const screen = factory(
				{ requestRender, terminal },
				{ fg: vi.fn((_tone: string, line: string) => line) },
				null,
				done,
			);
			const verify = (failed: boolean) => {
				for (const [width, height, top, bottom] of [
					[160, 49, 1, 46],
					[38, 16, 0, 15],
					[104, 36, 0, 35],
				] as const) {
					terminal.rows = height;
					const view = screen.render(width);
					expect(view).toHaveLength(height);
					expect(view[top]).toMatch(/╭─+╮/);
					expect(view[bottom]).toMatch(/╰─+╯/);
					for (const line of view) {
						expect(visibleWidth(line)).toBe(width);
						expect(line).toContain("\x1b[48;2;");
					}
					expect(view.join("")).toContain(failed ? "Read failed" : "Loading");
					if (failed) expect(view.join("")).toContain("\x1b[38;2;255;210;138m");
				}
			};
			verify(false);
			screen.invalidate();
			screen.handleInput?.("\r");
			expect(done).not.toHaveBeenCalled();
			if (cancel) screen.handleInput?.("\x1b[27u");
			pending.reject(Error());
			await Promise.resolve();
			if (!cancel) {
				verify(true);
				screen.handleInput?.("\x1b");
			}
			expect(done).toHaveBeenCalledOnce();
			expect(requestRender).toHaveBeenCalledTimes(cancel ? 0 : 1);
		};
		await command[1].handler("", {
			ui: { custom },
		} as unknown as ExtensionCommandContext);
	}
});

const up = "\x1b[A",
	down = "\x1b[B",
	homeKey = "\x1b[H",
	endKey = "\x1b[F",
	pgDown = "\x1b[6~",
	pgUp = "\x1b[5~",
	enter = "\r",
	esc = "\x1b";
const strong = {
	...input,
	catalog: { architect: "strong", "code-reviewer": "strong" },
	assignments: {
		project: {
			groups: { strong: { model: "demo/extended", thinking: "high" } },
		},
		personal: {
			roles: { "code-reviewer": { model: "demo/beta", thinking: "low" } },
		},
	},
};
function terminal(
	view: Awaited<ReturnType<ReturnType<typeof wire>["menu"]>>,
	width = 38,
	height = 16,
) {
	const close = vi.fn();
	const size = { width, height };
	const panel = view.component(vi.fn(), close, () => size.height);
	const frame = () => {
		const lines = panel.render(size.width);
		expect(lines.length).toBe(size.height);
		for (const line of lines) expect(visibleWidth(line)).toBe(size.width);
		return lines.join("\n");
	};
	const press = async (...keys: string[]) => {
		for (const key of keys) {
			await panel.handleInput(key);
			frame();
		}
		return frame();
	};
	return { panel, press, frame, size, close };
}
test("End selection survives a stalled card open and resize; save grows without a stale Enter hint", async () => {
	const { app, file } = editing();
	const { storage } = await import("../src/infrastructure/index.js");
	const { role: _, ...list } = input;
	const catalog = Object.fromEntries(
		Array.from({ length: 60 }, (_, i) => [`writer-${i}`, "strong"]),
	);
	const { panel, press, size, frame } = terminal(
		await app.menu({ ...list, catalog }, "en"),
		160,
		49,
	);
	const stall = async (target: string, width: number, height: number) => {
		const entered = Promise.withResolvers<void>(),
			resume = Promise.withResolvers<void>();
		const read = storage.read;
		const spy = vi
			.spyOn(storage, "read")
			.mockImplementationOnce(async (path) => {
				entered.resolve();
				await resume.promise;
				return read(path);
			});
		const pending = panel.handleInput(enter);
		try {
			await entered.promise;
			for (const next of [size, { width, height }]) {
				Object.assign(size, next);
				const view = frame();
				expect(view).toContain(target);
				expect(view).toContain("Working");
				expect(view).not.toContain("Enter");
				panel.handleInput(enter);
				expect(existsSync(file)).toBe(false);
			}
		} finally {
			resume.resolve();
			await pending;
			spy.mockRestore();
		}
	};
	expect(await press(endKey)).toContain("›   writer-59");
	await stall("›   writer-59", 38, 16);
	expect(frame()).toContain("Agent: writer-59");
	await press(...selectBeta, "s", enter);
	expect(frame()).toContain("Enter Save");
	await stall("› Save changes", 160, 49);
	expect(JSON.parse(readFileSync(file, "utf8")).roles["writer-59"]).toEqual({
		model: "demo/beta",
	});
});
test.each(["ru", "en"] as const)(
	"%s group refusal and focus stay on the card across Save → Back → Save",
	async (lang) => {
		const { app, file } = editing();
		const catalog = Object.fromEntries(
			Array.from({ length: 30 }, (_, i) => [`writer-${i}`, "strong"]),
		);
		const { panel, press, frame, close } = terminal(
			await app.menu(
				{
					...input,
					role: "writer-0",
					catalog,
					assignments: {
						project: {
							roles: { "writer-0": { thinking: "max" } },
							groups: { strong: { model: "demo/extended" } },
						},
					},
				},
				lang,
			),
		);
		await press("g", ...selectBeta, endKey);
		const save = lang === "ru" ? "› Сохранение недоступно" : "› Save disabled";
		for (const [key, focus] of [
			[up, save],
			[down, lang === "ru" ? "› Назад" : "› Back"],
			[up, save],
		] as const) {
			expect(panel.handleInput(key)).toBeUndefined();
			const view = frame();
			for (const text of [
				focus,
				"strong",
				"writer-0",
				"demo/beta",
				"max",
				"off, low, high",
				lang === "ru" ? "Несовместимый Thinking" : "Incompatible Thinking",
			])
				expect(view).toContain(text);
			expect(view).not.toContain("Working");
		}
		expect(await press(enter)).toContain(save);
		expect(close).not.toHaveBeenCalled();
		expect(existsSync(file)).toBe(false);
	},
);
test("a long project path cannot displace the refusal or the selected group action", async () => {
	const { app } = editing();
	const root = join(
		sandbox,
		"nested-".repeat(18),
		"project-".repeat(18),
		"directory-".repeat(15),
	);
	const path = join(root, ".pi/agent-models.json");
	mkdirSync(join(root, ".pi/agents"), { recursive: true });
	writeFileSync(path, "{");
	const catalog = Object.fromEntries(
		Array.from({ length: 30 }, (_, i) => [`writer-${i}`, "strong"]),
	);
	const { press } = terminal(
		await app.menu({ ...input, cwd: root, role: "writer-0", catalog }, "en"),
	);
	await press("g", endKey);
	for (const [key, focus] of [
		[up, "› Save disabled"],
		[down, "› Back"],
		[up, "› Save disabled"],
	] as const) {
		const view = await press(key);
		expect(view).toContain("Invalid project settings JSON");
		expect(view).toContain(focus);
	}
	expect(readFileSync(path, "utf8")).toBe("{");
});
test("Save focus does not leave the card; an unrendered summary cannot write and Esc preserves the draft", async () => {
	const { app, file } = editing();
	const { panel, press, frame } = terminal(await app.menu(input, "en"), 83, 27);
	const card = await press(enter, ...selectBeta, endKey, up);
	expect(card).toContain("› Save changes");
	expect(card).toContain("Draft");
	expect(card).toContain("Reset and Pi defaults");
	expect(card).not.toContain("Enter Save");
	expect(await press(down)).toContain("› Back");
	expect(await press("s")).toEqual(card);
	panel.handleInput(enter);
	await panel.handleInput(enter);
	expect(existsSync(file)).toBe(false);
	expect(frame()).toContain("Enter Save");
	expect(await press(esc)).toEqual(card);
	expect(await press(enter, down, "r")).toContain("Enter Save");
	expect(await press(esc)).toEqual(card);
	expect(await press(down)).toContain("› Back");
	expect(await press(enter)).toContain("› Stay");
	expect(await press(enter)).toContain("› Model");
	expect(existsSync(file)).toBe(false);
	expect(await press(endKey, enter)).toContain("› Stay");
	expect(await press(esc)).toContain("demo/beta");
	expect(await press("s", enter, "\x1b[13;1:2u", "z")).toContain("Enter Save");
	expect(existsSync(file)).toBe(false);
	expect(await press(enter)).toContain("Saved · My settings");
});
test.each([
	["en", "roles", "architect"],
	["ru", "groups", "strong"],
] as const)(
	"%s save summary ignores card commands for %s: %s",
	async (lang, section, name) => {
		const { app, file, backup } = editing();
		const { panel, press, frame } = terminal(
			await app.menu(strong, lang),
			104,
			36,
		);
		const open = section === "roles" ? enter : "g";
		const card = await press(open, ...selectBeta, "s");
		expect(card).toContain(
			lang === "ru" ? "› Сохранить изменения" : "› Save changes",
		);
		expect(card).toContain(lang === "ru" ? "Черновик" : "Draft");
		expect(card).toContain("demo/beta");
		const summary = await press(enter);
		expect(summary).toContain(lang === "ru" ? "Enter Сохранить" : "Enter Save");
		expect(summary).toContain("demo/beta");
		const ignored = [
			down,
			up,
			"\x1b[D",
			"\x1b[C",
			homeKey,
			endKey,
			"\t",
			"s",
			"m",
			"t",
			"p",
			"r",
			"u",
			"\x1b[13;1:2u",
		];
		for (const key of ignored) expect(await press(key)).toEqual(summary);
		expect(await press(esc)).toEqual(card);
		expect(existsSync(file)).toBe(false);
		expect(await press(enter)).toEqual(summary);
		const details = await press(pgDown);
		expect(details).not.toEqual(summary);
		for (const key of ignored) expect(await press(key)).toEqual(details);
		expect(await press(pgUp)).toEqual(summary);
		expect(await press(pgDown)).toEqual(details);
		expect(await press(esc)).toEqual(card);
		expect(existsSync(file)).toBe(false);
		expect(await press(enter)).toEqual(summary);
		expect(await press(pgDown)).toEqual(details);
		await panel.handleInput(enter);
		await panel.handleInput(enter);
		expect(existsSync(file)).toBe(false);
		expect(frame()).toEqual(summary);
		expect(await press(pgDown)).toEqual(details);
		await panel.handleInput(enter);
		await panel.handleInput("r");
		await panel.handleInput(enter);
		expect(existsSync(file)).toBe(false);
		expect(frame()).toEqual(summary);
		// Ignored keys must not invalidate the visible confirmation between paints.
		for (const key of ignored) await panel.handleInput(key);
		expect(existsSync(file)).toBe(false);
		expect(existsSync(backup)).toBe(false);
		await panel.handleInput(enter);
		expect(JSON.parse(readFileSync(file, "utf8"))[section][name]).toEqual({
			model: "demo/beta",
		});
		expect(existsSync(backup)).toBe(false);
	},
);
test.each(["en", "ru"] as const)(
	"%s assignment frames: focus, inheritance, equal high, compact discard and redraw",
	async (lang) => {
		const { app, file } = editing();
		const { role, ...data } = strong;
		const { frame, press, size, panel, close } = terminal(
			await app.menu(data, lang),
		);
		const first = frame().split("\n");
		expect(first).toHaveLength(16);
		expect(first[0]).toContain("╭");
		const second = (await press(down)).split("\n");
		for (const lines of [first, second]) {
			expect(lines.join("")).toContain("architect");
			expect(lines.join("")).toContain("code-reviewer");
			expect(lines.at(-5)).toContain("Thinking");
			expect(lines.at(-6)).toContain(lang === "ru" ? "Модель" : "Model");
		}
		expect(second.at(-5)).toContain(
			lang === "ru" ? "Мои настройки" : "Personal",
		);
		size.width = 83;
		size.height = 27;
		const pos = () =>
			frame()
				.split("\n")
				.findIndex((line) => line.includes("code-reviewer"));
		const index = pos();
		await press(up);
		expect(pos()).toBe(index);
		expect(await press("arch", enter, down, enter)).toContain("› ✓");
		expect(await press(enter)).not.toContain(
			lang === "ru" ? "Черновик" : "Draft",
		);
		const changed = await press(enter, endKey, up, enter);
		expect(changed).toContain(lang === "ru" ? "Черновик" : "Draft");
		expect(changed).toContain("high");
		size.width = 37;
		size.height = 20;
		expect(await press(esc)).toContain(lang === "ru" ? "Остаться" : "Stay");
		await panel.handleInput(down);
		await panel.handleInput(enter);
		expect(content(frame().split("\n")).join("")).toContain(
			lang === "ru" ? "потеряны" : "lost",
		);
		size.height = 4;
		expect(await press(enter)).toContain(
			lang === "ru" ? "Увеличьте" : "Enlarge",
		);
		size.height = 20;
		expect(await press(esc)).toContain("high");
		expect(await press(esc, down, enter)).toContain("›   architect");
		expect(existsSync(file)).toBe(false);
		await press(esc);
		expect(close).not.toHaveBeenCalled();
		size.width = 83;
		await press(
			enter,
			down,
			enter,
			endKey,
			up,
			enter,
			endKey,
			up,
			enter,
			enter,
		);
		expect(JSON.parse(readFileSync(file, "utf8")).roles.architect).toEqual({
			thinking: "high",
		});
		expect(await app.api.preview({ ...data, role })).toMatchObject({
			current: {
				thinking: { value: "high", scope: "personal", source: "role" },
			},
		});
	},
);
test("mandatory roster pages count rendered pages, not queued keys; recheck after resize", async () => {
	const { app, file } = editing();
	const names = Array.from({ length: 28 }, (_, i) => `writer-${i}`);
	names[4] = `writer-${"z".repeat(2200)}-tail`;
	const { role, ...data } = strong;
	const { panel, press, frame, size } = terminal(
		await app.menu(
			{ ...data, catalog: Object.fromEntries(names.map((n) => [n, "strong"])) },
			"en",
		),
	);
	await press(up, enter, "m", "beta", enter, endKey, up, enter);
	expect(frame()).toContain("28");
	for (let i = 0; i < 60; i++) await panel.handleInput(pgDown);
	frame();
	await press(enter, enter);
	expect(existsSync(file)).toBe(false);
	await press(pgDown, enter, enter);
	expect(existsSync(file)).toBe(false);
	const seen = [];
	for (let i = 0; i < 80; i++) {
		const view = await press(pgDown);
		seen.push(content(view.split("\n")).join(""));
		if (/PgUp\/PgDn (\d+)\/\1\b/.test(view)) break;
	}
	const fragments = seen.flatMap((page) => {
		const piece = page.split(/Agent 5\/28(?! ·)/)[1];
		return piece ? [piece.split("Enter Summary")[0]] : [];
	});
	expect(fragments.join("")).toEqual(names[4]);
	for (const name of names.filter((_, i) => i !== 4))
		expect(seen.join("")).toContain(name);
	expect(seen.join("")).toContain("-tail");
	expect(seen.join("")).toContain("writer-27");
	await panel.handleInput(enter);
	await panel.handleInput(enter);
	expect(existsSync(file)).toBe(false);
	size.height = 17;
	await press(enter);
	expect(existsSync(file)).toBe(false);
	for (let i = 0; i < 80; i++)
		if (/PgUp\/PgDn (\d+)\/\1\b/.test(await press(pgDown))) break;
	await press(enter);
	expect(existsSync(file)).toBe(false);
	await press(enter);
	expect(JSON.parse(readFileSync(file, "utf8")).groups.strong.model).toBe(
		"demo/beta",
	);
});

test("Enter clears an empty result without opening a role or altering the draft", async () => {
	const { app, file } = editing();
	const { role, ...list } = input;
	const { press } = terminal(await app.menu(list, "en"), 83, 27);
	expect(await press("zzz")).toContain("› Clear search");
	expect(await press(enter)).toContain(`›   ${role}`);
	expect(await press(enter, "m")).toContain(`${role} · Choose model`);
	expect(await press("zzz")).toContain("› Clear search");
	expect(await press(enter)).toContain("› ✓ Inherit");
	expect(await press(enter)).not.toContain("Draft");
	expect(existsSync(file)).toBe(false);
});
test("a failed filtered open leaves Esc available on the refusal", async () => {
	const { app, file } = editing();
	const { role, ...list } = input;
	const { press, close } = terminal(await app.menu(list, "en"));
	await press(role);
	writeFileSync(file, "{");
	expect(await press(enter)).toContain("Esc Close");
	await press(esc);
	expect(close).toHaveBeenCalledOnce();
});
test("the two Pi defaults change only their own field and retain missing choices", async () => {
	const { app, file } = editing();
	const roles = { architect: { model: "demo/old", thinking: "max" } };
	writeFileSync(file, JSON.stringify({ ...emptyPersonal, roles }));
	const { press } = terminal(await app.menu(input, "en"), 104, 36);
	expect(await press(enter, "m")).toContain("› ✓ demo/old");
	expect(await press(enter, "t")).toContain("› ✓ max");
	expect(await press(enter)).not.toContain("Draft");
	await press(down, enter, endKey, up, enter);
	expect(await press("m")).toContain("› ✓ Follow Pi");
	expect(await press(esc, "t")).toContain("› ✓ max");
	await press(esc, down, enter, endKey, enter);
	expect(await press("t")).toContain("› ✓ Follow Pi");
	await press(esc, "s", enter, enter);
	expect(JSON.parse(readFileSync(file, "utf8")).roles.architect).toEqual({
		model: "pi",
		thinking: "pi",
	});
});
test("an older model preview cannot replace the last typed choice; provider denial preserves that draft", async () => {
	const { file } = editing();
	const rules = join(cwd, ".pi/agent-models.rules.json");
	const started = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const app = wire(
		async (actions, target) => {
			const model =
				actions.model.action === "send" ? actions.model.value : pair.model;
			if (model === "demo/slow") {
				started.resolve();
				await resume.promise;
			}
			return mockFacts({ model, thinking: "high" })(actions, target);
		},
		async () => ["demo/slow", "demo/small", "blocked/denied"],
	);
	writeFileSync(
		rules,
		JSON.stringify({
			version: 1,
			deniedModels: [],
			deniedProviders: ["blocked"],
		}),
	);
	try {
		const { press, panel } = terminal(await app.menu(input, "en"), 104, 36);
		await press(enter, "m");
		const older = panel.handleInput("s");
		await started.promise;
		expect(await press("m")).toContain("› demo/small");
		resume.resolve();
		await older;
		expect(await press(enter)).toContain("demo/small");
		expect(await press("m", "\x15", "blocked", enter)).toContain(
			"Provider denied",
		);
		expect(await press(esc, esc, "s", enter)).toContain("demo/small");
		await press(enter);
		expect(JSON.parse(readFileSync(file, "utf8")).roles.architect).toEqual({
			model: "demo/small",
		});
	} finally {
		resume.resolve();
		rmSync(rules);
	}
});
test("nested success and stale parent are distinct, both pending changes survive a nested cancellation", async () => {
	const { app, file } = editing();
	writeFileSync(
		file,
		JSON.stringify({
			...emptyPersonal,
			roles: { architect: { model: "demo/alpha" } },
		}),
	);
	const { press } = terminal(await app.menu(input, "en"), 104, 36);
	const member = [homeKey, down, down, down, down, enter];
	await press("g", "u", enter, "t", homeKey, down, down, enter, ...member);
	const result = await press("beta", enter, "s", enter, enter);
	expect(result).toContain("Saved · My settings · architect");
	expect(result).toContain(externalChange.en);
	expect(result).not.toContain("Enter Reload");
	const nested = readFileSync(file, "utf8");
	expect(JSON.parse(nested)).toEqual({
		...emptyPersonal,
		roles: { architect: { model: "demo/beta" } },
	});
	await press(...member, esc, esc);
	expect(await press("s")).toContain(externalChange.en);
	expect(await press("u")).toContain("› Undo reset · architect");
	expect(await press(esc, "t")).toContain("✓ off");
	await press(esc, "s", enter);
	expect(readFileSync(file, "utf8")).toBe(nested);
});
test("masked oversized assignments require every labelled fragment before an explicit save", async () => {
	const { file } = editing();
	const model = `demo/${"q".repeat(6000)}-tail`;
	const app = wire(mockFacts(pair), async () => [model]);
	const { press } = terminal(
		await app.menu(
			{ ...input, assignments: { session: { roles: { architect: pair } } } },
			"en",
		),
		83,
		27,
	);
	const review = await press(enter, "m", "tail", enter, "s", enter);
	expect(review).toContain("Read all 0/");
	expect(review).toContain("Session");
	await press(pgDown, enter, enter);
	expect(existsSync(file)).toBe(false);
	const parts = [];
	for (let i = 0; i < 30; i++) {
		const frame = await press(pgDown);
		const text = content(frame.split("\n")).join("");
		const part = text.split("In this scope · Model")[1];
		if (part) parts.push(part.split(/Enter Summary|Model/)[0]);
		if (/PgUp\/PgDn (\d+)\/\1\b/.test(frame)) break;
	}
	expect(parts.join("")).toEqual(model);
	await press(enter);
	expect(existsSync(file)).toBe(false);
	await press(enter);
	expect(JSON.parse(readFileSync(file, "utf8")).roles.architect).toEqual({
		model,
	});
});

test.each(["en", "ru"] as const)(
	"66-column %s list keeps the column labels through movement with wrapped model IDs",
	async (lang) => {
		const { app } = editing();
		const { role, ...list } = strong;
		const { frame, press } = terminal(
			await app.menu(
				{
					...list,
					assignments: {
						project: {
							groups: {
								strong: {
									model: "anthropic/claude-opus-4-6",
									thinking: "high",
								},
							},
						},
						personal: {
							roles: {
								"code-reviewer": {
									model: "openai-codex/gpt-5.3-codex",
									thinking: "off",
								},
							},
						},
					},
				},
				lang,
			),
			66,
			20,
		);
		const first = frame().split("\n");
		const next = (await press(down)).split("\n");
		for (const lines of [first, next]) {
			const column = lines
				.find((line) => line.includes("Thinking"))
				?.indexOf("Thinking");
			expect(column).toBeGreaterThan(0);
			expect(lines.find((line) => line.includes(role))?.indexOf("high")).toBe(
				column,
			);
			expect(
				lines.find((line) => line.includes("code-reviewer"))?.indexOf("off ◆"),
			).toBe(column);
			expect(lines.join("")).toContain(
				lang === "ru" ? "Проект · strong" : "Project · strong",
			);
		}
		expect(first.findIndex((line) => line.includes(role))).toBe(
			next.findIndex((line) => line.includes(role)),
		);
	},
);

test("Tab preserves both pickers, a filtered model and the member field; Pi must remain checked", async () => {
	const { app, file } = editing();
	const { press } = terminal(await app.menu(input, "en"), 83, 27);
	const member = await press(
		"g",
		homeKey,
		down,
		down,
		down,
		down,
		"\x1b[C",
		enter,
	);
	expect(member).toContain("Thinking");
	expect(await press("\t")).toBe(member);
	const model = await press(esc, esc, "\x1b[D", enter, "p");
	expect(model).toContain("› demo/alpha");
	expect(await press("\t")).toBe(model);
	await press(enter, down, down, enter, endKey, up, enter);
	expect(await press("m")).toContain("› ✓ Follow Pi");
	expect(existsSync(file)).toBe(false);
});
test("End in an unfiltered picker shows the denied provider and preserves the existing draft", async () => {
	const { file } = editing();
	const path = join(cwd, ".pi/agent-models.rules.json");
	const app = wire(mockFacts(pair), async () => ["demo/alpha", "blocked/no"]);
	writeFileSync(
		path,
		JSON.stringify({
			version: 1,
			deniedModels: [],
			deniedProviders: ["blocked"],
		}),
	);
	try {
		const { press } = terminal(await app.menu(input, "en"), 38, 16);
		const last = await press(
			enter,
			"t",
			homeKey,
			down,
			down,
			enter,
			"m",
			endKey,
		);
		expect(last).toContain("› blocked/no");
		expect(last).toContain("Provider denied");
		expect(last).toContain("🔒");
		expect(await press(enter)).toBe(last);
		expect(await press(esc)).toContain("off");
		expect(existsSync(file)).toBe(false);
	} finally {
		rmSync(path);
	}
});
test("long removed override in a short shared group must be completely reviewed under a personal mask", async () => {
	const { app, file } = editing();
	const path = join(cwd, ".pi/agent-models.json");
	const value = `demo/${"abcdef012345".repeat(250)}-last`;
	const old = JSON.stringify({
		...emptyPersonal,
		roles: { architect: { model: value, thinking: "high" } },
	});
	writeFileSync(path, old);
	writeFileSync(
		file,
		JSON.stringify({ ...emptyPersonal, roles: { architect: pair } }),
	);
	try {
		const { press, panel } = terminal(await app.menu(input, "en"), 83, 27);
		const first = await press("g", "p", down, enter, "u", enter, "s", enter);
		expect(first).toContain("All project participants");
		expect(first).toContain("Read all 0/");
		await press(enter);
		expect(readFileSync(path, "utf8")).toBe(old);
		const parts = [];
		for (let i = 0; i < 30; i++) {
			const page = await press(pgDown);
			const text = content(page.split("\n")).join("");
			const part = text.split(
				"Agent 1/1 · Remove project role override · Model",
			)[1];
			if (part) parts.push(part.split("Enter Summary")[0]);
			if (/PgUp\/PgDn (\d+)\/\1\b/.test(page)) break;
		}
		expect(parts.join("")).toBe(
			`Remove project role override · Model: ${value}`,
		);
		await panel.handleInput(enter);
		await panel.handleInput(enter);
		expect(readFileSync(path, "utf8")).toBe(old);
		expect(await press()).toContain("› Save changes");
		await press(enter);
		expect(JSON.parse(readFileSync(path, "utf8")).roles).toEqual({});
	} finally {
		rmSync(path);
	}
});
test("shared roster: a real last page alone cannot unlock the summary; all members must appear before a new Enter", async () => {
	const { app } = editing();
	const path = join(cwd, ".pi/agent-models.json");
	const names = Array.from(
		{ length: 36 },
		(_, i) => `author-${i.toString().padStart(2, "0")}`,
	);
	const { role: _, ...list } = input;
	const { press, panel, frame } = terminal(
		await app.menu(
			{
				...list,
				catalog: Object.fromEntries(names.map((name) => [name, "strong"])),
			},
			"en",
		),
		83,
		27,
	);
	try {
		expect(
			await press(up, enter, "p", down, enter, ...selectBeta, "s", enter),
		).toContain("36/36");
		for (let i = 0; i < 60; i++) await panel.handleInput(pgDown);
		expect(frame()).toMatch(/PgUp\/PgDn (\d+)\/\1\b/);
		await press(enter, enter);
		expect(existsSync(path)).toBe(false);
		const pages = [];
		for (let i = 0; i < 80; i++) {
			const view = await press(pgDown);
			pages.push(view);
			if (/PgUp\/PgDn (\d+)\/\1\b/.test(view)) break;
		}
		for (const name of names) expect(pages.join("")).toContain(name);
		expect(await press(enter)).toContain("All project participants");
		expect(existsSync(path)).toBe(false);
		await press(enter);
		expect(JSON.parse(readFileSync(path, "utf8")).groups.strong.model).toBe(
			"demo/beta",
		);
	} finally {
		rmSync(path, { force: true });
	}
});

test.each(["ru", "en"] as const)(
	"38×16 %s: long provider IDs leave both roles, both markers and a stable footer in a mixed catalog",
	async (lang) => {
		editing();
		const app = wire(
			async (actions, target) => ({
				actions,
				target,
				piVersion: "1.10.0",
				trusted: true,
				availability: "available",
				model:
					actions.model.action === "send" ? actions.model.value : "demo/alpha",
				thinking:
					actions.thinking.action === "send" ? actions.thinking.value : "high",
				supported: ["low", "medium", "high", "xhigh"],
			}),
			async () => [],
		);
		const { role: _, ...list } = strong;
		const { frame, press } = terminal(
			await app.menu(
				{
					...list,
					catalog: {
						...list.catalog,
						detective: "standard",
						"documentation-expert": "cheap",
						review: "standard",
					},
					assignments: {
						project: {
							groups: {
								strong: {
									model: "anthropic/claude-opus-4-6",
									thinking: "high",
								},
								standard: {
									model: "openai-codex/gpt-5.3-codex",
									thinking: "medium",
								},
							},
						},
						personal: {
							roles: {
								"code-reviewer": {
									model: "openai-codex/gpt-5.3-codex",
									thinking: "xhigh",
								},
							},
						},
					},
				},
				lang,
			),
		);
		for (const view of [frame(), await press(down)]) {
			expect(view).toContain("architect");
			expect(view).toContain("code-reviewer");
			expect(view).toContain("xhigh ◆");
			expect(view).toContain("gpt-5.3-codex ◆");
			expect(view.split("\n").at(-5)).toContain("Thinking");
			expect(view.split("\n").at(-6)).toContain(
				lang === "ru" ? "Модель" : "Model",
			);
		}
	},
);

test.each(["ru", "en"] as const)(
	"38×16 %s: disabled Save shows the incompatible pair and supported levels without promising Enter",
	async (lang) => {
		const { app, file } = editing();
		const { press } = terminal(
			await app.menu(
				{
					...input,
					assignments: {
						project: {
							roles: { architect: { model: "demo/extended", thinking: "max" } },
						},
					},
				},
				lang,
			),
		);
		const denied = await press(enter, ...selectBeta, "s");
		for (const text of [
			"architect",
			"demo/beta",
			"max",
			"off, low, high",
			lang === "ru" ? "› Сохранение недоступно" : "› Save disabled",
		])
			expect(denied).toContain(text);
		expect(denied).toContain(lang === "ru" ? "Мои настройки" : "My settings");
		expect(
			denied.match(/Несовместимый Thinking|Incompatible Thinking/g),
		).toHaveLength(1);
		expect(denied).not.toContain("Enter");
		expect(await press(enter)).toEqual(denied);
		expect(existsSync(file)).toBe(false);
	},
);

test.each([true, false])(
	"nested save rereads the original view after leaving the parent: list=%s",
	async (list) => {
		const { app, file } = editing();
		const { role, ...data } = input;
		const { press } = terminal(
			await app.menu(list ? data : input, "en"),
			104,
			36,
		);
		await press(
			...(list ? [up, enter] : ["g"]),
			homeKey,
			down,
			down,
			down,
			down,
			enter,
			"beta",
			enter,
			"s",
			enter,
			enter,
		);
		expect(JSON.parse(readFileSync(file, "utf8")).roles[role]).toEqual({
			model: "demo/beta",
		});
		expect(await press(esc)).toContain("demo/beta");
	},
);
test("marked Enter repeat cannot confirm and Stay returns to editing", async () => {
	const { app, file } = editing();
	const { press } = terminal(await app.menu(input, "en"), 83, 27);
	await press(enter, ...selectBeta, "s", enter, "\x1b[13;1:2u");
	expect(existsSync(file)).toBe(false);
	expect(await press(esc, esc, enter)).toContain("› Model");
});
test("review counts wrapped labels for masked assignments, not just character area", async () => {
	const { file } = editing();
	const value = `demo/${"q".repeat(360)}`;
	const app = wire(mockFacts(pair), async () => [value]);
	const { press } = terminal(
		await app.menu(
			{ ...input, assignments: { session: { roles: { architect: pair } } } },
			"en",
		),
	);
	const summary = await press(enter, "m", endKey, enter, "s", enter);
	expect(summary).toContain("Read all");
	await press(enter);
	expect(existsSync(file)).toBe(false);
});

test("session mask cannot hide a prohibited personal selection in the menu", async () => {
	const { file } = editing(),
		rules = join(cwd, ".pi/agent-models.rules.json");
	const app = wire(mockFacts(pair), async () => ["bad/restricted"]);
	writeFileSync(
		rules,
		JSON.stringify({
			version: 1,
			deniedModels: ["bad/restricted"],
			deniedProviders: [],
		}),
	);
	try {
		const { press } = terminal(
			await app.menu(
				{ ...input, assignments: { session: { roles: { architect: pair } } } },
				"en",
			),
		);
		const denied = await press(enter, "m", endKey);
		expect(denied).toContain("Model denied");
		expect(await press(enter)).toEqual(denied);
		expect(await press(esc, "s")).toContain("Save disabled");
		expect(existsSync(file)).toBe(false);
	} finally {
		rmSync(rules);
	}
});
test("pending member reset keeps group, selected member and scope without authorizing the result", async () => {
	const { app, file } = editing();
	const { panel, press, frame } = terminal(await app.menu(strong, "en"));
	await press("g", "u");
	const pending = panel.handleInput(down);
	const progress = frame();
	panel.handleInput(enter);
	await pending;
	expect(progress).toContain("Group: strong");
	expect(progress).toContain("› Remove override · code-reviewer");
	expect(progress).toContain("My settings");
	expect(progress.match(/Working/g)).toHaveLength(1);
	expect(progress).not.toContain("Enter");
	await panel.handleInput(enter);
	expect(frame()).toContain("› Remove override · code-reviewer");
	expect(existsSync(file)).toBe(false);
});
test("compact disabled actions keep scope and Thinking beside a long model, with the full ID in details", async () => {
	const { file } = editing();
	const model = `demo/${"x".repeat(350)}-last`;
	const app = wire(mockFacts({ model, thinking: "max" }), async () => [model]);
	const { press } = terminal(
		await app.menu(
			{
				...input,
				assignments: { project: { roles: { architect: { thinking: "max" } } } },
			},
			"en",
		),
	);
	await press(enter, "m", endKey, enter, endKey);
	for (const [key, focus] of [
		[up, "› Save disabled"],
		[down, "› Back"],
	] as const) {
		const view = await press(key);
		expect(view).toContain(focus);
		expect(view).toContain("My settings");
		expect(view).toMatch(/demo\/x+… · max/);
		expect(view.match(/Incompatible Thinking/g)).toHaveLength(1);
	}
	const details = [];
	for (let i = 0; i < 2; i++)
		details.push(...content((await press(pgDown)).split("\n")).slice(2, -1));
	expect(details.join("")).toContain(model);
	expect(existsSync(file)).toBe(false);
});
test("a stale member-only group edit keeps the proposed group pair next to Save and Back", async () => {
	const { app, file } = editing();
	const { press, size } = terminal(await app.menu(strong, "en"), 104, 36);
	await press("g", "u", down, enter, "s", enter);
	const external = JSON.stringify(emptyPersonal);
	writeFileSync(file, external);
	await press(enter);
	size.width = 38;
	size.height = 16;
	for (const [key, focus] of [
		[down, "› Back"],
		[up, "› Save disabled"],
	] as const) {
		const view = await press(key);
		expect(view).toContain(focus);
		expect(view).toContain("My settings");
		expect(view).toContain("demo/extended · high");
		expect(content(view.split("\n")).join(" ")).toContain(externalChange.en);
	}
	expect(readFileSync(file, "utf8")).toBe(external);
});
test("member reset requires the complete labelled forecast and a separate visible decision", async () => {
	const { app, file } = editing();
	const model = `demo/${"ab".repeat(280)}-final`;
	const { press, panel } = terminal(
		await app.menu(
			{
				...input,
				assignments: {
					personal: { roles: { architect: pair } },
					project: { groups: { strong: { model, thinking: "high" } } },
				},
			},
			"en",
		),
	);
	const first = await press("g", "u");
	expect(first).toContain("Read all");
	expect(await press(enter)).toEqual(first);
	expect(await press(pgDown, enter, enter)).toContain("Read all");
	const parts = [];
	for (let i = 0; i < 20; i++) {
		const text = await press(pgDown);
		parts.push(content(text.split("\n")).join(""));
		if (/PgUp\/PgDn (\d+)\/\1\b/.test(text)) break;
	}
	expect(
		parts
			.flatMap((text) =>
				text.includes("ababa")
					? [text.split("Agent 1/1 · Model")[1]?.split("Enter Summary")[0]]
					: [],
			)
			.join(""),
	).toEqual(model);
	await panel.handleInput(enter);
	await panel.handleInput(enter);
	expect(await press()).toContain("› Remove override");
	expect(await press(enter)).toContain("Draft");
	expect(existsSync(file)).toBe(false);
});
test("Home and End open the filtered targets, including the last folded group", async () => {
	const { app } = editing();
	const { role: _, ...list } = input;
	const { press } = terminal(
		await app.menu(
			{
				...list,
				catalog: { "test-one": "first", "test-two": "second", other: "second" },
			},
			"en",
		),
		83,
		27,
	);
	expect(await press("test", endKey)).toContain("›   test-two");
	expect(await press("\x1b[D")).toContain("› ▸ second · 1 / 2");
	expect(await press(homeKey, enter)).toContain("Group: first");
	expect(await press(esc, endKey, enter)).toContain("Group: second");
	expect(await press(esc, homeKey, down, enter)).toContain("Agent: test-one");
});
test("shared review refuses a changed masked member assignment even when launch fields stay equal", async () => {
	const { app, file } = editing(),
		path = join(cwd, ".pi/agent-models.json");
	writeFileSync(
		file,
		JSON.stringify({ ...emptyPersonal, roles: { architect: pair } }),
	);
	const update = (thinking: string) =>
		writeFileSync(
			path,
			JSON.stringify({ ...emptyPersonal, roles: { architect: { thinking } } }),
		);
	try {
		update("off");
		const { press } = terminal(await app.menu(input, "en"), 104, 36);
		const before = await press(
			"g",
			"p",
			down,
			enter,
			...selectBeta,
			"s",
			enter,
		);
		expect(before).toContain("Personal");
		expect(before).toContain("Thinking: off");
		update("low");
		const next = await press(enter);
		expect(next).toContain(externalChange.en);
		await press(enter);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
			...emptyPersonal,
			roles: { architect: { thinking: "low" } },
		});
	} finally {
		rmSync(path, { force: true });
	}
});
test("compact preview cannot open an invisible group and long details show every model character", async () => {
	const { app } = editing();
	const { press } = terminal(await app.menu(input, "en"), 38, 2);
	expect(await press("g")).not.toContain("Group: strong");
	const model = `demo/${"xyz".repeat(98)}-end`;
	const { press: show } = terminal(
		await example.menu(
			{
				...input,
				assignments: {
					project: { roles: { architect: { model, thinking: "high" } } },
				},
			},
			"en",
		),
		38,
		17,
	);
	await show(enter);
	const pages = await show(pgDown);
	expect(content(pages.split("\n")).join("")).toContain(model);
});
test("losing a shared file before confirming the last removal does not recreate it", async () => {
	const { app } = editing(),
		path = join(cwd, ".pi/agent-models.json");
	writeFileSync(
		path,
		JSON.stringify({ ...emptyPersonal, roles: { architect: pair } }),
	);
	try {
		const { press } = terminal(
			await app.menu({ ...input, assignments: {} }, "en"),
			104,
			36,
		);
		await press(enter, "p", down, enter, "r", "s", enter);
		rmSync(path);
		expect(await press(enter)).toContain(externalChange.en);
		expect(existsSync(path)).toBe(false);
	} finally {
		rmSync(path, { force: true });
	}
});

test("group summary blocks a resize to three rows before paginating the roster", async () => {
	const { app, file } = editing();
	const { role, ...data } = strong;
	const { press, size, frame } = terminal(await app.menu(data, "en"));
	await press(up, enter, "m", "beta", enter, "s", enter);
	for (const height of [3, 2, 1]) {
		size.height = height;
		expect(frame()).toContain("Enlarge");
		await press(enter);
		expect(existsSync(file)).toBe(false);
	}
	size.height = 16;
	expect(frame()).toContain("demo/beta");
});

test("card settings include the scope picker and preserve the draft when staying", async () => {
	const { app, file } = editing();
	const { press } = terminal(await app.menu(input, "en"));
	const tab = await press(enter, ...selectBeta, "\t", endKey);
	expect(tab).toContain("› Where to save changes?");
	expect(await press(enter)).toContain("› ✓ My settings");
	expect(await press(down, enter)).toContain("› Stay");
	expect(await press(enter)).toContain("demo/beta");
	expect(existsSync(file)).toBe(false);
});
test("the page range stays flush with the right edge at 38 columns", async () => {
	const { app } = editing();
	const { press } = terminal(await app.menu(input, "en"));
	const picker = await press("g");
	expect(picker).toContain("PgUp/PgDn");
	for (const line of picker.split("\n")) expect(visibleWidth(line)).toBe(38);
});
test("compact group review retains the impact count next to a long launch pair", async () => {
	const { file } = editing(),
		model = `demo/${"x".repeat(48)}`;
	const app = wire(
		async (actions, target) =>
			mockFacts({
				model:
					actions.model.action === "send" ? actions.model.value : pair.model,
				thinking: "high",
			})(actions, target),
		async () => [model],
	);
	const { role, ...data } = strong;
	const { press } = terminal(
		await app.menu(
			{
				...data,
				catalog: Object.fromEntries(
					Array.from({ length: 8 }, (_, i) => [`agent-${i}`, "strong"]),
				),
			},
			"en",
		),
	);
	const review = await press(up, enter, "m", endKey, enter, "s", enter);
	expect(review).toContain("Read all");
	expect(review).toContain("8/8");
	await press(enter);
	expect(existsSync(file)).toBe(false);
});

test.each([true, false])(
	"paging a compact list notice shows the entire diagnostic; Enter returns to the agent without opening it (editable=%s)",
	async (editable) => {
		const { app: editor } = editing();
		const app = editable ? editor : wire(mockFacts(pair));
		const path = join(cwd, ".pi/agent-models.json");
		writeFileSync(path, '{\n"missing":\n}');
		try {
			const { role, ...list } = input;
			const { press, frame } = terminal(await app.menu(list, "en"));
			expect(frame()).toContain("PgUp/PgDn");
			const notice = await press(pgDown);
			expect(content(notice.split("\n")).join("")).toContain(`${path}:3`);
			expect(await press(enter)).toContain(`›   ${role}`);
		} finally {
			rmSync(path);
		}
	},
);
test("a filtered model advertises clearing the filter before returning to the editor", async () => {
	const { app } = editing();
	const { press } = terminal(await app.menu(input, "en"));
	expect(await press(enter, "m", "beta")).toContain("Esc Clear");
	expect(await press(esc)).toContain("Esc Back");
	expect(await press(esc)).toContain("› Model");
});

test("review includes session-masked group assignment and the value of a changing personal exception", async () => {
	const { app, file } = editing();
	const path = join(cwd, ".pi/agent-models.json");
	const update = (model: string) =>
		writeFileSync(
			file,
			JSON.stringify({ ...emptyPersonal, roles: { architect: { model } } }),
		);
	update("demo/extended");
	const { press } = terminal(
		await app.menu(
			{
				...input,
				assignments: { session: { groups: { strong: { thinking: "high" } } } },
			},
			"en",
		),
		104,
		36,
	);
	const first = await press(
		"g",
		"p",
		down,
		enter,
		"t",
		homeKey,
		down,
		down,
		enter,
		"s",
		enter,
	);
	expect(first).toContain("off");
	expect(first).toContain("demo/extended");
	update("demo/beta");
	const next = await press(enter);
	expect(next).toContain("demo/beta");
	expect(existsSync(path)).toBe(false);
});
test("a forbidden original model is not a shortcut around picker restrictions", async () => {
	const { file } = editing(),
		rules = join(cwd, ".pi/agent-models.rules.json");
	writeFileSync(
		file,
		JSON.stringify({
			...emptyPersonal,
			roles: { architect: { model: "bad/original" } },
		}),
	);
	writeFileSync(
		rules,
		JSON.stringify({
			version: 1,
			deniedModels: ["bad/original"],
			deniedProviders: [],
		}),
	);
	try {
		const app = wire(mockFacts(pair), async () => [
			"bad/original",
			"demo/beta",
		]);
		const { press } = terminal(
			await app.menu(
				{ ...input, assignments: { session: { roles: { architect: pair } } } },
				"en",
			),
			83,
			27,
		);
		await press(enter, ...selectBeta);
		expect(await press("m", "\x15", "original", enter)).toContain(
			"Model denied",
		);
		expect(await press(esc, esc, "s")).toContain("demo/beta");
	} finally {
		rmSync(rules);
	}
});
test("keypad Home End PgUp PgDn match their ordinary counterparts", async () => {
	const { app } = editing();
	const { role: _, ...list } = strong;
	const a = terminal(await app.menu(list, "en"));
	const expected = [];
	for (const k of [endKey, homeKey, pgDown, pgUp])
		expected.push(await a.press(k));
	a.panel.dispose();
	const b = terminal(await app.menu(list, "en"));
	for (const [, n] of [
		[endKey, 57424],
		[homeKey, 57423],
		[pgDown, 57422],
		[pgUp, 57421],
	] as const)
		expect(expected.shift()).toEqual(await b.press(`\x1b[${n}u`));
});
test("shared nested edit preserves personal settings and refreshes the group without writing it", async () => {
	const { app, file } = editing(),
		path = join(cwd, ".pi/agent-models.json");
	const raw = JSON.stringify({
		...emptyPersonal,
		roles: { architect: { thinking: "high" } },
	});
	writeFileSync(file, raw);
	try {
		const { press } = terminal(await app.menu(input, "en"), 104, 36);
		const summary = await press(
			"g",
			"p",
			down,
			enter,
			homeKey,
			down,
			down,
			down,
			down,
			enter,
			"beta",
			enter,
			"s",
			enter,
		);
		expect(summary).toContain("Project settings");
		expect(content(summary.split("\n")).join("")).toContain(path);
		await press(enter);
		expect(JSON.parse(readFileSync(path, "utf8")).roles.architect).toEqual({
			model: "demo/beta",
			thinking: "high",
		});
		expect(readFileSync(file, "utf8")).toEqual(raw);
	} finally {
		rmSync(path, { force: true });
	}
});

test("same-length change to shared roster clears every reviewed page", async () => {
	const { app, file } = editing(),
		path = join(cwd, ".pi/agent-models.json");
	const update = (model: string) =>
		writeFileSync(
			file,
			JSON.stringify({ ...emptyPersonal, roles: { architect: { model } } }),
		);
	update("demo/alpha");
	const { role, ...data } = input;
	const { press } = terminal(
		await app.menu(
			{
				...data,
				catalog: {
					[role]: "strong",
					...Object.fromEntries(
						Array.from({ length: 26 }, (_, i) => [`review-${i}`, "strong"]),
					),
				},
			},
			"en",
		),
		83,
		27,
	);
	const start = await press(
		up,
		enter,
		"p",
		down,
		enter,
		...selectBeta,
		"s",
		enter,
	);
	const count = start.match(/Read all 0\/(\d+)/)?.[1];
	expect(count).toBeDefined();
	for (let i = 0; i < Number(count); i++) await press(pgDown);
	await press(enter);
	update("demo/beta");
	const changed = await press(enter);
	expect(changed).toContain(`Read all 0/${count}`);
	await press(enter);
	expect(existsSync(path)).toBe(false);
});
test("inherited model continuation identifies object and field after a Thinking-only change", async () => {
	const { app, file } = editing();
	const model = `demo/${"0123xyz".repeat(551)}-end`;
	const { press } = terminal(
		await app.menu(
			{
				...input,
				assignments: {
					project: { groups: { strong: { model, thinking: "high" } } },
				},
			},
			"en",
		),
		83,
		27,
	);
	expect(
		await press(enter, "t", homeKey, down, down, enter, "s", enter),
	).toContain("Read all");
	const parts = [];
	for (let i = 0; i < 30; i++) {
		const page = await press(pgDown);
		const block = content(page.split("\n")).join("");
		if (block.includes("0123xyz")) {
			expect(block).toContain("Agent: architect · After saving · Model");
			parts.push(
				block.split("After saving · Model")[1]?.split("Enter Summary")[0],
			);
		}
		if (/PgUp\/PgDn (\d+)\/\1\b/.test(page)) break;
	}
	expect(parts.join("")).toBe(`Model: ${model} · Project · Group: strong`);
	await press(enter);
	expect(existsSync(file)).toBe(false);
});
test("equal role removal changes source and count without a value diamond", async () => {
	const { app, file } = editing();
	writeFileSync(
		file,
		JSON.stringify({
			...emptyPersonal,
			roles: { architect: { model: "demo/alpha" } },
			groups: { strong: { model: "demo/alpha", thinking: "high" } },
		}),
	);
	const { press } = terminal(
		await app.menu(
			{ ...input, catalog: { architect: "strong", other: "strong" } },
			"en",
		),
		104,
		36,
	);
	const draft = await press("g", "u", enter);
	expect(draft).not.toContain("◆");
	expect(draft).toMatch(/architect .*→/);
	const summary = await press("s", enter);
	expect(summary).toContain("1/2");
	expect(summary).toContain("→ architect");
	expect(summary).toContain("= other");
	expect(summary).toContain("−Model: demo/alpha");
});
test("Stay forgets summary pages and returns to the last edited field", async () => {
	const { app, file } = editing();
	const { role: _, ...list } = input;
	const catalog = Object.fromEntries(
		Array.from({ length: 30 }, (_, i) => [`writer-${i}`, "strong"]),
	);
	const { press } = terminal(
		await app.menu({ ...list, catalog }, "en"),
		83,
		27,
	);
	expect(
		await press(
			up,
			enter,
			...selectBeta,
			"t",
			homeKey,
			down,
			down,
			enter,
			"s",
			enter,
		),
	).toContain("Read all 0/");
	const first = await press(pgDown);
	expect(first).toContain("Enter Summary");
	expect(await press("z")).toEqual(first);
	expect(await press(enter)).toContain("Read all 1/");
	expect(await press(esc)).toContain("Draft");
	expect(await press(esc)).toContain("› Stay");
	expect(await press(enter)).toContain("› Thinking");
	expect(await press("s", enter)).toContain("Read all 0/");
	expect(existsSync(file)).toBe(false);
});
test("compact agent preview cannot activate an invisible target after resize", async () => {
	const { app } = editing();
	const { press, size, frame, panel } = terminal(
		await app.menu(input, "en"),
		38,
		2,
	);
	frame();
	await press("g", enter);
	size.height = 16;
	expect(frame()).toContain("› architect");
	expect(panel.render(0)).toEqual([]);
});

const externalChange = {
	en: "The file has changed. Saving would overwrite other changes.",
	ru: "Файл изменился. При сохранении эти изменения будут потеряны.",
};
const editorBusy = {
	en: "The editor is already open in another session of this project. Close it there and try again.",
	ru: "Редактор уже открыт в другой сессии этого проекта. Закройте его там и повторите попытку.",
};
test.each(["ru", "en"] as const)(
	"%s direct panel cannot bypass the project session; dispose permits retry",
	async (lang) => {
		const { app, file } = editing();
		const owner = await app.menu(input, lang);
		const first = terminal(owner);
		const other = terminal(
			await app.menu({ ...input, session: "second" }, lang),
		);
		try {
			expect(() => terminal(owner)).toThrow();
			expect(
				content(other.panel.render(38)).join(" ").replace(/ +/g, " "),
			).toContain(editorBusy[lang]);
			expect(await first.press(enter)).toContain("architect");
			first.panel.dispose();
			first.panel.dispose();
			expect(await other.press(enter)).toContain("architect");
			other.size.width = 104;
			other.size.height = 36;
			await other.press(enter, ...selectBeta, "s", enter, enter);
			expect(JSON.parse(readFileSync(file, "utf8")).roles.architect.model).toBe(
				"demo/beta",
			);
			const third = { ...input, session: "third" };
			expect((await app.menu(third, lang)).response).toMatchObject({
				kind: "denied",
				reason: "Project editor busy",
			});
			await other.press(esc, esc);
			expect(other.close).toHaveBeenCalledOnce();
			expect((await app.menu(third, lang)).response.kind).toBe("preview");
		} finally {
			first.panel.dispose();
			other.panel.dispose();
		}
	},
);
test("Esc closes a busy editor retry while its first read is stalled", async () => {
	const { app } = editing();
	const { storage } = await import("../src/infrastructure/index.js");
	const first = await app.menu(input, "en");
	const second = terminal(await app.menu(input, "en"));
	expect(second.frame()).toContain("The editor is already open");
	first.dispose();
	const entered = Promise.withResolvers<void>(),
		resume = Promise.withResolvers<void>();
	const paused = vi.spyOn(storage, "read").mockImplementationOnce(async () => {
		entered.resolve();
		await resume.promise;
		return null;
	});
	const retry = second.panel.handleInput(enter);
	try {
		await entered.promise;
		expect((await app.menu(input, "en")).response.kind).toBe("denied");
		const progress = content(second.frame().split("\n"))
			.join(" ")
			.replace(/ +/g, " ");
		expect(progress).toContain(editorBusy.en);
		expect(progress).toContain("Working");
		expect(progress).toContain("Esc Close");
		expect(progress).not.toContain("Enter Reload");
		await second.panel.handleInput(esc);
		expect(second.close).toHaveBeenCalledOnce();
		expect((await app.menu(input, "en")).response.kind).toBe("preview");
	} finally {
		resume.resolve();
		await retry;
		paused.mockRestore();
	}
});
test.each(["personal", "project"] as const)(
	"%s rejects any external target revision without merging, even identical draft values",
	async (scope) => {
		const { app, file } = editing();
		const path =
			scope === "personal" ? file : join(cwd, ".pi/agent-models.json");
		for (const incoming of [
			{ model: "demo/extended" },
			{ thinking: "off" },
			{ model: "demo/beta" },
			{},
		]) {
			writeFileSync(path, JSON.stringify(emptyPersonal));
			const { panel, press } = terminal(await app.menu(input, "en"), 104, 36);
			try {
				await press(
					enter,
					...(scope === "project" ? ["p", down, enter] : []),
					...selectBeta,
					"s",
					enter,
				);
				const bytes = `${JSON.stringify({
					...emptyPersonal,
					...(Object.keys(incoming).length
						? { roles: { architect: incoming } }
						: {}),
				})} `;
				writeFileSync(path, bytes);
				const screen = await press(enter);
				expect(screen).toContain(externalChange.en);
				expect(screen).toContain("demo/beta");
				expect(screen).toContain(
					scope === "personal" ? "My settings" : "Project settings",
				);
				expect(screen).not.toContain("Already saved");
				await press(enter);
				expect(readFileSync(path, "utf8")).toBe(bytes);
			} finally {
				panel.dispose();
				rmSync(path, { force: true });
			}
		}
	},
);

type Overlay = Component & { dispose: () => void };
async function registered(
	open: Parameters<typeof registerMenu>[1],
	exercise: (screen: Overlay) => Promise<void>,
) {
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	registerMenu({ registerCommand }, open);
	const command = registerCommand.mock.calls[0];
	if (!command) throw Error();
	const custom = async (factory: (...args: unknown[]) => Overlay) =>
		exercise(
			factory(
				{ requestRender: vi.fn(), terminal: { rows: 36, columns: 104 } },
				null,
				null,
				vi.fn(),
			),
		);
	await command[1].handler("", {
		cwd,
		ui: { custom },
	} as unknown as ExtensionCommandContext);
}
test.each(["list", "selected", "language"])(
	"Pi dispose during initial %s read releases before the stalled read finishes",
	async (target) => {
		const { app } = editing();
		const { role: _, ...list } = input;
		const { storage, languageStorage } = await import(
			"../src/infrastructure/index.js"
		);
		const source = target === "language" ? languageStorage : storage;
		const entered = Promise.withResolvers<void>(),
			resume = Promise.withResolvers<void>();
		const paused = vi.spyOn(source, "read").mockImplementationOnce(async () => {
			entered.resolve();
			await resume.promise;
			return null;
		});
		let loading: ReturnType<typeof app.menu> | undefined;
		try {
			await registered(
				(_, signal) => {
					loading = app.menu(target === "list" ? list : input, "en", signal);
					return loading;
				},
				async (screen) => {
					await entered.promise;
					expect(screen.render(104).join("")).toContain("Loading");
					expect((await app.menu(input, "en")).response).toMatchObject({
						kind: "denied",
						reason: "Project editor busy",
					});
					screen.dispose();
					screen.dispose();
					const next = await app.menu(input, "en");
					expect(next.response.kind).toBe("preview");
					next.dispose();
				},
			);
		} finally {
			resume.resolve();
			await loading;
			paused.mockRestore();
		}
	},
);
test.each(["mount error", "finally", "done"])(
	"registered menu releases the owner on %s",
	async (exit) => {
		const { app } = editing();
		await registered(
			async (_, signal) => {
				const view = await app.menu(input, "en", signal);
				if (exit !== "mount error") return view;
				return {
					...view,
					component() {
						throw Error("mount");
					},
				};
			},
			async (panel) => {
				await vi.waitFor(() =>
					expect(panel.render(104).join("")).toContain(
						exit === "mount error" ? "Read failed" : "architect",
					),
				);
				if (exit === "done") await panel.handleInput?.(esc);
				if (exit !== "finally") {
					const again = await app.menu(input, "en");
					expect(again.response.kind).toBe("preview");
					again.dispose();
				}
			},
		);
		expect((await app.menu(input, "en")).response.kind).toBe("preview");
	},
);
test.each(["nested", "language"])(
	"registered %s save waiting on final checks is cancelled on dispose",
	async (target) => {
		const { app, file, profile } = editing();
		const { storage, languageStorage } = await import(
			"../src/infrastructure/index.js"
		);
		const source = target === "language" ? languageStorage : storage;
		const entered = Promise.withResolvers<void>(),
			resume = Promise.withResolvers<void>();
		await registered(
			(_, signal) => app.menu(input, "en", signal),
			async (panel) => {
				const frame = () => panel.render(104).join("\n");
				await vi.waitFor(() => expect(frame()).toContain("architect"));
				for (const key of target === "language"
					? [...configureKeys, down]
					: [
							"g",
							homeKey,
							down,
							down,
							down,
							down,
							enter,
							"beta",
							enter,
							"s",
							enter,
						]) {
					await panel.handleInput?.(key);
					frame();
				}
				expect(frame()).toContain(
					target === "language" ? "› English" : "› Save changes",
				);
				const paused = vi
					.spyOn(source, "read")
					.mockImplementationOnce(async () => {
						entered.resolve();
						await resume.promise;
						return null;
					});
				const saving = panel.handleInput?.(enter);
				try {
					await entered.promise;
					panel.dispose();
					const next = await app.menu(input, "en");
					expect(next.response.kind).toBe("preview");
					next.dispose();
				} finally {
					resume.resolve();
					await saving;
					paused.mockRestore();
				}
				expect(existsSync(file)).toBe(false);
				expect(existsSync(join(profile, "agent-models/settings.json"))).toBe(
					false,
				);
			},
		);
	},
);
test.each(["project", "personal"] as const)(
	"%s save reports unstable personal data separately and succeeds after retry",
	async (scope) => {
		const { app, file } = editing();
		const { storage } = await import("../src/infrastructure/index.js");
		const path =
			scope === "personal" ? file : join(cwd, ".pi/agent-models.json");
		const { press } = terminal(await app.menu(input, "en"), 104, 36);
		await press(
			enter,
			...(scope === "project" ? ["p", down, enter] : []),
			...selectBeta,
			"s",
			enter,
		);
		const read = storage.read;
		const spy = vi
			.spyOn(storage, "read")
			.mockImplementation(async (path) =>
				path === file ? { error: "changed" } : read(path),
			);
		try {
			const failure = await press(enter);
			expect(content(failure.split("\n")).join("\n")).toContain(
				"My settings\nSettings changed. Retry.",
			);
			if (scope === "project") expect(failure).toContain("Project settings");
			expect(failure).not.toContain(externalChange.en);
			expect(failure).toContain("demo/beta");
			expect(existsSync(path)).toBe(false);
			spy.mockRestore();
			expect(await press(enter)).toContain("Saved ·");
			expect(JSON.parse(readFileSync(path, "utf8")).roles.architect.model).toBe(
				"demo/beta",
			);
		} finally {
			spy.mockRestore();
			rmSync(path, { force: true });
		}
	},
);
test.each([true, false])(
	"long nested save names leave the parent diagnostic visible at 38×16, dirty=%s",
	async (dirty) => {
		const { app, file } = editing();
		const { storage } = await import("../src/infrastructure/index.js");
		const name = `review-${"x".repeat(600)}`;
		const { press, size, frame } = terminal(
			await app.menu(
				{ ...input, role: name, catalog: { [name]: "strong" } },
				"en",
			),
			104,
			36,
		);
		await press("g");
		if (dirty) await press("t", homeKey, down, down, enter);
		await press(
			homeKey,
			down,
			down,
			down,
			down,
			enter,
			"beta",
			enter,
			"s",
			enter,
		);
		const read = storage.read;
		const spy = vi
			.spyOn(storage, "read")
			.mockImplementation(async (path) =>
				!dirty && path === file && existsSync(path)
					? { error: "changed" }
					: read(path),
			);
		try {
			await press(enter);
			size.width = 38;
			size.height = 16;
			const text = content(frame().split("\n")).join(" ").replace(/ +/g, " ");
			expect(text).toContain("Saved · My settings · review-");
			expect(text).toContain(
				dirty ? externalChange.en : "Settings changed. Retry.",
			);
			expect(text).toContain(dirty ? "Save disabled" : "Enter Reload");
		} finally {
			spy.mockRestore();
		}
	},
);
test("clean parent retry and its diagnostic survive nested cancellation; only a verified refresh allows editing again", async () => {
	const { app, file } = editing();
	const { storage } = await import("../src/infrastructure/index.js");
	const { press, panel, frame } = terminal(
		await app.menu(input, "en"),
		104,
		36,
	);
	const member = [homeKey, down, down, down, down, enter];
	await press("g", ...member, "beta", enter, "s", enter);
	const read = storage.read;
	const spy = vi
		.spyOn(storage, "read")
		.mockImplementation(async (path) =>
			path === file && existsSync(path) ? { error: "changed" } : read(path),
		);
	try {
		const retry = await press(enter);
		expect(retry).toContain("Saved · My settings · architect");
		expect(retry).toContain("Settings changed. Retry.");
		expect(retry).toContain("› Enter Reload");
		expect(retry).toContain("Reset and Pi defaults");
		expect(retry).toContain("Back");
	} finally {
		spy.mockRestore();
	}
	await press(...member, esc, esc);
	for (const keys of [
		["t", homeKey, down, down, enter],
		selectBeta,
		["r"],
		["u", enter],
		[homeKey, down, down, down, enter, enter],
	]) {
		const again = await press(...keys, "s");
		expect(again).toContain("Settings changed. Retry.");
		expect(again).toContain("Enter Reload");
	}
	await press(down);
	panel.handleInput(up);
	await panel.handleInput(enter);
	expect(frame()).toContain("› Enter Reload");
	const reload = panel.handleInput(enter);
	const waiting = frame();
	await reload;
	expect(waiting).toContain("Settings changed. Retry.");
	expect(waiting).toContain("Working");
	expect(waiting).not.toContain("Enter Reload");
	expect(frame()).toContain("demo/beta");
	expect(
		await press("t", homeKey, down, down, enter, "s", enter, enter),
	).toContain("Saved · My settings");
});
test.each([true, false])(
	"personal save requires confirmation after a project forecast changes, confirm=%s",
	async (confirm) => {
		const { app, file } = editing();
		const path = join(cwd, ".pi/agent-models.json");
		const { role: _, ...list } = input;
		try {
			const { press } = terminal(await app.menu(list, "en"), 104, 36);
			await press(enter, ...selectBeta, "s", enter);
			const shared = JSON.stringify({
				...emptyPersonal,
				roles: { architect: { model: "demo/extended", thinking: "off" } },
			});
			writeFileSync(path, shared);
			const updated = await press(enter);
			expect(updated).toContain("Settings changed. Review");
			expect(updated).toContain("demo/beta · off");
			expect(await press("r")).toEqual(updated);
			expect(existsSync(file)).toBe(false);
			if (confirm) {
				await press(enter);
				expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
					...emptyPersonal,
					roles: { architect: { model: "demo/beta" } },
				});
				expect(await app.api.resolveLaunch(input)).toMatchObject({
					kind: "allowed",
					model: { value: "demo/beta", scope: "personal", source: "role" },
					thinking: { value: "off", scope: "project", source: "role" },
				});
			} else {
				expect(await press(esc, esc, down, enter)).toContain("demo/extended");
				expect(existsSync(file)).toBe(false);
			}
			expect(readFileSync(path, "utf8")).toBe(shared);
		} finally {
			rmSync(path, { force: true });
		}
	},
);
test("short refusal cannot authorize a retry without a newly visible complete summary", async () => {
	const { app, file } = editing();
	writeFileSync(file, JSON.stringify(emptyPersonal));
	const { press, size, panel, frame } = terminal(
		await app.menu(input, "en"),
		104,
		36,
	);
	await press(enter, ...selectBeta, "s", enter);
	chmodSync(file, 0o400);
	expect(await press(enter)).toContain("No write access");
	size.height = 9;
	expect(frame()).toContain("Enlarge");
	chmodSync(file, 0o600);
	await press(enter);
	size.height = 36;
	await panel.handleInput(enter);
	expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(emptyPersonal);
	expect(frame()).toContain("› Save changes");
	expect(await press(enter)).toContain("Saved · My settings");
});
