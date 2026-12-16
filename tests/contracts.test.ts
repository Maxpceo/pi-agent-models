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
import { registerMenu, wire } from "../src/startup/wire.js";
import { mockFacts } from "./facts.js";
import sample from "./fixtures/architect.json" with { type: "json" };

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "contract-")));
const cwd = join(sandbox, "root");
mkdirSync(join(cwd, ".pi/agents"), { recursive: true });
beforeEach(() => {
	vi.stubEnv("HOME", sandbox);
	vi.stubEnv("PI_CODING_AGENT_DIR", join(sandbox, "profile"));
});
afterEach(() => vi.unstubAllEnvs());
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
		let height = 18;
		const panel = menu.component(vi.fn(), vi.fn(), () => height);
		const frame = (width: number) => {
			const lines = panel.render(width);
			expect(lines.length).toBeLessThanOrEqual(height);
			for (const line of lines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			return lines;
		};
		const wide = frame(83);
		expect(wide[0]).toMatch(
			ru ? /^Агенты .* +.*Настройки ▾$/ : /^Agents .* +.*Settings ▾$/,
		);
		expect(visibleWidth(wide[0] ?? "")).toBe(83);
		const labels = wide.findIndex(
			(line) =>
				line.includes(ru ? "Модель" : "Model") && line.includes("Thinking"),
		);
		expect(labels).toBeGreaterThan(0);
		const col = wide[labels]?.indexOf(ru ? "Модель" : "Model") ?? -1;
		const thinking = wide[labels]?.indexOf("Thinking") ?? -1;
		const group = ru ? "Проект · Группа: strong" : "Project · Group: strong";
		const personal = ru ? "Мои настройки · Роль" : "Personal · Role";
		const owner = ru ? "Проект · Роль" : "Project · Role";
		for (const [index, [who, model, level, from, source]] of [
			["▾ strong · 2", pair.model, "low", group, group],
			["› architect", pair.model, "high ◆", group, owner],
			["code-reviewer", "demo/beta ◆", "low", personal, group],
		].entries()) {
			const row = labels + 1 + index * 2;
			expect(wide[row]?.slice(0, col).trim()).toBe(who);
			expect(wide[row]?.slice(col, thinking).trimEnd()).toBe(model);
			expect(wide[row]?.slice(thinking)).toBe(level);
			expect(wide[row + 1]?.slice(col, thinking).trimEnd()).toBe(from);
			expect(wide[row + 1]?.slice(thinking)).toBe(source);
		}
		expect(wide[labels + 3]).toMatch(/^ {2}› architect/);
		expect(wide[labels + 7]?.trim()).toBe(
			ru ? "Без группы · 1" : "Ungrouped · 1",
		);
		expect(wide.at(-2)).toMatch(/^─+$/);
		await panel.handleInput("\x1b[B");
		const narrow = frame(38);
		const at = narrow.indexOf("  › code-reviewer");
		expect(at).toBeGreaterThan(0);
		expect(narrow[at + 1]).toMatch(/^demo\/beta ◆ +Thinking: low$/);
		expect(narrow[at + 2]).toMatch(
			ru
				? /^Личное · Роль +Проект · strong$/
				: /^Personal · Role +Project · strong$/,
		);
		for (height of [7, 12, 27])
			for (const width of [8, 24, 37, 38, 60, 72, 83, 120]) frame(width);
		expect(frame(83).join("\n")).toContain("› code-reviewer");
		await panel.handleInput("\x1b[D");
		expect(frame(83).join("\n")).toMatch(/› ▸ strong · 2 +demo\/alpha +low/);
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
	expect(visibleWidth(row.slice(0, row.indexOf(model)))).toBe(21);
	expect(visibleWidth(row.slice(0, row.indexOf("low")))).toBe(53);
	panel.handleInput(`${"x".repeat(60)}-last${name}`);
	const line =
		panel.render(38).find((line) => line.startsWith("Search:")) ?? "";
	expect(line).toMatch(/…x+-lastcafe\u0301 +Ctrl\+U Clear$/);
	expect(visibleWidth(line)).toBe(38);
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
			const lines = panel.render(width);
			expect(lines.length).toBeLessThanOrEqual(height);
			for (const line of lines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			const text = lines.join("\n");
			expect(text.match(/›/g)).toHaveLength(1);
			expect(text).toContain(lang === "ru" ? "Поиск: wri" : "Search: wri");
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
	expect(panel.render(83)[0]).toMatch(/^Agent +Model +Thinking$/);
	height = 11;
	const lines = panel.render(83);
	expect(lines).toHaveLength(height);
	expect(lines.join("\n")).toContain("second");
	expect(lines.join("\n")).not.toContain("──");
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
		const lines = menu.component(vi.fn(), vi.fn()).render(48);
		expect(lines).toContain(
			`  ${ru ? "Проект · Группа" : "Project · Group"}: ${group}`,
		);
		expect(lines).toContain(`  ${ru ? "Проект" : "Project"} · ${owner} · Pi`);
	},
);

