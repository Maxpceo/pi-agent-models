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
	Theme,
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
import sharedRecovery from "./fixtures/shared-recovery.json" with {
	type: "json",
};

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
		{ ...input, protocolVersion: 3 },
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
			ru ? /^Модели агентов .*Tab Разделы$/ : /^Agent models .*Tab Sections$/,
		);
		expect(visibleWidth(wide[0] ?? "")).toBe(73);
		expect(wide.slice(1, 5)).toEqual([
			ru ? "[ Агенты 3 ]    Пресеты" : "[ Agents 3 ]    Presets",
			expect.stringMatching(
				ru ? /^⌕ Найти агента +\/$/ : /^⌕ Find an agent +\/$/,
			),
			"─".repeat(73),
			ru
				? "Следующий запуск · под значениями указаны источники"
				: "Next launch · sources are shown below each value",
		]);
		const labels = wide.findIndex((x) => x.includes("Thinking"));
		const col = 27,
			thinking = 51;
		expect(wide[labels]?.slice(col, thinking).trim()).toBe(
			ru ? "Модель" : "Model",
		);
		expect(wide[labels]?.slice(thinking)).toBe("Thinking");
		const group = ru ? "Проект · strong" : "Project · strong",
			personal = ru ? "Мои настройки" : "My settings",
			owner = ru ? "Проект" : "Project";
		for (const [who, model, level, from, source] of [
			[
				ru ? "  ▾ strong · 2 агента" : "  ▾ strong · 2 agents",
				pair.model,
				"low",
				group,
				group,
			],
			["›   architect", pair.model, "high ◆", group, owner],
			["code-reviewer", "demo/beta ◆", "low", personal, group],
		]) {
			const at = wide.findIndex((x) => x.includes(who ?? ""));
			expect(at).toBeGreaterThan(labels);
			expect(wide[at]?.slice(0, col).trim()).toContain(who?.trim());
			expect(wide[at]?.slice(col, thinking).trimEnd()).toBe(model);
			expect(wide[at]?.slice(thinking)).toBe(level);
			expect(wide[at + 1]?.slice(col, thinking).trimEnd()).toBe(from);
			expect(wide[at + 1]?.slice(thinking)).toBe(source);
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
		let height = 16;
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
		expect(frame(38)).toContain("› ▾ strong · 1 / 1");
		expect(frame(38)).toContain(
			lang === "ru" ? "Конфликт имён" : "Name conflict",
		);
		await panel.handleInput("\x1b[D");
		height = 17;
		expect(frame(38)).toContain("› ▸ strong · 1 / 1");
		expect(frame(38)).toContain(
			lang === "ru" ? "Конфликт имён" : "Name conflict",
		);
		height = 18;
		expect(frame(38)).toContain("› ▸ strong · 1 / 1");
		height = 19;
		expect(frame(83)).toContain("› ▸ strong · 1 / 1");
	},
);