test("long selected model keeps its check and cursor when scrolled without color", async () => {
	const id = `demo/${"x".repeat(410)}-last`;
	const app = wire(mockFacts({ model: id, thinking: "off" }), async () => [id]);
	const menu = await app.menu(
		{
			...input,
			assignments: { personal: { roles: { architect: { model: id } } } },
		},
		"en",
	);
	let height = 12;
	const panel = menu.component(vi.fn(), vi.fn(), () => height);
	for (const key of ["\r", "m"]) await panel.handleInput(key);
	for (const offset of [0, 1, 20]) {
		for (let i = 0; i < offset; i++) await panel.handleInput("\x1b[C");
		for (height of [5, 12]) {
			const frame = panel.render(38);
			expect(frame.length).toBeLessThanOrEqual(height);
			const text = frame.join("");
			expect(text.match(/›/g)).toHaveLength(1);
			expect(text.match(/✓/g)).toHaveLength(1);
			expect(text).toContain("←→ Scroll name");
			expect(frame.at(-1)).toContain("Esc Back");
			if (offset === 0) expect(text).toContain("› demo/");
			if (offset === 20) expect(text).toContain("-last ✓");
		}
	}
	height = 5;
	await panel.handleInput(`${"x".repeat(60)}-last`);
	expect(panel.render(38)[0]).toMatch(/^Search: …x+-last +Ctrl\+U Clear$/);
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
		const plain = menu.component(vi.fn(), vi.fn(), () => 18);
		for (const width of [83, 38]) {
			const lines = screen.render(width);
			expect(lines.map(stripVTControlCharacters)).toEqual(plain.render(width));
			for (const line of lines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
		const styled = screen.render(83).join("\n");
		expect(styled).toContain("\x1b[33m\x1b[1m▾ strong · 1");
		expect(styled).toContain("\x1b[44m\x1b[35m\x1b[1m  › architect");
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
			const wide = panel.render(83).join("\n");
			expect(wide).toContain(
				`\x1b[90m${ru ? "Проект · Группа: strong" : "Project · Group: strong"}`,
			);
			expect(wide).toContain(
				`\x1b[34m${ru ? "Эта сессия · Роль" : "Session · Role"}`,
			);
			expect(wide).toContain(
				`\x1b[32m${ru ? "Мои настройки · Роль" : "Personal · Role"}`,
			);
			const narrow = panel.render(38).join("\n");
			expect(narrow).toContain(
				`\x1b[34m${ru ? "Сессия · Роль" : "Session · Role"}`,
			);
			expect(narrow).toContain(
				`\x1b[90m${ru ? "Проект · strong" : "Project · strong"}`,
			);
			const plain = panel.render(38).map(stripVTControlCharacters);
			expect(plain[plain.indexOf("  › architect") + 2]).toBe(
				ru
					? "Сессия · Роль       Проект · Роль"
					: "Session · Role      Project · Role",
			);
			await panel.handleInput("\r");
			const card = panel.render(83).join("\n");
			expect(card).toContain(`\x1b[35m\x1b[1m${ru ? "Сейчас" : "Current"}`);
			expect(card).not.toContain(ru ? "После сохранения" : "After saving");
			expect(card).toContain(`\x1b[35m\x1b[1m› ${ru ? "Модель" : "Model"}`);
			await panel.handleInput("t");
			await panel.handleInput("\r");
			expect(panel.render(83).join("\n")).toContain(
				`\x1b[32m\x1b[1m${ru ? "После сохранения" : "After saving"}`,
			);
		}
		expect(theme.fg).toHaveBeenCalledWith("warning", " ◆");
		expect(theme.bg).toHaveBeenCalledWith(
			"selectedBg",
			expect.stringContaining("architect"),
		);
		expect(theme.fg).toHaveBeenCalledWith(
			"muted",
			expect.stringContaining("Project · Group: strong"),
		);
		expect(theme.fg).toHaveBeenCalledWith(
			"warning",
			expect.stringContaining("Launch not verified"),
		);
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
		expect(screen.render(38).join(" ")).toContain("Loading");
		await vi.waitFor(() =>
			expect(screen.render(38)).toContain("Model: demo/alpha"),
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
			expect(screen.render(38)).toContain("  › architect"),
		);
		screen.handleInput?.("\x1b[B");
		screen.handleInput?.("\x1b[B");
		const lines = screen.render(38);
		expect(lines.length).toBeLessThanOrEqual(17);
		expect(lines).toContain("▾ strong · 3");
		expect(lines).toContain("  › third");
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
		expect(menu.component(vi.fn(), vi.fn()).render(38)).toContain(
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
		const wide = compact.render(83);
		expect(wide).toHaveLength(7);
		expect(wide.join("\n")).toContain("Invalid description: broken.md");
		expect(wide.join("\n")).toContain("Search: arch");
		expect(wide.join("\n").match(/Launch not verified/g)).toHaveLength(2);
		expect(wide).toContainEqual(
			expect.stringMatching(/^▾ strong · 1 \/ 1 +demo\/alpha +low$/),
		);
		expect(wide).toContainEqual(
			expect.stringMatching(/^ {2}› architect +demo\/alpha +high ◆$/),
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
			expect(single.render(38)).toContain(owner);
			single.handleInput("\r");
			expect(single.render(38)).toContain(owner);
			const screen = (await wire().menu(list, lang)).component(
				vi.fn(),
				vi.fn(),
				() => 30,
			);
			const lines = screen.render(38);
			expect(lines).toContain(
				`${lang === "ru" ? "Ошибка описания" : "Invalid description"}: broken.md`,
			);
			expect(lines).toContain("  › architect");
			const warning =
				lang === "ru" ? "Запуск не подтверждён" : "Launch not verified";
			expect.soft(lines.filter((line) => line === warning)).toHaveLength(2);
			screen.handleInput("\r");
			expect(screen.render(38)).toContain(warning);
		}
		const unsafe = join(dir, "a\nb.md");
		writeFileSync(unsafe, "broken");
		const notices = (await wire().menu(list, "en"))
			.component(vi.fn(), vi.fn())
			.render(38);
		expect.soft(notices).toContain("Invalid description: a?b.md");
		rmSync(unsafe);
		for (let i = 0; i < 20; i++)
			writeFileSync(join(dir, `invalid-${i}-${"x".repeat(60)}.md`), "bad");
		const crowded = (await wire().menu(list, "en"))
			.component(vi.fn(), vi.fn(), () => 20)
			.render(38);
		const crowdedWide = (await wire().menu(list, "en")).component(
			vi.fn(),
			vi.fn(),
			() => 10,
		);
		crowdedWide.handleInput("arch");
		const top = crowdedWide.render(83).slice(0, 3);
		expect(top[0]).toContain("Search: arch");
		expect(top[1]).toContain("Invalid description: broken.md");
		expect(top[1]).toContain("Hidden: 20");
		expect(top[2]).toMatch(/^Agent +Model +Thinking$/);
		expect(crowded.length).toBeLessThanOrEqual(20);
		expect(crowded).toContain("▾ strong · 1");
		expect(crowded).toContain("  › architect");
		expect(crowded.join(" ")).toContain("Invalid description");
		expect(crowded[0]).toMatch(/^Agents · Next launch +⚙ Tab Settings ▾$/);
		for (const lang of ["en", "ru"] as const) {
			const screen = (await wire().menu(list, lang)).component(
				vi.fn(),
				vi.fn(),
				() => 17,
			);
			screen.handleInput("arch");
			const lines = screen.render(38);
			expect(lines).toContainEqual(
				expect.stringMatching(
					lang === "ru"
						? /^Поиск: arch +Ctrl\+U Очистить$/
						: /^Search: arch +Ctrl\+U Clear$/,
				),
			);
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
			expect(lines).toContain("  › architect");
			expect(lines.length).toBeLessThanOrEqual(17);
			screen.handleInput("\x15");
			expect(screen.render(38)).toContain("▾ strong · 1");
			const narrow = (await wire().menu(list, lang))
				.component(vi.fn(), vi.fn(), () => 25)
				.render(18);
			const visible = narrow.filter((line) =>
				line.startsWith(lang === "ru" ? "Ошибка" : "Invalid"),
			).length;
			expect
				.soft(
					narrow.some(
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
			expect(card.render(38)).toContain(`${conflict}: architect`);
			const mixed = await wire().menu(list, lang);
			for (const height of [12, 13, 14, 15, 16]) {
				const screen = mixed.component(vi.fn(), vi.fn(), () => height);
				for (const query of ["", "rev"]) {
					if (query) screen.handleInput(query);
					const lines = screen.render(38);
					const text = lines.join("\n");
					expect.soft(text).toContain(conflict);
					expect.soft(text).toContain("› review");
					if (query)
						expect
							.soft(text)
							.toContain(lang === "ru" ? "Поиск: rev" : "Search: rev");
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
			const short = (await wire().menu(list, lang))
				.component(vi.fn(), vi.fn(), () => 12)
				.render(38);
			expect
				.soft(short[1])
				.toContain(lang === "ru" ? "Конфликт имён" : "Name conflict");
			expect(short[2]).toBe("▾ strong · 1");
			expect(short).toContain("  › review");
			expect(short.length).toBeLessThanOrEqual(12);
			const lines = (await wire().menu(list, lang))
				.component(vi.fn(), vi.fn(), () => 17)
				.render(38);
			expect(lines.length).toBeLessThanOrEqual(17);
			expect
				.soft(lines)
				.toContain(
					`${lang === "ru" ? "Конфликт имён" : "Name conflict"}: architect`,
				);
			expect(lines).toContain("▾ strong · 1");
			expect(lines).toContain("  › review");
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
		const lines = () => screen.render(38);
		const initial = lines();
		expect(initial).toContain("▾ strong · 2");
		expect(initial.at(-1)).toContain(ru ? "Esc Закрыть" : "Esc Close");
		expect(initial).toContain(ru ? "Без группы · 1" : "Ungrouped · 1");
		expect(initial.indexOf("▾ strong · 2")).toBeLessThan(
			initial.indexOf("  › architect"),
		);
		expect(initial.filter((x) => x.includes(" ◆"))).toEqual([
			"demo/alpha          Thinking: high ◆",
			"demo/beta ◆         Thinking: low",
		]);
		screen.handleInput("\x1b[B");
		screen.handleInput("\r");
		expect(lines()).toContain(`${ru ? "Агент" : "Agent"}: Code-Review`);
		screen.handleInput("\x1b");
		screen.handleInput("\x1b[A");
		expect(lines()).toEqual(initial);
		for (const key of "rev co") screen.handleInput(key);
		expect(lines()).toContain("▾ strong · 1 / 2");
		expect(lines()).toContain("  › Code-Review");
		expect(lines().join(" ")).not.toContain(role);
		expect(lines()).toContain("demo/alpha          Thinking: low");
		screen.handleInput("\r");
		expect(lines()).toContain(`${ru ? "Агент" : "Agent"}: Code-Review`);
		screen.handleInput("\x1b");
		expect(lines()).toContain("▾ strong · 1 / 2");
		screen.handleInput("z");
		expect(lines()).toContain(ru ? "Нет совпадений" : "No matches");
		screen.handleInput("\x7f");
		expect(lines()).toContain("  › Code-Review");
		screen.handleInput("\x15");
		expect(lines()).toEqual(initial);
		screen.handleInput("\x1b");
		expect(close).toHaveBeenCalledOnce();
		const empty = await menu({ ...request, catalog: {} }, lang);
		expect(empty.component(vi.fn(), vi.fn()).render(38)).toContain(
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
			expect(view.component(vi.fn(), vi.fn()).render(38)).toContain(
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
		const lines = view.component(vi.fn(), vi.fn()).render(38);
		expect.soft(lines.indexOf(warning)).toBeGreaterThan(0);
		expect(lines.indexOf(warning)).toBeLessThan(lines.indexOf("  › architect"));
		expect(lines.slice(lines.indexOf("  › architect"))).not.toContain(warning);
		const scope = ru ? "Проект" : "Project";
		expect(lines).toContain(`  ${scope} · ${ru ? "Группа" : "Group"}: ${name}`);
		expect(lines).toContain(`  ${scope} · ${name}`);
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
		const lines = view.component(vi.fn(), vi.fn()).render(38);
		const at = lines.indexOf(`  › ${role}`);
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
			.filter((x) => x.includes(" ◆")),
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
			screen.handleInput("z");
			expect(screen.render(38)).toContain(hint);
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
		const lines = screen.render(38);
		expect(lines).toContainEqual(
			expect.stringMatching(
				lang === "ru"
					? /^Поиск: a +Ctrl\+U Очистить$/
					: /^Search: a +Ctrl\+U Clear$/,
			),
		);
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
			const lines = screen.render(38);
			expect(lines).toContain(
				lang === "ru" ? "Модель: demo/alpha" : "Model: demo/alpha",
			);
			expect
				.soft(lines.filter((line) => line.endsWith("… · Pi")))
				.toHaveLength(details ? 1 : 2);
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
			const lines = screen.render(38);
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
			expect.soft(lines).toContain("Thinking: high");
			expect
				.soft(lines)
				.toContain(
					lang === "ru" ? "Запуск не подтверждён" : "Launch not verified",
				);
			expect.soft(lines.at(-1)).toContain("Esc");
			if (!details)
				expect
					.soft(
						lines.some((x) => x.startsWith("▾ team-") && x.endsWith("… · 1")),
					)
					.toBe(true);
		}
	},
);
test.each(["設計".repeat(13), "កាា".repeat(15), "🧑‍🎨".repeat(26)])(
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
			const lines = screen.render(38);
			expect(lines.length).toBeLessThanOrEqual(17);
			for (const line of lines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(38);
			expect(lines.join("")).toContain(
				`${key === "\r" ? "Agent:" : "›"} ${wide}`,
			);
			if (key !== "\r")
				expect(lines).toContain(
					key === wide ? "▾ strong · 1 / 2" : "▾ strong · 2",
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
		const lines = screen.render(38);
		expect(lines.length).toBeLessThanOrEqual(height);
		expect(lines).toContain("▾ strong · 1");
		expect(lines).toContain(`  › ${role}`);
		expect(lines.filter((line) => line === warning)).toHaveLength(2);
		expect(lines.filter((line) => line === group)).toHaveLength(3);
		expect(lines).toContain("Thinking: low");
		expect(lines).toContain("Thinking: high ◆");
		expect(lines).toContain(owner);
		expect(lines.at(-1)).toContain(ru ? "Esc Закрыть" : "Esc Close");
		expect(lines.join("")).toMatch(/demo\/x+…/);
		for (const line of lines)
			expect(visibleWidth(line)).toBeLessThanOrEqual(38);
		screen.handleInput("\r");
		for (height of [17, 10]) {
			const card = screen.render(38);
			expect(card.length).toBeLessThanOrEqual(height);
			expect(card).toContain(`${ru ? "Агент" : "Agent"}: ${role}`);
			expect(card).toContain(group);
			expect(card).toContain("Thinking: high");
			expect(card).toContain(owner);
			expect(card).toContain(warning);
			expect(card.at(-1)).toBe(ru ? "Esc Назад" : "Esc Back");
			if (height === 17) expect(card.join("")).toContain(model);
			else expect(card.join("")).toMatch(/demo\/x+…/);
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
	const lines = screen.render(38);
	expect(lines).toHaveLength(12);
	expect(lines).toContain("▾ strong · 1");
	expect(lines).toContain(`  › ${role}`);
});
test("backspace removes the entire last displayed character", async () => {
	const { role, ...base } = input;
	const screen = (await example.menu(base, "en")).component(vi.fn(), vi.fn());
	for (const symbol of ["👨‍💻", "e\u0301"]) {
		screen.handleInput(`arch${symbol}`);
		screen.handleInput("\x7f");
		expect
			.soft(screen.render(38))
			.toContain("Search: arch              Ctrl+U Clear");
		expect.soft(screen.render(38)).toContain(`  › ${role}`);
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
	expect(screen.render(38)).toContain("  › architect");
	screen.handleInput("\x1b[B");
	screen.handleInput("\x1b[B");
	expect(screen.render(38)).toContain("▾ strong · 3");
	expect(screen.render(38)).toContain("  › third");
	screen.handleInput("\r");
	expect(screen.render(38)).toContain("Agent: third");
	screen.handleInput("\x1b");
	expect(screen.render(38)).toContain("  › third");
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
				const lines = card.render(38);
				const text = lines.join("");
				for (const expected of [
					"architect",
					"demo/alpha",
					ru ? "Проект · Группа: strong" : "Project · Group: strong",
					"Thinking: high",
					reason,
					...(Array.isArray(fix) ? fix : [fix]),
				])
					expect(text).toContain(expected);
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
	expect(screen.render(38)).toHaveLength(7);
	expect(screen.render(38).at(-1)).toContain("Esc Close");
	screen.handleInput("\r");
	expect(screen.render(38).at(-1)).toBe("Esc Back");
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
			expect(card.render(38)).toContain(reason);
			card.handleInput("\r");
			const lines = card.render(38);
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
				const lines = screen.render(38);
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
				const lines = screen.render(38);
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
					const lines = screen.render(width);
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
			expect(screen.render(38)).toEqual([]);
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
		const lines = screen.render(38);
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
		for (const key of ["m", "\r", "s"]) await screen.handleInput(key);
		expect(screen.render(80).join("\n")).toContain("Saved");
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
		const reset = await open();
		await reset.handleInput("r");
		await reset.handleInput("s");
		expect(read().roles).toEqual({ hidden: { model: "pi" } });
		const hidden = (
			await app.menu(
				{ ...request, role: "hidden", catalog: { hidden: null } },
				"en",
			)
		).component(vi.fn(), vi.fn());
		for (const k of ["\r", "r", "s"]) await hidden.handleInput(k);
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
			return screen.render(100).join("\n");
		};
		await keys(group ? "g" : "\r");
		return keys;
	};
	return { file, app, card, profile, backup: `${file}.bak` };
}
const selectBeta = ["m", "\x1b[B", "\r"];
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
				panel.render(38);
			}
			const text = panel.render(38).join("\n");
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
	expect(await edit(enter, down, down, down, enter)).toContain(
		"› Model: Follow Pi",
	);
	const draft = await edit(down, enter, enter);
	expect(draft).toContain("› Thinking: off");
	expect(draft).toMatch(
		/After saving\nModel: demo\/alpha +Personal · Role · Pi\nThinking: off +Personal · Role/,
	);
	expect(await edit(down, down)).toContain("› s Save changes");
	expect(existsSync(file)).toBe(false);
	expect(await edit(enter)).toContain("Saved · My settings");
	const read = () => JSON.parse(readFileSync(file, "utf8")).roles.architect;
	expect(read()).toEqual({ model: "pi", thinking: "off" });
	expect(await edit(enter, down, enter)).toMatch(
		/After saving\nModel: demo\/alpha +Project · Group: strong\nThinking: off +Personal · Role/,
	);
	await edit(down, down, down, enter);
	expect(read()).toEqual({ thinking: "off" });
	expect(await edit(down, down, enter)).toMatch(
		/After saving\nModel: demo\/alpha +Project · Group: strong\nThinking: high +Project · Role/,
	);
	await edit(up, down, down, enter);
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
		expect(await edit(down, down, down, down, enter)).toContain(
			"› Remove override · architect",
		);
		expect(await edit(esc)).toContain("› Reset a member");
		const draft = await edit(enter, enter);
		expect(draft).toContain("› Reset a member");
		expect(draft).toContain(
			"After saving · architect\nModel: demo/alpha · Project · Group: strong",
		);
		expect(draft).toContain("Current\nModel: demo/alpha · Project · Role");
		expect(draft).toContain("Remove project role override · Model: demo/alpha");
		expect(draft).toContain("Thinking: high ◆ · Personal · Role");
		expect(await edit(down, enter)).toContain("Enter Save changes");
		expect(await edit(esc)).toContain("› s Save changes");
		expect(readFileSync(path, "utf8")).toBe(original);
		expect(await edit(enter, enter)).toContain("Saved · Project settings");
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
		const lines = panel.render(width);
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
			if (frame.includes("› ↑↓")) expect(await key(enter)).toBe(frame);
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
	await traverse(down, "› Save disabled");
	await key(enter);
	await key("s");
	expect(existsSync(file)).toBe(false);
	width = 83;
	await traverse(up, "› Model");
	expect(await key(esc)).toContain("1 / 15");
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
				const view = panel.render(width);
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
			expect(levels).toContain("› off");
			expect(levels).toContain(
				lang === "ru"
					? "Enter Применить · Esc Назад"
					: "Enter Apply · Esc Back",
			);
			expect(await key(esc, up)).toContain(model);
			expect(card).toContain(model);
			for (const hint of ["↑↓", "Enter", "Esc"]) expect(card).toContain(hint);
			expect(await key(enter)).toContain(picker);
			expect(await key(esc)).toContain(model);
			expect(await key(down, enter)).toContain("› off");
			expect(await key(enter)).toContain("› Thinking: off");
			expect(await key(up, enter)).toContain(picker);
			expect(await key(esc, esc)).toContain(group ? "› ▾ strong" : "› writer");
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
		for (const key of ["\r", "p", "\x1b[B", "\r", ...selectBeta, "s"]) {
			await screen.handleInput?.(key);
			view();
		}
		expect(view()).toContain(path);
		expect(view()).toContain("Enter Save changes");
		terminal.columns = 35;
		await screen.handleInput?.("\r");
		expect(existsSync(path)).toBe(false);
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
				screen.render(88);
			}
			return screen.render(88).join("\n");
		};
		const enter = "\r",
			down = "\x1b[B",
			esc = "\x1b";
		const save = lang === "ru" ? "Enter Сохранить" : "Enter Save";
		const review = lang === "ru" ? "Enter Проверить" : "Enter Review";
		expect(await press(enter, ...selectBeta, down, down)).toContain(
			lang === "ru" ? "› Снять оба" : "› Reset both",
		);
		await screen.handleInput(down);
		await screen.handleInput(enter);
		expect(existsSync(file)).toBe(false);
		const personal = await press();
		expect(personal).toContain(save);
		expect(personal).not.toContain(review);
		const project = await press(
			esc,
			enter,
			"p",
			down,
			enter,
			...selectBeta,
			down,
			down,
			down,
		);
		expect(project).toContain(review);
		expect(project).not.toContain(save);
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
		let height = initialHeight;
		const screen = (await app.menu({ ...input, cwd: sub }, "en")).component(
			vi.fn(),
			vi.fn(),
			() => height,
		);
		const press = async (...keys: string[]) => {
			let view = "";
			for (const key of keys) {
				await screen.handleInput(key);
				const lines = screen.render(35);
				expect(lines.length).toBeLessThanOrEqual(height);
				view = lines.join("");
			}
			return view;
		};
		const down = "\x1b[B",
			enter = "\r",
			esc = "\x1b";
		const clipped = await press(enter, "p", down, enter, ...selectBeta, "s");
		expect(clipped).not.toContain(path);
		await press(enter);
		expect(existsSync(path)).toBe(false);
		expect(clipped).toContain("Enlarge");
		expect(clipped).not.toContain("Enter Save");
		await press(down, "s", enter);
		expect(existsSync(path)).toBe(false);
		height = 50;
		expect(await press(esc)).toContain("demo/beta");
		const full = await press("s");
		for (const text of [
			path,
			"Git may show",
			"after publication",
			"Enter Save",
		])
			expect(full).toContain(text);
		height = initialHeight;
		await press(enter);
		expect(existsSync(path)).toBe(false);
		height = 50;
		expect(await press(esc, "s", enter)).toContain("Saved · Project settings");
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
		expect(await screen("s")).toContain(reason);
		expect(await screen()).toContain("architect");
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
	expect(kept).toContain("code-reviewer\nModel: demo/alpha ◆");
	expect(kept).toContain("Model: demo/beta");
	expect(existsSync(file)).toBe(false);
	expect(await edit("u", "\x1b[B", "\r", "s")).toContain("Saved · My settings");
	expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
		version: 1,
		roles: { architect: { thinking: "high" } },
		groups: { strong: { model: "demo/beta", thinking: "low" } },
	});
	await edit("m", "\x1b[A", "\r", "s");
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
	const blocked = await edit(...selectBeta, "s");
	expect(blocked).toContain("code-reviewer\nModel: demo/beta");
	expect(blocked).toContain("Thinking: max");
	expect(blocked).toContain("Choose a supported level: off, low, high");
	expect(blocked).toContain("Save disabled");
	expect(existsSync(file)).toBe(false);
	const repaired = await edit("t", "\x1b[B", "\x1b[B", "\r", "s");
	expect(repaired).toContain("Saved");
	expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
		version: 1,
		roles: {},
		groups: { strong: { model: "demo/beta", thinking: "high" } },
	});
});
test("two cards: conflict, access refusal and lost reply keep the draft, retry rereads without rotating a second time", async () => {
	const { file, backup, app, card } = editing();
	const original = JSON.stringify({
		...emptyPersonal,
		roles: { architect: { model: "pi" } },
	});
	writeFileSync(file, original);
	const one = await card(),
		two = await card();
	await one(...selectBeta);
	await two("r");
	chmodSync(file, 0o400);
	try {
		const refusal = await one("s");
		expect(refusal).toContain("No write access");
		expect(refusal).toContain("My settings");
		expect(refusal).toContain("After saving\nModel: demo/beta");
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
		expect(await one("s")).toContain("Save not confirmed");
		expect(await app.api.resolveLaunch(input)).toMatchObject({
			model: { source: "role", value: "demo/beta" },
		});
		expect(await one("s")).toContain("Saved · My settings");
		expect(writes).toHaveBeenCalledTimes(1);
		expect(readFileSync(backup, "utf8")).toBe(original);
		const bytes = readFileSync(file);
		const question = await two("s");
		for (const label of [
			"My settings",
			"Agent: architect",
			"Model",
			"Already saved: demo/beta",
			"My draft: Remove override",
		])
			expect(question).toContain(label);
		expect(readFileSync(file)).toEqual(bytes);
		await two("\x1b");
		expect(readFileSync(file)).toEqual(bytes);
		expect((await two()).split("After saving")[1]).toContain(
			"Project · Group: strong",
		);
		expect(await app.api.resolveLaunch(input)).toMatchObject({
			model: { value: "demo/beta" },
		});
	} finally {
		writes.mockRestore();
	}
});
test("validation under lock includes independent edits and fresh dependencies; refused drafts remain repairable", async () => {
	const { file, card, app } = editing();
	const edit = await card();
	const field = (value: string, source: string) =>
		`${value.padEnd(100 - source.length)}${source}`;
	expect(await edit(...selectBeta)).toContain(
		[
			"Current",
			field("Model: demo/alpha", "Project · Group: strong"),
			field("Thinking: high", "Project · Role"),
			"Where to save changes?",
			"  My settings · p",
			"Only me in this project · until reset",
			"› Model: demo/beta · m",
			"  Thinking: Not set · t",
			"  Reset both · r",
			"Changes not saved yet",
			"After saving",
			field("Model: demo/beta", "Personal · Role"),
			field("Thinking: high", "Project · Role"),
		].join("\n"),
	);
	const invalid = JSON.stringify({ ...emptyPersonal, version: 0 });
	writeFileSync(file, invalid);
	expect(await edit("s")).toContain("Unsupported personal settings version");
	expect(readFileSync(file, "utf8")).toBe(invalid);
	const incoming = JSON.stringify({
		...emptyPersonal,
		groups: { strong: { model: "demo/extended", thinking: "max" } },
	});
	writeFileSync(file, incoming);
	const blocked = await edit("s");
	expect(blocked).toContain("Incompatible Thinking");
	expect(blocked).toContain("After saving\nModel: demo/beta");
	expect(blocked).toContain("Save disabled");
	expect(readFileSync(file, "utf8")).toBe(incoming);
	expect(await app.api.resolveLaunch(input)).toMatchObject({
		kind: "allowed",
		model: { value: "demo/extended" },
		thinking: { value: "max" },
	});
	expect(await edit("t", "\x1b[B", "\x1b[B", "\r", "s")).toContain("Saved");
	expect(await app.api.resolveLaunch(input)).toMatchObject({
		kind: "allowed",
		model: { value: "demo/beta" },
		thinking: { value: "high" },
	});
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
	expect(panel.render(38)).toContain("Group: strong");
	for (let i = 0; i < 30; i++) await panel.handleInput("\x1b[B");
	expect(panel.render(38)).toContain("code-reviewer");
	await panel.handleInput("\x1b[A");
	await panel.handleInput("\x1b");
	expect(panel.render(38).join(" ")).toContain("1 / 2");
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
	const refusal = await edit("s");
	expect(refusal).toContain("Conflicting edit");
	expect(refusal).toContain("After saving\nModel: demo/beta");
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
		"\x1b",
		"\x1b[B",
	])
		await screen.handleInput(key);
	const rows = screen.render(80).join("\n");
	expect(rows).toContain("Search: arch");
	expect(rows).toMatch(
		/▾ strong · 1 \/ 2 +demo\/beta +low\n +Personal · Group: strong +Project · Group: strong/,
	);
	expect(rows).toMatch(
		/› architect +demo\/beta +high ◆\n +Personal · Group: strong +Project · Role/,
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
			await edit(model ? "m" : "t", ...Array(4).fill("\x1b[B"), "\r", "s"),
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

test("save rechecks a newly incompatible member despite a valid group header without rotating files", async () => {
	const { card, file, backup } = editing();
	const group = { strong: { model: "demo/extended", thinking: "low" } };
	writeFileSync(file, JSON.stringify({ ...emptyPersonal, groups: group }));
	writeFileSync(backup, "untouched");
	const edit = await card(
		{ ...input, catalog: { architect: "strong", "code-reviewer": "strong" } },
		true,
	);
	expect(await edit(...selectBeta)).toContain("s Save");
	const other = JSON.stringify({
		version: 1,
		groups: group,
		roles: { "code-reviewer": { thinking: "max" } },
	});
	writeFileSync(file, other);
	const refusal = await edit("s");
	expect(refusal).toMatch(
		/After saving\nModel: demo\/beta +Personal · Group: strong\nThinking: low +Personal · Group: strong\nAfter saving · architect/,
	);
	expect(refusal).toContain(
		"code-reviewer\nModel: demo/beta · Personal · Group: strong\nThinking: max ◆ · Personal · Role\nIncompatible Thinking",
	);
	expect(refusal.match(/^Current$/gm)).toHaveLength(1);
	expect(refusal).not.toContain("Unchanged");
	expect((await edit("t", "\r")).match(/^Current$/gm)).toHaveLength(1);
	expect(refusal).toContain("Save disabled");
	expect(readFileSync(file, "utf8")).toBe(other);
	expect(readFileSync(backup, "utf8")).toBe("untouched");
});

test("busy feedback, retryable verification and a confirmed save survive an unsuccessful refresh", async () => {
	const { file } = editing();
	let failure = false;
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
			.mockRejectedValueOnce(Error()),
	);
	const screen = (await app.menu(input, "en")).component(vi.fn(), vi.fn());
	const show = () => screen.render(80).join("\n");
	for (const key of ["\r", ...selectBeta]) await screen.handleInput(key);
	failure = true;
	const pending = screen.handleInput("s");
	screen.handleInput("s");
	const during = show();
	await pending;
	expect(during).toContain("Working");
	expect(show()).toContain("Child verification failed");
	expect(show()).toContain("s Save");
	expect(show()).toContain("After saving\nModel: demo/beta");
	expect(existsSync(file)).toBe(false);
	failure = false;
	await screen.handleInput("s");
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
	const shown = screen.render(80).join("\n");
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
	const review = await edit("u", "\r", "s");
	expect(review).toContain(
		"architect\nModel: demo/alpha · Personal · Group: strong\nThinking: high · Personal · Group: strong",
	);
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
		const view = await edit("p", "\x1b[B", "\r", ...selectBeta, "s");
		expect(view).toContain("Model denied");
		expect(view).toMatch(/After saving\nModel: demo\/alpha +Personal · Role/);
		expect(view).toContain("Save disabled");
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
		let height = 4;
		const screen = (await app.menu(input, lang)).component(
			vi.fn(),
			vi.fn(),
			() => height,
		);
		async function press(...keys: string[]) {
			let view: string[] = [];
			for (const key of keys) {
				await screen.handleInput(key);
				view = screen.render(38);
				expect(view.length).toBeLessThanOrEqual(height);
			}
			return view.join("\n");
		}
		const scope = await press(enter, ...selectBeta, "p", down);
		expect(scope).toContain(
			ru ? "› Общие настройки проекта" : "› Project settings",
		);
		const discard = await press(enter, down);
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
		expect(screen.render(38).join("\n")).toContain(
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
		const view = () => screen.render(38).join("");
		const confirm =
			lang === "ru" ? "Enter Сохранить изменения" : "Enter Save changes";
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
			await press("\x1b[B", "\r");
			expect(existsSync(path)).toBe(false);
			height = 30;
			const full = screen.render(38).length;
			height = full - 8;
			expect(view()).toContain(path);
			expect(view()).not.toContain(confirm);
			await press(...Array(40).fill("\x1b[B"), "\r");
			expect(view()).not.toContain(confirm);
			await press("\r");
			expect(existsSync(path)).toBe(false);
			height = full - 2;
			const top = view();
			expect(top).toContain(path);
			expect(top).toContain(imported);
			expect(top).not.toContain(confirm);
			await press("\r");
			expect(existsSync(path)).toBe(false);
			await press("\x1b[B");
			expect(view()).not.toBe(top);
			expect(view()).toContain(path);
			expect(view()).toContain(imported);
			expect(view()).toContain(confirm);
			await press("\r");
			expect(JSON.parse(readFileSync(path, "utf8")).roles).toEqual({
				architect: { model: "demo/beta", thinking: "high" },
				other: { model: "demo/alpha" },
			});
			height = 30;
			await press("r", "s");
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
		const refused = await edit("s");
		expect(refused).toContain("Invalid project settings JSON");
		expect(refused.replaceAll("\n", "")).toContain(`${path}:3`);
		expect(refused).toContain("After saving\nModel: demo/beta");
		expect(refused).toContain("s Save");
		expect(existsSync(file)).toBe(false);
		writeFileSync(path, source);
		expect(await edit("s")).toContain("Saved · My settings");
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
		const refusal = await edit("s", "\r");
		expect(reads.mock.calls.filter(([file]) => file === path)).toHaveLength(3);
		expect(refusal).toContain("Project settings changed during read");
		expect(refusal.replaceAll("\n", "")).toContain(path);
		expect(refusal).toContain("After saving\nModel: demo/beta");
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
		const view = await edit("p", "\x1b[B", "\r", ...selectBeta, "s", "\r");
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
			const view = screen.render(38).join("");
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
		const shown = screen.render(100).join("\n");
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
		expect(screen.render(38).join("")).toContain(`${path}:3`);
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
			const shown = screen.render(38).join("");
			expect(shown).toContain("Invalid project settings JSON");
			expect(shown).toContain(`${path}:3`);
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
				expect(confirm).toContain("› Keep editing");
				expect(await edit(stay)).toContain("After saving\nModel: demo/beta");
			}
			const switched = await edit("p", down, enter, down, enter);
			expect(switched).toContain(group ? "Group: strong" : "Agent: architect");
			expect(switched).toContain("Current\nModel: demo/alpha");
			expect(switched).toContain("› Project settings · p");
			expect(switched).not.toContain("After saving");
			expect(switched).not.toContain("demo/beta");
			expect(switched).toContain("Save disabled");
			const review = await edit("m", enter, "s");
			expect(review).toContain("Git may show this file as changed.");
			expect(review).toContain(path);
			expect(review).toContain("after publication");
			await edit(esc);
			expect(existsSync(path)).toBe(false);
			expect(await edit("s", enter)).toContain("Saved · Project settings");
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
		const a = await card(),
			b = await card();
		await a(...shared, ...selectBeta);
		await b(...shared, "m", enter);
		chmodSync(path, 0o400);
		const refusal = await a("s", enter);
		expect(refusal).toContain("No write access");
		expect(refusal).toContain("Project settings");
		expect(refusal).toContain("After saving\nModel: demo/beta");
		chmodSync(path, 0o600);
		expect(readFileSync(path, "utf8")).toBe(source);
		const incoming = JSON.stringify({
			version: 1,
			...input.assignments.project,
			roles: { architect: { thinking: "off" } },
		});
		writeFileSync(path, incoming);
		expect(await a("s", enter)).toContain("Saved · Project settings");
		const before = readFileSync(path);
		const conflict = await b("s", enter);
		for (const label of [
			"Project settings",
			"Agent: architect",
			"Model",
			"Already saved: demo/beta",
			"My draft: demo/alpha",
		])
			expect(conflict).toContain(label);
		expect(readFileSync(path)).toEqual(before);
		expect(await b("\x1b")).toContain("After saving\nModel: demo/alpha");
		const current = readFileSync(path, "utf8");
		expect(JSON.parse(current).roles.architect).toEqual({
			model: "demo/beta",
			thinking: "off",
		});
		expect(readFileSync(copy, "utf8")).toBe(current);
		await a("r");
		writeFileSync(path, '{\n"missing":\n}');
		const broken = await a("s", enter);
		expect(broken).toContain("Invalid project settings JSON");
		expect(broken.replaceAll("\n", "")).toContain(`${path}:3`);
		expect(await (await card())(...shared)).toContain(
			"Invalid project settings JSON",
		);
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
		expect(screen.render(100).join("\n")).toContain(
			"Cannot update the local copy",
		);
		expect(await app.api.resolveLaunch(input)).toMatchObject({
			kind: "allowed",
			...fields,
		});
		expect(readFileSync(copy, "utf8")).toBe(current);
		const removal = await a("s", enter);
		expect(removal).toContain("Already saved: high");
		expect(removal).toContain("My draft: Remove override");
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
	expect(await edit(esc)).toContain("After saving\nModel: demo/beta");
	expect(await edit("p", enter)).toContain("Project settings");
	expect(await edit("p", up, enter)).toContain(
		"Project settings\n→ My settings",
	);
	expect(await edit(enter)).toContain("After saving\nModel: demo/beta");
	expect(await edit("p", up, enter, down, enter)).toContain(
		"Current\nModel: demo/alpha",
	);
	expect(await edit()).toContain("› My settings · p");
	expect(await edit()).not.toContain("After saving");
	expect(await edit()).not.toContain("demo/beta");
	expect(existsSync(file)).toBe(false);
	expect(existsSync(join(cwd, ".pi/agent-models.json"))).toBe(false);
});

test.each(["ru", "en"] as const)(
	"%s narrow conflict compares group assignments, keeps the full draft on cancel and rejects a stale answer",
	async (lang) => {
		const { app, file, card } = editing();
		const down = "\x1b[B",
			enter = "\r";
		let height = 10;
		const panel = (await app.menu(input, lang)).component(
			vi.fn(),
			vi.fn(),
			() => height,
		);
		const render = () => {
			const lines = panel.render(32);
			expect(lines.length).toBeLessThanOrEqual(height);
			for (const line of lines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(32);
			return lines.join("\n");
		};
		async function press(...keys: string[]) {
			for (const key of keys) {
				await panel.handleInput(key);
				render();
			}
			return render();
		}
		await press("g", "m", down, down, down, enter, "t", enter);
		const writer = await card(input, true);
		expect(await writer(...selectBeta, "s")).toContain("Saved");
		const before = readFileSync(file);
		const question = await press("s");
		for (const word of lang === "ru"
			? [
					"Мои настройки",
					"Группа: strong",
					"Модель",
					"Уже сохранено: demo/beta",
					"Мой черновик: Следовать Pi",
					"Esc",
				]
			: [
					"My settings",
					"Group: strong",
					"Model",
					"Already saved: demo/beta",
					"My draft: Follow Pi",
					"Esc",
				])
			expect(question).toContain(word);
		expect(question).not.toContain("demo/alpha");
		for (const key of ["\x1b", "s", enter]) await panel.handleInput(key);
		expect(readFileSync(file)).toEqual(before);
		expect(render()).toBe(question);
		expect(question).toContain(
			lang === "ru" ? "Enter Сохранить · Esc Назад" : "Enter Save · Esc Back",
		);
		height = 60;
		const draft = await press("\x1b");
		expect(draft).toContain("Thinking: off");
		expect(draft).toContain(lang === "ru" ? "Следовать Pi" : "Follow Pi");
		expect(readFileSync(file)).toEqual(before);
		expect(await app.api.resolveLaunch(input)).toMatchObject({
			model: { source: "group", value: "demo/beta" },
			thinking: { scope: "project", value: "high" },
		});
		await press("s");
		const moved = panel.handleInput(down);
		expect(render()).toContain(lang === "ru" ? "Подождите" : "Working");
		await moved;
		await panel.handleInput(enter); // only rendered while busy
		expect(render()).toContain("demo/beta");
		height = 2;
		await panel.handleInput(enter); // resized after rendering
		expect(render()).toContain("Esc");
		expect(readFileSync(file)).toEqual(before);
		height = 10;
		expect(await writer("r", "s")).toContain("Saved");
		render();
		const again = (await press(enter)).replaceAll("\n", "");
		expect(again).toContain(
			lang === "ru"
				? "Уже сохранено: Снять назначение"
				: "Already saved: Remove override",
		);
		expect(again).toContain(
			lang === "ru" ? "Мой черновик: Следовать Pi" : "My draft: Follow Pi",
		);
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(emptyPersonal);
		await press(down, enter);
		expect(JSON.parse(readFileSync(file, "utf8")).groups.strong).toEqual({
			model: "pi",
			thinking: "off",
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
		for (const key of ["\r", ...selectBeta, "s"]) await panel.handleInput(key);
		expect(panel.render(80).join("\n")).toContain("Saved");
		expect(await app.api.preview(input)).toMatchObject({
			current: { model: { scope: "personal", value: "demo/beta" } },
		});
	},
);

test.each(["ru", "en"] as const)(
	"%s long assignment conflict stays readable and actionable at 38 columns",
	async (lang) => {
		const { file } = editing();
		const role = `review-${"x".repeat(250)}-end`;
		const draft = `demo/${"a".repeat(337)}`;
		const saved = `${draft}${"a".repeat(38)}`;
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
		const panel = (
			await app.menu(
				{ ...input, role, catalog: { [role]: null }, assignments: {} },
				lang,
			)
		).component(vi.fn(), vi.fn(), () => 27);
		const press = async (...keys: string[]) => {
			for (const key of keys) await panel.handleInput(key);
			const lines = panel.render(38);
			expect(lines.length).toBeLessThanOrEqual(27);
			for (const line of lines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(38);
			return lines.join("");
		};
		await press("\r", "m", "\r");
		const external = JSON.stringify({
			...emptyPersonal,
			roles: { [role]: { model: saved } },
		});
		writeFileSync(file, external);
		const start = await press("s");
		expect(start).toContain(
			lang === "ru" ? "› Уже сохранено" : "› Already saved",
		);
		expect(start).toContain("review-");
		expect(start.match(/demo\/a+/g)).toHaveLength(2);
		const end = await press(...Array(12).fill("\x1b[C"));
		expect(end).toContain("-end");
		expect(end).toContain(
			lang === "ru" ? "Уже сохранено 10/10" : "Already saved 10/10",
		);
		expect(end).toContain(lang === "ru" ? "Мой черновик 9/9" : "My draft 9/9");
		expect(await press(...Array(12).fill("\x1b[D"))).toBe(start);
		await press("\x1b");
		expect(readFileSync(file, "utf8")).toBe(external);
		await press("s");
		await press("\x1b[B", "\r"); // Enter before the new selection was rendered
		expect(readFileSync(file, "utf8")).toBe(external);
		if (lang === "en") await press("\x1b[A");
		expect(await press("\r")).toContain(lang === "ru" ? "Сохранено" : "Saved");
		expect(JSON.parse(readFileSync(file, "utf8")).roles[role].model).toBe(
			lang === "ru" ? draft : saved,
		);
	},
);

test.each(["permission", "lost reply"] as const)(
	"retry after %s rechecks the saved choice even if the original model returns",
	async (failure) => {
		const { file, card } = editing();
		const write = (model: string, thinking: string) =>
			writeFileSync(
				file,
				JSON.stringify({
					...emptyPersonal,
					roles: { architect: { model, thinking } },
				}),
			);
		write("demo/alpha", "low");
		const edit = await card();
		await edit(...selectBeta, "t", "\r");
		write("pi", "low");
		expect(await edit("s")).toContain("Already saved: Follow Pi");
		const { storage } = await import("../src/infrastructure/index.js");
		const replace = storage.replace;
		const writes = vi
			.spyOn(storage, "replace")
			.mockImplementationOnce(async (...args) => {
				if (failure === "permission") return "permission";
				await replace(...args);
				throw Error("lost acknowledgement");
			});
		try {
			expect(await edit("\r")).toContain(
				failure === "permission" ? "No write access" : "Save not confirmed",
			);
			const thinking = failure === "permission" ? "low" : "off";
			expect(JSON.parse(readFileSync(file, "utf8")).roles.architect).toEqual({
				model: "pi",
				thinking,
			});
			write("demo/alpha", thinking);
			const before = readFileSync(file);
			expect(await edit("s")).toContain("Already saved: demo/alpha");
			expect(readFileSync(file)).toEqual(before);
			expect(writes).toHaveBeenCalledTimes(1);
			expect(await edit("\r")).toContain("Saved · My settings");
			expect(JSON.parse(readFileSync(file, "utf8")).roles.architect).toEqual({
				model: "demo/alpha",
				thinking: "off",
			});
			expect(writes).toHaveBeenCalledTimes(failure === "permission" ? 2 : 1);
		} finally {
			writes.mockRestore();
		}
	},
);

test.each([false, true])(
	"disappeared shared file: keeping removal only imports hidden supplied settings after new confirmation, independent edit=%s",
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
			if (independent) await edit("t", "\r");
			expect(await edit("s")).not.toContain(warning);
			rmSync(path);
			expect(await edit("\r")).toContain("Already saved: Remove override");
			const result = await edit("\r");
			expect(existsSync(path)).toBe(false);
			if (!independent) {
				expect(result).toContain("Saved · Project settings");
				return;
			}
			expect(result).toContain(warning);
			expect(result).toContain("Thinking: off");
			expect(await edit("s")).toContain(warning);
			expect(existsSync(path)).toBe(false);
			expect(await edit("\r")).toContain("Saved · Project settings");
			expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
				version: 1,
				groups: input.assignments.project?.groups,
				roles: { architect: { thinking: "off" } },
			});
		} finally {
			rmSync(path, { force: true });
		}
	},
);

test("equal Thinking removals on two group members need independent answers; cancel the second without changing the draft", async () => {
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
	for (const cancel of [true, false]) {
		const first = await edit("s");
		expect(first).toContain("Agent: architect · Thinking");
		const second = await edit("\r");
		expect(second).toContain("Agent: code-reviewer · Thinking");
		for (const question of [first, second]) {
			expect(question).toContain("Already saved: off");
			expect(question).toContain("My draft: Remove override");
		}
		if (cancel) expect(await edit("\x1b")).toBe(draft);
		expect(readFileSync(file)).toEqual(bytes);
	}
	expect(await edit("\x1b[B", "\r")).toContain("Saved · My settings");
	expect(JSON.parse(readFileSync(file, "utf8")).roles).toEqual({
		architect: { thinking: "off" },
	});
});

test("a personal max saved during a shared model question blocks the draft choice and permits repair", async () => {
	const { file, card } = editing();
	const path = join(cwd, ".pi/agent-models.json");
	const group = { strong: { model: "demo/extended" } };
	const write = (model: string) =>
		writeFileSync(
			path,
			JSON.stringify({
				version: 1,
				groups: group,
				roles: { architect: { model } },
			}),
		);
	write("demo/alpha");
	try {
		const edit = await card();
		const down = "\x1b[B",
			enter = "\r";
		await edit("p", down, enter, ...selectBeta);
		write("demo/extended");
		const before = readFileSync(path);
		expect(await edit("s", enter)).toContain("Already saved: demo/extended");
		const personal = await card();
		expect(await personal("t", down, down, down, enter, "s")).toContain(
			"Saved · My settings",
		);
		const mine = readFileSync(file);
		const blocked = await edit(down, enter);
		for (const text of [
			"Project settings",
			"Model: demo/beta",
			"Thinking: max",
			"Incompatible Thinking",
			"Choose a supported level: off, low, high",
			"Save disabled",
		])
			expect(blocked).toContain(text);
		expect(readFileSync(path)).toEqual(before);
		expect(await edit("r", "s", enter)).toContain("Saved · Project settings");
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
			...emptyPersonal,
			groups: group,
		});
		expect(readFileSync(file)).toEqual(mine);
	} finally {
		rmSync(path, { force: true });
	}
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
			const personal = await card(),
				project = await card();
			const down = "\x1b[B",
				enter = "\r";
			expect(await personal("t", down, down, down, enter)).toContain(
				"Thinking: max",
			);
			expect(await project("p", down, enter, ...selectBeta)).toContain(
				"Model: demo/beta",
			);
			const mine = first === "personal";
			expect(await (mine ? personal("s") : project("s", enter))).toContain(
				"Saved",
			);
			const previous = readFileSync(shared);
			const saved = mine ? readFileSync(file) : null;
			const refused = await (mine ? project("s", enter) : personal("s"));
			for (const text of [
				"Incompatible Thinking",
				"Choose a supported level: off, low, high",
				"Save disabled",
				"Thinking: max",
				"Model: demo/beta",
			])
				expect(refused).toContain(text);
			expect(readFileSync(shared)).toEqual(previous);
			expect(existsSync(file) ? readFileSync(file) : null).toEqual(saved);
			expect(
				await (mine
					? project("m", down, enter, "s", enter)
					: personal("t", down, down, enter, "s")),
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
				panel.render(38);
			}
			return panel.render(38).join("\n");
		};
		const esc = "\x1b[27u",
			enter = "\x1b[13u";
		const folded = await press("\x1bOD");
		expect(folded).not.toContain("architect");
		expect(folded).toContain("demo/extended");
		expect(folded).toContain("Thinking: off");
		expect(folded).not.toContain("demo/beta");
		expect(folded).not.toContain("Thinking: high");
		expect(await press("rev")).toContain("› code-reviewer");
		expect(await press("\x1b[D")).toContain("› ▸ strong · 1 / 2");
		const group = await press(enter);
		expect(group).toContain("architect");
		expect(group).toContain("code-reviewer");
		const one = await press(esc, "\x1bOC", "\x1bOB", enter);
		expect(one).toContain("code-reviewer");
		expect(one).not.toContain("architect");
		const picker = await press("m", "demo", "\x1b[1;1B");
		expect(picker).toContain("› demo/beta");
		expect(await press(esc, "m")).toBe(picker);
		expect(await press("\x15", "zzz")).toContain(
			lang === "ru" ? "Нет совпадений" : "No matches",
		);
		expect(await press(enter, "\x15")).toContain("demo/alpha");
		const only = await press("eta");
		expect(only).toContain("› demo/beta");
		expect(only).not.toContain("demo/alpha");
		expect(only).not.toContain("demo/extended");
		expect(await press(enter)).toContain("demo/beta");
		const back = await press(esc);
		expect(back).toContain("› code-reviewer");
		expect(back).toContain(": rev");
		expect(await press("\x15")).not.toContain("architect");
		expect(await press("\x1b[C")).toContain("architect");
		const second = await press("e", "\x1bOB");
		expect(second).toContain("strong · 2 / 2");
		expect(second).toContain("› code-reviewer");
		expect(await press(enter, "m", esc, esc)).toBe(second);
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