test("short wide lists prioritize column labels and complete records over decoration", async () => {
	const { role, ...base } = input;
	const { app } = editing();
	let height = 16;
	const view = await app.menu(
		{ ...base, catalog: { [role]: "strong", second: "strong" } },
		"en",
	);
	const panel = view.component(vi.fn(), vi.fn(), () => height);
	expect(
		content(panel.render(83)).find((row) => row.includes("Groups and agents")),
	).toMatch(/^ {2}Groups and agents +Model +Thinking$/);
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
		expect(lines).toContain(`${ru ? "Проект" : "Project"} · ${group}`);
		expect(lines).toContain(
			ru ? "По умолчанию в Pi · Проект" : "Pi default · Project",
		);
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
		16,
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
			expect(wide).toContain(ru ? "Проект · strong" : "Project · strong");
			expect(wide).toContain(ru ? "Эта сессия" : "This session");
			expect(wide).toContain(ru ? "Мои настройки" : "My settings");
			expect(wide).toContain("demo/beta ◆");
			expect(view(38)).toMatch(
				ru
					? /Модель +Эта сессия\nThinking +Проект/
					: /Model +This session\nThinking +Project/,
			);
			await panel.handleInput("arch");
			await panel.handleInput("\x1b[A");
			const hint = panel.render(38).find((row) => row.includes("Enter "));
			expect(hint).toContain("\x1b[38;2;120;234;208m\x1b[1mEnter ");
			expect(hint).toContain("\x1b[38;2;120;234;208m\x1b[1mEsc ");
			await panel.handleInput("\x1b");
			await panel.handleInput("\r");
			expect(view(83)).toContain(ru ? "Сейчас" : "Now");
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
		expect(lines.join("")).toContain("PgUp/PgDn 4–11/11");
		expect(lines).toContain("›   third");
		screen.handleInput?.(pgUp);
		expect(content(screen.render(38))).toContain("  ▾ strong · 3 agents");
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
		const compact = view.component(vi.fn(), vi.fn(), () => 16);
		compact.handleInput("arch");
		const wide = content(compact.render(83));
		expect(wide).toHaveLength(14);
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
			() => 16,
		);
		crowdedWide.handleInput("arch");
		const top = content(crowdedWide.render(83)).filter(
			(x) =>
				!x.includes("──") &&
				!x.includes("Next launch") &&
				!x.includes("Agent models") &&
				!x.includes("Agents 1"),
		);
		expect(top[0]).toContain("⌕ arch▏");
		expect(top[1]).toContain("Invalid description: broken.md");
		expect(top[2]).toContain("Hidden notices: 20");
		expect(top[3]).toMatch(/^ {2}Groups and agents +Model +Thinking$/);
		expect(crowded.length).toBeLessThanOrEqual(20);
		expect(crowded).toContain("  ▾ strong · 1 agent");
		expect(crowded).toContain("›   architect");
		expect(crowded.join(" ")).toContain("Invalid description");
		expect(crowded[0]).toMatch(/^Agents 1 +Tab Sections$/);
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
				.render(38);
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
			for (const height of [16, 17, 18, 19, 20]) {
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
			const panel = (await wire().menu(list, lang)).component(
				vi.fn(),
				vi.fn(),
				() => 16,
			);
			const short = content(panel.render(38));
			expect
				.soft(short.join(""))
				.toContain(lang === "ru" ? "Конфликт имён" : "Name conflict");
			panel.handleInput(pgUp);
			expect(content(panel.render(38))).toContain(
				lang === "ru" ? "  ▾ strong · 1 агент" : "  ▾ strong · 1 agent",
			);
			expect(short).toContain("›   review");
			expect(short.length).toBeLessThanOrEqual(16);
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
			expect(lines.at(-1)).toContain(lang === "ru" ? "Esc Выход" : "Esc Exit");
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
		expect(initial.at(-1)).toContain(ru ? "Esc Выход" : "Esc Exit");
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
		expect(lines()).toContain(ru ? "Совпадений нет" : "No matches");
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
			`${ru ? "Модель" : "Model"}`.padEnd(10) + `${scope} · ${name}`,
		);
		expect(lines).toContain(`Thinking  ${scope}`);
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
			expect(content(screen.render(38)).join("")).toContain(
				request === base ? (lang === "ru" ? "Esc Выход" : "Esc Exit") : hint,
			);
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
			if (details) {
				const source = lines.findIndex((x) => x.endsWith("… · Pi"));
				expect(source).toBeGreaterThan(0);
				expect(lines.filter((x) => x.endsWith("… · Pi"))).toHaveLength(1);

				expect(lines[source - 1]).toBe(
					lang === "ru" ? "Модель: demo/alpha" : "Model: demo/alpha",
				);
			} else {
				const source = lines.findIndex((x) =>
					x.startsWith(lang === "ru" ? "Модель " : "Model "),
				);
				if (lang === "ru") {
					expect(lines[source]).toBe("Модель    По умолчанию в Pi ·");
					expect(lines[source + 1]).toMatch(/^Проект · g/);
				} else {
					expect(lines.slice(source, source + 2).join("")).toContain(
						"Pi default · Project · g",
					);
				}
				expect(lines[source + 1]).toMatch(/…$/);
				expect(lines[source + 2]).toMatch(/^Thinking +/);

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
							!details
								? lang === "ru"
									? "Проект · team-"
									: "Project · team-"
								: lang === "ru"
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
	"38 terminal cells: wide launch name %s wraps without hiding the selection or losing the group",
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
			if (key !== "\r") {
				screen.handleInput(pgUp);
				expect(content(screen.render(38))).toContain(
					key === wide ? "  ▾ strong · 1 / 2" : "  ▾ strong · 2 agents",
				);
				if (key !== wide) {
					expect(content(screen.render(38)).join("")).toContain(
						"Enter Show focus",
					);
					screen.handleInput(enter);
					expect(screen.render(38)).toEqual(raw);
				}
			}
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
		expect(lines.join("\n")).toContain(
			ru ? "Проект · strong" : "Project · strong",
		);
		expect(lines.join("\n")).toContain(
			ru ? "Thinking  Проект" : "Thinking  Project",
		);
		expect(lines).toContain("  low");
		expect(lines).toContain("  high ◆");
		screen.handleInput(up);
		const groupFooter = content(screen.render(38));
		expect(
			groupFooter.filter((line) =>
				line.includes(ru ? "Проект · strong" : "Project · strong"),
			),
		).toHaveLength(2);
		screen.handleInput(down);
		expect(lines.at(-1)).toContain(ru ? "Esc Выход" : "Esc Exit");
		expect(lines.join("")).toMatch(/demo\/x+…/);
		for (const line of lines)
			expect(visibleWidth(line)).toBeLessThanOrEqual(38);
		screen.handleInput("\r");
		for (height of [17, 16]) {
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
test("a wrapped model keeps the selected role and the complete group record one page away", async () => {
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
	const screen = view.component(vi.fn(), vi.fn(), () => 16);
	const lines = content(screen.render(38));
	expect(screen.render(38)).toHaveLength(16);
	expect(lines.join("")).toContain("Launch not verified");
	expect(lines).toContain(`›   ${role}`);
	screen.handleInput(pgUp);
	const heading = content(screen.render(38));
	expect(heading).toContain("  ▾ strong · 1 agent");
	expect(heading.join("")).toContain("Launch not verified");
	screen.handleInput(enter);
	expect(content(screen.render(38))).toEqual(lines);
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
test("height-limited navigation preserves the launch ID and shows its group whenever both fit", async () => {
	const { role, ...base } = input;
	const view = await example.menu(
		{
			...base,
			catalog: { [role]: "strong", second: "strong", third: "strong" },
		},
		"en",
	);
	let height = 17;
	const screen = view.component(vi.fn(), vi.fn(), () => height);
	expect(content(screen.render(38))).toContain("›   architect");
	screen.handleInput("\x1b[B");
	screen.handleInput("\x1b[B");
	expect(content(screen.render(38))).toContain("›   third");
	height = 20;
	expect(content(screen.render(38))).toContain("  ▾ strong · 3 agents");
	expect(content(screen.render(38))).toContain("›   third");
	height = 17;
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
			const card = view.component(vi.fn(), close, () => 16);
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
	const screen = component(vi.fn(), vi.fn(), () => 16);
	expect(content(screen.render(38))).toHaveLength(14);
	expect(content(screen.render(38)).at(-1)).toContain("Esc Close");
	screen.handleInput("\r");
	expect(content(screen.render(38)).at(-1)).toBe("Esc Back");
});

test.each(["ru", "en"] as const)(
	"%s: 38×16 rule details keep the path and repair advice",
	async (lang) => {
		const rules = join(input.cwd, ".pi/agent-models.rules.json");
		try {
			writeFileSync(rules, "{");
			const view = await example.menu(input, lang);
			const card = view.component(vi.fn(), vi.fn(), () => 16);
			const reason =
				lang === "ru" ? "Ошибка в правилах проекта" : "Invalid project rules";
			expect(content(card.render(38))).toContain(reason);
			card.handleInput("\r");
			const lines = content(card.render(38));
			expect(lines).toContain(reason);
			expect(lines).toContain(".pi/agent-models.rules.json");
			expect(lines.join("")).toContain(
				lang === "ru"
					? "Исправьте правила в основной копии."
					: "Repair the main worktree rules.",
			);
			expect(lines.at(-1)).toContain("Esc");
			expect(lines.length).toBeLessThanOrEqual(16);
		} finally {
			rmSync(rules, { force: true });
		}
	},
);

test.each(["ru", "en"] as const)(
	"%s: 38×16 keeps the refusal and exposes recovery in details",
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
			let height = 16;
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
				if (request === input || key === "\r")
					expect(text).toContain("Thinking: high");
				else expect(text).toMatch(/demo\/alpha +high ◆/);
				expect(text).toContain(ru ? "нет связи" : "provider offline");
				expect(lines.at(-1)).toContain("Esc");
				if (key === "\r") {
					expect(text).toContain(ru ? "Восстановите доступ" : "Restore access");
					expect(text).toContain(
						ru ? "выберите другую модель" : "choose another model",
					);
				} else expect(text).toContain("Enter");
			}
			for (height of [16, 17, 18, 19, 20]) {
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
					expect(lines).toEqual([ru ? "Увеличьте панель" : "Enlarge window"]);
					expect(close).not.toHaveBeenCalled();
				}
			}
			height = 0;
			expect(content(screen.render(38))).toEqual([]);
			screen.handleInput("\x1b");
			height = 16;
			expect(content(screen.render(38)).join("")).toContain(
				ru ? "нет связи" : "provider offline",
			);
			expect(close).not.toHaveBeenCalled();
			screen.handleInput(esc);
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
		const screen = view.component(vi.fn(), close, () => 16);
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
test.each([16, 24])(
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
	expect(await edit(enter, up, enter)).toContain("Follow Pi");
	const draft = await edit(down, enter, down, enter);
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
	const reset = await edit(enter, down, enter);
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
		await edit(esc, down, enter, up, enter, down, down, enter);
		expect(await edit(endKey, up, up, enter, endKey, enter)).toContain(
			"› Remove override · architect",
		);
		expect(await edit(esc)).toContain("› Reset and Pi defaults");
		await edit(enter, endKey);
		expect(await edit(enter, enter)).toContain("› Reset and Pi defaults");
		const draft = await edit();
		expect(draft).toContain(
			"After saving · Model: demo/alpha · Project · Group: strong",
		);
		expect(draft).toContain("Now · Model: demo/alpha · Project · Role");
		expect(draft).toContain("Remove project role override · Model: demo/alpha");
		expect(draft).toContain("Thinking: high ◆ · Personal · Role");
		expect(await edit(endKey, up)).toContain("› Save changes");
		expect(await edit(up, up)).toContain("writer");
		expect(readFileSync(path, "utf8")).toBe(original);
		expect(await edit(down, down, enter, enter)).toContain(
			"Saved · Shared project settings",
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
	).component(vi.fn(), vi.fn(), () => 16);
	let width = 48;
	const key = async (...keys: string[]) => {
		for (const key of keys) await panel.handleInput(key);
		const lines = content(panel.render(width));
		expect(lines.length).toBeLessThanOrEqual(16);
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
	panel.render(width);
	await panel.handleInput(pgDown);
	const scrolled = content(panel.render(width)).join("\n");
	expect(scrolled).toContain("Enter Show focus");
	expect(scrolled).not.toContain("› Model");
	expect(await key(enter)).toContain("› Model");
	await traverse(down, "› Save changes");
	await key(enter);
	await key("s");
	expect(existsSync(file)).toBe(false);
	width = 83;
	await traverse(up, "› Model");
	expect(await key(esc)).toContain("Discard unsaved changes?");
	await key(down);
	expect(await key(enter)).toContain("1 / 15");
});

test.each([
	["en", 88, 24, "\r", "\x1b[A", "\x1b[B", "\x1b"],
	["ru", 38, 19, "\x1b[13u", "\x1bOA", "\x1bOB", "\x1b[27u"],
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
			const inherit = group
				? lang === "ru"
					? "› ✓ Вернуть Thinking проекта"
					: "› ✓ Use project Thinking"
				: lang === "ru"
					? "› ✓ Использовать Thinking группы"
					: "› ✓ Use group Thinking";
			expect(levels).toContain(inherit);
			expect(levels).toContain(
				lang === "ru" ? "Enter Выбрать  Esc Назад" : "Enter Select  Esc Back",
			);
			expect(await key(esc, up)).toContain(model);
			expect(card).toContain(model);
			for (const hint of ["↑↓", "Enter", "Esc"]) expect(card).toContain(hint);
			expect(await key(enter)).toContain(picker);
			expect(await key(esc)).toContain(model);
			expect(await key(down, enter)).toContain(inherit);
			expect(await key(down, enter)).toMatch(/› Thinking +.*off/);
			expect(await key(up, enter)).toContain(picker);
			expect(await key(esc, esc, down, enter)).toContain(
				group ? "› ▾ strong" : "›   writer",
			);
		}
		expect(existsSync(file)).toBe(false);
	},
);

test.each([true, false])(
	"a paused detail page survives invalidation (paint=%s)",
	async (paint) => {
		const { app, file } = editing();
		const { panel, press, size, frame } = terminal(
			await app.menu(strong, "en"),
			83,
			27,
		);
		const summary = await press("g", ...selectBeta, "s", enter);
		const details = await press(pgDown, pgDown);
		expect(details).toContain("Enter Summary");
		size.height = 15;
		if (paint) expect(frame()).toContain("Enlarge");
		else panel.invalidate();
		await panel.handleInput(enter);
		size.height = 27;
		expect(frame()).toBe(details);
		await panel.handleInput(enter);
		await panel.handleInput(enter);
		expect(existsSync(file)).toBe(false);
		expect(frame()).toBe(summary);
	},
);
test("direct language confirmation expires on paused input even without a repaint", async () => {
	const { app, profile } = editing();
	const { role: _, ...list } = strong;
	const { panel, press, size, frame } = terminal(
		await app.menu(list, "en"),
		83,
		33,
	);
	const path = join(profile, "agent-models/settings.json");
	const summary = await press("\t", down, down, enter, down);
	expect(summary).toContain("Auto — English → English");
	size.height = 15;
	await panel.handleInput(enter);
	size.height = 33;
	await panel.handleInput(enter);
	expect(existsSync(path)).toBe(false);
	expect(frame()).toBe(summary);
	await panel.handleInput(enter);
	expect(JSON.parse(readFileSync(path, "utf8")).language).toBe("en");
});

test("registered shared confirmation rejects height and width pauses before repaint", async () => {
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
		const view = () => content(screen.render(terminal.columns)).join("");
		await vi.waitFor(() => expect(view()).toContain("architect"));
		for (const key of [
			"\r",
			"p",
			"\x1b[B",
			"\x1b[B",
			"\r",
			...selectBeta,
			"s",
			enter,
		]) {
			await screen.handleInput?.(key);
			view();
		}
		expect(view()).toContain(path);
		expect(view()).toContain("› Save changes");
		terminal.rows = 20;
		await screen.handleInput?.(down);
		terminal.rows = 33;
		await screen.handleInput?.(enter);
		expect(existsSync(path)).toBe(false);
		const summary = view();
		expect(summary).toContain(path);
		for (const paintPause of [false, true]) {
			await screen.handleInput?.(pgDown);
			const details = view();
			expect(details).toContain("Enter Summary");
			terminal.rows = 15;
			if (paintPause) expect(view()).toContain("Enlarge");
			await screen.handleInput?.(enter);
			terminal.rows = 33;
			expect(view()).toBe(details);
			await screen.handleInput?.(enter);
			await screen.handleInput?.(enter);
			expect(existsSync(path)).toBe(false);
			expect(view()).toBe(summary);
		}
		terminal.rows = 15;
		await screen.handleInput?.(enter);
		terminal.rows = 33;
		await screen.handleInput?.(enter);
		expect(existsSync(path)).toBe(false);
		expect(view()).toContain(path);
		terminal.columns = 35;
		await screen.handleInput?.("\r");
		expect(existsSync(path)).toBe(false);
		expect(view()).toContain("Enlarge");
		await screen.handleInput?.("\r");
		expect(existsSync(path)).toBe(false);
		terminal.columns = 120;
		expect(view()).toContain(path);
		await screen.handleInput?.("\r");
		expect(view()).toContain("Saved · Shared project settings");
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
			down,
			enter,
			...selectBeta,
			down,
			down,
			down,
			enter,
		);
		expect(project).toContain(save);
		expect(project).toContain(
			lang === "ru" ? "Изменится файл:" : "File to change:",
		);
		expect(project).toContain(
			lang === "ru" ? "Общие настройки проекта" : "Shared project settings",
		);
		expect(existsSync(join(cwd, ".pi/agent-models.json"))).toBe(false);
	},
);

test.each([4, 7])(
	"38 columns, shrink to %i menu rows: a clipped shared destination cannot be confirmed",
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
		let height = 30,
			width = 38;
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
		await press(enter, "p", down, down, enter, ...selectBeta, "s", enter);

		height = initialHeight;
		const clipped = content(screen.render(width)).join("");
		expect(clipped).not.toContain(path);
		await press(enter);
		expect(existsSync(path)).toBe(false);
		expect(clipped).toContain("Enlarge");
		expect(clipped).not.toContain("Enter Save");
		await press(pgDown, "s", enter);
		expect(existsSync(path)).toBe(false);
		height = 50;
		width = 83;
		screen.render(width);
		expect(await press(up)).toContain("demo/beta");
		const full = await press("s");
		for (const text of [path, "File to change:", "Enter Save"])
			expect(full).toContain(text);
		height = initialHeight;
		await press(enter);
		expect(existsSync(path)).toBe(false);
		height = 50;
		expect(await press(up, "s", enter)).toContain(
			"Saved · Shared project settings",
		);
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
			"Invalid personal assignment",
		],
		[
			JSON.stringify({
				...emptyPersonal,
				version: 2,
				presets: {},
				permanent: { kind: "named", id: "missing" },
			}),
			"Invalid personal assignment",
		],
		[
			JSON.stringify({ ...emptyPersonal, version: 3 }),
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
	expect(blocked).toContain("Save changes");
	expect(existsSync(file)).toBe(false);
	const disabled = await edit(homeKey, down, down, down, enter, down);
	expect(disabled).toContain(
		"Save changes before editing settings for architect?",
	);
	expect(disabled).toContain("› Save and switch");
	expect(disabled).toContain("↑↓ Move");
	expect(disabled).not.toContain("Enter Select");
	expect(disabled).toContain("code-reviewer · demo/beta · max");
	expect(disabled).toContain("Choose a supported level: off, low, high");
	expect(await edit(enter)).toEqual(disabled);
	expect(existsSync(file)).toBe(false);
	await edit(esc);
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
	expect(forecast).toMatch(/Now +After saving/);
	expect(forecast).toMatch(
		/› Model +demo\/alpha +demo\/beta\n +Project · Group: strong +Personal · Role/,
	);
	expect(forecast).toMatch(
		/Thinking +high +high\n +Project · Role +Project · Role/,
	);
	expect(forecast).toMatch(/Save to +My settings/);
	expect(forecast).toContain("Only for you in this project.");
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
	expect(blocked).toContain("Save changes");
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
	).component(vi.fn(), vi.fn(), () => 16);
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
		/▾ strong · 1 \/ 2 +demo\/beta +low\n +My settings · strong +Project · strong/,
	);
	expect(rows).toMatch(
		/› {3}architect +demo\/beta +high ◆\n +My settings · strong +Project/,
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
			await edit(model ? "m" : "t", homeKey, down, "\r", "s", enter, enter),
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

test("return to a group with changed membership requires reopening, not reloading an obsolete roster", async () => {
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
		await press("g", homeKey, down, down, down, enter);
		writeFileSync(path, `${role}other\n---`);
		const refused = await press(esc, esc);
		expect(refused).toContain("Conflicting edit. Reopen to review.");
		expect(refused).not.toContain("Enter Reload");
		expect(refused).not.toContain("Now");
		expect(await press(enter)).toEqual(refused);
		const moved = await press(homeKey, down, down, down);
		expect(moved).toContain("› architect");
		expect(moved).toContain("Conflicting edit. Reopen to review.");
		expect(await press(enter)).toEqual(moved);
		expect(moved).not.toContain("Enter Select");
		expect(existsSync(file)).toBe(false);
	} finally {
		rmSync(path, { force: true });
	}
});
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
		(await edit("t", homeKey, down, down, "\r")).match(/Now +After saving/g),
	).toHaveLength(1);
	expect(refusal).toContain("Save changes");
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
		expect(progress).not.toMatch(/Draft|Save changes|Now/);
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
	const initial = await edit("p", "\x1b[B", "\x1b[B", "\r");
	expect(initial).toContain("Project role override · Thinking: high");
	const summary = await edit("u", enter, "s", enter);
	expect(summary).toContain(
		"= architect · Project · −Thinking: high · Thinking: high · Personal · Group: strong",
	);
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
		const view = await edit("p", "\x1b[B", "\x1b[B", "\r", ...selectBeta);
		expect(view).toContain("🔒 Project blocks this model");
		expect(view).toContain("demo/beta");
		const kept = await edit(esc, esc);
		expect(kept).toMatch(/Model +demo\/alpha +demo\/alpha\n +Personal · Role/);
		expect(kept).toContain("Save changes");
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
		const scope = await press(enter, ...selectBeta, "p", down, down);
		expect(scope).toContain(
			ru ? "› Общие настройки проекта" : "› Shared project settings",
		);
		const discard = (await press(enter, down)).replaceAll("\n", " ");
		expect(discard).toContain(ru ? "Мои настройки" : "My settings");
		expect(discard).toContain(
			ru ? "Общие настройки проекта" : "Shared project settings",
		);
		expect(discard).toContain(
			ru ? "они будут потеряны." : "will discard them.",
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
		screen.render(38);
		expect(await press(esc)).toContain("demo/beta");
		await press("p", down, down, enter);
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
			await press(
				"\r",
				"p",
				"\x1b[B",
				"\x1b[B",
				"\r",
				...selectBeta,
				"s",
				"\r",
			);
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
	await edit("p", "\x1b[B", "\x1b[B", "\r", ...selectBeta);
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
			"\x1b[B",
			"\r",
			...selectBeta,
			"s",
			enter,
			"\r",
		);
		expect(view).toContain("Saved · Shared project settings");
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
				() => 16,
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
		for (const key of ["p", "\x1b[B", "\x1b[B", "\r"])
			await screen.handleInput(key);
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
		expect(content(screen.render(38))).toContain("› Retry reading the file");
		await screen.handleInput(down);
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
				() => 22,
			);
			if (request === list) {
				expect(content(screen.render(38))).toContain(
					"› Retry reading the file",
				);
				await screen.handleInput(down);
			}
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
				const confirm = await edit("p", down, down, enter);
				expect(confirm).toContain("My settings");
				expect(confirm).toContain("Shared project settings");
				expect(confirm).toContain("› Stay");
				expect(await edit(stay)).toContain("demo/beta");
			}
			const switched = await edit("p", down, down, enter, down, enter);
			expect(switched).toContain(group ? "Group: strong" : "Agent: architect");
			expect(switched).toContain("demo/alpha");
			expect(switched).toMatch(/› Save to +Shared project settings/);
			expect(switched).not.toContain("Draft");
			expect(switched).not.toContain("demo/beta");
			expect(switched).toContain("Save changes");
			const review = await edit(...selectBeta, "s", enter);
			expect(review).toContain("File to change: ");
			expect(review.replaceAll("\n", "")).toContain(path);
			expect(review).not.toMatch(/Git|publish/);
			expect(await edit(up, "s")).toEqual(review);
			expect(existsSync(path)).toBe(false);
			expect(await edit(enter)).toContain("Saved · Shared project settings");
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
		shared = ["p", down, down, enter];
	try {
		writeFileSync(path, source);
		const a = await card();
		await a(...shared, ...selectBeta);

		chmodSync(path, 0o400);
		const refusal = await a("s", enter, enter);
		expect(refusal).toContain("No write access");
		expect(refusal).toContain("Shared project settings");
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
			"Saved · Shared project settings",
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
	await edit("p", down, down, enter, ...selectBeta);
	expect(await edit("p")).toMatch(/› Shared project settings +✓/);
	expect(await edit(esc)).toContain("demo/beta");
	expect(await edit("p", enter)).toContain("Shared project settings");
	expect(await edit("p", up, up, enter)).toContain(
		"Shared project settings”. Switching to “My settings",
	);
	expect(await edit(enter)).toContain("demo/beta");
	expect(await edit("p", up, up, enter, down, enter)).toContain("demo/alpha");
	expect(await edit()).toMatch(/› Save to +My settings/);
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
			up,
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
		panel.render(38);
		expect(await press("m")).toContain(
			lang === "ru" ? "✓ Использовать модель" : "✓ Use Pi’s default model",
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
		expect(await press(enter)).toContain(
			lang === "ru" ? "Увеличьте" : "Enlarge",
		);
		await press(enter);
		expect(readFileSync(file, "utf8")).toBe(external);
		size.width = 160;
		size.height = 49;
		expect(frame()).toContain(
			lang === "ru" ? "› Сохранить изменения" : "› Save changes",
		);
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
			await edit("p", "\x1b[B", "\x1b[B", "\r", ...selectBeta);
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
				expect(await edit("p", down, down, enter, ...selectBeta)).toContain(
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
				"Save changes",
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

const configureKeys = ["\t", "\x1b[F", "\r"];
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
	const failure = show();
	panel.handleInput(up);
	expect(rowOf(show(), "› English")).toBe(rowOf(failure, "  English"));
	panel.handleInput(down);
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
test.each([
	["ru", 90, 48, 79],
	["en", 90, 48, 79],
	["ru", 250, 90, 220],
	["en", 250, 90, 220],
] as const)(
	"%s long launch and provider IDs (%i): narrow failed save is visible before a successful retry",
	async (lang, roleLength, providerLength, modelLength) => {
		const { profile, file } = editing();
		vi.stubEnv("LC_ALL", lang);
		const ru = lang === "ru";
		const role = `review-${"x".repeat(roleLength)}-last`,
			id = `provider-${"a".repeat(providerLength)}/model-${"b".repeat(modelLength)}-last`;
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
		let height = 20;
		const screen = (
			await app.menu({ ...base, catalog: { [role]: null }, assignments: {} })
		).component(vi.fn(), vi.fn(), () => height);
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
			let start = await press("s", enter);
			if (roleLength === 250) {
				expect(start).toContain(ru ? "Увеличьте" : "Enlarge");
				await press(enter);
				expect(existsSync(file)).toBe(false);
				height = 44;
				start = await press();
			}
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
		expect(await press(enter)).toContain(
			ru ? "Сохранено · Мои настройки" : "Saved · My settings",
		);
		expect(JSON.parse(readFileSync(file, "utf8")).roles[role]).toEqual({
			model: id,
		});
	},
);

test.each(["missing", "unreadable"] as const)(
	"%s Git catalog keeps the rules warning and retry independent",
	async (catalog) => {
		const { app } = editing();
		const root = mkdtempSync(join(sandbox, "catalog-"));
		expect(spawnSync("git", ["init", "-q", root]).status).toBe(0);
		const folder = join(root, ".pi/agents");
		const rules = join(root, ".pi/agent-models.rules.json");
		mkdirSync(join(root, ".pi"));
		writeFileSync(rules, "{}");
		if (catalog === "unreadable") writeFileSync(folder, "not a directory");
		const request = {
			protocolVersion: 2,
			discovery: true,
			cwd: catalog === "missing" ? root : join(root, ".pi"),
			user: "demo",
			session: "sample",
			assignments: {},
		} as const;
		const { frame, press } = terminal(await app.menu(request, "en"), 104, 36);
		const before = frame();
		expect(before).toContain("Catalog read failed");
		expect(before).not.toContain("No agents found");
		expect(before.match(/\.pi\/agent-models\.rules\.json/g)).toHaveLength(1);
		expect(before).toContain("Invalid format.");
		expect(before).toContain("All launches and retries are paused.");
		expect(before).toContain("› Retry reading the file");
		rmSync(rules);
		const after = await press(enter);
		expect(after).toContain("No rules file. No project restrictions.");
		expect(after).not.toContain("Retry reading the file");
		expect(after).toContain("Catalog read failed");
		expect(after).toContain("Enter Reload");
		const denied = await app.api.resolveLaunch({ ...request, role: "review" });
		expect(denied).toMatchObject({
			kind: "denied",
			reason: "Catalog read failed",
		});
		expect(denied).not.toHaveProperty("rulesStatus");
		expect(denied).not.toHaveProperty("actions");
		rmSync(folder, { force: true });
		mkdirSync(folder);
		expect(await press(enter)).toContain("No agents found");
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
	expect(progress).toContain("Loading agents and settings…");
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
		() => 16,
	);
	const key = async (data: string) => {
		await panel.handleInput(data);
		return content(panel.render(38)).join("");
	};
	expect(await key("\x1b[13;1:3u")).not.toContain("Now");
	expect(await key("\x1b[13;65:3u")).not.toContain("Now");
	expect(await key("\x1b[13;129:1u")).toContain("Now");
	expect(await key("\x1b[27;193u")).not.toContain("Now");
	await key("\x1bOM");
	await key("m");
	expect(await key(endKey)).toContain("PgUp/PgDn");
	for (let i = 0; i < 30; i++) await key("\x1b[[6;65~");
	expect(content(panel.render(38)).join("")).toContain("-tail");
	await key("\x1b");
	expect(await key("m")).toContain("› ✓ Use group model");
	await key(endKey);
	await key(pgDown);
	for (let i = 0; i < 30; i++) await key("\x1b[5;129~");
	expect(content(panel.render(38)).join("")).toContain("✓ Use group model");
	expect(content(panel.render(38)).join("")).toContain("› demo/");
	await key("zzz");
	for (const line of content(panel.render(8)))
		expect(visibleWidth(line)).toBeLessThanOrEqual(8);
	panel.render(38);
	expect(await key("\x1b[117;5:3u")).toContain("No matches");
	for (const clear of ["\x1b[117;5:1u", "\x1b[117;5:2u", "\x1b[117;197:1u"]) {
		expect(await key(clear)).toContain("› ✓ Use group model");
		await key("zzz");
	}
	expect(await key("\x1b[27;5;117~")).toContain("› ✓ Use group model");
	expect(await key("\x1b[27;1;27~")).toContain("Now");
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
		const failed = await press(down, enter, "s", enter, enter);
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
		expect(options).toContain("Следовать изменениям Pi");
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
			() => 16,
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
		expect(focused[2]).toContain("› Agents");
		expect(focused.at(-1)).toContain("Enter Select  Esc Back");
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
	"%s 46×16 member reset keeps controls and exposes the entire warning and long IDs",
	async (lang) => {
		const { app, file } = editing();
		const role = `review-${"x".repeat(200)}-tail`;
		let height = 16;
		const model = `demo/${"z".repeat(230)}-last`;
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
			const lines = content(panel.render(46));
			expect(lines.length).toBeLessThanOrEqual(16);
			for (const line of lines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(46);
			const text = lines.join("");
			expect(text).toContain("PgUp/PgDn");
			expect(text).toContain("Esc");
			return text;
		};
		const first = frame();
		expect(first).not.toContain("Enter");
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
		const reviewed = frame();
		expect(reviewed).not.toContain("Enter");
		expect(reviewed).toContain(lang === "ru" ? "Увеличьте" : "Enlarge");
		height = 3;
		expect(content(panel.render(46)).join("")).toContain(
			lang === "ru" ? "Увеличьте" : "Enlarge",
		);
		await panel.handleInput("\r");
		height = 16;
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
	).component(vi.fn(), vi.fn(), () => 16);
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
	height = 16;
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
			const terminal = { rows: 49, columns: 160 };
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
			for (const width of [38, 104]) {
				const loading = content(
					screen.render(width).map(stripVTControlCharacters),
				);
				expect(loading.filter(Boolean)).toEqual([
					"Loading agents and settings…",
					"Esc Close",
					"Загружаем агентов и настройки…",
					"Esc Закрыть",
				]);
			}
			function pause() {
				for (const [columns, rows] of [
					[37, 16],
					[38, 15],
				] as const) {
					Object.assign(terminal, { columns, rows });
					screen.handleInput?.("\x1b[27u");
					expect(
						screen
							.render(columns)
							.map(stripVTControlCharacters)
							.join("")
							.trim(),
					).toBe("Enlarge window");
					screen.handleInput?.("\x1b");
					expect(done).not.toHaveBeenCalled();
				}
				Object.assign(terminal, { columns: 104, rows: 36 });
				screen.render(104);
			}
			pause();
			screen.invalidate();
			screen.handleInput?.("\r");
			expect(done).not.toHaveBeenCalled();
			if (cancel) screen.handleInput?.("\x1b[27u");
			pending.reject(Error());
			await Promise.resolve();
			if (!cancel) {
				verify(true);
				Object.assign(terminal, { columns: 38, rows: 16 });
				const failure = () =>
					content(screen.render(38).map(stripVTControlCharacters))
						.filter(Boolean)
						.join(" ")
						.replace(/ +/g, " ");
				const failed = failure();
				expect(failed).toBe(
					"Read failed. Check project and profile. Esc Close Ошибка чтения. Проверьте проект и профиль. Esc Закрыть",
				);
				pause();
				Object.assign(terminal, { columns: 38, rows: 16 });
				expect(failure()).toBe(failed);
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
	theme?: Theme,
) {
	const close = vi.fn();
	const size = { width, height };
	const panel = view.component(vi.fn(), close, () => size.height, theme);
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
function rowOf(frame: string, text: string) {
	const row = content(frame.split("\n")).findIndex((line) =>
		line.includes(text),
	);
	expect(row, text).toBeGreaterThanOrEqual(0);
	return row;
}
test.each(["en", "ru"] as const)(
	"%s backup confirmation advertises both choices and still defaults to Cancel",
	async (lang) => {
		const { app, file, backup } = editing();
		writeFileSync(file, "{");
		writeFileSync(backup, JSON.stringify(emptyPersonal));
		const { role: _, ...list } = strong;
		const { press, size, frame } = terminal(await app.menu(list, lang), 66, 20);
		const summary = await press(down, enter);
		expect(summary).toContain(lang === "ru" ? "› Отмена" : "› Cancel");
		expect(summary).toContain(lang === "ru" ? "↑↓ Выбор" : "↑↓ Move");
		expect(await press(pgDown)).not.toContain("↑↓");
		expect(await press(enter)).toEqual(summary);
		Object.assign(size, { width: 38, height: 24 });
		expect(frame()).toContain("↑↓ Enter");
		const restore = await press(down);
		expect(restore).toContain(
			lang === "ru"
				? "› Восстановить из резервной копии"
				: "› Restore from backup",
		);
		expect(restore).toContain("↑↓ Enter");
		expect(restore).toContain("PgUp/PgDn");
		await press(up, enter);
		expect(readFileSync(file, "utf8")).toBe("{");
	},
);
test.each(["en", "ru"] as const)(
	"%s member reset shows arrows only when a different member can be selected",
	async (lang) => {
		const { app } = editing();
		const single = terminal(await app.menu(input, lang), 38, 24);
		expect(await single.press("g", "u")).not.toContain("↑↓");
		single.panel.dispose();
		const { press } = terminal(await app.menu(strong, lang), 38, 24);
		expect(await press("g", "u")).toContain("↑↓ Enter");
		expect(await press(down)).toContain("code-reviewer");
		expect(await press(esc, ...selectBeta, "s", enter)).not.toContain("↑↓");
	},
);
test.each(["en", "ru"] as const)(
	"%s group review keeps exceptions in the summary and folds only duplicate unchanged details",
	async (lang) => {
		const { app, file } = editing();
		const { press, panel } = terminal(
			await app.menu(
				{
					...strong,
					assignments: {
						project: { groups: { strong: { model: "demo/beta" } } },
						personal: { roles: { architect: pair } },
					},
				},
				lang,
			),
			104,
			36,
		);
		const ru = lang === "ru";
		const draft = await press("g", ...selectBeta, "s");
		expect(rowOf(draft, "architect")).toBeLessThan(
			rowOf(draft, "code-reviewer"),
		);
		const summary = await press(enter);
		expect(summary).toContain(ru ? "1 из 2" : "1 of 2");
		expect(summary).toContain("demo/alpha");
		expect(rowOf(summary, "→ code-reviewer")).toBeLessThan(
			rowOf(summary, "= architect"),
		);
		const details = await press(pgDown);
		expect(details).toContain("code-reviewer");
		expect(details).toContain(ru ? "Проект" : "Project");
		expect(details).toContain(ru ? "Мои настройки" : "Personal");
		expect(details).not.toContain("architect");
		expect(details).toContain(
			ru ? "F2 ▸ Без изменений · 1" : "F2 ▸ Unchanged · 1",
		);
		for (const ignored of [
			"\x1b[1;2Q",
			"\x1b[1;1:3Q",
			"\x1b[57365;1:3u",
			"\x1b[57365;5u",
		])
			expect(await press(ignored)).toEqual(details);
		for (const key of [
			"\x1bOQ",
			"\x1b[12~",
			"\x1b[[B",
			"\x1b[1;1Q",
			"\x1b[57365u",
		]) {
			const expanded = await press(key);
			expect(expanded).toContain(
				ru ? "F2 ▾ Без изменений · 1" : "F2 ▾ Unchanged · 1",
			);
			expect(rowOf(expanded, "code-reviewer")).toBeLessThan(
				rowOf(expanded, "architect"),
			);
			expect(expanded).toContain("demo/alpha");
			expect(await press(key)).toEqual(details);
		}
		await panel.handleInput("\x1bOQ");
		await panel.handleInput(enter);
		await panel.handleInput(enter);
		expect(existsSync(file)).toBe(false);
		expect(await press()).toEqual(summary);
		expect(await press(esc, enter, pgDown)).toEqual(details);
		expect(await press(enter, esc)).toEqual(draft);
	},
);
test.each(["ru", "en"] as const)(
	"%s arrows keep visible agents and filtered model choices in place until the viewport edge",
	async (lang) => {
		const { file } = editing();
		const { role: _, ...list } = input;
		const ids = Array.from({ length: 30 }, (_, i) => `demo/item${i}`);
		const app = wire(mockFacts(pair), async () => ids);
		const { press } = terminal(
			await app.menu({ ...list, catalog: roster(30) }, lang),
			66,
			20,
		);
		const range = (s: string) => s.match(/\d+–\d+\/\d+/)?.[0];
		const last = await press("agent", endKey);
		expect(last).toContain("agent28");
		const previous = await press(up);
		expect(previous).toContain("›   agent28");
		expect(range(previous)).toBe(range(last));
		const start = await press(enter, enter, "item", homeKey);
		const room = Number(range(start)?.match(/^1–(\d+)\/30$/)?.[1]);
		expect(room).toBeGreaterThan(3);
		for (let i = 1; i < room; i++) {
			const view = await press(down);
			expect(view).toContain(`› demo/item${i}`);
			expect(range(view)).toBe(range(start));
		}
		const next = await press(down);
		expect(range(next)).toBe(`2–${room + 1}/30`);
		expect(range(await press(up))).toBe(range(next));
		expect(await press(esc, esc, esc)).toBe(previous);
		expect(existsSync(file)).toBe(false);
	},
);
test.each(["ru", "en"] as const)(
	"%s filtered picker scrolls just enough to distinguish wrapped model IDs",
	async (lang) => {
		const { file } = editing();
		const { role: _, ...list } = input;
		const prefix = `demo/item${"x".repeat(23)}`;
		const ids = [
			...Array.from({ length: 5 }, (_, i) => `demo/item${i}`),
			`${prefix}-first`,
			`${prefix}-second`,
		];
		const app = wire(mockFacts(pair), async () => ids);
		const { press } = terminal(await app.menu(list, lang));
		const lastShort = await press(enter, enter, "item", down, down, down, down);
		expect(lastShort).toContain("› demo/item4");
		expect(lastShort).toContain("1–6/9");
		expect(lastShort).toContain(prefix);
		expect(lastShort).not.toContain("-first");
		const first = await press(down);
		expect(first).toContain(`› ${prefix}`);
		expect(first).toContain("-first");
		expect(first).toContain("2–7/9");
		const second = await press(down);
		expect(second).toContain(`› ${prefix}`);
		expect(second).toContain("-second");
		expect(second).toContain("4–9/9");
		expect(rowOf(second, "-second")).toBe(rowOf(second, `› ${prefix}`) + 1);
		const back = await press(up);
		expect(back).toContain("4–9/9");
		expect(rowOf(back, "-first")).toBe(rowOf(back, `› ${prefix}`) + 1);
		expect(existsSync(file)).toBe(false);
	},
);
test.each(["ru", "en"] as const)(
	"%s unchanged group keeps its actions and no-changes explanation stationary",
	async (lang) => {
		const { app, file } = editing();
		const { role: _, ...list } = input;
		const { press } = terminal(
			await app.menu({ ...list, catalog: roster(20) }, lang),
		);
		const actions = (s: string) =>
			content(s.split("\n"))
				.slice(0, -1)
				.map((text) => text.replace(/^› /, "  "));
		const thinking = await press(up, enter, down);
		const member = await press(down);
		expect(member).toContain("› agent0");
		expect(member).toContain("← →");
		expect(rowOf(member, "agent0")).toBe(rowOf(thinking, "agent0"));
		expect(await press(up)).toEqual(thinking);
		const last = await press(endKey);
		const save = await press(up);
		expect(save).toContain(
			lang === "ru" ? "› Сохранить изменения" : "› Save changes",
		);
		expect(save).toContain(lang === "ru" ? "Нет изменений" : "No changes");
		expect(await press(enter)).toBe(save);
		expect(actions(save)).toEqual(actions(last));
		expect(actions(await press(up))).toEqual(actions(last));
		expect(await press(down)).toBe(save);
		expect(existsSync(file)).toBe(false);
	},
);
test.each(["ru", "en"] as const)(
	"%s masked Thinking outcomes leave the other picker choices on the same rows",
	async (lang) => {
		const { app } = editing();
		const { press, panel, frame } = terminal(
			await app.menu(
				{
					...input,
					assignments: {
						session: { roles: { architect: { thinking: "high" } } },
					},
				},
				lang,
			),
			83,
			27,
		);
		const row = (text: string) =>
			content(text.split("\n")).findIndex((line) => line.trim() === "low");
		const inherit = await press(enter, "t");
		expect(row(inherit)).toBeGreaterThan(0);
		for (const key of [up, down, down]) {
			const pending = panel.handleInput(key);
			expect(row(frame())).toBe(row(inherit));
			await pending;
			expect(row(frame())).toBe(row(inherit));
		}
		expect(frame()).toContain("› off");
		expect(frame()).toContain("Thinking: high");
	},
);
test("recovery keeps the preceding visible command in place on Up", async () => {
	const { app, data } = restrictedRoster();
	const path = join(cwd, ".pi/agent-models.json");
	writeFileSync(path, "{");
	writeFileSync(policyFile, "{}");
	try {
		const { press } = terminal(await app.menu(data, "en"), 38, 19);
		const second = await press(down);
		expect(second.match(/Retry reading the file/g)).toHaveLength(2);
		expect(second).not.toContain("PgUp/PgDn 1–");
		expect((await press(up)).replace("› ", "  ")).toBe(
			second.replace("› ", "  "),
		);
	} finally {
		rmSync(path);
		rmSync(policyFile);
	}
});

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
		const save = lang === "ru" ? "› Сохранить изменения" : "› Save changes";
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
		[up, "› Save changes"],
		[down, "› Back"],
		[up, "› Save changes"],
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
		expect(summary).toContain(
			lang === "ru"
				? "Мои настройки · все мои сессии"
				: "My settings · all my sessions",
		);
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
			lang === "ru" ? "Мои настройки" : "My settings",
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
		expect(frame().trim()).toBe(
			lang === "ru" ? "Увеличьте панель" : "Enlarge window",
		);
		await press(esc, down, enter);
		size.width = 38;
		expect(frame()).toContain("high");
		expect(await press(esc)).toContain(lang === "ru" ? "Остаться" : "Stay");
		await panel.handleInput(down);
		await panel.handleInput(enter);
		expect(content(frame().split("\n")).join("")).toContain(
			lang === "ru" ? "несохранённые" : "unsaved",
		);
		size.height = 4;
		expect(await press(enter)).toContain(
			lang === "ru" ? "Увеличьте" : "Enlarge",
		);
		size.height = 20;
		frame();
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
test("oversized roster: all details remain accessible but cannot authorize a partial summary", async () => {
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
	expect(frame()).toContain("Enlarge");
	expect(existsSync(file)).toBe(false);
});

test("Enter clears an empty result without opening a role or altering the draft", async () => {
	const { app, file } = editing();
	const { role, ...list } = input;
	const { press } = terminal(await app.menu(list, "en"), 83, 27);
	expect(await press("zzz")).toContain("› Clear search");
	expect(await press(enter)).toContain(`›   ${role}`);
	expect(await press(enter, "m")).toContain(`${role} · Choose model`);
	expect(await press("zzz")).toContain("› Clear search");
	expect(await press(enter)).toContain("› ✓ Use group model");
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
	expect(await press(enter, "m")).toContain("› Current choice unavailable");
	expect(await press(enter, esc, "t")).toContain(
		"› Current choice unavailable",
	);
	expect(await press(enter, esc)).not.toContain("Draft");
	await press(down, enter, endKey, up, enter);
	expect(await press("m")).toContain("› ✓ Use Pi’s default model");
	expect(await press(esc, "t")).toContain("› Current choice unavailable");
	await press(esc, down, enter, endKey, enter);
	expect(await press("t")).toContain("› ✓ Use Pi’s default Thinking");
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
			"🔒 Project blocks provider blocked",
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
test("clearing search then moving before the model forecast resolves keeps the inherited source", async () => {
	const { app, file } = editing();
	const { press, panel, frame } = terminal(
		await app.menu(
			{
				...input,
				assignments: {
					...input.assignments,
					personal: { roles: { architect: { model: "demo/beta" } } },
				},
			},
			"en",
		),
		104,
		36,
	);
	await press(enter, "m", "beta");
	const clearing = panel.handleInput(esc);
	await panel.handleInput(up);
	await clearing;
	const picker = frame();
	expect(picker).toContain("› demo/alpha");
	expect(picker).toContain("Use group model");
	expect(picker).toContain("Model: demo/alpha · Project · Group: strong");
	expect(await press(up)).toContain("› Use group model");
	expect(existsSync(file)).toBe(false);
});
test.each(["member", "group", "agent", "source"] as const)(
	"38 columns: full and compact summaries preserve a space before a wide glyph in the %s name",
	async (target) => {
		for (const compact of [false, true]) {
			const single = target === "agent" || target === "source";
			const prefix =
				target === "source"
					? "Model · Project · Group: "
					: target === "member"
						? "→ "
						: compact
							? ""
							: target === "agent"
								? "Agent: "
								: "Group: ";
			const frames: string[] = [];
			for (const space of ["", " ", " ".repeat(34)]) {
				const { app, file } = editing();
				const name = `${"a".repeat(33 - visibleWidth(prefix))}${space}名`;
				const namedGroup = target === "group" || target === "source";
				const group = namedGroup ? name : "strong";
				const role = namedGroup ? "architect" : name;
				const catalog: Record<string, string> = { [role]: group };
				if (compact && !single) {
					for (let i = 0; i < 6; i++) catalog[`other-${i}`] = group;
				}
				const model =
					compact && single ? `demo/${"x".repeat(200)}` : pair.model;
				const { press, panel } = terminal(
					await app.menu(
						{
							...input,
							role,
							catalog,
							assignments: {
								project: { groups: { [group]: { model, thinking: "high" } } },
							},
						},
						"en",
					),
					38,
					compact ? 16 : 36,
				);
				const summary = await press(
					single ? enter : "g",
					"t",
					homeKey,
					down,
					down,
					enter,
					"s",
					enter,
				);
				frames.push(summary);
				expect(existsSync(file)).toBe(false);
				if (space.length > 1) {
					expect(summary).toContain("Enlarge");
					await press(enter);
					expect(existsSync(file)).toBe(false);
				} else {
					expect(summary).toContain("› Save changes");
					expect(summary.includes("Next launch:")).toBe(!compact);
					const rows = content(summary.split("\n"));
					const start =
						target === "member" || target === "source"
							? rows.findIndex((row) => row.startsWith(`${prefix}aaa`))
							: 0;
					expect(rows.slice(start, start + 2).join("")).toContain(
						prefix + name,
					);
					await press(enter);
					const saved = JSON.parse(readFileSync(file, "utf8"));
					expect(single ? saved.roles[role] : saved.groups[group]).toEqual({
						thinking: "off",
					});
				}
				panel.dispose();
			}
			expect(frames[0]).not.toBe(frames[1]);
		}
	},
);
test("38 columns: a member reset preserves the space after the complete action prefix", async () => {
	const frames: string[] = [];
	for (const space of ["", " ", " ".repeat(34)]) {
		const { app, file } = editing();
		const role = `${"a".repeat(13)}${space}名`;
		const { press, panel } = terminal(
			await app.menu(
				{
					...input,
					role,
					catalog: { [role]: "strong" },
					assignments: { personal: { roles: { [role]: pair } } },
				},
				"en",
			),
		);
		const reset = await press("g", "u");
		frames.push(reset);
		if (space.length > 1) {
			expect(reset).toContain("Enlarge");
			expect(await press(enter)).toBe(reset);
		} else {
			expect(content(reset.split("\n")).join("")).toContain(
				`› Remove override · ${role}`,
			);
			expect(reset).toContain("Enter Select");
			expect(await press(enter, "u")).toContain("› Undo");
		}
		expect(existsSync(file)).toBe(false);
		panel.dispose();
	}
	expect(frames[0]).not.toBe(frames[1]);
});
test("the group decision preserves a space exactly at the member name wrap", async () => {
	const { app, file } = editing();
	const role = `${"a".repeat(34)} reviewer`;
	const { press } = terminal(
		await app.menu({ ...input, role, catalog: { [role]: "strong" } }, "en"),
	);
	const member = await press("g", ...selectBeta, homeKey, down, down, down);
	const prompt = await press(enter, endKey);
	expect(content(prompt.split("\n")).join("")).toContain(`${role}?`);
	expect(prompt).toContain("› Discard changes and switch");
	expect(await press(esc)).toEqual(member);
	expect(existsSync(file)).toBe(false);
});
test("the group decision counts its prefix before a space at the right edge", async () => {
	const { app, file } = editing();
	const role = `${"a".repeat(26)} reviewer`;
	const { press } = terminal(
		await app.menu({ ...input, role, catalog: { [role]: "strong" } }, "en"),
	);
	const draft = await press("g", ...selectBeta, homeKey, down, down, down);
	const prompt = await press(enter, endKey);
	expect(content(prompt.split("\n")).join("")).toContain(
		`Save changes before editing settings for ${role}?`,
	);
	expect(prompt).toContain("› Discard changes and switch");
	expect(await press(esc)).toEqual(draft);
	expect(existsSync(file)).toBe(false);
});
test("a long incompatible member cannot hide the decision or the full diagnosis", async () => {
	const { app, file } = editing();
	const other = `reviewer-${"z".repeat(460)}-end`;
	const { press } = terminal(
		await app.menu(
			{
				...input,
				catalog: { architect: "strong", [other]: "strong" },
				assignments: {
					project: {
						groups: strong.assignments.project.groups,
						roles: { [other]: { thinking: "max" } },
					},
				},
			},
			"en",
		),
	);
	const draft = await press("g", ...selectBeta, homeKey, down, down, down);
	const stay = await press(enter);
	expect(rowOf(await press(down), "Save and switch")).toBe(
		rowOf(stay, "Save and switch"),
	);
	expect(await press(up)).toEqual(stay);
	expect(stay).toContain("› Stay and keep editing");
	expect(stay).toContain("architect?");
	expect(await press(enter)).toEqual(draft);
	const save = await press(enter, down);
	expect(save).toContain("› Save and switch");
	expect(save).toContain("Incompatible Thinking");
	expect(await press(enter)).toBe(save);
	const detail: string[] = [];
	for (let i = 0; i < 3; i++)
		detail.push(...content((await press(pgDown)).split("\n")).slice(0, -1));
	expect(detail.join("")).toContain(`${other} · demo/beta · max`);
	expect(detail.join("")).toContain("Choose a supported level: off, low, high");
	expect(await press(enter)).toBe(save);
	const discard = await press(down);
	expect(discard).toContain("architect?");
	expect(discard).toContain("› Discard changes and switch");
	expect(await press(enter)).toContain("architect · Choose model");
	expect(existsSync(file)).toBe(false);
});
test("disabled Save has the secondary V2 tone and a plain-text reason", async () => {
	const { app } = editing();
	const panel = (await app.menu(input, "en")).component(
		vi.fn(),
		vi.fn(),
		() => 27,
		{} as Theme,
	);
	for (const key of [enter, "s"]) await panel.handleInput(key);
	const frame = panel.render(83).join("\n");
	expect(stripVTControlCharacters(frame)).toMatch(
		/› Save changes.*\n.*No changes/,
	);
	expect(frame).toContain("\x1b[38;2;165;175;195mSave changes");
});

function expectForeground(row: string, text: string, rgb: string) {
	const start = stripVTControlCharacters(row).indexOf(text);
	expect(start).toBeGreaterThanOrEqual(0);
	const colors: string[] = [];
	let fg = "";
	const sgr = new RegExp(`(${esc}\\[[\\d;]*m)`);
	for (const [index, token] of row.split(sgr).entries()) {
		if (index % 2 === 0) {
			const plain = stripVTControlCharacters(token);
			for (let i = 0; i < plain.length; i++) colors.push(fg);
			continue;
		}
		const codes = token.slice(2, -1).split(";").map(Number);
		while (codes.length) {
			const code = codes.shift() ?? 0;
			if (code === 38 || code === 48) {
				const size = codes.shift() === 2 ? 3 : 1;
				const value = codes.splice(0, size);
				if (code === 38) fg = value.join(";");
			} else if (
				code === 0 ||
				(code >= 30 && code <= 39) ||
				(code >= 90 && code <= 97)
			)
				fg = "";
		}
	}
	expect(new Set(colors.slice(start, start + text.length)), text).toEqual(
		new Set([rgb]),
	);
}

async function editorFrames(lang: "ru" | "en", ...steps: string[][]) {
	const { app, file } = editing();
	const { role: _, ...list } = strong;
	async function replay(theme?: Theme) {
		const { panel, press } = terminal(
			await app.menu(list, lang),
			38,
			16,
			theme,
		);
		const frames: string[] = [];
		for (const keys of steps) frames.push(await press(...keys));
		panel.dispose();
		expect(existsSync(file)).toBe(false);
		return frames;
	}
	const colored = await replay({} as Theme);
	expect(colored.map(stripVTControlCharacters)).toEqual(await replay());
	return colored;
}

test.each(["range", "paging keys"])(
	"editor separator %s uses the secondary V2 tone",
	async (span) => {
		const frames = await editorFrames(
			"en",
			[enter, up, enter, down, enter, down, down, enter],
			[pgDown, pgDown],
		);
		for (const [page, range] of ["1–6/11", "6–11/11"].entries()) {
			const row = frames[page]?.split("\n")[7] ?? "";
			const label = `${range} PgUp/PgDn`;
			const divider = "─".repeat(34 - label.length);
			expect(stripVTControlCharacters(row)).toBe(`│ ${divider}${label} │`);
			expectForeground(
				row,
				span === "range" ? range : "PgUp/PgDn",
				"165;175;195",
			);
			expectForeground(row, divider, "55;65;87");
		}
	},
);

test.each(["ru", "en"] as const)(
	"%s every scope-switch warning line is amber and Escape keeps the scoped draft",
	async (lang) => {
		const [draft = "", warning = "", restored, exit = ""] = await editorFrames(
			lang,
			[enter, ...selectBeta, homeKey],
			[enter, endKey, enter],
			[esc],
			[esc],
		);
		const ru = lang === "ru";
		const rows = warning.split("\n").filter((s) => s.includes("│"));
		const start =
			rows.findIndex((s) => stripVTControlCharacters(s).includes("──")) + 1;
		const end = rows.findIndex((s) =>
			stripVTControlCharacters(s).includes(
				ru ? "› Остаться и продолжить правку" : "› Stay and keep editing",
			),
		);
		expect(end).toBeGreaterThan(start + 1);
		const lines = rows.slice(start, end).map((row) => {
			const plain = stripVTControlCharacters(row);
			expect(plain).toMatch(/^│ \S/);
			const text = plain.split("│")[1]?.trim() ?? "";
			expectForeground(row, text, "255;210;138");
			return text;
		});
		expect(lines.join(" ")).toBe(
			ru
				? "В области «Мои настройки» есть несохранённые изменения. При переходе в «Общие настройки проекта» они будут потеряны."
				: "You have unsaved changes in “My settings”. Switching to “Shared project settings” will discard them.",
		);
		const plainDraft = stripVTControlCharacters(draft);
		expect(plainDraft).toContain(ru ? "Мои настройки" : "My settings");
		expect(plainDraft).toContain("demo/beta");
		expect(stripVTControlCharacters(restored ?? "")).toEqual(plainDraft);
		const exitText = ru ? "Можно" : "You can";
		expectForeground(
			exit
				.split("\n")
				.find((s) => stripVTControlCharacters(s).includes(exitText)) ?? "",
			exitText,
			"242;244;251",
		);
	},
);

test.each([false, true])(
	"compact group shows the common source for equal values (masked=%s)",
	async (masked) => {
		const { app, file } = editing();
		const path = join(cwd, ".pi/agent-models.json");
		const catalog = Object.fromEntries(
			Array.from({ length: masked ? 5 : 7 }, (_, i) => [
				`agent-${i}`,
				"strong",
			]),
		);
		const groups = { strong: { model: "demo/alpha" } };
		const { press, size, frame } = terminal(
			await app.menu(
				{
					...input,
					role: "agent-0",
					catalog,
					assignments: masked
						? { personal: { groups } }
						: { project: { groups } },
				},
				"en",
			),
			120,
			masked ? 17 : 16,
		);
		const summary = await press(
			"g",
			...(masked
				? ["p", down, down, enter, ...selectBeta]
				: ["m", "alpha", enter]),
			"s",
			enter,
		);
		expect(summary).toContain("› Save changes");
		expect(summary).toContain("Model · Personal · Group: strong");
		expect(summary).not.toContain("Thinking · Personal · Group: strong");
		size.width = 38;
		if (masked) {
			expect(frame()).toContain("Enlarge");
			await press(enter);
			expect(existsSync(path)).toBe(false);
		}
		expect(existsSync(file)).toBe(false);
	},
);
test("a lossy member name cannot authorize discarding the group draft", async () => {
	const { app, file } = editing();
	const role = `author-名${"\u0301".repeat(30)}`;
	const { press, size } = terminal(
		await app.menu({ ...input, role, catalog: { [role]: "strong" } }, "en"),
	);
	const member = await press("g", ...selectBeta, homeKey, down, down, down);
	const prompt = await press(enter, endKey, enter);
	expect(prompt).toContain("Enlarge");
	expect(await press(esc)).toEqual(member);
	size.width = 120;
	expect(await press(enter)).toContain(role);
	expect(existsSync(file)).toBe(false);
});
test.each(["ru", "en"] as const)(
	"%s removing a personal model returns to the project role ahead of its group",
	async (lang) => {
		const { app, file } = editing();
		const data = {
			...input,
			assignments: {
				personal: { roles: { architect: { model: "demo/beta" } } },
				project: {
					groups: { strong: pair },
					roles: { architect: { model: "demo/extended" } },
				},
			},
		};
		const { press } = terminal(await app.menu(data, lang), 104, 36);
		const picker = await press(enter, "m", homeKey, down);
		expect(picker).toContain(
			lang === "ru" ? "› Снять назначение модели" : "› Remove model override",
		);
		expect(picker).toContain(
			lang === "ru"
				? "Модель: demo/extended · Проект · Роль"
				: "Model: demo/extended · Project · Role",
		);
		const summary = await press(enter, "s", enter);
		expect(summary).toContain("demo/extended · high");
		expect(summary).toContain(
			lang === "ru" ? "Модель · Проект · Роль" : "Model · Project · Role",
		);
		expect(existsSync(file)).toBe(false);
		await press(enter);
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(emptyPersonal);
		expect(await app.api.resolveLaunch(data)).toMatchObject({
			kind: "allowed",
			model: { value: "demo/extended", source: "role", scope: "project" },
			thinking: { value: "high", source: "group", scope: "project" },
		});
	},
);
test.each(["ru", "en"] as const)(
	"%s the off picker shows the actual winning Thinking and source",
	async (lang) => {
		const { app, file } = editing();
		const { press } = terminal(
			await app.menu(
				{
					...input,
					assignments: {
						session: { roles: { architect: { thinking: "high" } } },
					},
				},
				lang,
			),
		);
		const picker = await press(enter, "t", homeKey, down, down);
		const visible = content(picker.split("\n")).join(" ").replace(/ +/g, " ");
		expect(visible).toContain("› off");
		const hint =
			lang === "ru" ? "Явно отключить Thinking" : "Explicitly disable Thinking";
		expect(visible).toContain(hint);
		expect(visible.split(hint)[1]).toContain(
			lang === "ru"
				? "Thinking: high · Эта сессия · Роль"
				: "Thinking: high · Session · Role",
		);
		expect(existsSync(file)).toBe(false);
	},
);
test("explicit project Pi picker shows the stronger personal group result", async () => {
	const { app, file } = editing();
	const { press } = terminal(
		await app.menu(
			{ ...input, assignments: { personal: { groups: { strong: pair } } } },
			"en",
		),
	);
	const picker = await press(enter, "p", down, down, enter, "m", homeKey);
	const plain = content(picker.split("\n")).join(" ").replace(/ +/g, " ");
	expect(plain).toContain("Follow Pi even if the group changes");
	expect(plain.split("Use group model")[0]).toContain(
		"Model: demo/alpha · Personal · Group: strong",
	);
	expect(existsSync(file)).toBe(false);
});
test("a verified but offline group can choose a replacement after visiting a member", async () => {
	const { file } = editing();
	const app = wire(
		async (actions, target) => {
			const model =
				actions.model.action === "send" ? actions.model.value : pair.model;
			const thinking =
				actions.thinking.action === "send" ? actions.thinking.value : "low";
			const facts = await mockFacts({ model, thinking })(actions, target);
			return facts && model === "demo/extended"
				? { ...facts, availability: "offline" }
				: facts;
		},
		async () => ["demo/beta"],
	);
	const { press } = terminal(await app.menu(strong, "en"), 104, 36);
	const back = await press("g", homeKey, down, down, down, enter, esc, esc);
	expect(back).toContain("provider offline");
	expect(back).not.toContain("Enter Reload");
	expect(await press("m")).toContain("Choose model");
	expect(await press("beta", enter, "s", enter)).toContain("› Save changes");
	expect(existsSync(file)).toBe(false);
	await press(enter);
	expect(JSON.parse(readFileSync(file, "utf8")).groups.strong.model).toBe(
		"demo/beta",
	);
});
test.each(["read", "verification"])(
	"long member names leave the failed %s reason next to both disabled resets",
	async (failure) => {
		const { file } = editing();
		const role = `reviewer-${"x".repeat(500)}`;
		const reason =
			failure === "read" ? "Invalid personal" : "Child verification failed";
		let unavailable = false;
		const app = wire(
			async (actions, target) => {
				if (unavailable && target.role === role) throw Error();
				return mockFacts({
					model: pair.model,
					thinking:
						actions.thinking.action === "send" ? actions.thinking.value : "low",
				})(actions, target);
			},
			async () => [pair.model],
		);
		const { press } = terminal(
			await app.menu(
				{
					...input,
					role,
					catalog: { [role]: "strong" },
					assignments: { personal: { roles: { [role]: pair } } },
				},
				"en",
			),
		);
		await press("g", homeKey, down, down, down, enter);
		if (failure === "read") writeFileSync(file, "{");
		else unavailable = true;
		const failed = await press(esc, esc);
		expect(failed).toContain("› Enter Reload");
		expect(failed).toContain(reason);
		const inline = await press(up, up);
		expect(inline).toContain("› Remove individual settings");
		expect(inline).toContain(reason);
		expect(await press(enter)).toBe(inline);
		for (const keys of [["u"], [endKey, up, up, enter, endKey, enter]]) {
			const reset = await press(...keys);
			expect(reset).toContain("› Remove override");
			expect(reset).toContain(reason);
			expect(await press(enter)).toBe(reset);
			await press(esc);
		}
		if (failure === "read") expect(readFileSync(file, "utf8")).toBe("{");
		else expect(existsSync(file)).toBe(false);
	},
);
test("discarding a stale member does not disable a clean parent retry after a temporary read failure", async () => {
	const { app, file } = editing();
	const { press } = terminal(await app.menu(input, "en"), 104, 36);
	await press("g", homeKey, down, down, down, enter, "beta", enter, "s", enter);
	const external = JSON.stringify({
		...emptyPersonal,
		groups: { strong: { model: "demo/extended" } },
	});
	writeFileSync(file, external);
	expect(await press(enter)).toContain(externalChange.en);
	writeFileSync(file, "{");
	const retry = await press(esc, down, enter);
	expect(retry).toContain("Invalid personal");
	expect(retry).not.toMatch(/Now|demo\//);
	expect(retry).toContain("› Enter Reload");
	writeFileSync(file, external);
	const fresh = await press(enter);
	expect(fresh).toContain("› architect");
	expect(fresh).toContain("demo/extended");
	expect(fresh).not.toContain("demo/beta");
	expect(readFileSync(file, "utf8")).toBe(external);
});
test("a failed group refresh disables inline reset and retry restores the original member and Thinking", async () => {
	const { app, file } = editing();
	const { storage } = await import("../src/infrastructure/index.js");
	const { press, size, frame } = terminal(
		await app.menu(strong, "en"),
		104,
		36,
	);
	const picker = await press("g", endKey, up, up, up, up, "\x1b[C", enter);
	expect(picker).toContain("code-reviewer · Thinking");
	const read = storage.read;
	const spy = vi
		.spyOn(storage, "read")
		.mockImplementation(async (path) =>
			path === file ? { error: "changed" } : read(path),
		);
	try {
		expect(await press(esc, esc)).toContain("› Enter Reload");
		const blocked = await press(up, up);
		expect(blocked).toContain("› Remove individual settings · code-reviewer");
		expect(content(blocked.split("\n")).join("\n")).toContain(
			"› Remove individual settings · code-reviewer\nMy settings\nSettings changed. Retry.",
		);
		expect(await press(enter)).toEqual(blocked);
		const defaults = await press(down, enter);
		expect(defaults).toContain("› Remove override · Model");
		expect(defaults).toContain("Settings changed. Retry.");
		expect(defaults).not.toContain("Enter Select");
		expect(await press(enter)).toEqual(defaults);
		expect(await press(esc, up)).toEqual(blocked);
		Object.assign(size, { width: 38, height: 16 });
		const narrow = frame();
		expect(narrow).toContain("› Remove individual settings");
		expect(narrow).toContain("Settings changed. Retry.");
		expect(await press(enter)).toEqual(narrow);
		Object.assign(size, { width: 104, height: 36 });
		for (const keys of [["u"], [endKey, up, up, enter, endKey, enter]]) {
			const unavailable = await press(...keys, down);
			expect(unavailable).toContain("› Remove override · code-reviewer");
			expect(unavailable).toContain("Settings changed. Retry.");
			expect(unavailable).not.toMatch(/Enter Select|demo\//);
			expect(await press(enter)).toEqual(unavailable);
			await press(esc);
		}
	} finally {
		spy.mockRestore();
	}
	const refreshed = await press("s", enter);
	expect(refreshed).toContain("› code-reviewer");
	expect(refreshed).toContain("[Thinking]");
	expect(await press(enter)).toEqual(picker);
	expect(existsSync(file)).toBe(false);
});
test("a failed return after saving the group never presents the old launch as current", async () => {
	const { app, file } = editing();
	const { storage } = await import("../src/infrastructure/index.js");
	const { press } = terminal(await app.menu(strong, "en"), 104, 36);
	const member = await press(
		"g",
		...selectBeta,
		homeKey,
		down,
		down,
		down,
		"\x1b[C",
		enter,
		down,
		enter,
		enter,
	);
	expect(member).toContain("architect · Thinking");
	expect(JSON.parse(readFileSync(file, "utf8")).groups.strong.model).toBe(
		"demo/beta",
	);
	const read = storage.read;
	const spy = vi
		.spyOn(storage, "read")
		.mockImplementation(async (path) =>
			path === file ? { error: "changed" } : read(path),
		);
	try {
		const failed = await press(esc, esc);
		expect(failed).toContain("Settings changed. Retry.");
		expect(failed).toContain("› Enter Reload");
		expect(failed).not.toMatch(/Now|No changes|demo\/extended|After saving/);
	} finally {
		spy.mockRestore();
	}
	const back = await press(enter);
	expect(back).toContain("› architect");
	expect(back).toContain("[Thinking]");
	expect(back).toMatch(/Model +demo\/beta +demo\/beta/);
	expect(await press(enter)).toContain("architect · Thinking");
});
test("while the member opens after Save and switch only the receipt and waiting state are current", async () => {
	const { file } = editing();
	const opening = Promise.withResolvers<void>();
	const opened = Promise.withResolvers<void>();
	const predicting = Promise.withResolvers<void>();
	const predicted = Promise.withResolvers<void>();
	const app = wire(
		async (actions, target) => {
			const model =
				actions.model.action === "send" ? actions.model.value : pair.model;
			const thinking =
				actions.thinking.action === "send" ? actions.thinking.value : "low";
			if (target.role === "architect" && existsSync(file)) {
				// The assigned value is checked on open, the inherited value while preparing the picker.
				if (model === pair.model) {
					opening.resolve();
					await opened.promise;
				} else {
					predicting.resolve();
					await predicted.promise;
				}
			}
			return mockFacts({ model, thinking })(actions, target);
		},
		async () => [pair.model, "demo/beta"],
	);
	const { press, panel, frame } = terminal(
		await app.menu(
			{
				...strong,
				assignments: {
					...strong.assignments,
					personal: { roles: { architect: pair } },
				},
			},
			"en",
		),
		104,
		36,
	);
	await press(
		"g",
		...selectBeta,
		homeKey,
		down,
		down,
		down,
		enter,
		down,
		enter,
	);
	const saving = panel.handleInput(enter);
	const expectReceipt = () => {
		const waiting = frame();
		expect(waiting).toContain("Working");
		expect(waiting).toContain("Saved · My settings · strong");
		expect(waiting).not.toMatch(/Now|demo\/extended|After saving|No changes/);
	};
	try {
		await opening.promise;
		expectReceipt();
		opened.resolve();
		await predicting.promise;
		expectReceipt();
	} finally {
		opened.resolve();
		predicted.resolve();
		await saving;
	}
	expect(frame()).toContain("architect · Choose model");
});
test("failed member open after group persistence reports both outcomes and never repeats the write", async () => {
	const { app, file } = editing();
	const { storage } = await import("../src/infrastructure/index.js");
	const { press } = terminal(await app.menu(strong, "en"), 104, 36);
	const summary = await press(
		"g",
		...selectBeta,
		homeKey,
		down,
		down,
		down,
		enter,
		down,
		enter,
	);
	expect(summary).toContain("› Save changes");
	const read = storage.read;
	const spy = vi.spyOn(storage, "read");
	const writes = vi.spyOn(storage, "replace");
	try {
		spy.mockImplementation(async (path) => {
			if (path === file && existsSync(file)) {
				spy.mockImplementation(read);
				return { error: "changed" };
			}
			return read(path);
		});
		const back = await press(enter);
		expect(back).toContain("Saved · My settings · strong");
		expect(back).toContain("Settings changed. Retry.");
		expect(back).not.toMatch(/Draft|Choose model/);
		expect(back).toContain(
			"After saving · Model: demo/beta · Personal · Group: strong",
		);
		expect(JSON.parse(readFileSync(file, "utf8")).groups.strong).toEqual({
			model: "demo/beta",
		});
		await press("s", enter, enter);
		expect(writes).toHaveBeenCalledOnce();
	} finally {
		spy.mockRestore();
		writes.mockRestore();
	}
});
test("undoing one inline reset keeps the other reset and the group edit through save", async () => {
	const { app, file } = editing();
	const roles = { architect: pair, "code-reviewer": { thinking: "off" } };
	writeFileSync(file, JSON.stringify({ ...emptyPersonal, roles }));
	const { press } = terminal(await app.menu(strong, "en"), 104, 36);
	const both = await press(
		"g",
		...selectBeta,
		homeKey,
		down,
		down,
		down,
		down,
		enter,
		down,
		down,
		enter,
	);
	expect(both).toContain("Undo reset · architect");
	expect(both).toContain("› Undo reset · code-reviewer");
	const summary = await press(enter, "s", enter);
	expect(summary).toContain("› Save changes");
	expect(JSON.parse(readFileSync(file, "utf8")).roles).toEqual(roles);
	await press(enter);
	expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
		version: 1,
		groups: { strong: { model: "demo/beta" } },
		roles: { "code-reviewer": roles["code-reviewer"] },
	});
});
test("a sole member reset requires a decision before editing another member", async () => {
	const { app, file } = editing();
	const { press } = terminal(await app.menu(strong, "en"), 104, 36);
	const draft = await press("g", endKey, up, up, up, enter, up, up);
	expect(draft).toContain("Undo reset · code-reviewer");
	expect(draft).toContain("› architect");
	expect(await press(enter)).toContain(
		"Save changes before editing settings for architect?",
	);
	expect(await press(esc)).toEqual(draft);
	expect(existsSync(file)).toBe(false);
});
test("discarding a shared group draft opens the member in project Thinking without changing either file", async () => {
	const { app, file } = editing();
	const path = join(cwd, ".pi/agent-models.json");
	const personal = JSON.stringify({
		...emptyPersonal,
		roles: { architect: pair },
	});
	const shared = { ...emptyPersonal, groups: { strong: pair } };
	writeFileSync(file, personal);
	writeFileSync(path, JSON.stringify(shared));
	try {
		const { press } = terminal(await app.menu(strong, "en"), 120, 36);
		const picker = await press(
			"g",
			"p",
			down,
			down,
			enter,
			...selectBeta,
			homeKey,
			down,
			down,
			down,
			down,
			"\x1b[C",
			enter,
			endKey,
			enter,
		);
		expect(picker).toContain("code-reviewer · Thinking");
		expect(picker).toContain("Shared project settings");
		const summary = await press(homeKey, down, down, enter, "s", enter);
		expect(summary).toContain("In this scope · Thinking: off");
		expect(summary).toContain("demo/alpha · off");
		expect(readFileSync(path, "utf8")).toBe(JSON.stringify(shared));
		expect(readFileSync(file, "utf8")).toBe(personal);
		await press(enter);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
			...shared,
			roles: { "code-reviewer": { thinking: "off" } },
		});
		expect(readFileSync(file, "utf8")).toBe(personal);
	} finally {
		rmSync(path, { force: true });
	}
});
test("shared save and switch opens the selected member's project Thinking only after the group write", async () => {
	const { app, file } = editing();
	const path = join(cwd, ".pi/agent-models.json");
	const { press, panel, frame } = terminal(
		await app.menu(strong, "en"),
		120,
		36,
	);
	try {
		const decision = await press(
			"g",
			"p",
			down,
			down,
			enter,
			...selectBeta,
			homeKey,
			down,
			down,
			down,
			down,
			"\x1b[C",
			enter,
			down,
		);
		expect(decision).toContain("› Save and switch");
		await panel.handleInput(enter);
		await panel.handleInput(enter);
		const summary = frame();
		expect(summary).not.toContain("code-reviewer · Thinking");
		expect(summary).toContain("› Save changes");
		expect(existsSync(path)).toBe(false);
		const member = await press(enter);
		expect(member).toContain("code-reviewer · Thinking");
		expect(member).toContain("Shared project settings");
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
			version: 1,
			groups: { strong: { model: "demo/beta", thinking: "high" } },
			roles: {},
		});
		expect(existsSync(file)).toBe(false);
	} finally {
		rmSync(path, { force: true });
	}
});
test("inline member reset and undo change the same filtered group draft", async () => {
	const { app, file } = editing();
	const { role: _, ...list } = strong;
	const { press } = terminal(await app.menu(list, "en"), 104, 36);
	const start = await press("arch", up, enter, endKey, up, up, up);
	expect(start).toContain("› Remove individual settings · code-reviewer");
	const reset = await press(enter);
	expect(reset).toContain("› Undo reset · code-reviewer");
	expect(reset).toContain("1 of 2");
	expect(reset).toContain("Draft");
	expect(await press(enter)).toEqual(start);
	expect(existsSync(file)).toBe(false);
});
test.each(["discard", "save"])(
	"dirty group → member: stay, Esc, then %s, and reread the clean group on return",
	async (decision) => {
		const { app, file } = editing();
		const { role, ...data } = strong;
		const { press, frame, panel, size } = terminal(
			await app.menu(data, "en"),
			104,
			36,
		);
		const member = [homeKey, down, down, down];
		const draft = await press("arch", up, enter, ...selectBeta, ...member);
		expect(draft).toContain("› architect");
		const prompt = await press(enter);
		expect(prompt).toContain(
			"Save changes before editing settings for architect?",
		);
		expect(prompt).toContain("› Stay and keep editing");
		expect(prompt).toContain("Save and switch");
		expect(prompt).toContain("Discard changes and switch");
		expect(await press(enter)).toEqual(draft);
		expect(await press(enter, down, esc)).toEqual(draft);
		expect(existsSync(file)).toBe(false);
		if (decision === "save") {
			const summary = await press(enter, down, enter);
			expect(summary).toContain("› Save changes");
			expect(summary).toContain("code-reviewer");
			expect(existsSync(file)).toBe(false);
			const directory = join(file, "..");
			chmodSync(directory, 0o500);
			try {
				const error = await press(enter);
				expect(error).toContain("No write access");
				expect(error).toContain("Group: strong");
				expect(error).toContain("› Save changes");
				expect(error).not.toContain("Choose model");
				expect(existsSync(file)).toBe(false);
			} finally {
				chmodSync(directory, 0o700);
			}
			await press(pgDown);
			await panel.handleInput(enter);
			await panel.handleInput(enter);
			expect(existsSync(file)).toBe(false);
			expect(frame()).toContain("› Save changes");
			expect(await press(enter)).toContain("architect · Choose model");
			expect(JSON.parse(readFileSync(file, "utf8")).groups.strong).toEqual({
				model: "demo/beta",
			});
		} else {
			expect(await press(enter, endKey, enter)).toContain(
				"architect · Choose model",
			);
			expect(existsSync(file)).toBe(false);
		}
		const fresh = {
			...emptyPersonal,
			groups: { strong: { model: "demo/alpha", thinking: "off" } },
		};
		writeFileSync(file, JSON.stringify(fresh));
		const back = await press(esc, esc);
		expect(back).toContain("› architect");
		expect(back).toMatch(/Model +demo\/alpha +demo\/alpha/);
		expect(back).toMatch(/Thinking +off +off/);
		expect(back).toContain(
			"After saving · Model: demo/alpha · Personal · Group: strong",
		);
		expect(back).toContain(
			"After saving · Thinking: off · Personal · Group: strong",
		);
		expect(back).not.toContain("Draft");
		expect(await press(enter, "beta", enter, "s", enter, enter)).toContain(
			"› architect",
		);
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			...fresh,
			roles: { [role]: { model: "demo/beta" } },
		});
		size.width = 38;
		size.height = 16;
		expect(await press(esc)).toContain("⌕ arch");
	},
);
test.each(["ru", "en"] as const)(
	"%s narrow role card and field selection keep the scope explanation; Pi precedes inheritance",
	async (lang) => {
		const { app, file } = editing();
		const { role, ...data } = strong;
		const { press, size, frame } = terminal(await app.menu(data, lang));
		const ru = lang === "ru";
		const help = ru
			? "Только для вас в этом проекте. Действуют во всех ваших сессиях. Файлы проекта не изменятся."
			: "Only for you in this project. Applies across your sessions. No project files change.";
		const plain = (s: string) =>
			content(s.split("\n")).join(" ").replace(/ +/g, " ");
		expect(plain(await press("arch", enter))).toContain(help);
		const choice = plain(await press(down, enter));
		expect(choice).toContain(help);
		expect(choice).toContain(
			ru ? "› ✓ Использовать Thinking группы" : "› ✓ Use group Thinking",
		);
		expect(plain(await press(homeKey))).toContain(
			ru
				? "› Использовать Thinking по умолчанию в Pi"
				: "› Use Pi’s default Thinking",
		);
		await press(endKey, enter);
		const draft = frame();
		expect(draft).toContain(ru ? "Черновик" : "Draft");
		expect(draft).toContain("› Thinking");
		for (const [width, height] of [
			[37, 16],
			[38, 15],
		] as const) {
			Object.assign(size, { width, height });
			expect((await press("x", enter, esc, up, down)).trim()).toBe(
				ru ? "Увеличьте панель" : "Enlarge window",
			);
			Object.assign(size, { width: 38, height: 16 });
			expect(frame()).toEqual(draft);
		}
		expect(await press(esc, down, enter)).toContain(`›   ${role}`);
		expect(frame()).toContain("⌕ arch");
		expect(existsSync(file)).toBe(false);
	},
);
test("unavailable assignment has a focused placeholder, not a selectable fallback", async () => {
	const { app, file } = editing();
	const original = JSON.stringify({
		...emptyPersonal,
		roles: { architect: { model: "old/gone" } },
	});
	writeFileSync(file, original);
	const { press } = terminal(await app.menu(input, "en"), 83, 27);
	const picker = await press(enter, "m");
	expect(picker).toContain("› Current choice unavailable");
	expect(picker).not.toContain("✓");
	expect(picker).toContain("old/gone");
	expect(await press(enter)).toEqual(picker);
	expect(await press(esc)).not.toContain("Draft");
	expect(readFileSync(file, "utf8")).toBe(original);
});
test("masked oversized assignments remain blocked after reading every labelled fragment", async () => {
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
	expect(review).toContain("Enlarge");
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
	expect(await press()).toContain("Enlarge");
	expect(existsSync(file)).toBe(false);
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
	const member = await press("g", homeKey, down, down, down, "\x1b[C", enter);
	expect(member).toContain("Thinking");
	expect(await press("\t")).toBe(member);
	expect(await press(esc, esc, enter)).toEqual(member);
	const model = await press(esc, esc, "\x1b[D", enter, "p");
	expect(model).toContain("› demo/alpha");
	expect(await press("\t")).toBe(model);
	await press(enter, down, down, enter, endKey, up, enter);
	expect(await press("m")).toContain("› ✓ Use Pi’s default model");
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
		expect(last).toContain("🔒 Project blocks provider");
		expect(last).toMatch(/provider +│\n│ +blocked/);
		expect(last).toContain("🔒");
		expect(await press(enter)).toBe(last);
		expect(await press(esc)).toContain("off");
		expect(existsSync(file)).toBe(false);
	} finally {
		rmSync(path);
	}
});
test("long removed override in a short shared group blocks saving even after paging under a personal mask", async () => {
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
		const first = await press(
			"g",
			"p",
			down,
			down,
			enter,
			"u",
			enter,
			"s",
			enter,
		);
		expect(first).toContain("Shared project settings");
		expect(first).toContain("Enlarge");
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
		expect(await press()).toContain("Enlarge");
		await press(enter);
		expect(readFileSync(path, "utf8")).toBe(old);
	} finally {
		rmSync(path);
	}
});
test("shared roster: no sequence of pages unlocks a partial summary", async () => {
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
			await press(up, enter, "p", down, down, enter, ...selectBeta, "s", enter),
		).toContain("36 of 36");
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
		expect(await press(enter)).toContain("Shared project settings");
		expect(existsSync(path)).toBe(false);
		await press(enter);
		expect(frame()).toContain("Enlarge");
		expect(existsSync(path)).toBe(false);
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
			expect(view.split("\n").at(-4)).toContain("Thinking");
			expect(view.split("\n").at(-5)).toContain(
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
			lang === "ru" ? "› Сохранить изменения" : "› Save changes",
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
	expect(summary).toContain("Enlarge");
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
		expect(denied).toContain("🔒 Project blocks this model");
		expect(await press(enter)).toEqual(denied);
		expect(await press(esc, "s")).toContain("Save changes");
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
		[up, "› Save changes"],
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
		[up, "› Save changes"],
	] as const) {
		const view = await press(key);
		expect(view).toContain(focus);
		expect(view).toContain("My settings");
		expect(view).toContain("demo/extended · high");
		expect(content(view.split("\n")).join(" ")).toContain(externalChange.en);
	}
	const unavailable = await press(homeKey, down, down, down, enter, down);
	expect(unavailable).toContain("› Save and switch");
	expect(content(unavailable.split("\n")).join(" ")).toContain(
		externalChange.en,
	);
	expect(await press(enter)).toBe(unavailable);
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
	expect(first).toContain("Enlarge");
	expect(await press(enter)).toEqual(first);
	expect(await press(pgDown, enter, enter)).toContain("Enlarge");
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
	expect(await press()).toContain("Enlarge");
	expect(await press(enter)).toEqual(first);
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
			down,
			enter,
			...selectBeta,
			"s",
			enter,
		);
		expect(content(before.split("\n")).join("")).toContain(
			"Project · Thinking: off · Thinking: high · Personal · Role",
		);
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
	const { press, frame, size } = terminal(await app.menu(input, "en"));
	const preview = frame();
	expect(preview).toContain("architect");
	size.height = 2;
	expect(frame().trim()).toBe("Enlarge window");
	expect((await press("g")).trim()).toBe("Enlarge window");
	size.height = 16;
	expect(frame()).toBe(preview);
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
		await press(enter, "p", down, down, enter, "r", "s", enter);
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
	expect(tab).toContain("› Where to save");
	expect(content(tab.split("\n")).map((s) => s.trim())).toContain(
		"My settings",
	);
	expect(tab).toContain("↑↓ Enter Select  Esc Back");
	expect(await press(enter)).toMatch(/› My settings +✓/);
	const warning = await press(down, enter);
	expect(warning).toContain("Where to save");
	expect(warning).toContain("› Stay");
	expect(await press(enter)).toContain("demo/beta");
	expect(existsSync(file)).toBe(false);
});
test("project card settings show the current scope and wide selection keys", async () => {
	const { app } = editing();
	const { press } = terminal(await app.menu(input, "ru"), 83, 27);
	const tab = await press(enter, "p", down, down, enter, "\t");
	expect(tab).toContain("› Language / Язык");
	expect(tab).toContain("Куда сохранять");
	expect(tab).toContain("Общие настройки проекта");
	expect(tab).toContain("↑↓ Выбор  Enter Выбрать  Esc Назад");
	const scopes = await press(down, enter);
	expect(scopes).toMatch(/› Общие настройки проекта +✓/);
	expect(scopes).toContain("↑↓ Выбор  Enter Выбрать  Esc Назад");
});
test("the page range stays flush with the right edge at 38 columns", async () => {
	const { app } = editing();
	const { press } = terminal(await app.menu(input, "en"));
	const picker = await press("g");
	expect(picker).toContain("PgUp/PgDn");
	for (const line of picker.split("\n")) expect(visibleWidth(line)).toBe(38);
});
test.each([
	[8, "ru"],
	[9, "ru"],
	[8, "en"],
	[9, "en"],
] as const)(
	"compact group review retains the impact count next to a long launch pair (%i, %s)",
	async (length, lang) => {
		const ru = lang === "ru";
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
						Array.from({ length }, (_, i) => [`agent-${i}`, "strong"]),
					),
				},
				lang,
			),
		);
		const review = await press(up, enter, "m", endKey, enter, "s", enter);
		expect(review).toContain(`${length} ${ru ? "из" : "of"} ${length}`);
		if (length === 8) {
			expect(review).toContain(ru ? "› Сохранить изменения" : "› Save changes");
			expect(content(review.split("\n")).join("")).toContain(
				`→${model} · high`,
			);
			for (let i = 0; i < length; i++) expect(review).toContain(`agent-${i}`);
			expect(review).toContain(
				ru ? "Мои настройки · все мои сессии" : "My settings · all my sessions",
			);
			expect(await press(pgDown, enter)).toEqual(review);
			expect(existsSync(file)).toBe(false);
			await press(enter);
			expect(JSON.parse(readFileSync(file, "utf8")).groups.strong.model).toBe(
				model,
			);
			return;
		} else {
			expect(review).toContain(ru ? "Увеличьте" : "Enlarge");
			await press(enter);
		}
		expect(existsSync(file)).toBe(false);
	},
);