const configureKeys = ["\t", "\r", "\r"];
const nextOption = "\x1b[B",
	previousOption = "\x1b[A";
test("language selection and conflict answers must be rendered after movement and remain visible", async () => {
	const { app, profile } = editing();
	vi.stubEnv("LC_ALL", "ru");
	const path = join(profile, "agent-models/settings.json");
	let height = 20;
	const panel = (await app.menu(input, "en")).component(
		vi.fn(),
		vi.fn(),
		() => height,
	);
	const show = () => panel.render(38).join("\n");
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
	expect(show()).toContain("› Already saved: English");
	panel.handleInput(nextOption);
	await panel.handleInput("\r");
	expect(show()).toContain("› My draft: Русский");
	height = 3;
	await panel.handleInput("\r");
	expect(show()).toContain("Enlarge");
	expect(readFileSync(path, "utf8")).toBe(original);
	height = 20;
	expect(show()).toContain("› My draft: Русский");
	chmodSync(path, 0o400);
	await panel.handleInput("\r");
	expect(show()).toContain("No write access");
	height = 5;
	expect(show()).toMatch(/No write access|Enlarge/);
	chmodSync(path, 0o600);
	height = 20;
	expect(show()).toContain("› Русский");
	await panel.handleInput("\r");
	expect(show()).toContain("Язык профиля сохранён");
	expect(JSON.parse(readFileSync(path, "utf8")).language).toBe("ru");
});
test.each([
	["\x1b", "\r", "\r", nextOption],
	["\t", ...configureKeys, nextOption],
	[previousOption, nextOption],
])(
	"leaving a failed language choice with %j drops the conflict answer",
	async (...leave) => {
		const { app, profile } = editing();
		vi.stubEnv("LC_ALL", "en");
		const path = join(profile, "agent-models/settings.json");
		const press = await profilePanel(app);
		const original = '{"version":1,"language":"ru"}';
		writeFileSync(path, original);
		expect(await press(...configureKeys, nextOption, "\r")).toContain(
			"› Already saved: Русский",
		);
		chmodSync(path, 0o400);
		expect(await press(nextOption, "\r")).toContain("No write access");
		chmodSync(path, 0o600);
		expect(await press(...leave, "\r")).toContain("› Already saved: Русский");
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
	return async (...keys: string[]) => {
		for (const key of keys) {
			await panel.handleInput(key);
			panel.render(38);
		}
		const lines = panel.render(38);
		for (const line of lines)
			expect(visibleWidth(line)).toBeLessThanOrEqual(38);
		return lines.join("\n");
	};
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
		expect(await panel("\x1b[27;1;27~")).toContain("› Tab");
		expect(await panel("\x1b")).not.toContain("› Tab");
		expect(existsSync(join(profile, "agent-models/settings.json"))).toBe(false);
	},
);
test.each(["draft", "saved"])(
	"two project editors compare language modes across projects, recheck %s and leave other profiles alone",
	async (keep) => {
		const { app, profile, file } = editing();
		vi.stubEnv("LC_ALL", "ru_RU.UTF-8");
		const path = join(profile, "agent-models/settings.json");
		const other = mkdtempSync(join(sandbox, "project-"));
		mkdirSync(join(other, ".pi/agents"), { recursive: true });
		const nested = join(other, "sub");
		mkdirSync(nested);
		const a = await profilePanel(app),
			b = await profilePanel(app, nested),
			same = await profilePanel(app, other);
		const russian = [...configureKeys, nextOption, nextOption, "\r"];
		expect(await a(...russian)).toContain("Язык профиля сохранён");
		const original = readFileSync(path, "utf8");
		expect(JSON.parse(original)).toEqual({ version: 1, language: "ru" });
		expect(await same(...russian)).toContain("Язык профиля сохранён");
		expect(existsSync(`${path}.bak`)).toBe(false);
		const conflict = await b(...configureKeys, nextOption, "\r");
		expect(conflict).toContain("Уже сохранено: Русский");
		expect(conflict).toContain("Мой черновик: English");
		expect(await b("\x1b[27u")).toContain("› English");
		expect(readFileSync(path, "utf8")).toBe(original);
		expect(await b("\r")).toBe(conflict);
		expect(await a("\r", "\r", previousOption, previousOption, "\r")).toContain(
			"Auto — Русский",
		);
		const choice = keep === "draft" ? [nextOption, "\r"] : ["\r"];
		expect(await b(...choice)).toContain("Уже сохранено: Auto — Русский");
		expect(JSON.parse(readFileSync(path, "utf8")).language).toBe("auto");
		await b(...choice);
		expect(JSON.parse(readFileSync(path, "utf8")).language).toBe(
			keep === "draft" ? "en" : "auto",
		);
		for (const dir of [cwd, other, nested])
			expect(await (await profilePanel(app, dir))()).toContain(
				keep === "draft" ? "Agents · Next launch" : "Агенты · Следующий запуск",
			);
		vi.stubEnv("LC_ALL", "en");
		expect(await (await profilePanel(app))()).toContain("Agents · Next launch");
		vi.stubEnv("LC_ALL", "ru");
		vi.stubEnv("PI_CODING_AGENT_DIR", join(sandbox, "unrelated"));
		expect(await (await profilePanel(app))()).toContain(
			"Агенты · Следующий запуск",
		);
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
	}
	const panel = await profilePanel(app);
	await panel(...configureKeys, "\x1b");
	rmSync(path);
	expect(await panel("\r", "\r")).toContain("› ✓ Auto — English");
	writeFileSync(path, "{");
	expect(await panel(nextOption, nextOption, "\r")).toContain(
		"agent-models/settings.json",
	);
	writeFileSync(path, '{"version":1,"language":"auto"}');
	chmodSync(path, 0o400);
	const failed = await panel("\r");
	expect(failed).toContain("No write access");
	expect(failed).toContain("› Русский");
	expect(failed).not.toContain("language saved");
	chmodSync(path, 0o600);
	expect(await panel("\r")).toContain("Язык профиля сохранён");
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
				screen.render(38);
			}
			const lines = screen.render(38);
			for (const line of lines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(38);
			return lines.join("");
		};
		expect(await press("last", "\r", "m", "provider")).toContain(id);
		const draft = await press("\r");
		expect(draft).toContain(role);
		expect(draft).toContain(ru ? "Мои настройки" : "My settings");
		expect(draft).toContain(ru ? "Сохранить изменения" : "Save changes");
		const dir = join(profile, "agent-models/projects");
		chmodSync(dir, 0o500);
		try {
			const failed = await press("s");
			expect(failed).toContain(ru ? "Нет права записи" : "No write access");
			expect(failed).not.toContain(ru ? "Сохранено" : "Saved");
			expect(existsSync(file)).toBe(false);
		} finally {
			chmodSync(dir, 0o700);
		}
		expect(await press("s")).toContain(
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
	const show = () => screen.render(38).join("\n");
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
	await screen.handleInput("\n");
	expect(show()).toContain("› architect");
	screen.handleInput("zzz");
	expect(show()).toContain("No matches");
	expect(show()).toContain("Ctrl+U Clear");
	screen.handleInput("\x1b[117;5u");
	expect(show()).toContain("› architect");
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
		return panel.render(32).join("");
	};
	expect(await key("\x1b[13;1:3u")).not.toContain("Current");
	expect(await key("\x1b[13;65:3u")).not.toContain("Current");
	expect(await key("\x1b[13;129:1u")).toContain("Current");
	expect(await key("\x1b[27;193u")).not.toContain("Current");
	await key("\x1bOM");
	expect(await key("m")).toContain("←→ Scroll name");
	for (let i = 0; i < 30; i++) await key("\x1b[57418u");
	expect(panel.render(32).join("")).toContain("-tail");
	await key("\x1b");
	expect(await key("m")).toContain("-tail");
	for (let i = 0; i < 30; i++) await key("\x1b[57417u");
	expect(panel.render(32).join("")).toContain("› demo/");
	await key("zzz");
	for (const line of panel.render(8))
		expect(visibleWidth(line)).toBeLessThanOrEqual(8);
	expect(await key("\x1b[117;5:3u")).toContain("No matches");
	for (const clear of ["\x1b[117;5:1u", "\x1b[117;5:2u", "\x1b[117;197:1u"]) {
		expect(await key(clear)).toContain("› demo/");
		await key("zzz");
	}
	expect(await key("\x1b[27;5;117~")).toContain("› demo/");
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
		const failed = await press("\r", "s");
		expect(failed).toContain("No write access");
		expect(failed).toContain("Thinking: off");
		const changed = await press(...configureKeys, nextOption, nextOption, "\r");
		expect(changed).toContain("Нет права записи");
		expect(changed).not.toContain("No write access");
		expect(changed).toContain("Thinking: off");
		expect(existsSync(file)).toBe(false);
		const options = await press("\t", "t");
		for (const level of levels) expect(options).toContain(level);
		expect(options).toContain("› off ✓");
		expect(options).toContain("Следовать Pi");
	} finally {
		chmodSync(dir, 0o700);
	}
	expect(await press("\x1b", "s")).toContain("Сохранено · Мои настройки");
	expect(JSON.parse(readFileSync(file, "utf8")).roles.architect).toEqual({
		thinking: "off",
	});
});