// Reconstruct from the displayed ranges, including overlaps. A missing row,
// a backward jump or a stalled key must fail rather than skip a continuation.
async function readListPages(
	frame: () => string,
	press: (key: string) => Promise<string>,
	inspect: (page: string) => void,
	backwards = false,
) {
	const seen = new Map<number, string>();
	let expectedTotal: number | undefined;
	let page = frame();
	while (true) {
		inspect(page);
		const body = content(page.split("\n"));
		const bar = body.findIndex((row) => row.includes("PgUp/PgDn"));
		if (bar === -1) {
			expect(seen.size).toBe(0);
			return body.join("");
		}
		const [, first, last, total] =
			body[bar]?.match(/(\d+)–(\d+)\/(\d+)/)?.map(Number) ?? [];
		if (!first || !last || !total) throw Error("missing list range");
		expectedTotal ??= total;
		expect(total).toBe(expectedTotal);
		expect(last).toBeLessThanOrEqual(total);
		if (backwards) {
			expect(last).toBeGreaterThanOrEqual(total - seen.size);
			expect(first).toBeLessThanOrEqual(total - seen.size);
		} else {
			expect(first).toBeLessThanOrEqual(seen.size + 1);
			expect(last).toBeGreaterThan(seen.size);
		}
		const start =
			Math.max(
				bar,
				body.findIndex((row) => row.includes("Groups and agents")),
			) + 1;
		for (let row = first; row <= last; row++) {
			const value = body[start + row - first];
			if (!value?.trim()) throw Error(`missing list row ${row} of ${total}`);
			if (seen.has(row)) expect(value).toBe(seen.get(row));
			seen.set(row, value);
		}
		if (backwards ? first === 1 : last === total) {
			expect(seen.size).toBe(total);
			return Array.from({ length: total }, (_, i) => seen.get(i + 1)).join("");
		}
		page = await press(backwards ? pgUp : pgDown);
	}
}
test.each([true, false])(
	"paging a compact list notice shows the entire diagnostic; Enter returns to the agent without opening it (editable=%s)",
	async (editable) => {
		const { app: editor } = editing();
		const app = editable ? editor : wire(mockFacts(pair));
		// Even a short OS temp directory must push the selection off the page.
		const root = mkdtempSync(join(sandbox, `notice-${"x".repeat(32)}`));
		mkdirSync(join(root, ".pi/agents"), { recursive: true });
		const path = join(root, ".pi/agent-models.json");
		writeFileSync(path, '{\n"missing":\n}');
		try {
			const { role, ...list } = input;
			const { press, frame } = terminal(
				await app.menu({ ...list, cwd: root }, "en"),
			);
			expect(frame()).toContain("› Retry reading the file");
			expect(await press(down)).toContain(`›   ${role}`);
			expect(frame()).toContain("PgUp/PgDn");
			const notices = await readListPages(frame, press, (page) => {
				if (!page.includes(`›   ${role}`))
					expect(page).toContain("Enter Show focus");
			});
			expect(notices).toContain(`${path}:3`);
			expect(frame()).toContain("Enter Show focus");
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
			"🔒 Project blocks this model",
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
			down,
			enter,
			homeKey,
			down,
			down,
			down,
			enter,
			"beta",
			enter,
			"s",
			enter,
		);
		expect(summary).toContain("Shared project settings");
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

test("compact group summary distinguishes the proposed Thinking from the winning session source", async () => {
	const { app, file } = editing();
	const catalog = Object.fromEntries(
		Array.from({ length: 6 }, (_, i) => [`agent-${i}`, "strong"]),
	);
	const { press } = terminal(
		await app.menu(
			{
				...input,
				catalog,
				role: "agent-0",
				assignments: { session: { groups: { strong: { thinking: "high" } } } },
			},
			"en",
		),
		83,
		16,
	);
	const summary = await press("g", "t", homeKey, down, down, enter, "s", enter);
	expect(summary).toContain("In this scope · Thinking: off");
	expect(summary).toContain("demo/alpha · high");
	expect(summary).toContain("Thinking · Session · Group: strong");
	expect(summary).toContain("› Save changes");
	expect(summary).not.toContain("Next launch:");
	expect(existsSync(file)).toBe(false);
});
test.each(["offline", "unavailable"] as const)(
	"a newly %s member blocks Save and switch until a fresh frame and a successful retry",
	async (availability) => {
		const { file } = editing();
		let fail = false;
		const app = wire(
			async (actions, target) => {
				const facts = await mockFacts({
					model:
						actions.model.action === "send" ? actions.model.value : pair.model,
					thinking: "high",
				})(actions, target);
				return fail &&
					target.role === "architect" &&
					facts?.model === "demo/beta"
					? { ...facts, availability }
					: facts;
			},
			async () => ["demo/beta"],
		);
		const { press, panel, frame } = terminal(
			await app.menu(
				{ ...strong, assignments: { project: { groups: { strong: pair } } } },
				"en",
			),
			104,
			36,
		);
		const summary = await press(
			"g",
			...selectBeta,
			homeKey,
			down,
			down,
			down,
			down,
			"\x1b[C",
			enter,
			down,
			enter,
		);
		expect(summary).toContain("› Save changes");
		fail = true;
		await panel.handleInput(enter);
		fail = false;
		await panel.handleInput(enter);
		const failed = frame();
		expect(failed).toContain(
			availability === "offline" ? "provider offline" : "Model unavailable",
		);
		expect(failed).toContain("demo/beta · high");
		expect(failed).toContain("› Save changes");
		expect(failed).not.toContain("code-reviewer · Thinking");
		expect(existsSync(file)).toBe(false);
		const picker = await press(enter);
		expect(picker).toContain("code-reviewer · Thinking");
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			...emptyPersonal,
			groups: { strong: { model: "demo/beta" } },
		});
	},
);
test("a refreshed Save and switch requires a new frame and preserves member, field and group model query", async () => {
	const { app, file } = editing();
	const path = join(cwd, ".pi/agent-models.json");
	const { press, panel, frame } = terminal(
		await app.menu(strong, "en"),
		104,
		36,
	);
	try {
		const initial = await press(
			"g",
			"p",
			down,
			down,
			enter,
			...selectBeta,
			homeKey,
			down,
			down,
			down,
			down,
			"\x1b[C",
			enter,
			down,
			enter,
		);
		expect(initial).toContain("› Save changes");
		const personal = JSON.stringify({
			...emptyPersonal,
			roles: { architect: { model: "demo/extended" } },
		});
		writeFileSync(file, personal);
		await panel.handleInput(enter);
		await panel.handleInput(enter);
		expect(existsSync(path)).toBe(false);
		const updated = frame();
		expect(updated).toContain("Settings changed. Review");
		expect(updated).toContain(
			"architect · Personal · Role · Model: demo/extended",
		);
		expect(updated).toContain("› Save changes");
		const picker = await press(enter);
		expect(picker).toContain("code-reviewer · Thinking");
		expect(picker).toContain("Shared project settings");
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
			version: 1,
			groups: { strong: { model: "demo/beta", thinking: "high" } },
			roles: {},
		});
		expect(readFileSync(file, "utf8")).toBe(personal);
		const back = await press(esc, esc);
		expect(back).toContain("› code-reviewer");
		expect(back).toContain("[Thinking]");
		const query = await press("m");
		expect(query).toContain("⌕ beta▏");
		expect(query).toContain("› ✓ demo/beta");
	} finally {
		rmSync(path, { force: true });
	}
});
test("same-length change to shared roster requires its own visible confirmation", async () => {
	const { app, file } = editing(),
		path = join(cwd, ".pi/agent-models.json");
	const update = (model: string) =>
		writeFileSync(
			file,
			JSON.stringify({ ...emptyPersonal, roles: { architect: { model } } }),
		);
	update("demo/alpha");
	const { role, ...data } = input;
	const { press, panel, frame, size } = terminal(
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
		down,
		enter,
		...selectBeta,
		"s",
		enter,
	);
	expect(start).toContain("Enlarge");
	await press(enter);
	expect(existsSync(path)).toBe(false);
	Object.assign(size, { width: 160, height: 49 });
	expect(frame()).toContain("demo/alpha");
	expect(frame()).toContain("› Save changes");
	await press(pgDown, enter);
	update("demo/beta");
	await panel.handleInput(enter);
	await panel.handleInput(enter);
	expect(existsSync(path)).toBe(false);
	expect(frame()).toContain("Settings changed. Review");
	expect(frame()).toContain("architect · Personal · Role · Model: demo/beta");
	expect(frame()).toContain("› Save changes");
	try {
		await press(enter);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
			...emptyPersonal,
			roles: input.assignments.project?.roles,
			groups: { strong: { model: "demo/beta", thinking: "low" } },
		});
		expect(JSON.parse(readFileSync(file, "utf8")).roles.architect).toEqual({
			model: "demo/beta",
		});
	} finally {
		rmSync(path, { force: true });
	}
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
	).toContain("Enlarge");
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
	expect(summary).toContain("1 of 2");
	expect(summary).toContain("→ architect");
	expect(summary).toContain("= other");
	expect(summary).toContain("−Model: demo/alpha");
});
test("Stay leaves summary details and returns to the last edited field", async () => {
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
	).toContain("Enlarge");
	const first = await press(pgDown);
	expect(first).toContain("Enter Summary");
	expect(await press("z")).toEqual(first);
	expect(await press(enter)).toContain("Enlarge");
	expect(await press(esc)).toContain("Draft");
	expect(await press(esc)).toContain("› Stay");
	expect(await press(enter)).toContain("› Thinking");
	expect(await press("s", enter)).toContain("Enlarge");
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
					...(scope === "project" ? ["p", down, down, enter] : []),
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
					scope === "personal" ? "My settings" : "Shared project settings",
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
			...(scope === "project" ? ["p", down, down, enter] : []),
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
			if (scope === "project")
				expect(failure).toContain("Shared project settings");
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
			dirty ? 160 : 104,
			dirty ? 49 : 36,
		);
		await press("g");
		if (dirty) await press("t", homeKey, down, down, enter);
		await press(
			homeKey,
			down,
			down,
			down,
			enter,
			...(dirty ? [endKey, enter] : []),
			"beta",
			enter,
			"s",
			enter,
		);
		const read = storage.read;
		const spy = vi
			.spyOn(storage, "read")
			.mockImplementation(async (path) =>
				path === file && existsSync(path) ? { error: "changed" } : read(path),
			);
		try {
			await press(enter);
			size.width = 38;
			size.height = 16;
			const text = content(frame().split("\n")).join(" ").replace(/ +/g, " ");
			expect(text).toContain("Saved · My settings · review-");
			expect(text).toContain("Settings changed. Retry.");
			expect(text).toContain("Enter Reload");
		} finally {
			spy.mockRestore();
		}
	},
);
test("clean parent retry and its diagnostic persist until a verified refresh, including on nested cancellation", async () => {
	const { app, file } = editing();
	const { storage } = await import("../src/infrastructure/index.js");
	const { press, panel, frame } = terminal(
		await app.menu(input, "en"),
		104,
		36,
	);
	const member = [homeKey, down, down, down, enter];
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
		spy.mockImplementation(read);
		expect(await press(...member)).toContain("Choose model");
		spy.mockImplementation(async (path) =>
			path === file ? { error: "changed" } : read(path),
		);
		expect(await press(esc, esc)).toContain("Settings changed. Retry.");
	} finally {
		spy.mockRestore();
	}
	for (const keys of [
		["t", homeKey, down, down, enter],
		selectBeta,
		["r"],
		["u", enter, esc],
		[endKey, up, up, enter, enter, esc],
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
test.each([false, true])(
	"a long project failure remains pageable and retryable on the same personal draft (space row=%s)",
	async (spaces) => {
		const { app, profile } = editing();
		const middle = spaces ? `b${" ".repeat(68)}b` : "b".repeat(200);
		const root = join(sandbox, "a".repeat(200), middle, "c".repeat(150));
		mkdirSync(join(root, ".pi/agents"), { recursive: true });
		const path = join(root, ".pi/agent-models.json");
		const file = join(
			profile,
			"agent-models/projects",
			`${createHash("sha256").update(root).digest("hex")}.json`,
		);
		const { press, panel, frame } = terminal(
			await app.menu({ ...input, cwd: root }, "en"),
		);
		const summary = await press(enter, ...selectBeta, "s", enter);
		expect(summary).toContain("› Save changes");
		writeFileSync(path, "{");
		const failed = await press(enter);
		expect(failed).toContain("Invalid project settings JSON");
		expect(failed).toContain("Enlarge");
		const pages: string[] = [];
		for (let i = 0; i < 8; i++)
			pages.push(...content((await press(pgDown)).split("\n")).slice(1, -1));
		if (spaces) {
			expect(pages.join("")).toContain("Invalid project settings JSON");
			expect(pages.join("")).toContain(
				`${"c".repeat(150)}/.pi/agent-models.json`,
			);
		} else expect(pages.join("")).toContain(path);
		rmSync(path);
		await panel.handleInput(enter);
		await panel.handleInput(enter);
		expect(frame()).toBe(failed);
		const action = await press(esc);
		expect(action).toContain("Invalid project settings JSON");
		expect(action).toContain("› Save changes");
		await panel.handleInput(enter);
		await panel.handleInput(enter);
		expect(existsSync(file)).toBe(false);
		expect(frame()).toBe(summary);
		await press(enter);
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			...emptyPersonal,
			roles: { architect: { model: "demo/beta" } },
		});
	},
);
test("an unreadable profile language does not displace a complete assignment summary at maximum height", async () => {
	const { app, file, profile } = editing();
	const language = join(profile, "agent-models/settings.json");
	writeFileSync(language, "{");
	const catalog = Object.fromEntries(
		Array.from({ length: 39 }, (_, i) => [`agent-${i}`, "strong"]),
	);
	const { press } = terminal(
		await app.menu(
			{
				...input,
				role: "agent-0",
				catalog,
				assignments: { project: { groups: { strong: pair } } },
			},
			"en",
		),
		160,
		49,
	);
	expect(await press("g")).toContain("agent-models/settings.json");
	const summary = await press(...selectBeta, "s", enter);
	expect(summary).toContain("› Save changes");
	expect(summary).toContain("39 of 39");
	for (const name of Object.keys(catalog))
		expect(summary).toContain(`→ ${name} `);
	expect(existsSync(file)).toBe(false);
	expect(await press(enter)).toContain("agent-models/settings.json");
	expect(JSON.parse(readFileSync(file, "utf8")).groups.strong).toEqual({
		model: "demo/beta",
	});
	expect(readFileSync(language, "utf8")).toBe("{");
});
test("compact group replaces explicit personal Pi with its equal concrete model and new source", async () => {
	const { app, file } = editing();
	const catalog = Object.fromEntries(
		Array.from({ length: 7 }, (_, i) => [`agent-${i}`, "strong"]),
	);
	const { press } = terminal(
		await app.menu(
			{
				...input,
				role: "agent-0",
				catalog,
				assignments: { personal: { groups: { strong: { model: "pi" } } } },
			},
			"en",
		),
		120,
		16,
	);
	expect(await press("g", "m")).toContain("› ✓ Use Pi’s default model");
	const summary = await press("alpha", enter, "s", enter);
	expect(summary).not.toContain("Next launch:");
	expect(summary).toContain("› Save changes");
	expect(summary).toContain("→demo/alpha");
	expect(summary).toContain("Model · Personal · Group: strong");
	expect(summary).not.toContain("Group: strong · Pi");
	expect(existsSync(file)).toBe(false);
	await press(enter);
	expect(JSON.parse(readFileSync(file, "utf8")).groups.strong).toEqual({
		model: "demo/alpha",
	});
});
test("a full compact summary can retry after showing the failure and explicitly returning to the card", async () => {
	const { app, file } = editing();
	const catalog = Object.fromEntries(
		Array.from({ length: 9 }, (_, i) => [`agent-${i}`, "strong"]),
	);
	const { press, panel, frame } = terminal(
		await app.menu(
			{
				...input,
				role: "agent-0",
				catalog,
				assignments: { project: { groups: { strong: pair } } },
			},
			"en",
		),
	);
	const summary = await press("g", ...selectBeta, "s", enter);
	expect(summary).toContain("› Save changes");
	const directory = join(file, "..");
	chmodSync(directory, 0o500);
	try {
		const refused = await press(enter);
		expect(refused).toContain("No write access");
		expect(refused).toContain("Enlarge");
	} finally {
		chmodSync(directory, 0o700);
	}
	const retry = await press(enter, esc);
	expect(retry).toContain("No write access");
	expect(retry).toContain("› Save changes");
	await panel.handleInput(enter);
	await panel.handleInput(enter);
	expect(existsSync(file)).toBe(false);
	expect(frame()).toBe(summary);
	await press(enter);
	expect(JSON.parse(readFileSync(file, "utf8")).groups.strong.model).toBe(
		"demo/beta",
	);
});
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
test.each(["ru", "en"] as const)(
	"%s strong search keeps both members, restores the folded list and pauses every key",
	async (lang) => {
		const { app, file, profile } = editing();
		const { role: _, ...list } = strong;
		const { frame, press, size, close } = terminal(await app.menu(list, lang));
		const initial = frame();
		expect(await press("/")).toContain("⌕ ▏");
		expect(await press(esc)).toBe(initial);
		const folded = await press("\x1bOA", "\x1b[57417u");
		expect(folded).toContain("› ▸ strong");
		expect(await press("\x1bOD")).toBe(folded);
		const found = await press("arch");
		expect(found).toContain("1 / 2");
		expect(found).toContain("›   architect");
		const header = await press(up);
		expect(header).toContain("› ▾ strong");
		const card = await press("\x1b[13;1u");
		expect(card).toContain("strong");
		const members = [
			card,
			await press(endKey, up, up, up),
			await press(up),
		].join("\n");
		expect(members).toContain("architect");
		expect(members).toContain("code-reviewer");
		expect(await press("\x1b[27u")).toBe(header);
		const pause = async () => {
			const before = frame();
			for (const [width, height] of [
				[37, 16],
				[38, 15],
			] as const) {
				size.width = width;
				size.height = height;
				const prompt = frame();
				expect(prompt.trim()).toBe(
					lang === "ru" ? "Увеличьте панель" : "Enlarge window",
				);
				for (const k of [
					"text",
					down,
					"\x1bOC",
					endKey,
					pgDown,
					"\x1b[9u",
					enter,
					esc,
					"\x1b[27;1;27~",
				])
					expect(await press(k)).toBe(prompt);
				size.width = 38;
				size.height = 16;
				expect(frame()).toBe(before);
			}
		};
		await pause();
		expect(await press("\x1b[9u", down, down)).toContain("› Language / Язык");
		expect(await press(enter)).toContain(
			lang === "ru" ? "Auto — Русский" : "Auto — English",
		);
		expect(await press(down)).toContain(
			lang === "ru" ? "Auto — Русский → English" : "Auto — English → English",
		);
		await pause();
		expect(await press(esc, esc)).toBe(header);
		expect(await press(esc)).toBe(folded);
		expect(await press("\x1bOC", "\x1bOC", down)).toContain("›   architect");
		expect(frame()).toContain("code-reviewer");
		expect(frame()).toContain(
			lang === "ru" ? "Проект · strong" : "Project · strong",
		);
		await press(esc);
		expect(close).toHaveBeenCalledOnce();
		expect(existsSync(file)).toBe(false);
		expect(existsSync(join(profile, "agent-models/settings.json"))).toBe(false);
	},
);
test("wrapped sources reserve fixed slots across the list and survive a paused page", async () => {
	const { app } = editing();
	const { role: _, ...list } = strong;
	const team = "group-" + "x".repeat(86) + "-tail";
	const { frame, press, size, panel } = terminal(
		await app.menu(
			{
				...list,
				catalog: { ...list.catalog, writer: team, solo: null },
				assignments: { project: { groups: { [team]: pair, strong: pair } } },
			},
			"en",
		),
	);
	const positions = (s: string) =>
		s
			.split("\n")
			.flatMap((line, i) => (/│ (Model |Thinking )/.test(line) ? [i] : []));
	const first = positions(frame());
	expect(first).toHaveLength(2);
	for (const key of [down, down, down, down, down])
		expect(positions(await press(key))).toEqual(first);
	await press(up, up);
	expect(frame()).toContain("›   writer");
	const pages = [await press(pgDown)];
	size.height = 15;
	expect(frame().trim()).toBe("Enlarge window");
	await panel.handleInput(esc);
	size.height = 16;
	expect(frame()).toBe(pages[0]);
	for (let i = 0; i < 6; i++) pages.push(await press(pgDown));
	expect(pages.flatMap((p) => content(p.split("\n"))).join("")).toContain(team);
	await press(enter);
	const view = frame();
	expect(await press(enter, esc)).toBe(view);
	expect(await press("\t", esc)).toBe(view);
});
test.each([
	{},
	{ model: "demo/beta" },
	{ thinking: "off" },
	{ model: "demo/beta", thinking: "off" },
	{ model: "demo/alpha", thinking: "high" },
])(
	"launch name, group values and independent markers: %j",
	async (override) => {
		const { app } = editing();
		const { role: _, ...list } = strong;
		const { frame, press } = terminal(
			await app.menu(
				{
					...list,
					catalog: { ...list.catalog, solo: null },
					assignments: {
						project: { groups: { strong: pair } },
						personal: {
							roles: {
								architect: override,
								solo: { model: "demo/beta", thinking: "off" },
							},
						},
					},
				},
				"en",
			),
			83,
			27,
		);
		const lines = content(frame().split("\n"));
		const row = lines.find((s) => s.includes("architect"));
		expect(row?.trim().split(/\s+/).slice(2).join(" ")).toBe(
			`${override.model === "demo/beta" ? "demo/beta ◆" : "demo/alpha"} ${override.thinking === "off" ? "off ◆" : "high"}`,
		);
		expect(lines.find((s) => s.includes("Ungrouped"))?.trim()).toBe(
			"▾ Ungrouped · 1 agent",
		);
		expect(lines.find((s) => s.includes("solo"))).not.toContain("◆");
		expect(lines.join("")).toMatch(/architect.*code-reviewer/);
		expect(await press(up, "\x1b[D")).toMatch(
			/› ▸ strong · 2 agents +demo\/alpha +high /,
		);
	},
);

test.each([38, 83])(
	"%i columns: paging never detaches a role or borrows a neighbour's sources",
	async (width) => {
		const { app } = editing();
		const { role: _, ...list } = strong;
		const catalog = Object.fromEntries(
			Array.from({ length: 8 }, (_, i) => [`agent${i}`, "strong"]),
		);
		const { frame, press } = terminal(
			await app.menu(
				{
					...list,
					catalog,
					assignments: {
						project: { groups: { strong: pair } },
						personal: {
							roles: { agent0: { model: "demo/beta", thinking: "off" } },
						},
					},
				},
				"en",
			),
			width,
			16,
		);
		const check = (s: string) => {
			const lines = content(s.split("\n"));
			for (const [i, row] of lines.entries()) {
				if (row.includes("PgUp/PgDn")) continue; // Paging context, not a table record.
				if (!/agent\d|▾ strong/.test(row)) continue;
				const mine = row.includes("agent0");
				expect(width === 38 ? lines[i + 1] : row).toMatch(
					mine ? /demo\/beta ◆ +off ◆/ : /demo\/alpha +high/,
				);
				if (width === 83)
					expect(lines[i + 1]?.trim().split(/ {2,}/)).toEqual(
						Array(2).fill(mine ? "My settings" : "Project · strong"),
					);
			}
		};
		check(frame());
		check(await press(down, down));
		const last = await press(endKey);
		check(last);
		expect(last).toContain("›   agent7");
		expect(await press(pgDown)).toBe(last);
		const prior = await press(pgUp);
		check(prior);
		expect(prior).not.toBe(last);
		expect(prior).toContain("Enter Show focus");
		expect(await press(enter)).toBe(last);
		const scrolled = await press(homeKey, down, down, down, pgDown);
		check(scrolled);
		expect(scrolled).toContain("›   agent2");
		expect(scrolled).toContain("Enter Open");
		expect(await press(enter)).toContain("Agent: agent2");
		expect(await press(esc)).toBe(scrolled);
	},
);

test("a filtered nonzero offset survives sections, the language dialog, saving and resume at another supported width", async () => {
	const { app, profile } = editing();
	const { role: _, ...list } = strong;
	const catalog = Object.fromEntries(
		Array.from({ length: 17 }, (_, i) => [`member${i}`, "strong"]),
	);
	const { frame, press, size, panel } = terminal(
		await app.menu({ ...list, catalog }, "en"),
	);
	const page = await press("mem", pgDown);
	expect(page).toContain("Enter Show focus");
	expect(await press("\t", down, down, enter, esc, esc)).toBe(page);
	const path = join(profile, "agent-models/settings.json");
	expect(existsSync(path)).toBe(false);
	const range = page.match(/PgUp\/PgDn \d+–\d+\/\d+/)?.[0];
	expect(range).toBeDefined();
	size.width = 37;
	expect(frame().trim()).toBe("Enlarge window");
	await panel.handleInput(esc);
	size.width = 39;
	expect(frame()).toContain(range);
	expect(frame()).toContain("⌕ mem▏");
	const first = (text: string) => text.match(/│ +(member\d+) +│/)?.[1];
	expect(first(page)).toBeDefined();
	expect(first(await press("\t", down, down, enter, down, enter))).toBe(
		first(page),
	);
	expect(frame()).toContain("Enter Show focus");
	expect(JSON.parse(readFileSync(path, "utf8")).language).toBe("en");
});

test.each([16, 27])(
	"38×%i: the whole clipped model and both labelled sources are reachable without gaps or moving the pinned block",
	async (height) => {
		const { role: _, ...list } = input;
		const { app } = editing();
		const team = `writers-${"t".repeat(65)}-tail`;
		const model = `demo/${"m".repeat(53)}-suffix`;
		const { frame, press } = terminal(
			await app.menu(
				{
					...list,
					catalog: { writer: team },
					assignments: {
						project: { groups: { [team]: { model, thinking: "high" } } },
					},
				},
				"en",
			),
			38,
			height,
		);
		const slots = (page: string) =>
			page
				.split("\n")
				.flatMap((line, i) => (/│ (Model |Thinking )/.test(line) ? [i] : []))
				.slice(-2);
		const record = content(frame().split("\n"));
		const index = record.findIndex((row) => row.includes("›   writer"));
		expect(index).toBeGreaterThanOrEqual(0);
		const modelLines = [
			model.slice(0, 32),
			model.slice(32, 64),
			model.slice(64),
		].map((s) => `  ${s}`);
		expect(record.slice(index + 1, index + 5)).toEqual([
			...modelLines,
			"  high",
		]);
		if (height === 27) {
			expect(record.slice(index + 5, index + 11).join("")).toBe(
				`Model     Project · ${team}Thinking  Project · ${team}`,
			);
		}
		const fixed = slots(frame());
		expect(fixed).toHaveLength(2);
		await press(pgUp);
		const all = await readListPages(frame, press, (page) =>
			expect(slots(page)).toEqual(fixed),
		);
		expect(all).toContain(modelLines.join(""));
		for (const field of ["Model", "Thinking"])
			expect(all).toContain(field.padEnd(10) + `Project · ${team}`);
	},
);

test.each([38, 83])(
	"%i: complete launch names with shared long prefixes remain distinguishable on the list",
	async (width) => {
		const { role: _, ...list } = strong;
		const prefix = "  prefix-" + "0123456789".repeat(36);
		const { app } = editing();
		const { frame, press } = terminal(
			await app.menu(
				{
					...list,
					catalog: {
						[prefix + "-first"]: "strong",
						[prefix + "-last"]: "strong",
					},
				},
				"en",
			),
			width,
			16,
		);
		for (const suffix of ["-first", "-last"]) {
			const start = frame();
			expect(start).toContain("›     prefix-");
			await press(pgUp);
			const all = await readListPages(frame, press, () => {});
			expect(all).toContain(prefix + suffix);
			if (frame().includes("Enter Show focus"))
				expect(await press(enter)).toBe(start);
			await press(down);
		}
	},
);

test.each(["ru", "en"] as const)(
	"%s header hints describe the next Enter; an empty catalog gives the path without trapping Escape",
	async (lang) => {
		const { app } = editing();
		const { role: _, ...list } = strong;
		const ru = lang === "ru";
		const { press } = terminal(
			await app.menu(
				{ ...list, catalog: { ...list.catalog, solo: null } },
				lang,
			),
		);
		expect(await press(up)).toContain(
			ru ? "Enter Изменить группу" : "Enter Edit group",
		);
		expect(await press(enter)).toContain(
			ru ? "Группа: strong" : "Group: strong",
		);
		const collapse = ru ? "Enter Свернуть" : "Enter Collapse";
		expect(await press(esc, endKey, up)).toContain(collapse);
		expect(await press(enter)).toContain(
			ru ? "Enter Раскрыть" : "Enter Expand",
		);
		expect(await press(enter)).toContain(collapse);
		await press(esc);
		const empty = terminal(
			await app.menu({ ...list, catalog: {} }, lang),
			65,
			16,
		);
		expect(content(empty.frame().split("\n")).join("")).toContain(
			ru
				? "Проверьте .pi/agents/ или каталог ролей проекта."
				: "Check .pi/agents/ or the project role catalog.",
		);
		await empty.press("/", esc);
		expect(empty.close).toHaveBeenCalledOnce();
	},
);

test("invalid model controls are printable before layout in every list cell", async () => {
	const { role: _, ...list } = input;
	const { frame, size } = terminal(
		await example.menu(
			{
				...list,
				assignments: {
					project: {
						groups: { strong: { model: "demo/b\tad", thinking: "high" } },
					},
				},
			},
			"en",
		),
	);
	for (const width of [38, 83]) {
		size.width = width;
		const raw = frame();
		expect(raw).not.toContain("\t");
		expect(raw).toContain("demo/b?ad");
		expect(raw).toContain("Invalid model");
	}
});

test("wrapped language diagnostics do not consume catalog counts or hide empty search actions", async () => {
	const { app, profile } = editing();
	writeFileSync(join(profile, "agent-models/settings.json"), "{");
	const root = mkdtempSync(join(sandbox, "notices-"));
	const folder = join(root, ".pi/agents");
	mkdirSync(folder, { recursive: true });
	writeFileSync(
		join(folder, "writer.md"),
		"---\nname: writer\ndescription: valid\ngroup: strong\n---",
	);
	for (let i = 0; i < 10; i++)
		writeFileSync(join(folder, `invalid-${i}.md`), "bad");
	const { frame, press } = terminal(
		await app.menu(
			{
				protocolVersion: 1,
				discovery: true,
				cwd: root,
				user: "demo",
				session: "sample",
				assignments: input.assignments,
			},
			"en",
		),
	);
	const page = frame();
	expect(page).toContain("›   writer");
	expect(page).toContain(
		`Hidden notices: ${10 - (page.match(/Invalid description:/g)?.length ?? 0)}`,
	);
	const empty = await press("zzzz");
	expect(empty).toContain("No matches");
	expect(empty).toContain("› Clear search");
	expect(empty).toContain("Esc Clear");
	expect(await press(enter)).toBe(page);
});

test("at minimum size a filtered long name, clipped fields and refusal leave both pinned labels and the action visible", async () => {
	const { role: _, ...list } = input;
	const role = `review-${"x".repeat(74)}-tail`;
	const team = `writers-${"t".repeat(80)}`;
	const { press } = terminal(
		await example.menu(
			{
				...list,
				catalog: { [role]: team },
				assignments: {
					project: {
						groups: { [team]: { model: "invalid".repeat(9), thinking: "off" } },
					},
				},
			},
			"en",
		),
	);
	const view = await press("rev");
	for (const label of [
		"⌕ rev▏",
		"›   review-",
		"Invalid model",
		"Model     Project",
		"Thinking  Project",
		"Enter Open",
		"Esc Clear",
	])
		expect(view).toContain(label);
});

test("66 columns: clipping either column preserves the full model and both sources in order", async () => {
	const { app } = editing();
	const { role: _, ...list } = input;
	const team = `group-${"s".repeat(98)}-last`,
		model = `demo/${"m".repeat(111)}-tail`;
	const { frame, press } = terminal(
		await app.menu(
			{
				...list,
				catalog: { writer: team },
				assignments: {
					project: { groups: { [team]: { model, thinking: "high" } } },
				},
			},
			"en",
		),
		66,
		16,
	);
	const first = frame();
	expect(first).toContain("›   writer");
	expect(first).toMatch(/demo\/m+… +high/);
	expect(first).toMatch(/Project · group-s+… +Project · group-s+…/);
	const text = await readListPages(frame, press, (page) =>
		expect(page).toContain("Groups and agents"),
	);
	expect(text).toContain(`Model: ${model}`);
	expect(text).toContain(
		`Model     Project · ${team}Thinking  Project · ${team}`,
	);
	expect(await press(enter)).toBe(first);
});

test.each(["personal", "shared"])(
	"%s read failure never disguises an unconfirmed source as Pi",
	async (layer) => {
		const { app, file } = editing();
		const { role: _, ...list } = input;
		const path =
			layer === "personal" ? file : join(cwd, ".pi/agent-models.json");
		writeFileSync(path, "{");
		try {
			const { frame, size } = terminal(
				await app.menu(
					{
						...list,
						assignments: {
							personal: { roles: { architect: { model: "pi" } } },
						},
					},
					"en",
				),
			);
			for (const width of [38, 83]) {
				size.width = width;
				const view = frame();
				expect(view).toContain(
					layer === "personal"
						? "Invalid personal settings JSON"
						: "Invalid project settings JSON",
				);
				expect(view.match(/Pi default/g) ?? []).toHaveLength(
					layer === "personal" ? 0 : 1,
				);
				if (layer === "shared")
					expect(
						width === 38
							? view
							: content(view.split("\n"))
									.map((row) => row.slice(27, 51).trimEnd())
									.join(" "),
					).toContain("Pi default · My settings");
				expect(view).toMatch(
					width === 38 ? /Thinking {2}Unknown/ : /Unknown +Unknown/,
				);
			}
		} finally {
			rmSync(path, { force: true });
		}
	},
);

const roster = (count: number) =>
	Object.fromEntries(
		Array.from({ length: count }, (_, i) => [`agent${i}`, "strong"]),
	);

test("lossy group review still refuses personal Save after sanitizing list fields", async () => {
	const { file } = editing();
	const app = wire(
		mockFacts({ model: "demo/good", thinking: "high" }),
		async () => ["demo/good"],
	);
	const { role: _, ...list } = input;
	const { press, frame } = terminal(
		await app.menu(
			{
				...list,
				catalog: roster(8),
				assignments: {
					project: {
						groups: { strong: { model: "demo/b\tad", thinking: "high" } },
					},
				},
			},
			"en",
		),
	);
	const review = await press(up, enter, "m", endKey, enter, "s", enter);
	expect(review).toContain("Enlarge the panel · Esc Back");
	expect(review).not.toContain("Enter Save");
	await press(enter);
	expect(existsSync(file)).toBe(false);
	await press(esc, esc);
	expect(frame()).not.toContain("\t");
});

test("paging back to a visible agent keeps it in view when the list shrinks", async () => {
	const { app } = editing();
	const { role: _, ...list } = input;
	const { press, frame, size } = terminal(
		await app.menu({ ...list, catalog: roster(8) }, "en"),
		83,
		20,
	);
	const page = await press(down, down, down, pgDown, pgUp);
	expect(page).toContain("›   agent3");
	expect(page).toContain("Enter Open");
	size.height = 16;
	expect(frame()).toContain("›   agent3");
	expect(frame()).toContain("Enter Open");
});

test("Enter before a taller redraw honors Show focus rather than opening a hidden agent", async () => {
	const { app } = editing();
	const { role: _, ...list } = input;
	const { panel, press, frame, size } = terminal(
		await app.menu({ ...list, catalog: roster(8) }, "en"),
		83,
		16,
	);
	expect(await press(endKey, pgUp)).toContain("Enter Show focus");
	size.height = 20;
	await panel.handleInput(enter);
	expect(frame()).toContain("›   agent7");
	expect(frame()).toContain("Enter Open");
	expect(await press(enter)).toContain("Agent: agent7");
});

test.each([
	{ shown: [endKey], queued: [pgUp] },
	{ shown: [endKey, pgUp], queued: [pgDown, pgDown] },
])("Enter after shrink and paging: $queued", async ({ shown, queued }) => {
	const { app } = editing();
	const { role: _, ...list } = input;
	const { panel, press, frame, size } = terminal(
		await app.menu({ ...list, catalog: roster(8) }, "en"),
		83,
		20,
	);
	await press(...shown);
	size.height = 16;
	for (const key of queued) await panel.handleInput(key);
	await panel.handleInput(enter);
	expect(frame()).toContain("›   agent7");
	expect(frame()).toContain("Enter Open");
	expect(await press(enter)).toContain("Agent: agent7");
});

test.each(["ru", "en"] as const)(
	"%s: saved agent notice includes the effective pair from the list",
	async (lang) => {
		const { app } = editing();
		const { role: _, ...list } = input;
		const { press, frame, size } = terminal(
			await app.menu(list, lang),
			117,
			36,
		);
		const saved = await press(enter, ...selectBeta, "s", enter, enter);
		expect(saved).toContain(
			lang === "ru"
				? "Сохранено · Мои настройки · architect · Следующий запуск: demo/beta · high"
				: "Saved · My settings · architect · Next launch: demo/beta · high",
		);
		Object.assign(size, { width: 38, height: 16 });
		const pages = [frame()];
		for (let i = 0; i < 5; i++) {
			const page = await press(pgDown);
			if (page === pages.at(-1)) break;
			pages.push(page);
		}
		const notice = pages.flatMap((page) => content(page.split("\n"))).join(" ");
		expect(notice).toContain(
			lang === "ru"
				? "Следующий запуск: demo/beta · high"
				: "Next launch: demo/beta · high",
		);
	},
);
test("117 columns: Pi default source wraps at a word boundary under Thinking", async () => {
	const { role: _, ...list } = input;
	const { frame } = terminal(
		await example.menu(
			{
				...list,
				assignments: {
					personal: { roles: { architect: { model: "pi", thinking: "pi" } } },
				},
			},
			"ru",
		),
		117,
		36,
	);
	const rows = content(frame().split("\n"));
	const at = rows.findIndex((line) => line.includes("›   architect"));
	expect(at).toBeGreaterThan(0);
	expect(rows[at + 1]).toMatch(
		/По умолчанию в Pi · Мои настройки +По умолчанию в Pi · Мои$/,
	);
	expect(rows[at + 2]?.trim()).toBe("настройки");
});
test("Saved notice keeps the previously visible agent on return from a paged card", async () => {
	const { app, file } = editing();
	const { role: _, ...list } = input;
	const { press } = terminal(
		await app.menu({ ...list, catalog: roster(8) }, "en"),
		83,
		16,
	);
	expect(await press(down, pgDown, pgUp)).toContain("›   agent1");
	const saved = await press(enter, ...selectBeta, "s", enter, enter);
	expect(saved).toContain("Saved · My settings · agent1");
	expect(JSON.parse(readFileSync(file, "utf8")).roles.agent1.model).toBe(
		"demo/beta",
	);
	expect(saved).toContain("›   agent1");
	expect(saved).toContain("Enter Open");
});

test("language saved notice keeps a visible paged selection in view", async () => {
	const { app } = editing();
	const { role: _, ...list } = input;
	const { press } = terminal(
		await app.menu({ ...list, catalog: roster(8) }, "en"),
		83,
		16,
	);
	expect(await press(down, pgDown, pgUp)).toContain("›   agent1");
	const saved = await press(...configureKeys, down, enter);
	expect(saved).toContain("Profile language saved: English");
	expect(saved).toContain("›   agent1");
	expect(saved).toContain("Enter Open");
});

test("language saved notice keeps the browsed part of an assignment receipt", async () => {
	const { app, file } = editing();
	const { role: _, ...list } = input;
	const name = Array.from(
		{ length: 72 },
		(_, i) => `part${String(i).padStart(2, "0")}`,
	).join("");
	const { press, size, frame } = terminal(
		await app.menu({ ...list, catalog: { [name]: "strong" } }, "en"),
		128,
		46,
	);
	await press(enter, ...selectBeta, "s", enter, enter);
	expect(JSON.parse(readFileSync(file, "utf8")).roles[name].model).toBe(
		"demo/beta",
	);
	Object.assign(size, { width: 38, height: 16 });
	expect(frame()).toContain("Saved · My settings");
	let last = frame();
	for (let i = 0; i < 10; i++) {
		const next = await press(pgDown);
		if (next === last) break;
		last = next;
	}
	expect(last).toContain("part62");
	expect(last).toContain("part71");
	const saved = await press(...configureKeys, down, enter);
	expect(saved).toContain("part71");
	expect(saved).toContain("part62");
	expect(await press(enter)).toContain("Profile language saved: English");
});

test("language saved notice keeps the browsed part of a damaged settings path", async () => {
	const { app } = editing();
	const { role: _, ...list } = input;
	const root = join(
		mkdtempSync(join(sandbox, "notice-")),
		...Array.from(
			{ length: 18 },
			(_, i) => `path${String(i).padStart(2, "0")}-${"x".repeat(26)}`,
		),
	);
	mkdirSync(join(root, ".pi"), { recursive: true });
	writeFileSync(join(root, ".pi/agent-models.json"), "{");
	const { press } = terminal(
		await app.menu({ ...list, catalog: {}, cwd: root }, "en"),
	);
	expect(await press()).toContain("› Retry reading the file");
	expect(await press(down)).toContain("Enter Reload");
	const page = await press(pgDown);
	expect(page).toContain("Enter Reload");
	const section = content(page.split("\n")).filter(
		(text) => text.length === 34 && root.includes(text),
	);
	expect(section.length).toBeGreaterThan(2);
	const saved = await press(...configureKeys, down, enter);
	expect(saved).toContain(section[0]);
	expect(saved).toContain(section[2]);
	expect(saved).toContain("Enter Reload");
	expect(await press(pgUp, pgUp)).toContain("Profile language saved: English");
});

test("a two-line name fits above its actual wide values and sources", async () => {
	const { role: _, ...list } = input;
	const name = "a".repeat(70) + "b".repeat(20);
	const { app } = editing();
	const { frame } = terminal(
		await app.menu({ ...list, catalog: { [name]: "strong" } }, "en"),
		83,
		27,
	);
	const rows = content(frame().split("\n"));
	const start = rows.findIndex((row) => row.startsWith("›   a"));
	expect(start).toBeGreaterThan(0);
	expect(
		rows
			.slice(start, start + 2)
			.map((row) => row.slice(2).trim())
			.join(""),
	).toBe(name);
	expect(rows[start + 2]).toContain("demo/alpha");
	expect(rows[start + 3]).toContain("Project · strong");
	expect(frame()).not.toContain("…");
});

test("a collapsed group's invalid Thinking cannot confirm its model source without a project", async () => {
	const { role: _, ...list } = input;
	const { press } = terminal(
		await example.menu(
			{
				...list,
				cwd: join(sandbox, "absent"),
				assignments: {
					project: { groups: { strong: { thinking: "invalid" } } },
				},
			},
			"en",
		),
	);
	const folded = await press(up, "\x1b[D");
	for (const text of [
		"› ▸ strong",
		"Model     Unknown",
		"Thinking  Project · strong",
		"Project root not verified",
		"invalid",
	])
		expect(folded).toContain(text);
	expect(folded).not.toContain("Pi default");
});

test.each([0, 1, 2])(
	"Reload remains actionable throughout a multi-page catalog failure (page %i)",
	async (pages) => {
		const { app } = editing();
		const root = mkdtempSync(join(sandbox, "reload-")),
			folder = join(root, ".pi/agents");
		mkdirSync(folder, { recursive: true });
		for (let i = 0; i < 18; i++)
			writeFileSync(join(folder, `broken-${i}.md`), "bad");
		const { press, frame } = terminal(
			await app.menu(
				{
					protocolVersion: 1,
					discovery: true,
					cwd: root,
					user: "demo",
					session: "sample",
					assignments: input.assignments,
				},
				"en",
			),
		);
		for (let i = 0; i < pages; i++) await press(pgDown);
		expect(frame()).toContain("Invalid description:");
		expect(frame()).toContain(pages ? "9–18/18" : "1–10/18");
		expect(frame()).toContain("› Enter Reload");
		expect(frame()).not.toContain("Show focus");
		writeFileSync(
			join(folder, "broken-0.md"),
			"---\nname: restored\ndescription: valid\ngroup: strong\n---",
		);
		expect(await press(enter)).toContain("›   restored");
	},
);

async function continuedRole(width: number, length: number) {
	const { role: _, ...list } = input;
	const model =
		"demo/" +
		Array.from({ length }, (_, i) =>
			String.fromCharCode(97 + (Math.floor(i / 10) % 26)),
		).join("");
	const { app } = editing();
	const view = await app.menu(
		{
			...list,
			catalog: roster(20),
			assignments: {
				project: { groups: { strong: pair }, roles: { agent0: { model } } },
			},
		},
		"en",
	);
	return { ...terminal(view, width, 16), model };
}

test.each([38, 83])(
	"%i: pages in both directions include all continuation lines and their sources",
	async (width) => {
		const { press, frame, model } = await continuedRole(width, 763);
		const inspect = (page: string) => {
			if (width === 38) {
				expect(page).toContain("Model     Project");
				expect(page).toContain("Thinking  Project · strong");
			} else if (page.includes("›   agent0"))
				expect(page).toMatch(/Project +Project · strong/);
		};
		const forward = await readListPages(frame, press, inspect);
		expect(forward).toContain(model);
		expect(await readListPages(frame, press, inspect, true)).toBe(forward);
	},
);

test("a continuation that fits after resume returns to the owning role", async () => {
	const { press, frame, size, model } = await continuedRole(38, 245);
	const text = await readListPages(frame, press, () => {});
	expect(text).toContain(model);
	expect(frame()).toContain(model.slice(-10));
	size.width = 37;
	expect(frame().trim()).toBe("Enlarge window");
	Object.assign(size, { width: 104, height: 36 });
	expect(frame()).toContain("›   agent0");
	const rows = content(frame().split("\n"));
	const at = rows.findIndex((row) => row.startsWith("›   agent0"));
	const values = rows.slice(at, at + 9).map((row) => row.slice(35, 67).trim());
	expect(values.join("")).toBe(`${model} ◆`);
});

test("resizing in the middle of a continuation keeps the actual text in view", async () => {
	const { press, frame, size } = await continuedRole(38, 1430);
	let page = frame();
	for (let i = 0; i < 25 && !page.includes("Model: demo/"); i++)
		page = await press(pgDown);
	expect(page).toContain("Model: demo/");
	const middle = await press(pgDown, pgDown);
	const fragment = content(middle.split("\n")).find((row) =>
		/^[a-z]{25}/.test(row),
	);
	if (!fragment) throw Error("missing continuation");
	size.height = 19;
	expect(frame()).toContain(fragment);
});

test("resuming at a new width keeps the middle of the same model continuation", async () => {
	const { role: _, ...list } = input;
	const model = `demo/${Array.from({ length: 250 }, (_, i) => `part${i}`).join("")}`;
	const { frame, press, size } = terminal(
		await example.menu(
			{
				...list,
				catalog: roster(20),
				assignments: {
					project: { groups: { strong: pair }, roles: { agent0: { model } } },
				},
			},
			"en",
		),
	);
	let page = frame();
	for (let i = 0; i < 25 && !page.includes("Model: demo/"); i++)
		page = await press(pgDown);
	expect(page).toContain("Model: demo/");
	const middle = await press(pgDown, pgDown);
	const fragment = content(middle.split("\n")).find(
		(row) => row.length === 34 && model.includes(row),
	);
	if (!fragment || model.indexOf(fragment) < 300)
		throw Error("missing middle of model");
	size.width = 37;
	expect(frame().trim()).toBe("Enlarge window");
	size.width = 65;
	const resumed = frame();
	expect(resumed).toMatch(/agent0 .*PgUp\/PgDn/);
	expect(content(resumed.split("\n")).join("")).toContain(fragment);
});

test("queued list paging and Enter use the browsed record even before redraw", async () => {
	const { app } = editing();
	const { role: _, ...list } = strong;
	const catalog = Object.fromEntries(
		Array.from({ length: 20 }, (_, i) => [`agent${i}`, "strong"]),
	);
	const { frame, panel, press } = terminal(
		await app.menu(
			{
				...list,
				catalog,
				assignments: {
					project: { groups: { strong: pair } },
					personal: { roles: { agent0: { model: "demo/beta" } } },
				},
			},
			"en",
		),
	);
	const initial = frame();
	await panel.handleInput(pgDown);
	await panel.handleInput(pgDown);
	const second = frame();
	expect(second).toContain("9–14/42");
	expect(second).toMatch(/agent0 .*PgUp\/PgDn 9–14\/42/);
	expect(second).toContain("Model     My settings");
	expect(second).toContain("Thinking  Project · strong");
	expect(await press("/", esc)).toBe(second);
	expect(await press(enter)).toBe(initial);
	await panel.handleInput(pgDown);
	await panel.handleInput(enter);
	expect(frame()).toBe(initial);
});

test("paused list and changed language keep the top agent when records reflow", async () => {
	const { app, profile } = editing();
	const { role: _, ...list } = strong;
	const catalog = Object.fromEntries(
		Array.from({ length: 22 }, (_, i) => [`agent${i}`, "strong"]),
	);
	const model = "demo/" + "a".repeat(27);
	const { frame, size, press } = terminal(
		await app.menu(
			{
				...list,
				catalog,
				assignments: {
					project: { groups: { strong: { model, thinking: "high" } } },
				},
			},
			"en",
		),
	);
	const page = await press("agent", pgDown, pgDown, pgDown, pgDown);
	const top = (text: string) => text.match(/│ +(agent\d+) +│/)?.[1];
	expect(top(page)).toBe("agent3");
	size.width = 37;
	expect(frame().trim()).toBe("Enlarge window");
	size.width = 65;
	expect(top(frame())).toBe(top(page));
	const russian = await press("\t", down, down, enter, down, down, enter);
	expect(russian).toContain("Tab Разделы");
	expect(top(russian)).toBe(top(page));
	expect(
		JSON.parse(
			readFileSync(join(profile, "agent-models/settings.json"), "utf8"),
		).language,
	).toBe("ru");
});

test("66 columns: currency names align with their sources and a boundary marker stays with its value", async () => {
	const { role: _, ...list } = input;
	const view = await example.menu(
		{
			...list,
			catalog: { "€0": "strong" },
			assignments: {
				project: {
					groups: { strong: pair },
					roles: { "€0": { model: "demo/aaaaaaaaaaaaa" } },
				},
			},
		},
		"en",
	);
	const panel = view.component(vi.fn(), vi.fn(), () => 20, {} as Theme);
	const raw = panel.render(66);
	const rows = raw.map(stripVTControlCharacters);
	const i = rows.findIndex((row) => row.includes("€0"));
	const offset = (row: string, text: string) =>
		visibleWidth(row.slice(0, row.indexOf(text)));
	const source = rows.slice(i).find((row) => row.includes("Project"));
	expect(source).toBeDefined();
	expect(offset(rows[i] ?? "", "demo/")).toBe(offset(source ?? "", "Project"));
	expect(rows.some((row) => row.includes("a ◆"))).toBe(true);
	expect(raw.some((row) => row.includes("\x1b[38;2;255;210;138m ◆"))).toBe(
		true,
	);
	for (const row of rows) expect(visibleWidth(row)).toBe(66);
});

test.each([false, true])(
	"minimum size keeps header, search and divider above a dense list, ungrouped=%s",
	async (ungrouped) => {
		const { role: _, ...list } = strong;
		const catalog = Object.fromEntries(
			Array.from({ length: 4 }, (_, i) => [
				`agent${i}`,
				ungrouped ? null : "strong",
			]),
		);
		const { frame } = terminal(
			await example.menu(
				{
					...list,
					catalog,
					assignments: { project: { groups: { strong: pair } } },
				},
				"en",
			),
		);
		expect(content(frame().split("\n")).slice(0, 3)).toEqual([
			expect.stringMatching(/^Agents 4 +Tab Sections$/),
			expect.stringMatching(/^⌕ Find an agent +\/$/),
			expect.stringContaining("Next launch"),
		]);
	},
);

test("minimum size keeps the catalog count beside a filtered five-line refusal", async () => {
	const { app } = editing();
	const root = mkdtempSync(join(sandbox, "notices-"));
	const dir = join(root, ".pi/agents");
	mkdirSync(dir, { recursive: true });
	const name = "review-" + "x".repeat(41),
		group = "team-" + "y".repeat(66);
	writeFileSync(
		join(dir, "writer.md"),
		`---\nname: ${name}\ndescription: valid\ngroup: ${group}\n---`,
	);
	writeFileSync(join(dir, "broken.md"), "bad");
	const { press } = terminal(
		await app.menu(
			{
				protocolVersion: 1,
				discovery: true,
				cwd: root,
				user: "demo",
				session: "sample",
				assignments: {
					project: {
						groups: {
							[group]: { model: "invalid".repeat(9), thinking: "off" },
						},
					},
				},
			},
			"en",
		),
	);
	const page = await press("rev");
	for (const text of [
		"Agents 1",
		"⌕ rev▏",
		"Hidden notices: 1",
		"›   review-",
		"Invalid model",
		"Model     Project",
		"Thinking  Project",
		"Enter Open",
	])
		expect(page).toContain(text);
});

test("sections hide disabled keys while rereading an unreadable language profile", async () => {
	const { app, profile } = editing();
	const path = join(profile, "agent-models/settings.json");
	writeFileSync(path, "{");
	const { role: _, ...list } = input;
	const { frame, panel, press } = terminal(await app.menu(list, "en"));
	const sections = await press("\t", down, down);
	expect(sections).toContain("Enter Select");
	const { languageStorage } = await import("../src/infrastructure/index.js");
	const resume = Promise.withResolvers<void>();
	const read = languageStorage.read;
	const spy = vi
		.spyOn(languageStorage, "read")
		.mockImplementationOnce(async (file) => {
			await resume.promise;
			return read(file);
		});
	const pending = panel.handleInput(enter);
	try {
		await vi.waitFor(() => expect(spy).toHaveBeenCalled());
		const loading = frame();
		expect(loading).toContain("Working… Please wait.");
		expect(loading).not.toMatch(/Enter |Esc |↑↓/);
		expect(await press(down, enter, esc)).toBe(loading);
	} finally {
		resume.resolve();
		await pending;
		spy.mockRestore();
	}
	expect(frame()).toContain("agent-models/settings.json");
	expect(frame()).toContain("Esc Back");
	expect(await press(esc)).toBe(sections);
	expect(readFileSync(path, "utf8")).toBe("{");
});

test("minimum size: unreadable language profile explains disabled Enter without paging", async () => {
	const { app, profile } = editing();
	const path = join(profile, "agent-models/settings.json");
	writeFileSync(path, "{");
	const { role: _, ...list } = input;
	const { press } = terminal(await app.menu(list, "en"));
	const disabled = await press(...configureKeys, down);
	expect(disabled).toContain("› English");
	expect(disabled).toContain("agent-models/settings.json");
	expect(disabled).not.toContain("Enter");
	expect(await press(enter)).toBe(disabled);
	expect(readFileSync(path, "utf8")).toBe("{");
});

test("paged details keep the difference marker attached to a clipped value", async () => {
	const { role, ...list } = input;
	const model = `demo/${"x".repeat(255)}`;
	const { frame, press } = terminal(
		await example.menu(
			{
				...list,
				assignments: {
					project: { groups: { strong: pair }, roles: { [role]: { model } } },
				},
			},
			"en",
		),
	);
	const pages = await readListPages(frame, press, (page) =>
		expect(content(page.split("\n")).map((s) => s.trim())).not.toContain("◆"),
	);
	expect(pages).toContain(`Model: ${model} ◆`);
});

test("a failed local copy does not obscure confirmed Pi sources", async () => {
	const { app } = editing();
	const { role: _, ...list } = input;
	const { storage } = await import("../src/infrastructure/index.js");
	const copy = vi.spyOn(storage, "remember").mockResolvedValue(false);
	const path = join(cwd, ".pi/agent-models.json");
	writeFileSync(path, JSON.stringify(emptyPersonal));
	try {
		const { frame } = terminal(await app.menu(list, "en"), 83, 27);
		expect(frame()).toContain("Cannot update the local copy");
		expect(frame()).toMatch(/Pi default +Pi default/);
	} finally {
		copy.mockRestore();
		rmSync(path, { force: true });
	}
});

test.each([
	"☰0",
	"က်0",
	"🇦ा0",
	"A\u200b\u093e\u0301B",
	"A\u200b\u0301\u093eB",
	"\u0600❤️0",
])("Pi cell widths keep both columns aligned for %s", async (name) => {
	const { role: _, ...list } = input;
	const { frame } = terminal(
		await example.menu({ ...list, catalog: { [name]: "strong" } }, "en"),
		66,
		20,
	);
	const body = content(frame().split("\n"));
	const index = body.findIndex((row) => row.includes(name));
	const row = body[index],
		sources = body[index + 1];
	if (!row || !sources) throw Error("Missing agent");
	for (const value of ["demo/alpha", "low"]) {
		const column = visibleWidth(row.slice(0, row.indexOf(value)));
		expect(sources.slice(column)).toMatch(/^Project · strong/);
	}
});

test("paging an empty search never inherits the pages of a closed details view", async () => {
	const { role, ...list } = input;
	const { press, frame } = terminal(
		await example.menu(
			{
				...list,
				assignments: {
					project: { roles: { [role]: { model: `demo/${"x".repeat(800)}` } } },
				},
			},
			"en",
		),
	);
	const initial = frame();
	expect(await press(enter)).toContain("Model: demo/xxxxxxxx");
	expect(await press(esc, "zzz", pgDown)).toContain("› Clear search");
	expect(await press(enter)).toBe(initial);
});

test("a short continuation's owner heading anchors the model when it reflows", async () => {
	const { role: _, ...list } = input;
	const { frame, size, press } = terminal(
		await example.menu(
			{
				...list,
				catalog: roster(10),
				assignments: {
					project: {
						groups: { strong: pair },
						roles: { agent0: { model: `demo/${"x".repeat(290)}` } },
					},
				},
			},
			"en",
		),
		65,
		16,
	);
	await readListPages(frame, press, () => {});
	expect(frame()).toMatch(/agent0 +│\n│ Model: demo\/x/);
	size.width = 37;
	expect(frame().trim()).toBe("Enlarge window");
	size.width = 38;
	expect(frame()).toMatch(/agent0 .*PgUp\/PgDn.*\n.*Model: demo\/x/);
});

test("arrows cannot leave the browsed diagnostics page when search has no matches", async () => {
	const root = mkdtempSync(join(sandbox, "search-")),
		folder = join(root, ".pi/agents");
	mkdirSync(folder, { recursive: true });
	writeFileSync(
		join(folder, "valid.md"),
		"---\nname: writer\ndescription: valid\n---",
	);
	for (let i = 0; i < 34; i++)
		writeFileSync(
			join(folder, `bad${String(i).padStart(2, "0")}-description.md`),
			"bad",
		);
	const { press } = terminal(
		await example.menu(
			{
				protocolVersion: 1,
				discovery: true,
				cwd: root,
				user: "demo",
				session: "sample",
				assignments: input.assignments,
			},
			"en",
		),
	);
	const page = await press("zzz", pgDown);
	expect(page).toContain("8–15/68");
	expect(await press(down)).toBe(page);
	expect(await press(up)).toBe(page);
	expect(await press(enter)).toContain("›   writer");
});

test("catalog diagnostics keep the browsed file after pause and reflow, with Reload still active", async () => {
	const root = mkdtempSync(join(sandbox, "reflow-")),
		folder = join(root, ".pi/agents");
	mkdirSync(folder, { recursive: true });
	const file = (i: number) => `bad${String(i).padStart(2, "0")}-description.md`;
	for (let i = 0; i < 34; i++) writeFileSync(join(folder, file(i)), "bad");
	const { press, frame, size } = terminal(
		await example.menu(
			{
				protocolVersion: 1,
				discovery: true,
				cwd: root,
				user: "demo",
				session: "sample",
				assignments: input.assignments,
			},
			"en",
		),
	);
	const page = await press(pgDown, pgDown);
	expect(page).toContain("19–28/68");
	expect(page).toContain("Invalid description: bad09-");
	size.width = 37;
	expect(frame().trim()).toBe("Enlarge window");
	size.width = 65;
	expect(frame()).toContain(`Invalid description: ${file(9)}`);
	expect(frame()).toContain("› Enter Reload");
	writeFileSync(
		join(folder, file(9)),
		"---\nname: restored\ndescription: valid\n---",
	);
	expect(await press(enter)).toContain("›   restored");
});

test.each([
	["ru", false],
	["en", false],
	["ru", true],
	["en", true],
] as const)(
	"%s Reload names the agents and settings while the read is pending, failed=%s",
	async (lang, failed) => {
		const infrastructure = await import("../src/infrastructure/index.js");
		const read = infrastructure.readCatalog;
		const spy = vi.spyOn(infrastructure, "readCatalog");
		const resume = Promise.withResolvers<void>();
		const root = mkdtempSync(join(sandbox, "pending-"));
		mkdirSync(join(root, ".pi"));
		writeFileSync(
			join(root, ".pi/agent-models.json"),
			JSON.stringify(emptyPersonal),
		);
		if (failed) writeFileSync(join(root, ".pi/agents"), "not a directory");
		else mkdirSync(join(root, ".pi/agents"));
		try {
			const { frame, panel } = terminal(
				await wire(mockFacts(pair)).menu(
					{
						protocolVersion: 1,
						discovery: true,
						cwd: root,
						user: "demo",
						session: "sample",
						assignments: input.assignments,
					},
					lang,
				),
			);
			const initial = frame();
			if (failed)
				expect(initial).toContain(
					lang === "ru" ? "Ошибка чтения каталога" : "Catalog read failed",
				);
			spy.mockImplementationOnce(async (dir) => {
				await resume.promise;
				return read(dir);
			});
			const pending = panel.handleInput(enter);
			try {
				await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
				expect(content(frame().split("\n"))).toContain(
					lang === "ru"
						? "Загружаем агентов и настройки…"
						: "Loading agents and settings…",
				);
				expect(frame()).not.toMatch(/Esc |Enter |Tab /);
			} finally {
				resume.resolve();
				await pending;
			}
			expect(frame()).toBe(initial);
		} finally {
			spy.mockRestore();
		}
	},
);

test("opening the only card hides blocked list shortcuts until the read finishes", async () => {
	const { app } = editing();
	const { role: _, ...list } = input;
	const { frame, panel } = terminal(await app.menu(list, "en"), 83, 27);
	const before = frame();
	expect(before).toContain("Enter Open");
	const { storage } = await import("../src/infrastructure/index.js");
	const resume = Promise.withResolvers<void>();
	const read = storage.read;
	const spy = vi.spyOn(storage, "read").mockImplementationOnce(async (path) => {
		await resume.promise;
		return read(path);
	});
	const pending = panel.handleInput(enter);
	try {
		await vi.waitFor(() => expect(spy).toHaveBeenCalled());
		const loading = frame();
		expect(loading).toContain("Working… Please wait.");
		expect(loading).not.toMatch(/Enter |Esc |Tab |↑↓|←→|\s\/ +│/);
	} finally {
		resume.resolve();
		await pending;
		spy.mockRestore();
	}
	expect(frame()).toContain("Agent: architect");
});

test("two wrapped source labels at minimum size do not insert an empty warning", async () => {
	const { role: _, ...list } = strong;
	const group = "strong-long-group";
	const { frame } = terminal(
		await example.menu(
			{
				...list,
				catalog: { architect: group, reviewer: group },
				assignments: { project: { groups: { [group]: pair } } },
			},
			"en",
		),
	);
	const body = content(frame().split("\n"));
	expect(body[2]).toContain("Next launch");
	expect(body.slice(-6, -2)).toEqual([
		"Model     Project ·",
		group,
		"Thinking  Project ·",
		group,
	]);
});

test.each([38, 83])(
	"%i: an inherited invalid value ending in a diamond is not a difference marker",
	async (width) => {
		const { role: _, ...list } = input;
		const view = await example.menu(
			{
				...list,
				assignments: {
					project: { groups: { strong: { ...pair, model: "invalid ◆" } } },
				},
			},
			"en",
		);
		const panel = view.component(vi.fn(), vi.fn(), () => 27, {} as Theme);
		const values = panel.render(width).filter((row) => row.includes("invalid"));
		expect(values).toHaveLength(2);
		for (const row of values) {
			expect(stripVTControlCharacters(row)).toContain("invalid ◆");
			expect(row).not.toContain("\x1b[38;2;255;210;138m ◆");
		}
	},
);

test.each(["ru", "en"] as const)(
	"%s 83×27: both source columns stay aligned across adjacent roles with different heights",
	async (lang) => {
		const { role: _, ...list } = strong;
		const group = "strong-long-group";
		const { frame, press } = terminal(
			await example.menu(
				{
					...list,
					catalog: { architect: group, reviewer: group },
					assignments: {
						project: { groups: { [group]: pair } },
						personal: { roles: { reviewer: pair } },
					},
				},
				lang,
			),
			83,
			27,
		);
		const first = frame();
		const project = `${lang === "ru" ? "Проект" : "Project"} · ${group}`;
		const mine = lang === "ru" ? "Мои настройки" : "My settings";
		const at = first
			.split("\n")
			.findIndex((row) => row.includes("›   architect"));
		expect(at).toBeGreaterThan(0);
		for (const [page, selected] of [
			[first, "architect"],
			[await press(down), "reviewer"],
			[await press(up), "architect"],
		] as const) {
			const rows = page.split("\n").slice(at, at + 5);
			expect(page).toContain(`›   ${selected}`);
			expect(rows[0]).toContain("architect");
			expect(rows[3]).toContain("reviewer");
			for (const [column, value] of [
				[32, "demo/alpha"],
				[56, "high"],
			] as const) {
				const cells = rows.map((row) =>
					row.slice(column, column + 24).trimEnd(),
				);
				expect(cells[0]).toBe(value);
				expect(cells[1]).not.toBe("");
				expect(cells[2]).not.toBe("");
				expect(cells.slice(1, 3).join(" ")).toBe(project);
				expect(cells.slice(3)).toEqual([value, mine]);
			}
		}
	},
);

test("two explicit fields retain their value refusal even without a verified project", async () => {
	const { role, ...list } = input;
	const { frame } = terminal(
		await example.menu(
			{
				...list,
				cwd: join(sandbox, "absent"),
				assignments: {
					project: { groups: { strong: pair } },
					personal: { roles: { [role]: { model: "invalid" } } },
				},
			},
			"en",
		),
	);
	const view = frame();
	expect(view).toContain("Invalid model");
	expect(view).toContain("Model     My settings");
	expect(view).toContain("Thinking  Project · strong");
	expect(view.split("›   architect")[1]).not.toContain(
		"Project root not verified",
	);
});

test.each(["low", "b".repeat(16)])(
	"66 columns: leading marks in the model preserve Thinking %s and both diamonds",
	async (thinking) => {
		const { role, ...list } = input;
		const model = `\u0301\u093e${"a".repeat(12)}`;
		const view = await example.menu(
			{
				...list,
				assignments: {
					project: { groups: { strong: pair } },
					personal: { roles: { [role]: { model, thinking } } },
				},
			},
			"en",
		);
		const panel = view.component(vi.fn(), vi.fn(), () => 20, {} as Theme);
		const raw = panel.render(66);
		const rows = raw.map(stripVTControlCharacters);
		const at = rows.findIndex((row) => row.includes(`›   ${role}`));
		const values = rows[at] ?? "";
		const sources = rows[at + 1] ?? "";
		expect(values).toContain(`${model} ◆`);
		expect(values).toContain(`${thinking} ◆`);
		expect(visibleWidth(values.slice(0, values.indexOf(thinking)))).toBe(
			visibleWidth(sources.slice(0, sources.lastIndexOf("My settings"))),
		);
		expect(raw[at]?.split("\x1b[38;2;255;210;138m ◆")).toHaveLength(3);
		for (const row of raw) expect(visibleWidth(row)).toBe(66);
	},
);

test.each([38, 65, 66, 83, 104, 160])(
	"%i columns: a long name starting with marks fits the divider and every continuation row",
	async (width) => {
		const { role: _, ...list } = input;
		const name = `\u0301\u093e${"b".repeat(320)}`;
		const { frame, press } = terminal(
			await example.menu({ ...list, catalog: { [name]: "strong" } }, "en"),
			width,
			16,
		);
		frame();
		await press(pgUp);
		const pages = await readListPages(frame, press, () => {});
		expect(pages.replaceAll(" ", "")).toContain(name);
	},
);

test("minimum width keeps both differences when model marks join the indent", async () => {
	const { role, ...list } = input;
	const model = "\u0301\u093e" + "a".repeat(12);
	const { frame } = terminal(
		await example.menu(
			{
				...list,
				assignments: {
					project: { groups: { strong: pair } },
					personal: { roles: { [role]: { model, thinking: "low" } } },
				},
			},
			"en",
		),
	);
	const rows = content(frame().split("\n"));
	const at = rows.findIndex((row) => row.includes(`›   ${role}`));
	expect(at).toBeGreaterThan(0);
	const values = rows.slice(at + 1).join("\n");
	expect(values).toContain(`${model} ◆`);
	expect(values).toContain("low ◆");
});

test("a marked invalid model with a column-sized grapheme still shows its refusal", async () => {
	const { role, ...list } = input;
	const model = "ក" + "ា".repeat(18);
	const { frame } = terminal(
		await example.menu(
			{
				...list,
				assignments: {
					project: { groups: { strong: pair }, roles: { [role]: { model } } },
				},
			},
			"en",
		),
		66,
		20,
	);
	expect(frame()).toContain("Invalid model");
	const rows = content(frame().split("\n"));
	const at = rows.findIndex((row) => row.includes(`›   ${role}`));
	expect(at).toBeGreaterThan(0);
	const column = rows.slice(at, at + 2).map((row) => row.slice(22, 42).trim());
	expect(column.join("")).toBe(`${model} ◆`);
	expect(column).not.toContain("◆");
});

test("a grapheme wider than a narrow row preserves the entire name and marked model", async () => {
	const { role: _, ...list } = input;
	const name = "ក" + "ា".repeat(34) + "0";
	const model = "ក" + "ា".repeat(32);
	const { frame, press } = terminal(
		await example.menu(
			{
				...list,
				catalog: { [name]: "strong" },
				assignments: {
					project: { groups: { strong: pair }, roles: { [name]: { model } } },
				},
			},
			"en",
		),
	);
	expect(frame()).toContain("Invalid model");
	await press(pgUp);
	const all = await readListPages(frame, press, () => {});
	expect(all).toContain(name);
	expect(all.replaceAll("  ", "")).toContain(`${model} ◆`);
});

test.each([false, true])(
	"empty list states use their natural centered height, filtered=%s",
	async (filtered) => {
		const { role: _, ...list } = input;
		const { frame, press } = terminal(
			await example.menu(
				{ ...list, catalog: filtered ? list.catalog : {} },
				"en",
			),
			83,
			27,
		);
		const rows = (filtered ? await press("none") : frame()).split("\n");
		expect(rows[9]).toContain("╭");
		expect(rows[17]).toContain("╰");
		expect(rows[16]).toContain(filtered ? "Enter Select" : "Esc Close");
		expect(rows.slice(10, 17).every((row) => /│ +\S/.test(row))).toBe(true);
	},
);

test("no matches: the Unicode search tail and cursor survive final painting", async () => {
	const { role: _, ...list } = input;
	const { press } = terminal(await example.menu(list, "en"));
	const query = "€".repeat(18) + "z";
	expect(await press(query)).toContain(`⌕ ${query}▏`);
	expect(await press(query)).toContain(`${query}▏`);
});

test("End and a no-op page down keep the last role visible after shrinking", async () => {
	const { role: _, ...list } = strong;
	const catalog = Object.fromEntries(
		Array.from({ length: 7 }, (_, i) => [`agent${i}`, "strong"]),
	);
	const { press, frame, size } = terminal(
		await example.menu({ ...list, catalog }, "en"),
		83,
		36,
	);
	expect(await press(endKey, pgDown)).toContain("›   agent6");
	Object.assign(size, { width: 38, height: 16 });
	expect(frame()).toContain("›   agent6");
});

test("folding a group keeps both Russian source slots, including an explicit personal Pi override", async () => {
	const { role, ...list } = strong;
	const { press, frame } = terminal(
		await example.menu(
			{
				...list,
				assignments: {
					project: { groups: { strong: pair } },
					personal: { roles: { [role]: { model: "pi" } } },
				},
			},
			"ru",
		),
	);
	const positions = (text: string) =>
		text
			.split("\n")
			.flatMap((line, i) => (/│ (Модель |Thinking )/.test(line) ? [i] : []));
	const first = positions(frame());
	expect(first).toHaveLength(2);
	expect(positions(await press(up, "\x1b[D"))).toEqual(first);
});

test("Ungrouped has two dashes, followed by the member's real sources", async () => {
	const { role, ...list } = input;
	const { press } = terminal(
		await example.menu(
			{
				...list,
				catalog: { [role]: null },
				assignments: { personal: { roles: { [role]: pair } } },
			},
			"en",
		),
	);
	const header = await press(up);
	const member = await press(down);
	for (const label of ["Model     ", "Thinking  "]) {
		expect(header).toContain(label + "—");
		expect(member).toContain(label + "My settings");
	}
});

test("settings subheading uses the accent colour", async () => {
	const { app } = editing();
	const { role: _, ...list } = input;
	const panel = (await app.menu(list, "en")).component(
		vi.fn(),
		vi.fn(),
		() => 16,
		{} as Theme,
	);
	await panel.handleInput("\t");
	expect(panel.render(38).join("\n")).toContain(
		"\x1b[38;2;120;234;208mSettings",
	);
});

test("a wide list retains the next-launch explanation with a file diagnostic", async () => {
	const { app } = editing();
	const path = join(cwd, ".pi/agent-models.json");
	writeFileSync(path, "{");
	try {
		const { role: _, ...list } = strong;
		const { frame, press } = terminal(await app.menu(list, "en"), 66, 16);
		expect(frame()).toContain("› Retry reading the file");
		expect(await press(down)).toContain("›   architect");
		expect(frame()).toContain("Invalid project settings JSON");
		expect(frame()).toContain(
			"Next launch · sources are shown below each value",
		);
	} finally {
		rmSync(path, { force: true });
	}
});

test.each([
	[null, "Invalid model"],
	["project", "Project root not verified"],
	["git", "Git discovery failed"],
	["main", "Main worktree not verified"],
] as const)(
	"invalid supplied model cannot mask an unverified Thinking source: %s",
	async (error, message) => {
		const infrastructure = await import("../src/infrastructure/index.js");
		const find = vi.spyOn(infrastructure, "findProject");
		if (error === "git" || error === "main") find.mockResolvedValue({ error });
		try {
			const app = wire(mockFacts(pair));
			const { role: _, ...list } = input;
			const request = {
				...list,
				cwd: error === "project" ? join(sandbox, "absent") : cwd,
				catalog: { writer: null },
				assignments: { project: { roles: { writer: { model: "invalid" } } } },
			};
			const { frame } = terminal(await app.menu(request, "en"));
			expect(find).toHaveBeenCalledOnce();
			expect(frame()).toContain("Model     Project");
			expect(frame()).toContain(
				`Thinking  ${error ? "Unknown" : "Pi default"}`,
			);
			expect(frame()).toContain(message);
			const raw = { ...request, role: "writer" };
			const denial = {
				reason: "Invalid model",
				fix: "Use a full provider/model ID.",
			};
			expect(await app.api.preview(raw)).toMatchObject({
				kind: "preview",
				current: denial,
			});
			expect(await app.api.resolveLaunch(raw)).toMatchObject({
				kind: "denied",
				...denial,
			});
		} finally {
			find.mockRestore();
		}
	},
);

test("a supplied catalog without a verified project cannot confirm Pi sources", async () => {
	const { role: _, ...list } = input;
	const { frame } = terminal(
		await example.menu(
			{ ...list, cwd: join(sandbox, "absent"), assignments: {} },
			"en",
		),
	);
	expect(frame()).toContain("Project root not verified");
	expect(frame()).not.toContain("Pi default");
	expect(frame()).toContain("Model     Unknown");
	expect(frame()).toContain("Thinking  Unknown");
});

test.each(["personal", "shared"])(
	"%s source failures distinguish version, shape, unreadable and changed data independently by field",
	async (layer) => {
		const { role, ...list } = input;
		const { storage } = await import("../src/infrastructure/index.js");
		for (const [failure, mine, shared] of [
			[
				{
					raw: "{}",
					document: { ...emptyPersonal, version: layer === "personal" ? 3 : 2 },
				},
				"Unsupported personal settings version",
				"Unsupported project settings version",
			],
			[
				{ raw: "{}", document: { version: 1, roles: 1 } },
				"Invalid personal assignment or structure",
				"Invalid project assignment or file structure",
			],
			[
				{ error: "unreadable" },
				"Cannot read personal settings",
				"Cannot read project settings",
			],
			[
				{ error: "changed" },
				"Settings changed. Retry.",
				"Project settings changed during read",
			],
		] as const) {
			const { file } = editing();
			const path =
				layer === "personal" ? file : join(cwd, ".pi/agent-models.json");
			const read = storage.read;
			const spy = vi
				.spyOn(storage, "read")
				.mockImplementation(async (p) => (p === path ? failure : read(p)));
			try {
				for (const known of ["thinking", "model"]) {
					const { frame } = terminal(
						await example.menu(
							{
								...list,
								assignments: {
									personal: { roles: { [role]: { [known]: "pi" } } },
								},
							},
							"en",
						),
						55,
						27,
					);
					const page = frame();
					expect(page).toContain(layer === "personal" ? mine : shared);
					if (layer === "shared") {
						expect(content(page.split("\n")).join(" ")).toContain(
							"Reading leaves the shared file and your personal settings intact.",
						);
						expect(page).not.toContain("personal settings are unchanged");
					}
					for (const field of ["Model", "Thinking"])
						expect(page).toContain(
							field.padEnd(10) +
								(layer === "shared" && known === field.toLowerCase()
									? "Pi default · My settings"
									: "Unknown"),
						);
				}
			} finally {
				spy.mockRestore();
			}
		}
	},
);

test.each([50, 245])(
	"a long narrow value wraps with its owner when possible; detached continuations identify that owner (%i)",
	async (length) => {
		const { role: _, ...list } = strong;
		const model = "demo/" + "b".repeat(length);
		const catalog = Object.fromEntries(
			["one", "two", "three", "four", "five", "six"].map((name) => [
				name,
				"strong",
			]),
		);
		const { frame, press, size } = terminal(
			await example.menu(
				{
					...list,
					catalog,
					assignments: {
						project: { groups: { strong: pair }, roles: { one: { model } } },
					},
				},
				"en",
			),
			38,
			27,
		);
		const first = content(frame().split("\n"));
		const at = first.findIndex((line) => line.includes("›   one"));
		expect(at).toBeGreaterThan(0);
		if (length === 50) {
			expect(
				first
					.slice(at + 1, at + 3)
					.map((s) => s.trim())
					.join(""),
			).toBe(`${model} ◆`);
			return;
		}
		size.height = 16;
		await press(pgUp);
		const all = await readListPages(frame, press, (page) => {
			if (page.includes("Model: demo/"))
				expect(page).toMatch(/one.*\n.*Model: demo\//);
		});
		expect(all).toContain(model);
		expect(all).toContain("Model: demo/");
	},
);

test.each(["ru", "en"] as const)(
	"%s live session switch preserves the draft until explicit discard and shows the removal path after saving",
	async (lang) => {
		const { app, file } = editing();
		const ru = lang === "ru";
		const here = ru ? "Только эта сессия" : "This session only",
			mine = ru ? "Мои настройки" : "My settings";
		const { role: _, ...list } = input;
		const first = terminal(await app.menu(list, lang), 83, 27);
		const picker = await first.press(
			enter,
			...selectBeta,
			"\t",
			endKey,
			enter,
			down,
		);
		expect(picker).toContain(`› ${here}`);
		expect(picker).toMatch(new RegExp(`${mine} +✓`));
		expect(await first.press(esc, "p", enter)).toContain("demo/beta");
		const warning = await first.press("p", down, enter);
		for (const word of [mine, here, ru ? "› Остаться" : "› Stay"])
			expect(
				content(warning.split("\n")).join(" ").replace(/\s+/g, " "),
			).toContain(word);
		expect(await first.press(esc)).toContain("demo/beta");
		const card = await first.press("p", down, enter, down, enter);
		expect(card).toContain(here);
		expect(card).not.toContain("demo/beta");
		const summary = await first.press(...selectBeta, "s", enter);
		expect(summary).toContain(here);
		expect(summary).not.toMatch(/Git|все мои сессии|all my sessions|\.json/);
		await first.press(enter);
		first.panel.dispose();
		expect(existsSync(file)).toBe(false);
		const { press, frame, size } = terminal(
			await app.menu(list, lang),
			104,
			36,
		);
		const current = await press(enter);
		expect(current).toContain(mine);
		expect(current).toContain("demo/beta");
		const saved = await press("m", "extended", enter, "s", enter, enter);
		expect(saved).toContain(here);
		expect(saved).toContain(ru ? "Снимите" : "Remove");
		Object.assign(size, { width: 38, height: 16 });
		const compact = content(frame().split("\n")).join(" ").replace(/\s+/g, " ");
		for (const word of [mine, here, ru ? "Снимите" : "Remove", "demo/extended"])
			expect(compact).toContain(word);
		expect(JSON.parse(readFileSync(file, "utf8")).roles.architect).toEqual({
			model: "demo/extended",
		});
	},
);

test.each(["ru", "en"] as const)(
	"%s narrow live session group counts hidden members, including source-only changes and an undo",
	async (lang) => {
		const { app, file } = editing();
		const ru = lang === "ru";
		const { role: _, ...list } = input;
		const data = {
			...list,
			catalog: { architect: "strong", "code-reviewer": "strong" },
			assignments: {
				project: { groups: { strong: pair } },
				personal: { roles: { architect: { model: "demo/beta" } } },
			},
		};
		const { press, size, panel } = terminal(await app.menu(data, lang), 83, 27);
		await press(
			down,
			enter,
			"p",
			down,
			enter,
			"m",
			"alpha",
			enter,
			"s",
			enter,
			enter,
		);
		const active = await app.api.preview({ ...data, role: "code-reviewer" });
		expect(active).toMatchObject({
			current: {
				model: { scope: "session", source: "role", value: "demo/alpha" },
			},
		});
		await press(
			"arch",
			up,
			enter,
			"\t",
			endKey,
			enter,
			down,
			enter,
			...selectBeta,
		);
		size.width = 38;
		size.height = 16;
		for (const [step, n] of [1, 2, 1].entries()) {
			if (step) await press(esc, "u", down, enter);
			const summary = await press("s", enter);
			expect(summary).toContain(
				ru ? `Изменится запуск: ${n} из 2` : `Launch changes: ${n} of 2`,
			);
			const compact = content(summary.split("\n")).join("").replace(/\s/g, "");
			for (const label of ru
				? [
						"Только эта сессия",
						"Только для новых запусков в этой сессии.",
						"Модель · Эта сессия · Группа: strong",
						"Thinking · Проект · Группа: strong",
					]
				: [
						"This session only",
						"Only for new launches in this session.",
						"Model · Session · Group: strong",
						"Thinking · Project · Group: strong",
					])
				expect(compact).toContain(label.replace(/\s/g, ""));
			expect(summary).toContain("demo/beta · high");
			expect(summary).toContain("code-reviewer");
			expect(summary).toContain(
				ru ? "› Сохранить изменения" : "› Save changes",
			);
			expect(await app.api.preview({ ...data, role: "code-reviewer" })).toEqual(
				active,
			);
		}
		await press(enter);
		panel.dispose();
		const reopened = terminal(await app.menu(data, lang), 104, 36);
		for (const [role, source, value] of [
			["architect", "group", "demo/beta"],
			["code-reviewer", "role", "demo/alpha"],
		] as const) {
			expect(await app.api.resolveLaunch({ ...data, role })).toMatchObject({
				kind: "allowed",
				model: { scope: "session", source, value },
				thinking: { scope: "project", source: "group", value: "high" },
			});
		}
		expect(existsSync(file)).toBe(false);
		const review = await reopened.press(
			enter,
			"m",
			"extended",
			enter,
			"s",
			enter,
		);
		const receipt = await reopened.press(enter);
		for (const frame of [review, receipt]) {
			expect(frame).toContain(
				ru
					? "Снимите модель для «Группа: strong»"
					: "Remove Model for Group: strong",
			);
			expect(frame).toContain(ru ? "Только эта сессия" : "This session only");
		}
		reopened.panel.dispose();
	},
);

test.each(["ru", "en"] as const)(
	"%s group summary separates a masked personal exception from the session result before and after removal",
	async (lang) => {
		const { app } = editing();
		const data = {
			...input,
			assignments: {
				personal: { roles: { architect: { model: "demo/alpha" } } },
			},
		};
		const first = terminal(await app.menu(data, lang), 104, 36);
		await first.press(
			"g",
			"p",
			down,
			enter,
			"m",
			"extended",
			enter,
			"s",
			enter,
			enter,
		);
		first.panel.dispose();
		const ru = lang === "ru";
		const { press } = terminal(await app.menu(data, lang), ru ? 160 : 104, 36);
		const kept = await press("g", ...selectBeta, "s", enter);
		const removed = await press(esc, "u", enter, "s", enter);
		for (const [frame, sign] of [
			[kept, ""],
			[removed, "−"],
		] as const) {
			expect(frame).toContain(ru ? "› Сохранить изменения" : "› Save changes");
			const member = content(frame.split("\n")).find((line) =>
				line.startsWith("= architect"),
			);
			expect(member).toBe(
				ru
					? `= architect · Мои настройки · ${sign}Модель: demo/alpha · Модель: demo/extended · Эта сессия · Группа: strong`
					: `= architect · Personal · ${sign}Model: demo/alpha · Model: demo/extended · Session · Group: strong`,
			);
		}
	},
);

test("masked group receipt lists member removals and translates distinct same-name owners", async () => {
	const { app } = editing();
	const { role: _, ...list } = input;
	const { press } = terminal(
		await app.menu(
			{
				...list,
				catalog: { architect: "architect", review: "architect" },
				assignments: {
					session: {
						groups: { architect: { model: "demo/alpha" } },
						roles: { architect: { model: "demo/extended" } },
					},
					personal: { roles: { architect: pair } },
				},
			},
			"en",
		),
		104,
		36,
	);
	const review = await press(up, enter, ...selectBeta, "u", enter, "s", enter);
	const saved = await press(enter);
	for (const frame of [review, saved]) {
		expect(frame).toContain("Remove Model for Group: architect");
		expect(frame).toContain("Remove Model for Agent: architect");
	}
	expect(saved).toContain("Group: architect · Model: demo/beta");
	expect(saved).toContain("Agent: architect · Model: Remove override");
	expect(saved).toContain("Agent: architect · Thinking: Remove override");
	const translated = await press("\t", down, down, enter, endKey, enter);
	expect(translated).toContain("Снимите модель для «Группа: architect»");
	expect(translated).toContain("Снимите модель для «Агент: architect»");
	expect(translated).toContain("Агент: architect · Модель: Снять назначение");
	expect(translated).not.toContain("Remove Model");
});

test.each(["ru", "en"] as const)(
	"%s live session Thinking repair shows the conflicting group level with the model and supported alternatives at 38 columns",
	async (lang) => {
		const { app, file } = editing();
		const { press } = terminal(
			await app.menu(
				{
					...input,
					assignments: {
						project: {
							groups: { strong: { model: "demo/extended", thinking: "max" } },
						},
					},
				},
				lang,
			),
		);
		const view = await press(enter, "p", down, enter, ...selectBeta, "t");
		const text = content(view.split("\n")).join(" ");
		for (const word of [
			"demo/beta",
			"max",
			"strong",
			"high",
			lang === "ru" ? "Проект" : "Project",
		])
			expect(text).toContain(word);
		await press(esc, "s", enter, enter);
		expect(existsSync(file)).toBe(false);
		expect(await press("t", endKey, enter, "s", enter)).toContain(
			lang === "ru" ? "› Сохранить изменения" : "› Save changes",
		);
	},
);

test("registered live session shutdown closes a pending confirmation, not the next generation", async () => {
	const { file } = editing();
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	const handlers = new Map<string, () => void>();
	const on = ((event: string, callback: () => void) =>
		handlers.set(event, callback)) as unknown as ExtensionAPI["on"];
	registerMenu({ registerCommand, on }, async (_cwd, signal, live) =>
		wire(
			async (actions, target) =>
				mockFacts({
					model:
						actions.model.action === "send" ? actions.model.value : pair.model,
					thinking: "high",
				})(actions, target),
			async () => ["demo/beta"],
			live,
		).menu(input, "en", signal),
	);
	const command = registerCommand.mock.calls[0]?.[1];
	if (!command) throw Error("Missing command");
	const run = async (
		interact: (
			panel: Component,
			done: ReturnType<typeof vi.fn>,
		) => Promise<void>,
	) => {
		const custom = async (factory: (...args: unknown[]) => Component) => {
			const done = vi.fn();
			const panel = factory({ requestRender: vi.fn() }, null, null, done);
			await vi.waitFor(() =>
				expect(panel.render(83).join("")).toContain("architect"),
			);
			await interact(panel, done);
		};
		await command.handler("", {
			ui: { custom },
		} as unknown as ExtensionCommandContext);
	};
	const start = handlers.get("session_start"),
		shutdown = handlers.get("session_shutdown");
	if (!start || !shutdown) throw Error("Missing lifecycle");
	start();
	await run(async (panel, done) => {
		for (const key of [enter, "p", down, enter, ...selectBeta, "s", enter]) {
			await panel.handleInput?.(key);
			panel.render(83);
		}
		expect(panel.render(83).join("")).toContain("› Save changes");
		shutdown();
		expect(done).toHaveBeenCalledOnce();
		await run(async () => {
			throw Error("An inactive generation opened an editor");
		});
		start();
		await run(async (fresh) => {
			await panel.handleInput?.(enter);
			const view = fresh.render(83).join("");
			expect(view).toContain(pair.model);
			expect(view).not.toContain("demo/beta");
		});
	});
	expect(existsSync(file)).toBe(false);
});

test("connected CLI validates its own project and replaces inherited session input; standalone CLI ignores the environment", async () => {
	const request: DiscoveryInput = {
		protocolVersion: 1,
		discovery: true,
		cwd,
		user: "demo",
		session: "sample",
		role: "architect",
		catalog: input.catalog,
		assignments: { session: { roles: { architect: pair } } },
	};
	const project = createHash("sha256").update(cwd).digest("hex");
	const overlay = JSON.stringify({
		protocolVersion: 1,
		project,
		assignments: { groups: { strong: { model: "pi", thinking: "high" } } },
	});
	vi.stubEnv("PI_AGENT_MODELS_SESSION_OVERLAY", overlay);
	const run = async (raw: string | undefined, data: unknown = request) => {
		let out = "";
		const status = await example.connectedCli(raw)(
			["resolve-launch"],
			Readable.from([JSON.stringify(data)]),
			(s) => {
				out += s;
			},
			() => {},
		);
		return { status, answer: JSON.parse(out) };
	};
	expect(await run(overlay)).toMatchObject({
		status: 0,
		answer: {
			kind: "allowed",
			model: { scope: "session", source: "group-pi" },
			actions: {
				model: { action: "omit" },
				thinking: { action: "send", value: "high" },
			},
		},
	});
	expect(await run(undefined)).toMatchObject({
		status: 0,
		answer: {
			kind: "allowed",
			model: { scope: null },
			thinking: { scope: null },
		},
	});
	for (const [raw, data] of [
		["", request],
		[overlay, { ...request, cwd: join(sandbox, "absent") }],
		[overlay, input],
	] as const)
		expect(await run(raw, data)).toMatchObject({
			status: 1,
			answer: { kind: "denied" },
		});
	expect(
		(await cli(["resolve-launch"], JSON.stringify(request))).response,
	).toMatchObject({
		kind: "allowed",
		model: { scope: "session", source: "role" },
	});
});

const policyFile = join(cwd, ".pi/agent-models.rules.json");
function policy(deniedProviders: string[], deniedModels: string[]) {
	const raw =
		JSON.stringify({ version: 1, deniedProviders, deniedModels }, null, 2) +
		"\n";
	writeFileSync(policyFile, raw);
	return raw;
}
function restrictedRoster(defaults = { model: "other/family/a" }) {
	const { file } = editing();
	const app = wire(
		async (actions, target) =>
			mockFacts({
				model:
					actions.model.action === "send"
						? actions.model.value
						: defaults.model,
				thinking:
					actions.thinking.action === "send" ? actions.thinking.value : "low",
			})(actions, target),
		async () => ["other/family/a", "other/b", "demo/beta", "demo/beta-plus"],
	);
	const { role, ...list } = input;
	const data = {
		...list,
		protocolVersion: 2 as const,
		catalog: {
			architect: "strong",
			reviewer: "strong",
			auditor: "strong",
			writer: "strong",
		},
		assignments: {
			project: {
				groups: { strong: { model: "other/family/a", thinking: "high" } },
				roles: {
					auditor: { model: "demo/beta" },
					writer: { model: "demo/beta-plus" },
				},
			},
		},
	};
	return { file, app, data, role };
}
test("current restrictions survive search and folding; replacing one model releases only that role", async () => {
	const { file, app, data, role } = restrictedRoster();
	const raw = policy(["other"], ["demo/beta"]);
	try {
		const { press, size, frame } = terminal(
			await app.menu(data, "en"),
			104,
			36,
		);
		for (const screen of [
			frame(),
			await press("writer"),
			await press("zzz"),
			await press(esc, "\x1b[D"),
		]) {
			expect(screen).toContain("Cannot launch: 3 of 4.");
			for (const name of ["architect", "reviewer"])
				expect(screen).toContain(`${name} · 🔒 Project blocks provider other`);
			expect(screen).toContain(
				"auditor · 🔒 Project blocks this model · demo/beta",
			);
			expect(screen).not.toContain("writer · 🔒");
		}
		const card = await press("\x1b[C", down, enter);
		expect(card).toContain("architect · 🔒 Project blocks provider other");
		expect(card.indexOf("Project blocks provider other")).toBeLessThan(
			card.indexOf("Selection"),
		);
		expect(card).toContain("Choose an allowed model.");
		const choices = await press(enter);
		expect(choices).toContain("› Current choice unavailable");
		expect(choices).not.toContain("✓");
		for (const key of [homeKey, down]) {
			const blocked = await press(key);
			expect(blocked).not.toContain("Enter Select");
			expect(await press(enter)).toBe(blocked);
		}
		const filtered = await press("other");
		expect(filtered.match(/Project blocks provider other/g)).toHaveLength(2);
		expect(await press("\x1bOM")).toBe(filtered);
		const draft = await press(esc, "beta", endKey, enter);
		expect(draft).toContain(
			"Now · architect · 🔒 Project blocks provider other",
		);
		expect(draft).toContain("demo/beta-plus");
		expect(draft).toContain("After saving");
		expect(existsSync(file)).toBe(false);
		const after = await press("s", enter, enter);
		expect(after).toContain("Cannot launch: 2 of 4.");
		expect(after).not.toContain("architect · 🔒");
		expect(JSON.parse(readFileSync(file, "utf8")).roles.architect).toEqual({
			model: "demo/beta-plus",
		});
		expect(await app.api.resolveLaunch({ ...data, role })).toMatchObject({
			kind: "allowed",
			model: { value: "demo/beta-plus", scope: "personal" },
			thinking: { value: "high", scope: "project", source: "group" },
		});
		expect(readFileSync(policyFile, "utf8")).toBe(raw);
		size.width = 38;
		size.height = 16;
		expect(frame()).toContain("Cannot launch: 2 of 4.");
	} finally {
		rmSync(policyFile);
	}
});
test("a hidden project ID banned after confirmation stays in the draft; the actual launch remains allowed", async () => {
	const { file, app, data, role } = restrictedRoster();
	writeFileSync(
		file,
		JSON.stringify({ ...emptyPersonal, roles: { architect: pair } }),
	);
	policy([], []);
	try {
		const { press } = terminal(await app.menu(data, "en"), 104, 36);
		const shared = join(cwd, ".pi/agent-models.json");
		await press(enter, "p", down, down, enter, "m", "beta", enter, "s", enter);
		policy([], ["demo/beta"]);
		const refused = await press(enter);
		expect(refused).toContain(
			"Draft · architect · 🔒 Project blocks this model · demo/beta",
		);
		expect(refused).toContain("› Save changes");
		expect(refused).toMatch(/Save to +Shared project settings/);
		expect(existsSync(shared)).toBe(false);
		expect(await app.api.resolveLaunch({ ...data, role })).toMatchObject({
			kind: "allowed",
			model: { value: "demo/alpha", scope: "personal" },
		});
		expect(await press("m", "\x15", "beta", enter)).toContain(
			"Project blocks this model",
		);
	} finally {
		rmSync(policyFile);
	}
});
test("unknown Pi under restrictions is not a confirmed project denial and editor metadata stays private", async () => {
	editing();
	const app = wire(undefined, async () => ["demo/beta"]);
	const { role, ...list } = input;
	const data = { ...list, assignments: {} };
	policy(["other"], []);
	try {
		const { frame, press } = terminal(await app.menu(data, "en"), 104, 36);
		expect(frame()).toContain(
			"architect · 🔒 Cannot verify the model against project rules",
		);
		const card = await press(enter);
		expect(card).toContain("Cannot verify the model against project rules");
		expect(card).toContain("Verify the child model and Thinking.");
		expect(await app.api.preview({ ...data, role })).toEqual({
			kind: "preview",
			...version,
			current: {
				model: { scope: null, source: "unset", value: null, preset: null },
				thinking: { scope: null, source: "unset", value: null, preset: null },
				reason: "Unverified child pair",
				fix: "Verify the child model and Thinking.",
			},
			proposed: null,
		});
	} finally {
		rmSync(policyFile);
	}
});

test("restriction pages remain reachable in both directions beside a named preset with no matches", async () => {
	const { app, data, file } = restrictedRoster();
	const names = Array.from({ length: 10 }, (_, i) => `agent-${i}`);
	const catalog = Object.fromEntries(names.map((name) => [name, "strong"]));
	writeFileSync(
		file,
		JSON.stringify({
			...emptyPersonal,
			version: 2,
			permanent: { kind: "named", id: "p" },
			presets: { p: { name: "Atlas", groups: {}, roles: {} } },
		}),
	);
	policy(["other"], []);
	try {
		const { press } = terminal(await app.menu({ ...data, catalog }, "en"));
		const first = await press("zzz");
		expect(first).toContain("Cannot launch: 10 of 10.");
		let page = first;
		for (const key of [pgDown, pgUp]) {
			const pages = [page];
			for (let i = 0; i < 20; i++) {
				page = await press(key);
				if (page === pages.at(-1)) break;
				pages.push(page);
			}
			for (const name of names)
				expect(pages.join("\n")).toContain(`${name} · 🔒`);
			expect(pages.join("\n")).toContain("Atlas");
		}
		expect(page).toEqual(first);
	} finally {
		rmSync(policyFile);
	}
});

test.each([
	[
		"untrusted",
		"Child project trust not verified",
		"Confirm trust for the child project.",
	],
	[
		"failed",
		"Child verification failed",
		"Check the child profile and settings.",
	],
])(
	"restriction notice retains the %s verification reason and remedy",
	async (failure, reason, fix) => {
		editing();
		const app = wire(async (actions, target) => {
			if (failure === "failed") throw Error("verification failed");
			const facts = await mockFacts(pair)(actions, target);
			return facts && { ...facts, trusted: false };
		});
		const { role: _, ...list } = input;
		policy(["other"], []);
		try {
			const { press } = terminal(
				await app.menu({ ...list, assignments: {} }, "en"),
				104,
				36,
			);
			const card = await press(enter);
			expect(card).toContain("Cannot verify the model against project rules");
			expect(card).toContain(reason);
			expect(card).toContain(fix);
			expect(card).not.toContain("Choose an allowed model.");
		} finally {
			rmSync(policyFile);
		}
	},
);

test.each(["model", "both", "Pi", "r"])(
	"reset %s cannot install a newly denied Pi forecast",
	async (method) => {
		const defaults = { model: "other/family/a" };
		const { app, data, file } = restrictedRoster(defaults);
		data.assignments.project.groups.strong.model = "pi";
		policy([], ["other/b"]);
		try {
			const { press } = terminal(await app.menu(data, "en"), 104, 36);
			const draft = await press(enter, "m", "plus", enter);
			expect(draft).toContain("Draft");
			if (method !== "r") {
				await press(endKey, up, up, enter);
				if (method !== "model") await press(down, down);
				if (method === "Pi") await press(down);
			}
			defaults.model = "other/b";
			if (method === "r") expect(await press("r")).toBe(draft);
			else {
				const denied = await press(enter);
				expect(denied).toContain("🔒 Project blocks this model · other/b");
				expect(denied).not.toContain("Enter Select");
				expect(rowOf(await press(down), "Remove override · Model")).toBe(
					rowOf(denied, "Remove override · Model"),
				);
				const kept = await press(esc);
				expect(kept).toContain("Draft");
				expect(kept).toContain("demo/beta-plus");
			}
			expect(existsSync(file)).toBe(false);
		} finally {
			rmSync(policyFile);
		}
	},
);

test.each([true, false])(
	"focused inheritance shows the same fresh Pi ID as its lock (override: %s)",
	async (override) => {
		const defaults = { model: "other/family/a" };
		const { app, data, file } = restrictedRoster(defaults);
		data.assignments.project.groups.strong.model = "pi";
		if (override)
			writeFileSync(
				file,
				JSON.stringify({
					...emptyPersonal,
					roles: { architect: { model: "demo/beta-plus" } },
				}),
			);
		policy([], ["other/b"]);
		try {
			const { press } = terminal(await app.menu(data, "en"), 104, 36);
			await press(enter, enter, homeKey);
			defaults.model = "other/b";
			const blocked = await press(down);
			expect(blocked).toContain("› Use group model");
			expect(blocked).not.toContain("Enter Select");
			expect(blocked).toContain(
				"Model: other/b · Project · Group: strong · Pi",
			);
			expect(await press(enter)).toEqual(blocked);
		} finally {
			rmSync(policyFile);
		}
	},
);

test.each([false, true])(
	"group inheritance checks newly exposed denied roles but not unchanged exceptions (exception: %s)",
	async (exception) => {
		const { app, data, file } = restrictedRoster();
		writeFileSync(
			file,
			JSON.stringify({
				...emptyPersonal,
				groups: { strong: { model: "demo/beta-plus", thinking: "off" } },
				roles: exception ? { auditor: { model: "demo/beta" } } : {},
			}),
		);
		policy([], ["demo/beta"]);
		try {
			const { press } = terminal(await app.menu(data, "en"), 160, 49);
			await press(up, enter);
			const picker = await press("m", homeKey, down);
			expect(picker).toContain("› Use project model");
			if (exception) {
				expect(picker).toContain("Enter Select");
				expect(await press(enter)).toContain("Draft");
			} else {
				expect(picker).not.toContain("Enter Select");
				expect(await press(enter)).toEqual(picker);
				const card = await press(esc);
				expect(await press("r")).toBe(card);
				const reset = await press(endKey, up, up, enter, down, down);
				expect(reset).toContain("🔒 Project blocks this model · demo/beta");
				expect(await press(enter)).toBe(reset);
				expect(await press(up, enter)).toContain("Draft");
			}
		} finally {
			rmSync(policyFile);
		}
	},
);

test("ordinary picker locks a newly denied Pi forecast under unchanged rules", async () => {
	const defaults = { model: "other/family/a" };
	const { app, data, file } = restrictedRoster(defaults);
	policy([], ["other/b"]);
	try {
		const { press } = terminal(await app.menu(data, "en"), 104, 36);
		await press(enter, enter);
		defaults.model = "other/b";
		const blocked = await press(homeKey);
		expect(blocked).toContain("› Use Pi’s default model");
		expect(blocked).not.toContain("Enter Select");
		expect(blocked).toMatch(
			/› Use Pi’s default model.*\n.*🔒 Project blocks this model/,
		);
		expect(await press(enter)).toEqual(blocked);
		expect(await press(esc)).not.toContain("Draft");
		expect(existsSync(file)).toBe(false);
	} finally {
		rmSync(policyFile);
	}
});

test("a newly denied group replacement lists affected members but not allowed overrides", async () => {
	const { app, data } = restrictedRoster();
	policy([], []);
	try {
		const { press } = terminal(await app.menu(data, "en"), 160, 49);
		await press(
			up,
			enter,
			"p",
			down,
			down,
			enter,
			"m",
			"other/b",
			enter,
			"s",
			enter,
		);
		policy([], ["other/b"]);
		const refused = await press(enter);
		expect(refused).toContain("› Save changes");
		expect(refused).toMatch(/Save to +Shared project settings/);
		for (const name of ["strong", "architect", "reviewer"])
			expect(refused).toContain(
				`Draft · ${name} · 🔒 Project blocks this model · other/b`,
			);
		for (const name of ["auditor", "writer"])
			expect(refused).not.toContain(`${name} · 🔒`);
		expect(await press(enter)).toEqual(refused);
		expect(existsSync(join(cwd, ".pi/agent-models.json"))).toBe(false);
	} finally {
		rmSync(policyFile);
	}
});

test("restricted group default explains a Thinking-only save refusal without counting allowed members", async () => {
	const { app, data } = restrictedRoster();
	policy(["other"], []);
	try {
		const { frame, press } = terminal(
			await app.menu({ ...data, catalog: { writer: "strong" } }, "en"),
			160,
			49,
		);
		expect(frame()).not.toContain("Cannot launch:");
		const draft = await press(
			up,
			enter,
			"p",
			down,
			down,
			enter,
			"t",
			homeKey,
			down,
			down,
			enter,
			"s",
		);
		expect(draft).toContain("Draft");
		expect(draft).toContain("› Save changes");
		expect(draft).not.toContain("writer · 🔒");
		expect(draft).toContain("Group: strong · 🔒 Project blocks provider other");
		expect(await press(enter)).toEqual(draft);
	} finally {
		rmSync(policyFile);
	}
});

test.each(["inline", "dialog"])(
	"restricted member reset is disabled %s but undo can restore a prohibited original",
	async (path) => {
		const { app, data } = restrictedRoster();
		const reset = path === "inline" ? [endKey, up, up, up] : ["u", endKey];
		policy(["other"], []);
		try {
			const { press, panel } = terminal(await app.menu(data, "en"), 160, 49);
			const blocked = await press(up, enter, "p", down, down, enter, ...reset);
			expect(blocked).toMatch(
				/› Remove (individual settings|override) · writer/,
			);
			if (path === "inline") {
				const member = await press(up);
				expect(rowOf(member, "Reset and Pi defaults")).toBe(
					rowOf(blocked, "Reset and Pi defaults"),
				);
				expect(await press(down)).toBe(blocked);
			}
			expect(blocked.slice(blocked.indexOf("› Remove"))).toContain(
				"Project blocks provider other",
			);
			expect(blocked).not.toContain("Enter Select");
			if (path === "dialog") expect(blocked).toContain("↑↓ Move");
			expect(await press(enter)).toEqual(blocked);
			panel.dispose();
			policy([], ["demo/beta-plus"]);
			const fresh = terminal(await app.menu(data, "en"), 160, 49);
			const undo = await fresh.press(
				up,
				enter,
				"p",
				down,
				down,
				enter,
				...reset,
				enter,
				...reset,
			);
			expect(undo).toContain("› Undo reset · writer");
			expect(undo).toContain("Enter Select");
			expect(await fresh.press(enter)).toContain("No changes");
		} finally {
			rmSync(policyFile);
		}
	},
);

test.each([true, false])(
	"ordinary restricted inheritance uses the focused method (group blocked: %s)",
	async (groupBlocked) => {
		const { app, data, file } = restrictedRoster();
		data.assignments.project.groups.strong.model = "demo/beta";
		writeFileSync(
			file,
			JSON.stringify({
				...emptyPersonal,
				roles: { architect: { model: "other/b" } },
			}),
		);
		policy([], [groupBlocked ? "demo/beta" : "other/family/a"]);
		try {
			const { press } = terminal(await app.menu(data, "en"), 104, 36);
			const blocked = await press(
				enter,
				enter,
				homeKey,
				...(groupBlocked ? [down] : []),
			);
			expect(blocked).toContain(
				groupBlocked ? "› Use group model" : "› Use Pi’s default model",
			);
			expect(blocked).toContain("🔒 Project blocks this model");
			expect(blocked).not.toContain("Enter Select");
			expect(await press(enter)).toEqual(blocked);
			expect(blocked).toContain("Model: demo/beta · Project · Group: strong");
			const allowed = await press(groupBlocked ? up : down);
			expect(allowed).toContain(
				groupBlocked ? "› Use Pi’s default model" : "› Use group model",
			);
			expect(allowed).toContain("Enter Select");
			const draft = await press(enter);
			expect(draft).toContain("Draft");
			expect(draft).toContain(groupBlocked ? "other/family/a" : "demo/beta");
			expect(draft).toContain(
				groupBlocked ? "Personal · Role · Pi" : "Project · Group: strong",
			);
		} finally {
			rmSync(policyFile);
		}
	},
);

test("an oversized blocked method keeps search and scope visible and its full reason pageable", async () => {
	const { app, data, file } = restrictedRoster();
	const model = `other/${"x".repeat(420)}-last`;
	data.assignments.project.groups.strong.model = model;
	policy([], [model]);
	try {
		const { press } = terminal(await app.menu(data, "en"));
		const models = await press(enter, "m");
		expect(models).toContain("⌕");
		expect(models).toContain("My settings");
		const defaults = await press(esc, endKey, up, up, enter);
		expect(defaults).toContain("› Remove override · Model");
		expect(defaults).toContain("Project blocks this model");
		expect(await press(enter)).toEqual(defaults);
		const page = await press(pgDown, pgDown, pgDown, pgDown);
		expect(page).toContain("-last");
		expect(await press(enter)).toEqual(defaults);
		expect(rowOf(await press(down), "Remove override · Thinking")).toBe(
			rowOf(defaults, "Remove override · Thinking"),
		);
		expect(existsSync(file)).toBe(false);
	} finally {
		rmSync(policyFile);
	}
});
test("group warnings use the member forecasts, and disabled methods cannot be applied through Reset", async () => {
	const { app, data, file } = restrictedRoster();
	policy(["other"], ["demo/beta"]);
	try {
		const { press } = terminal(await app.menu(data, "en"), 104, 36);
		const card = await press(up, enter);
		for (const name of ["architect", "reviewer", "auditor"])
			expect(card).toContain(`${name} · 🔒`);
		expect(card).not.toContain("writer · 🔒");
		const choices = await press("m", "other");
		expect(choices.match(/Project blocks provider other/g)).toHaveLength(2);
		expect(await press(enter)).toEqual(choices);
		const allowed = await press(esc, "plus", enter);
		expect(allowed).toContain("Draft");
		expect(await press("r")).toEqual(allowed);
		const defaults = await press(endKey, up, up, enter);
		expect(defaults).toContain("🔒 Project blocks provider other");
		const thinking = await press(down);
		expect(rowOf(thinking, "Remove override · Thinking")).toBe(
			rowOf(defaults, "Remove override · Thinking"),
		);
		expect(await press(up)).toBe(defaults);
		expect(defaults).not.toContain("Enter Select");
		expect(await press(enter)).toEqual(defaults);
		expect(existsSync(file)).toBe(false);
	} finally {
		rmSync(policyFile);
	}
});

test.each(["en", "ru"] as const)(
	"shared recovery in %s keeps the original intact and names only dependent launches",
	async (lang) => {
		const { app, data, file } = restrictedRoster();
		const path = join(cwd, ".pi/agent-models.json");
		const damaged = '{\n"version":1,\n}';
		const personal = JSON.stringify({
			...emptyPersonal,
			roles: {
				architect: { model: pair.model },
				reviewer: pair,
				auditor: pair,
			},
		});
		writeFileSync(file, personal);
		writeFileSync(path, damaged);
		try {
			const { frame, press, size, close } = terminal(
				await app.menu(data, lang),
			);
			const en = lang === "en";
			const retry = en
				? "› Retry reading the file"
				: "› Повторить чтение файла";
			const text = () =>
				content(frame().split("\n")).join(" ").replace(/\s+/gu, " ");
			expect(frame()).toContain(retry);
			expect(frame()).toContain(".pi/agent-models.json");
			expect(text()).toContain(
				en
					? "Invalid format on line 3. Reading leaves the shared file and your personal settings intact."
					: "Ошибка формата в строке 3. Чтение не меняет общий файл и личные настройки.",
			);
			expect(text()).toContain(
				en ? "Launches on hold: 2 of 4." : "Приостановлены запуски: 2 из 4.",
			);
			size.width = 104;
			size.height = 36;
			expect(await press(enter)).toContain(retry);
			expect(frame()).toContain(
				en
					? "Affected agents: architect, writer"
					: "Затронутые агенты: architect, writer",
			);
			expect(frame()).toContain(
				en ? "Available without this file" : "Можно запустить без этого файла",
			);
			for (const name of ["reviewer", "auditor"]) {
				expect(frame()).toContain(`${name} · demo/alpha · high`);
			}
			expect(frame()).not.toMatch(
				/Restore from backup|Восстановить из|Skip shared|Продолжить без/,
			);
			expect(readFileSync(path, "utf8")).toBe(damaged);
			expect(readFileSync(file, "utf8")).toBe(personal);
			await press(esc);
			expect(close).toHaveBeenCalledOnce();
			const again = terminal(await app.menu(data, lang), 104, 36);
			expect(again.frame()).toContain(retry);
			const repaired = JSON.stringify({
				...emptyPersonal,
				groups: { strong: pair },
			});
			writeFileSync(path, repaired);
			const list = await again.press(enter);
			expect(list).toContain("›   architect");
			expect(list).toContain(en ? "My settings" : "Мои настройки");
			expect(list).toContain(en ? "Project · strong" : "Проект · strong");
			expect(list).not.toContain(retry);
			expect(readFileSync(path, "utf8")).toBe(repaired);
			expect(readFileSync(file, "utf8")).toBe(personal);
		} finally {
			rmSync(path, { force: true });
		}
	},
);

test("shared recovery distinguishes independence from unverified Pi defaults", async () => {
	const { data, file } = restrictedRoster();
	const path = join(cwd, ".pi/agent-models.json");
	writeFileSync(path, "{");
	writeFileSync(
		file,
		JSON.stringify({
			...emptyPersonal,
			groups: { strong: { model: pair.model, thinking: "pi" } },
		}),
	);
	try {
		const app = wire(async () => null);
		const { frame } = terminal(await app.menu(data, "en"), 160, 49);
		const view = frame();
		expect(view).not.toContain("Available without this file");
		expect(view).toContain("No launch depends on this file.");
		expect(view).not.toContain("All launch settings are known");
		for (const name of Object.keys(data.catalog)) {
			expect(view).toContain(`${name} · Launch not verified`);
		}
		expect(view).toContain("demo/alpha");
		expect(view).toContain("Unknown");
		expect(view).toContain("My settings · strong");
		expect(view).toContain("Pi default · My settings · strong");
	} finally {
		rmSync(path);
	}
});

test("shared recovery shows the personal restore receipt beside retry before independent agents at 66×20", async () => {
	const { data, file, app } = restrictedRoster();
	const path = join(cwd, ".pi/agent-models.json");
	const copy = JSON.stringify({ ...emptyPersonal, groups: { strong: pair } });
	writeFileSync(path, "{");
	writeFileSync(file, "{");
	writeFileSync(`${file}.bak`, copy);
	try {
		const { press, frame, size } = terminal(await app.menu(data, "en"), 66, 20);
		expect(await press(down, enter)).toContain("› Cancel");
		const view = await press(down, enter);
		expect(readFileSync(file, "utf8")).toBe(copy);
		expect(readFileSync(path, "utf8")).toBe("{");
		expect(view).toContain("Personal settings restored");
		const rows = content(view.split("\n")).map((s) => s.trim());
		const retry = rows.indexOf("› Retry reading the file");
		expect(retry).toBeGreaterThanOrEqual(0);
		expect(rows[retry + 1]).toBe("Personal settings restored");
		size.height = 49;
		const expanded = frame();
		expect(expanded.match(/Personal settings restored/g)).toHaveLength(1);
		for (const name of Object.keys(data.catalog))
			expect(expanded).toContain(`${name} · demo/alpha · high`);
		expect(await press(enter)).not.toContain("Personal settings restored");
	} finally {
		rmSync(path);
	}
});

test.each(["en", "ru"] as const)(
	"shared recovery names the active preset and scope before independent agents in %s",
	async (lang) => {
		const { data, file, app } = restrictedRoster({ model: pair.model });
		const path = join(cwd, ".pi/agent-models.json");
		const catalog = { architect: "strong", "code-reviewer": "strong" };
		writeFileSync(path, "{");
		writeFileSync(file, JSON.stringify(sharedRecovery.personal));
		writeFileSync(policyFile, JSON.stringify(sharedRecovery.rules));
		try {
			const { frame } = terminal(
				await app.menu({ ...data, catalog }, lang),
				104,
				36,
			);
			const view = content(frame().split("\n")).join(" ").replace(/\s+/gu, " ");
			const en = lang === "en";
			const preset = en ? "Permanent: Review" : "Постоянно: Review";
			const available = en
				? "Available without this file"
				: "Можно запустить без этого файла";
			expect(view).toContain(preset);
			expect(view.indexOf(preset)).toBeLessThan(view.indexOf(available));
			expect(view).toContain("architect · demo/beta · low");
			expect(view).toContain("code-reviewer · demo/alpha · low");
			expect(view).toContain(
				en ? "Model: Preset · My settings" : "Модель: Пресет · Мои настройки",
			);
			expect(view).toContain(
				en
					? "Thinking: Preset · Pi default · My settings · strong"
					: "Thinking: Пресет · По умолчанию в Pi · Мои настройки · strong",
			);
		} finally {
			rmSync(path);
			rmSync(policyFile);
		}
	},
);

test("shared recovery after personal restore describes only what reading leaves intact", async () => {
	const { data, file, app } = restrictedRoster();
	const path = join(cwd, ".pi/agent-models.json");
	const copy = JSON.stringify({ ...emptyPersonal, roles: { architect: pair } });
	writeFileSync(path, "{");
	writeFileSync(file, "{");
	writeFileSync(`${file}.bak`, copy);
	try {
		const { press } = terminal(await app.menu(data, "en"), 160, 49);
		expect(await press(down)).toContain("› Restore from backup");
		expect(await press(enter)).toContain("› Cancel");
		const view = await press(down, enter);
		expect(view).toContain("Personal settings restored");
		expect(readFileSync(file, "utf8")).toBe(copy);
		expect(readFileSync(path, "utf8")).toBe("{");
		expect(view).toContain(
			"Reading leaves the shared file and your personal settings intact.",
		);
		expect(view).not.toContain("personal settings are unchanged");
	} finally {
		rmSync(path);
	}
});

test("shared recovery Esc exits with a hidden agent filter", async () => {
	const { data, app } = restrictedRoster();
	const path = join(cwd, ".pi/agent-models.json");
	writeFileSync(path, "{");
	try {
		const { press, close } = terminal(await app.menu(data, "en"), 104, 36);
		expect(await press(down, "ri")).toContain("›   writer");
		const view = await press(homeKey);
		expect(view).toContain("› Retry reading the file");
		expect(view).toContain("Esc Exit");
		await press(esc);
		expect(close).toHaveBeenCalledOnce();
	} finally {
		rmSync(path);
	}
});

test("shared recovery retries from settings and clears each failed source separately", async () => {
	const { app, data, file } = restrictedRoster();
	const path = join(cwd, ".pi/agent-models.json");
	writeFileSync(file, "{");
	writeFileSync(path, "{");
	writeFileSync(policyFile, "{}");
	try {
		const { frame, press } = terminal(await app.menu(data, "en"), 160, 49);
		expect(frame()).toContain("Invalid personal settings JSON");
		expect(frame()).toContain("Invalid project settings JSON");
		expect(frame()).toContain("All launches and retries are paused.");
		expect(frame()).not.toContain("Available without this file");
		expect(await press("\t", endKey)).toContain("› Recheck project rules");
		expect(frame()).toContain("Reload rules and assignments.");
		policy([], []);
		const verified = await press(enter);
		expect(verified).toContain("Rules loaded.");
		expect(verified).not.toContain("All launches and retries are paused.");
		expect(verified).toContain("Invalid personal settings JSON");
		expect(verified).toContain("Invalid project settings JSON");
		writeFileSync(
			file,
			JSON.stringify({ ...emptyPersonal, groups: { strong: pair } }),
		);
		const independent = await press(enter);
		expect(independent).toContain("No launch depends on this file.");
		expect(independent).not.toContain("Invalid personal settings JSON");
		expect(independent).toContain("› Retry reading the file");
		expect(readFileSync(path, "utf8")).toBe("{");
		rmSync(path);
		expect(await press(enter)).toContain("›   architect");
		expect(existsSync(path)).toBe(false);
	} finally {
		rmSync(path, { force: true });
		rmSync(policyFile, { force: true });
	}
});

test("rules recovery distinguishes an empty document from absence and refreshes the current roster without a launch", async () => {
	const { app, data, role } = restrictedRoster();
	const { storage } = await import("../src/infrastructure/index.js");
	const reads = vi.spyOn(storage, "read");
	try {
		const missing = await app.menu(data, "en");
		expect(terminal(missing, 104, 36).frame()).toContain(
			"No rules file. No project restrictions.",
		);
		missing.dispose();
		policy([], []);
		const empty = await app.menu(data, "en");
		const loaded = terminal(empty, 104, 36).frame();
		expect(loaded).toContain("Rules loaded.");
		expect(loaded).not.toContain("No rules file");
		empty.dispose();
		writeFileSync(policyFile, '{\n"version":1,\n}');
		const { panel, press, frame, close } = terminal(
			await app.menu(data, "en"),
			104,
			36,
		);
		const before = frame();
		expect(
			before.match(/Could not check project restrictions\./g),
		).toHaveLength(1);
		expect(before).toContain("Invalid format on line 3.");
		expect(before).toContain("All launches and retries are paused.");
		expect(before).toContain("› Retry reading the file");
		expect(await press("\t", esc)).toBe(before);
		const gate = Promise.withResolvers<void>();
		reads.mockClear().mockImplementationOnce(async () => {
			await gate.promise;
			return null;
		});
		const pending = panel.handleInput(enter);
		try {
			await panel.handleInput(enter);
			expect(frame()).toContain("Checking project restrictions…");
			writeFileSync(policyFile, "{}");
		} finally {
			gate.resolve();
			await pending;
		}
		expect(reads).toHaveBeenCalledTimes(2);
		expect(frame()).toContain("Invalid format.");
		expect(frame()).not.toContain("line 3");
		const raw = policy(["other"], ["demo/beta"]);
		const after = await press(enter);
		expect(after).toContain("›   architect");
		expect(after).toContain("Cannot launch: 3 of 4.");
		expect(after).not.toContain("Retry reading the file");
		expect(readFileSync(policyFile, "utf8")).toBe(raw);
		await press(esc);
		expect(close).toHaveBeenCalledOnce();
		expect(await app.api.resolveLaunch({ ...data, role })).toMatchObject({
			kind: "denied",
			reason: expect.stringContaining("Provider denied"),
		});
		expect(
			await app.api.resolveLaunch({ ...data, role: "writer" }),
		).toMatchObject({
			kind: "allowed",
			model: { value: "demo/beta-plus" },
			thinking: { value: "high" },
		});
	} finally {
		reads.mockRestore();
		rmSync(policyFile, { force: true });
	}
});

test("rules recovery sanitizes invalid assignments before measuring the roster", async () => {
	const { app, data } = restrictedRoster();
	data.assignments.project.groups.strong.model = "demo/b\tad";
	writeFileSync(policyFile, "{");
	try {
		const { frame } = terminal(await app.menu(data, "en"), 104, 36);
		expect(frame()).not.toContain("\t");
		expect(frame()).toContain("architect · demo/b?ad · high");
	} finally {
		rmSync(policyFile);
	}
});

function brokenCatalog() {
	const root = mkdtempSync(join(sandbox, "broken-catalog-"));
	const dir = join(root, ".pi/agents");
	mkdirSync(dir, { recursive: true });
	for (const name of ["a.md", "b.md"])
		writeFileSync(
			join(dir, name),
			"---\nname: duplicate\ndescription: valid\n---",
		);
	for (let i = 0; i < 15; i++) writeFileSync(join(dir, `bad-${i}.md`), "bad");
	return {
		request: {
			protocolVersion: 2,
			discovery: true,
			cwd: root,
			user: "demo",
			session: "sample",
			assignments: {},
		} as const,
		file: join(root, ".pi/agent-models.rules.json"),
	};
}

test("rules recovery keeps catalog conflicts and malformed descriptions instead of reporting an empty roster", async () => {
	const { request, file } = brokenCatalog();
	writeFileSync(file, "{");
	const { frame } = terminal(await example.menu(request, "en"), 104, 36);
	expect(frame()).toContain("› Retry reading the file");
	expect(frame()).toContain("Name conflict: duplicate");
	expect(frame()).toContain("Invalid description: bad-0.md");
	expect(frame()).not.toContain("No agents found");
});

test.each(["en", "ru"] as const)(
	"%s rules recovery keeps absence and loaded status while paging catalog diagnostics",
	async (lang) => {
		const { request, file } = brokenCatalog();
		const { press, frame } = terminal(await example.menu(request, lang));
		const absent = lang === "ru" ? "Нет файла правил" : "No rules file";
		const loaded = lang === "ru" ? "Правила прочитаны." : "Rules loaded.";
		for (const status of [absent, loaded]) {
			if (status === loaded) {
				writeFileSync(
					file,
					JSON.stringify({ version: 1, deniedProviders: [], deniedModels: [] }),
				);
				await press(enter);
			}
			const first = frame();
			const next = await press(pgDown);
			expect(next).not.toEqual(first);
			for (const page of [first, next]) {
				expect(page).toMatch(/PgUp\/PgDn \d+–\d+\/16/);
				expect(page).toContain(status);
			}
		}
	},
);

test("rules recovery retains a failed local copy notice without another retry command", async () => {
	const { app, data } = restrictedRoster();
	const { storage } = await import("../src/infrastructure/index.js");
	const copy = vi.spyOn(storage, "remember").mockResolvedValue(false);
	const path = join(cwd, ".pi/agent-models.json");
	writeFileSync(path, JSON.stringify(emptyPersonal));
	writeFileSync(policyFile, "{");
	try {
		const { frame } = terminal(await app.menu(data, "en"), 104, 36);
		expect(frame()).toContain("Cannot update the local copy");
		expect(content(frame().split("\n")).join("")).toContain(path);
		expect(frame().match(/Retry reading the file/g)).toHaveLength(1);
	} finally {
		copy.mockRestore();
		rmSync(path);
		rmSync(policyFile);
	}
});

test("invalid Thinking cannot unlock a denied inherited project model", async () => {
	const { app, data, file } = restrictedRoster();
	data.assignments.project.groups.strong.thinking = "invalid";
	writeFileSync(
		file,
		JSON.stringify({
			...emptyPersonal,
			roles: { architect: { model: "demo/beta-plus" } },
		}),
	);
	policy([], ["other/family/a"]);
	try {
		const { press } = terminal(await app.menu(data, "en"), 104, 36);
		const picker = await press(enter, "m", homeKey, down);
		expect(picker).toContain("› Use group model");
		expect(await press(enter)).toEqual(picker);
		expect(picker).toContain("🔒 Project blocks this model");
		expect(picker).not.toContain("Enter Select");
		const answer = await app.api.resolveLaunch({ ...data, role: "reviewer" });
		expect(answer).toMatchObject({
			kind: "denied",
			model: { source: "group", scope: "project", value: "other/family/a" },
			reason: "Invalid Thinking",
		});
		expect(answer).not.toHaveProperty("actions");
		expect(answer).not.toHaveProperty("restriction");
	} finally {
		rmSync(policyFile);
	}
});

test("compact restriction list keeps the keyboard hint with a permanent model and two session Pi defaults", async () => {
	const { app, data, file } = restrictedRoster();
	writeFileSync(
		file,
		JSON.stringify({
			...emptyPersonal,
			version: 2,
			presets: {},
			permanent: { kind: "forceAllModel", model: pair.model },
		}),
	);
	const session = { roles: { architect: { model: "pi", thinking: "pi" } } };
	policy([], ["other/family/a"]);
	try {
		const view = await app.menu(
			{ ...data, assignments: { ...data.assignments, session } },
			"en",
		);
		const list = terminal(view, 38, 16).frame();
		expect(list).toContain("Enter Open  Esc Exit");
		expect(list).toContain("Home · Turn off single model");
		expect(list).toContain("Cannot launch: 1 of 4.");
		expect(list).toContain("›   architect");
		expect(list).toMatch(/other\/family\/a ◆ +low/);
		expect(list).toContain("🔒 Project blocks this model");
		const sources = content(list.split("\n")).join(" ");
		expect(sources).toMatch(/Model +Pi default · This session/);
		expect(sources).toMatch(/Thinking +Pi default · This session/);
	} finally {
		rmSync(policyFile);
	}
});

test("a missing Thinking source cannot unlock a denied personal group model", async () => {
	const { app, data, file } = restrictedRoster();
	const path = join(cwd, ".pi/agent-models.json");
	writeFileSync(
		file,
		JSON.stringify({
			...emptyPersonal,
			roles: { architect: { model: "demo/beta-plus" } },
			groups: { strong: { model: "demo/beta" } },
		}),
	);
	writeFileSync(path, "{");
	policy([], ["demo/beta"]);
	try {
		const { press } = terminal(await app.menu(data, "en"), 104, 36);
		expect(await press()).toContain("› Retry reading the file");
		expect(await press(down)).toContain("›   architect");
		const picker = await press(enter, "m", homeKey, down);
		expect(picker).toContain("› Use group model");
		expect(picker).toContain("🔒 Project blocks this model");
		expect(picker).not.toContain("Enter Select");
		expect(await press(enter)).toEqual(picker);
		const request = { ...data, role: "reviewer" };
		const answer = await app.api.resolveLaunch(request);
		expect(answer).toMatchObject({
			kind: "denied",
			model: { source: "group", scope: "personal", value: "demo/beta" },
			thinking: { source: "unset", scope: null, value: null },
			reason: "Invalid project settings JSON",
		});
		expect(answer).not.toHaveProperty("restriction");
		expect(answer).not.toHaveProperty("actions");
		expect(await app.api.preview(request)).not.toHaveProperty(
			"current.restriction",
		);
	} finally {
		rmSync(path);
		rmSync(policyFile);
	}
});

test.each([pair, { model: pair.model }])(
	"rules recovery counts known denied personal models separately from broken project assignments: %j",
	async (assignment) => {
		const { app, data, file } = restrictedRoster();
		const path = join(cwd, ".pi/agent-models.json");
		writeFileSync(
			file,
			JSON.stringify({ ...emptyPersonal, roles: { architect: assignment } }),
		);
		writeFileSync(path, "{");
		writeFileSync(policyFile, "{");
		try {
			const { press } = terminal(await app.menu(data, "en"), 104, 36);
			policy([], [pair.model]);
			const after = await press(down, enter);
			expect(after).toContain("Invalid project settings JSON");
			expect(after).toContain("› Retry reading the file");
			expect(after).toContain("Cannot launch: 1 of 4.");
			expect(after).not.toContain("Available without this file");
			expect(after).toContain(
				"architect · 🔒 Project blocks this model · demo/alpha",
			);
		} finally {
			rmSync(path);
			rmSync(policyFile);
		}
	},
);

test("rules recovery leaves Home and Up available to turn off a single model from the list", async () => {
	const { app, data, file } = restrictedRoster();
	writeFileSync(
		file,
		JSON.stringify({
			...emptyPersonal,
			version: 2,
			presets: {},
			permanent: { kind: "forceAllModel", model: pair.model },
		}),
	);
	writeFileSync(policyFile, "{");
	try {
		const { frame, press } = terminal(await app.menu(data, "en"), 104, 36);
		expect(frame()).toContain("› Retry reading the file");
		const list = await press(down);
		expect(list).toContain("Home · Turn off single model");
		expect(list).toContain("Home ↑ · Retry reading the file");
		expect(await press(up, up)).toContain("› Turn off single model");
		expect(await press(up)).toContain("› Retry reading the file");
		expect(await press(endKey, homeKey, enter)).toContain(
			"Ordinary assignments",
		);
	} finally {
		rmSync(policyFile);
	}
});

test("rules recovery works without agents, across resizing and after Esc", async () => {
	const { app, data, role } = restrictedRoster();
	writeFileSync(policyFile, "{");
	try {
		const view = await app.menu({ ...data, catalog: {} }, "ru");
		const { press, frame, size } = terminal(view);
		expect(frame()).toContain("› Повторить чтение файла");
		expect(frame()).toContain(".pi/agent-models.rules.json");
		size.width = 37;
		await press(enter);
		size.width = 38;
		expect(frame()).toContain("› Повторить чтение файла");
		await press(esc);
		expect(await app.api.resolveLaunch({ ...data, role })).toMatchObject({
			kind: "denied",
			reason: expect.stringContaining("Invalid project rules"),
		});
		const again = terminal(
			await app.menu({ ...data, catalog: {} }, "ru"),
			83,
			27,
		);
		expect(again.frame()).toContain("Агенты не найдены");
		rmSync(policyFile);
		const result = await again.press(enter);
		expect(result).toContain(
			"Файл правил отсутствует. Ограничений проекта нет.",
		);
		expect(result).toContain("Агенты не найдены");
		expect(existsSync(policyFile)).toBe(false);
	} finally {
		rmSync(policyFile, { force: true });
	}
});

test.each(["rules", "assignments"])(
	"rules recovery keeps assignment diagnostics independent: first repair %s",
	async (first) => {
		const { app, data, role } = restrictedRoster();
		const path = join(cwd, ".pi/agent-models.json");
		writeFileSync(path, "{");
		writeFileSync(policyFile, "{}");
		try {
			const { press, frame } = terminal(await app.menu(data, "en"), 104, 36);
			expect(frame()).toContain("Invalid project settings JSON");
			expect(frame()).toContain(".pi/agent-models.json");
			expect(frame()).toContain("All launches and retries are paused.");
			expect(frame()).toContain(".pi/agent-models.rules.json");
			const selected = () =>
				frame()
					.split("\n")
					.findIndex((line) => line.includes("› Retry reading the file"));
			const assignment = selected();
			expect(assignment).toBeGreaterThan(0);
			await press(down);
			expect(selected()).toBeGreaterThan(assignment);
			if (first === "rules") {
				policy([], []);
				const result = await press(enter);
				expect(result).toContain("Rules loaded.");
				expect(result).toContain("Invalid project settings JSON");
				expect(result).toContain("› Retry reading the file");
				expect(result).not.toContain("All launches and retries");
				expect(readFileSync(path, "utf8")).toBe("{");
				expect(await app.api.resolveLaunch({ ...data, role })).toMatchObject({
					kind: "denied",
					reason: "Invalid project settings JSON",
				});
				rmSync(path);
			} else {
				rmSync(path);
				const result = await press(homeKey, enter);
				expect(result).toContain("› Retry reading the file");
				expect(result).not.toContain("Invalid project settings JSON");
				expect(await app.api.resolveLaunch({ ...data, role })).toMatchObject({
					kind: "denied",
					reason: expect.stringContaining("Invalid project rules"),
				});
				policy([], []);
			}
			expect(await press(enter)).toContain("›   architect");
		} finally {
			rmSync(path, { force: true });
			rmSync(policyFile, { force: true });
		}
	},
);

test("rules recovery identifies access and uncertain absence, never guessing from an unknown read failure", async () => {
	const source = await import("../src/infrastructure/index.js");
	const read = vi
		.spyOn(source, "readRules")
		.mockResolvedValueOnce({ error: "unreadableRules", cause: "access" })
		.mockResolvedValueOnce({ error: "unreadableRules", cause: "uncertain" })
		.mockRejectedValueOnce(Error("sensitive"));
	try {
		const { app, data } = restrictedRoster();
		const { press, frame, size } = terminal(await app.menu(data, "en"));
		expect(frame()).toContain("Access denied.");
		expect(frame()).not.toContain("sensitive");

		expect(content((await press(enter)).split("\n")).join(" ")).toContain(
			"Cannot confirm that the file is absent.",
		);

		expect(await press(enter)).toContain("Could not read the file.");
		expect(frame()).not.toMatch(/sensitive|Access denied|No rules file/);
		expect(await press(down)).toContain("›   architect");
		expect(frame()).not.toContain("Cannot read project rules");
		expect(await press(homeKey)).toContain("› Retry reading the file");
		size.width = 104;
		size.height = 36;
		expect(frame()).toContain("Check the file and your access");
		policy([], []);
		expect(await press(enter)).toContain("Rules loaded.");
		expect(read).toHaveBeenCalledTimes(4);
	} finally {
		read.mockRestore();
		rmSync(policyFile, { force: true });
	}
});

test("rules recovery keeps a personal read error first and returns from a scrolled retry without issuing another read", async () => {
	const { app, data, file } = restrictedRoster();
	const { storage } = await import("../src/infrastructure/index.js");
	const original = storage.read;
	const reads = vi
		.spyOn(storage, "read")
		.mockImplementation(async (path) =>
			path === file ? { error: "changed" } : original(path),
		);
	writeFileSync(policyFile, "{}");
	try {
		const { frame, size, press } = terminal(
			await app.menu(data, "en"),
			104,
			36,
		);
		expect(frame()).toContain("Settings changed. Retry.");
		expect(frame()).toContain("› Retry reading the file");
		size.width = 38;
		size.height = 16;
		frame();
		const page = await press(pgDown, pgDown);
		expect(page).toContain("Enter Show focus");
		expect(await press(enter)).toContain("› Retry reading the file");
		expect(reads).toHaveBeenCalledTimes(2);
		const warning = await press(down);
		expect(warning).toContain("› Retry reading the file");
		expect(warning).toContain(".pi/agent-models.rules.json");
		policy([], []);
		size.width = 160;
		size.height = 49;
		const after = await press(enter);
		expect(content(after.split("\n")).join("")).toContain(file);
		expect(after).toContain("Rules loaded.");
		expect(after).toContain("Settings changed. Retry.");
		expect(await press(endKey)).toContain("›   writer");
		expect(frame()).toContain("Home · Retry reading the file");
		expect(await press(homeKey)).toContain("› Retry reading the file");
		reads.mockRestore();
		expect(await press(enter)).toContain("›   writer");
	} finally {
		reads.mockRestore();
		rmSync(policyFile, { force: true });
	}
});