test("compact editable preview and expanded list keep their own navigation actions", async () => {
	const { app } = editing();
	const { role, ...list } = input;
	for (const [request, hint] of [
		[input, "g Group"],
		[list, "← Collapse"],
	] as const) {
		const panel = (await app.menu(request, "en")).component(
			vi.fn(),
			vi.fn(),
			() => 6,
		);
		const lines = panel.render(38);
		expect(lines.join("")).toContain(role);
		expect(lines.join("")).toContain(hint);
		expect(lines.at(-1)).toContain("Enter Agent");
		await panel.handleInput("\t");
		const focused = panel.render(38);
		expect(focused.join("").match(/›/g)).toHaveLength(1);
		expect(focused[0]).toContain("› Tab Settings");
		expect(focused.at(-1)).toBe("Enter Open · Esc Back");
	}
});
test("a read-only group can fold with lock modifiers without opening its hidden first member", async () => {
	const { role, ...list } = input;
	const panel = (await example.menu(list, "en")).component(vi.fn(), vi.fn());
	const press = (key: string) => {
		panel.handleInput(key);
		return panel.render(38).join("\n");
	};
	expect(press("\x1b[1;65:3D")).toContain(`› ${role}`);
	expect(press("\x1b[1;193:1D")).not.toContain(role);
	expect(press("\r")).not.toContain(role);
	expect(press("\x1b[1;129:2C")).toContain(`› ${role}`);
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
			const lines = panel.render(35);
			expect(lines.length).toBeLessThanOrEqual(9);
			for (const line of lines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(35);
			const text = lines.join("");
			expect(text.match(/›/g)).toHaveLength(1);
			expect(text).toContain("←→");
			expect(text).toContain(
				lang === "ru"
					? "Enter Применить · Esc Назад"
					: "Enter Apply · Esc Back",
			);
			return text;
		};
		const first = frame();
		const frames = [first];
		for (let i = 0; i < 24; i++) {
			await panel.handleInput("\x1b[C");
			frames.push(frame());
		}
		const all = frames.join("\n");
		for (const text of [
			"-tail",
			"-last",
			"Thinking: max",
			lang === "ru" ? "Несовместимый Thinking" : "Incompatible Thinking",
			"off, low, high",
		])
			expect(all).toContain(text);
		for (let i = 0; i < 24; i++) await panel.handleInput("\x1b[D");
		expect(frame()).toBe(first);
		height = 3;
		expect(panel.render(35).join("")).toContain(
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
	expect(panel.render(38).join("\n")).toContain("←→ Scroll name");
	expect(panel.render(38).join("\n").match(/›/g)).toHaveLength(1);
	for (let i = 0; i < 20; i++) {
		await panel.handleInput("\x1b[C");
		panel.render(38);
	}
	const tail = panel.render(38).join("");
	expect(tail).toContain("-tail");
	expect(tail).toContain("Model: demo/alpha");
	await panel.handleInput(previousOption);
	expect(panel.render(38)).toContain("› Remove override · architect");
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
		return panel.render(38).join("\n");
	};
	expect(await key("\x1b[C", "\x1b[B")).toContain("› review");
	expect(await key("\x1b[B")).toContain("› ▾ tools · 1");
	expect(await key("\x1b[D", "\x1b[D")).not.toContain("helper");
	expect(await key("\x1b[B", "\x1b[D", "\x1b[B")).toContain("› solo");
	expect(await key("\r")).toContain("Agent: solo");
	expect(await key("\x1b", "\x1b[A")).toContain("› ▸ tools · 1");
	height = 5;
	expect(await key()).toContain("› ▸ tools · 1");
	height = 32;
	expect(await key("\x1b[A", "\x1b[B")).toContain("› ▸ tools · 1");
	expect(await key("\x1b[C", "\x1b[B", "\t", "\x1b[A")).toContain("› helper");
	expect(await key("\x1b[99999999u", "\x1b[57345u")).toContain("› helper");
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
				tui: { requestRender: typeof requestRender },
				theme: unknown,
				keys: unknown,
				close: typeof done,
			) => Component,
		) => {
			const screen = factory({ requestRender }, null, null, done);
			screen.invalidate();
			screen.handleInput?.("\r");
			expect(done).not.toHaveBeenCalled();
			if (cancel) screen.handleInput?.("\x1b[27u");
			pending.reject(Error());
			await Promise.resolve();
			if (!cancel) {
				expect(screen.render(38).join("")).toContain("Read failed");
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
