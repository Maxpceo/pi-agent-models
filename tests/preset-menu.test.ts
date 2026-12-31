import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, expect, test, vi } from "vitest";
import type {
	Input,
	Language,
	LibraryDocument,
} from "../src/application/index.js";
import { wire } from "../src/startup/wire.js";
import { mockFacts } from "./facts.js";
import sample from "./fixtures/architect.json" with { type: "json" };

const up = "\x1b[A",
	down = "\x1b[B",
	end = "\x1b[F",
	home = "\x1b[H",
	enter = "\r",
	esc = "\x1b";
const library = ["\t", down, enter];
const firstCardV2 = [down, down];
const temporaryV2 = [...firstCardV2, down];
const editV2 = [...temporaryV2, down];
const clean: (() => void)[] = [];
afterEach(() => {
	while (clean.length) clean.pop()?.();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});
async function setup(
	lang: Language = "en",
	raw?: string,
	data: Partial<Pick<Input, "assignments" | "catalog" | "role">> = {},
	protocolVersion: 1 | 2 = 1,
) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "preset-menu-")));
	clean.push(() => rmSync(root, { recursive: true, force: true }));
	const profile = join(root, "profile"),
		cwd = join(root, "work");
	vi.stubEnv("HOME", root);
	vi.stubEnv("PI_CODING_AGENT_DIR", profile);
	const dir = join(profile, "agent-models/projects");
	mkdirSync(dir, { recursive: true });
	mkdirSync(join(cwd, ".pi/agents"), { recursive: true });
	const file = join(
		dir,
		`${createHash("sha256").update(cwd).digest("hex")}.json`,
	);
	if (raw) writeFileSync(file, raw);
	const defaults = {
		model: "demo/alpha",
		thinking: "low",
		offline: false,
		plainLevels: ["off"],
	};
	const app = wire(
		async (actions, target) => {
			if (defaults.offline) return null;
			const model =
				actions.model.action === "send" ? actions.model.value : defaults.model;
			const thinking =
				actions.thinking.action === "send"
					? actions.thinking.value
					: defaults.thinking;
			const proof = await mockFacts({ model, thinking })(actions, target);
			if (proof && model === "openai-codex/gpt-5.3-codex")
				return { ...proof, supported: ["off", "medium", "xhigh"] };
			return proof && model === "demo/plain"
				? { ...proof, supported: defaults.plainLevels }
				: proof;
		},
		async () => ["demo/alpha", "demo/plain"],
	);
	const { role: _, ...list } = sample;
	const view = await app.menu({ ...list, ...data, protocolVersion, cwd }, lang);
	clean.push(view.dispose);
	const size = { w: 83, h: 27 };
	const panel = view.component(vi.fn(), vi.fn(), () => size.h);
	const frame = () => {
		const lines = panel.render(size.w);
		expect(lines).toHaveLength(size.h);
		for (const line of lines) expect(visibleWidth(line)).toBe(size.w);
		return lines.join("\n");
	};
	const press = async (...keys: string[]) => {
		for (const key of keys) {
			await panel.handleInput(key);
			frame();
		}
		return frame();
	};
	return {
		file,
		languageFile: join(profile, "agent-models/settings.json"),
		cwd,
		defaults,
		panel,
		press,
		frame,
		size,
		read: () => JSON.parse(readFileSync(file, "utf8")) as LibraryDocument,
	};
}

test("Presets opens from Sections and prepares a personal snapshot without saving or switching", async () => {
	const { press, file, read } = await setup();
	expect(await press(...library)).toContain("No presets yet.");
	expect(await press(home, enter)).toContain("From current settings");
	expect(await press(enter)).toContain("Preset name");
	expect(await press(enter, "Atlas", enter)).toContain("architect");
	const summary = await press(home, down, enter);
	expect(summary).toContain("Saving does not activate a preset");
	expect(summary).toContain("My settings");
	expect(summary).toContain("› Save changes");
	expect(existsSync(file)).toBe(false);
	expect(await press(enter)).toContain("Saved");
	expect(read().permanent).toBeNull();
	expect(Object.values(read().presets)).toEqual([
		{
			name: "Atlas",
			groups: {},
			roles: { architect: { model: "demo/alpha", thinking: "high" } },
		},
	]);
	expect(await press("\t", home, enter)).toContain("›   architect");
	expect(await press(...library)).toContain("Atlas");
	await press(esc);
});

const original = {
	name: "Atlas",
	groups: { strong: { model: "demo/alpha", thinking: "high" } },
	roles: {},
};
const active = {
	version: 2,
	roles: { architect: { model: "pi" } },
	groups: {},
	permanent: { kind: "named", id: "p" },
	presets: { p: original },
};

function cardRows(frame: string) {
	return frame
		.split("\n")
		.map((line) => line.split("│"))
		.filter((cells) => cells.length === 5)
		.map((cells) => cells[2]?.trimEnd());
}

test.each(["ru", "en"] as const)(
	"%s v2 library places pause between Create and the first card, leaving resume and reset last",
	async (lang) => {
		const { press, read } = await setup(lang, JSON.stringify(active), {}, 2);
		const ru = lang === "ru";
		const create = ru ? "＋ Создать пресет" : "＋ Create preset";
		const pause = ru
			? "Без постоянных пресетов в этой сессии"
			: "Skip persistent presets this session";
		const resume = ru
			? "Снова использовать постоянные пресеты"
			: "Resume permanent presets";
		const reset = ru
			? "Отменить все настройки этой сессии"
			: "Clear all session settings";
		const disable = ru
			? "Отключить постоянный набор"
			: "Disable permanent preset";
		const first = await press(...library);
		expect(first).toContain(`› ${create}`);
		expect(first.indexOf(pause)).toBeGreaterThan(first.indexOf(create));
		expect(first.indexOf(pause)).toBeLessThan(first.indexOf("╭─ Atlas"));
		const focused = await press(down);
		expect(focused).toMatch(new RegExp(`› ${pause} +│`));
		const preview = await press(enter);
		expect(preview).toContain(pause);
		expect(preview).toContain(ru ? "› Подтвердить" : "› Confirm");
		expect(await press(esc)).toEqual(focused);
		expect(cardRows(await press(down))).toContain(`› ${disable}`);
		expect(await press(up)).toEqual(focused);
		await press(enter, enter);
		expect(cardRows(await press(home, down))).toContain(`› ${disable}`);
		expect(await press(end)).toContain(`› ${reset}`);
		expect(await press(up)).toContain(`› ${resume}`);
		expect(cardRows(await press(up))).toContain(
			ru ? "› ▸ Другие действия" : "› ▸ More actions",
		);
		expect(read()).toEqual(active);
	},
);

test.each(["ru", "en"] as const)(
	"%s preset card follows visible command order and returns to the caller without saving",
	async (lang) => {
		const ru = lang === "ru";
		const permanent = ru ? "Включить" : "Activate";
		const temporary = ru
			? "Включить только в этой сессии"
			: "Activate for this session only";
		const edit = ru ? "Изменить" : "Edit";
		const more = ru ? "▸ Другие действия" : "▸ More actions";
		const rename = ru ? "Переименовать" : "Rename";
		const copy = ru ? "Создать копию" : "Make a copy";
		const remove = ru ? "Удалить" : "Delete";
		const initial = { ...active, permanent: null };
		const { press, read } = await setup(lang, JSON.stringify(initial), {}, 2);
		const first = await press(...library, ...firstCardV2);
		expect(cardRows(first).slice(-4)).toEqual([
			`› ${permanent}`,
			`  ${temporary}`,
			`  ${edit}`,
			`  ${more}`,
		]);
		for (const [command, scope] of [
			[permanent, ru ? "Мои настройки" : "My settings"],
			[temporary, ru ? "Только эта сессия" : "This session only"],
		] as const) {
			const preview = await press(enter);
			expect(preview).toContain(`${command} · Atlas`);
			expect(preview).toContain(scope);
			expect(preview).toContain(ru ? "› Подтвердить" : "› Confirm");
			expect(cardRows(await press(esc))).toContain(`› ${command}`);
			await press(down);
		}
		expect(cardRows(await press())).toContain(`› ${edit}`);
		expect(await press(enter)).toContain(
			ru ? "Изменить пресет · Atlas" : "Edit preset · Atlas",
		);
		expect(cardRows(await press(esc))).toContain(`› ${edit}`);
		const collapsed = await press(down);
		expect(cardRows(collapsed)).toContain(`› ${more}`);
		expect(cardRows(await press(enter)).slice(-7)).toEqual([
			`  ${permanent}`,
			`  ${temporary}`,
			`  ${edit}`,
			ru ? "  ▾ Действия" : "  ▾ Actions",
			`›   ${rename}`,
			`    ${copy}`,
			`    ${remove}`,
		]);
		expect(cardRows(await press(down))).toContain(`›   ${copy}`);
		expect(cardRows(await press(down))).toContain(`›   ${remove}`);
		expect(await press(esc)).toEqual(collapsed);
		expect(await press(up, up, up)).toEqual(first);
		expect(read()).toEqual(initial);
	},
);

test.each(["ru", "en"] as const)(
	"%s disabling a named permanent preset previews the change and Esc restores focus",
	async (lang) => {
		const { press, read } = await setup(lang, JSON.stringify(active), {}, 2);
		const ru = lang === "ru";
		const disable = ru
			? "Отключить постоянный набор"
			: "Disable permanent preset";
		const focused = await press(...library, ...firstCardV2);
		expect(cardRows(focused)).toContain(`› ${disable}`);
		const preview = await press(enter);
		expect(preview).toContain(disable);
		expect(preview).toContain(ru ? "Мои настройки" : "My settings");
		expect(preview).toContain(
			ru ? "Обычные назначения" : "Ordinary assignments",
		);
		expect(preview).toContain(ru ? "› Подтвердить" : "› Confirm");
		expect(read()).toEqual(active);
		expect(await press(esc)).toEqual(focused);
		expect(read()).toEqual(active);
	},
);

test.each([
	["Skip persistent presets this session", down],
	["Clear all session settings", end],
] as const)("session command: %s", async (label, key) => {
	const { press, read } = await setup("en", JSON.stringify(active), {}, 2);
	const focused = await press(...library, key);
	expect(focused).toMatch(new RegExp(`› ${label} +│`));
	const preview = await press(enter);
	expect(preview).toContain(label);
	expect(preview).toContain("› Confirm");
	expect(await press(esc)).toEqual(focused);
	expect(read()).toEqual(active);
});

test("v1 preset card offers only Edit and More actions", async () => {
	const { press } = await setup("en", JSON.stringify(active));
	const first = await press(...library, down);
	expect(cardRows(first).slice(-2)).toEqual(["› Edit", "  ▸ More actions"]);
	expect(first).not.toContain("Activate");
	expect(await press(down)).toEqual(await press(end));
});

const deletePreset = [...library, down, down, enter, down, down, enter];
const moreV2 = [...editV2, down, enter];
const deleteV2 = [...moreV2, down, down, enter];
test("deletion distinguishes literal delimiters from spaces in the same library", async () => {
	const initial = {
		...active,
		permanent: null,
		presets: {
			p: { ...original, name: " Atlas " },
			q: { ...original, name: "« Atlas »" },
		},
	};
	const { press, read } = await setup("en", JSON.stringify(initial));
	const first = await press(...deletePreset);
	const second = await press(esc, esc, end, enter, down, down, enter);
	expect(first).toContain("Delete preset?");
	expect(second).toContain("Delete preset?");
	expect(first).not.toEqual(second);
	expect(read()).toEqual(initial);
});
const team = "Production code review team A";
const releaseTeam = `${team} for release candidates and nightly builds`;
test.each([
	{ name: releaseTeam, expanded: false },
	{ name: team.repeat(4), expanded: true },
])(
	"v2 keeps the name and commands visible from either direction at 38×16 (expanded: $expanded)",
	async ({ name, expanded }) => {
		const { press, size } = await setup(
			"en",
			JSON.stringify({
				...active,
				presets: { p: { ...original, name }, q: original },
			}),
			{},
			2,
		);
		size.w = 38;
		size.h = 16;
		const frame = expanded
			? await press(...library, ...moreV2, up, up, up, up)
			: await press(...library, ...firstCardV2);
		const commands = [
			"› Disable permanent preset",
			"  Activate for this session only",
			"  Edit",
			...(expanded
				? ["  ▾ Actions", "    Rename", "    Make a copy", "    Delete"]
				: ["  ▸ More actions"]),
		];
		expect(cardRows(frame).slice(-commands.length), frame).toEqual(commands);
		expect(compact(frame)).toContain(compact(name));
		expect(frame).toContain("Agents 1");
		expect(frame).toContain("Tab Sections");
		expect(frame).toContain("PgUp/PgDn");
		const last = await press(...commands.map(() => down), up);
		expect(compact(last)).toContain(compact(name));
		const rows = cardRows(last);
		const first = rows.indexOf("  Disable permanent preset");
		expect(first).toBeGreaterThanOrEqual(0);
		expect(rows.slice(first, first + commands.length)).toEqual(
			commands.map((s, i) =>
				i === commands.length - 1 ? `›${s.slice(1)}` : s.replace("›", " "),
			),
		);
	},
);
test("v2 keeps the expanded card visible after a language change at 38×16", async () => {
	const name = team.repeat(4);
	const { press, size } = await setup(
		"en",
		JSON.stringify({ ...active, presets: { p: { ...original, name } } }),
		{},
		2,
	);
	size.w = 38;
	size.h = 16;
	const notice = "Язык профиля сохранён: Русский";
	expect(await press(...library, "\t", end, enter, end, enter)).toContain(
		notice,
	);
	const frame = await press(...moreV2, up, up, up, up);
	expect(cardRows(frame).slice(-7), frame).toEqual([
		"› Отключить постоянный набор",
		"  Включить только в этой сессии",
		"  Изменить",
		"  ▾ Действия",
		"    Переименовать",
		"    Создать копию",
		"    Удалить",
	]);
	expect(compact(frame)).toContain(compact(name));
	expect(await press(pgUp, pgUp)).toContain("＋ Создать пресет");
	expect(await press(pgUp)).toContain(notice);
	expect(await press(enter)).toEqual(frame);
});
test.each([team, releaseTeam])(
	"deletion keeps the full expanded action block and personal receipt at minimum size: %s",
	async (name) => {
		const { press, size } = await setup(
			"en",
			JSON.stringify({ ...active, presets: { p: { ...original, name } } }),
			{},
			2,
		);
		size.w = 38;
		size.h = 16;
		const opened = await press(...library, ...moreV2);
		expect(compact(opened)).toContain(compact(name));
		expect(cardRows(opened).slice(-4)).toEqual([
			"  ▾ Actions",
			"›   Rename",
			"    Make a copy",
			"    Delete",
		]);
		const focused = await press(down, down);
		expect(focused).toContain(team);
		expect(compact(focused)).toContain(compact(name));
		expect(cardRows(focused)).toContain("›   Delete");
		size.w = 100;
		size.h = 36;
		const frame = await press(enter);
		expect(frame).toContain("Thinking");
		const receipt = await press(down, enter, down, enter);
		expect(receipt).toContain(name);
		expect(receipt).toContain("My settings");
	},
);
test("deletion warns about surviving v1 refusal", async () => {
	const { press } = await setup(
		"en",
		JSON.stringify({
			...active,
			presets: { other: { ...original, name: "Other" }, p: original },
		}),
	);
	expect(await press(...deletePreset)).toContain(
		"v1: Launch blocked by preset",
	);
});
test("deletion distinguishes repeated spaces at a wrap boundary", async () => {
	const frames = [];
	for (const name of ["Production release", "Production  release"]) {
		const { press, size } = await setup(
			"en",
			JSON.stringify({
				...active,
				permanent: null,
				presets: { p: { ...original, name } },
			}),
		);
		size.w = 38;
		size.h = 16;
		frames.push(await press(...deletePreset));
	}
	expect(frames[0]).not.toEqual(frames[1]);
});
test("delete the last selected preset only after both confirmations; cancellation restores focus", async () => {
	const { press, read, size } = await setup(
		"en",
		JSON.stringify(active),
		{},
		2,
	);
	size.w = 38;
	size.h = 16;
	expect(await press(...library, ...deleteV2)).toContain("Continue");
	expect(await press(esc)).toContain("›   Delete");
	expect(await press(enter, down, enter)).toContain("Atlas");
	expect(read()).toEqual(active);
	expect(await press(enter)).toContain("›   Delete");
	await press(enter, down, enter, down, enter);
	expect(read()).toEqual({ ...active, permanent: null, presets: {} });
});
test.each(["ru", "en"] as const)(
	"%s deletion shows both scopes and actions together at minimum size",
	async (lang) => {
		const { press, size, read } = await setup(
			lang,
			JSON.stringify(active),
			{},
			2,
		);
		await press(...library, ...temporaryV2, enter, enter);
		expect(cardRows(await press(home, ...firstCardV2)).slice(-4, -2)).toEqual([
			lang === "ru"
				? "› Отключить постоянный набор"
				: "› Disable permanent preset",
			lang === "ru"
				? "  Отключить временный набор"
				: "  Disable temporary preset",
		]);
		size.w = 38;
		size.h = 16;
		const frame = await press(home, ...deleteV2, down, enter);
		expect(frame).toContain(lang === "ru" ? "постоянно" : "selected");
		expect(frame).toContain(lang === "ru" ? "временно" : "temporarily");
		expect(frame).toContain(lang === "ru" ? "Отмена" : "Cancel");
		expect(frame).toContain("↑↓ ←→");
		await press(esc);
		expect(read()).toEqual(active);
	},
);
test("inactive preset takes one warning, and a changed file invalidates confirmation", async () => {
	const initial = { ...active, permanent: null };
	const { press, file, read } = await setup(
		"en",
		JSON.stringify(initial),
		{},
		2,
	);
	const frame = await press(...library, ...deleteV2);
	expect(frame).toContain("This preset may be in use in other sessions.");
	expect(frame).not.toContain("Continue");
	const changed = { ...initial, presets: { p: { ...original, name: "New" } } };
	writeFileSync(file, JSON.stringify(changed));
	expect(await press(down, enter)).toContain("changed");
	expect(read()).toEqual(changed);
	await press(...deleteV2, down, enter);
	expect(read().presets).toEqual({});
});
const startEmpty = [...library, enter, down, down, enter];
const apply = [end, up, enter];
const edit = [...library, down, enter];
const left = "\x1b[D",
	right = "\x1b[C",
	pgDown = "\x1b[6~",
	pgUp = "\x1b[5~";
const f2 = "\x1bOQ";

test.each(["ru", "en"] as const)(
	"%s named preset activation keeps focus on its own scope on the last card",
	async (lang) => {
		const { press, size } = await setup(
			lang,
			JSON.stringify({
				...active,
				presets: { p: original, q: { ...original, name: "Orion" } },
			}),
			{},
			2,
		);
		Object.assign(size, { w: 38, h: 16 });
		await press(...library, end, up, up, up, up);
		for (const label of lang === "ru"
			? ["Отключить постоянный набор", "Отключить временный набор"]
			: ["Disable permanent preset", "Disable temporary preset"]) {
			const preview = await press(enter);
			expect(preview).toContain("Orion");
			expect(preview).not.toContain("↑↓");
			expect(preview).not.toContain("F2");
			expect(await press(f2)).toEqual(preview);
			const saved = await press(enter);
			expect(saved).toContain("Orion");
			expect(cardRows(saved)).toContain(`› ${label}`);
			await press(down);
		}
	},
);

test.each(["ru", "en"] as const)(
	"%s F2 folds only identical launch details, not the preset draft grid or review summary",
	async (lang) => {
		const { press, size, read, panel, frame } = await setup(
			lang,
			JSON.stringify(active),
			{ catalog: { reviewer: "strong", architect: "strong" } },
			2,
		);
		Object.assign(size, { w: 160, h: 49 });
		const same = lang === "ru" ? "Без изменений" : "Unchanged";
		const save = lang === "ru" ? "Сохранить изменения" : "Save changes";
		const draft = await press(
			...library,
			...editV2,
			enter,
			end,
			enter,
			down,
			enter,
			end,
			enter,
			...apply,
			home,
		);
		expect(draft).toContain(`F2 ▸ ${same} · 1`);
		expect(draft.split("reviewer")).toHaveLength(2);
		expect(draft.split("architect")).toHaveLength(3);
		expect(draft).toContain(`› ${save}`);
		const expanded = await press(f2);
		expect(expanded).toContain(`F2 ▾ ${same} · 1`);
		expect(expanded.lastIndexOf("reviewer")).toBeGreaterThan(
			expanded.lastIndexOf("architect"),
		);
		expect(await press("\x1b[12~")).toEqual(draft);
		const review = await press(enter);
		expect(review).toContain(`Enter ${save}`);
		expect(review).not.toContain("↑↓");
		expect(review).toContain(`▸ ${same} · 1`);
		await panel.handleInput("\x1b[57365u");
		await panel.handleInput(enter);
		expect(frame()).toContain(`▾ ${same} · 1`);
		expect(read()).toEqual(active);
		expect(await press(esc)).toEqual(draft);
	},
);

test("activation and single model keep source changes and warnings above expandable unchanged roles", async () => {
	const { press, size } = await setup(
		"en",
		JSON.stringify({ ...active, permanent: null }),
		{
			catalog: {
				stable: "strong",
				invalid: "strong",
				equal: "strong",
				architect: "strong",
			},
			assignments: {
				session: {
					roles: {
						stable: { model: "demo/alpha", thinking: "low" },
						invalid: { model: "demo/plain", thinking: "high" },
					},
				},
				project: {
					roles: { equal: { model: "demo/alpha", thinking: "high" } },
				},
			},
		},
		2,
	);
	Object.assign(size, { w: 160, h: 49 });
	for (const path of [
		[...library, ...firstCardV2, enter],
		[esc, esc, "\t", down, down, enter, enter, enter, end, enter],
	]) {
		const preview = await press(...path);
		expect(preview).toContain("› Confirm");
		expect(preview).not.toContain("↑↓");
		expect(preview).toContain("F2 ▸ Unchanged · 1");
		expect(preview).not.toContain("stable");
		expect(preview).toContain("invalid");
		expect(preview).toContain("Incompatible Thinking");
		expect(preview).toContain("equal");
		expect(preview).toContain("architect");
		const details = await press(f2);
		expect(details.indexOf("stable")).toBeGreaterThan(
			details.indexOf("architect"),
		);
		expect(await press(f2)).toEqual(preview);
	}
});

test("deletion keeps both choices and requires a visible summary after paging expanded details", async () => {
	const initial = { ...active, permanent: null };
	const { press, size, read, panel } = await setup(
		"en",
		JSON.stringify(initial),
		{ catalog: { architect: "strong", reviewer: "strong", helper: "strong" } },
		2,
	);
	Object.assign(size, { w: 38, h: 16 });
	const preview = await press(...library, ...deleteV2, down);
	for (const label of ["↑↓", "› Delete", "F2"])
		expect(preview).toContain(label);
	const page = await press(f2, pgDown);
	for (const label of ["Show focus", "PgUp/PgDn"])
		expect(page).toContain(label);
	await panel.handleInput(enter);
	await panel.handleInput(enter);
	expect(read()).toEqual(initial);
	expect(await press(f2)).toEqual(preview);
	expect(await press(f2, pgDown, f2)).toEqual(preview);
	expect(await press(enter)).toContain("Preset deleted");
});

test("single model stored permanent choice can be disabled independently while paused", async () => {
	const { press, read } = await setup(
		"en",
		JSON.stringify({
			...active,
			permanent: { kind: "forceAllModel", model: "demo/alpha" },
		}),
		{},
		2,
	);
	await press(...library, down, enter, enter);
	expect(await press(end, up, up)).toContain("› Disable permanent preset");
	const review = await press(enter);
	expect(review).toContain("demo/alpha");
	expect(review).toContain("Ordinary assignments");
	await press(enter);
	expect(read().permanent).toBeNull();
	expect(await press(end, up)).toContain("› Resume");
});
const singleKeys = ["\t", down, down, enter];
const panelSizes = [
	[38, 16],
	[66, 20],
	[83, 27],
	[104, 36],
	[160, 49],
] as const;
const screens = (["ru", "en"] as const).flatMap((lang) =>
	panelSizes.map(([w, h]) => ({ lang, w, h })),
);
const visibleText = (frame: string) => frame.replace(/[│\s]+/gu, " ").trim();
const withoutFocus = (frame: string) =>
	frame
		.split("\n")
		.map((line) => (line.includes("Esc ") ? "" : line.replace("›", " ")));

test.each(screens)(
	"$lang $w×$h deletion: horizontal arrows only select at both steps",
	async ({ lang, w, h }) => {
		const raw = JSON.stringify(active);
		const { press, panel, size, file, read } = await setup(lang, raw, {}, 2);
		Object.assign(size, { w, h });
		const ru = lang === "ru";
		const cancel = ru ? "Отмена" : "Cancel";
		const remove = ru ? "Удалить" : "Delete";
		let summary = await press(...library, ...deleteV2);
		for (const action of [ru ? "Продолжить" : "Continue", remove]) {
			expect(summary).toContain(`› ${cancel}`);
			const selected = await press(right);
			expect(selected).toContain(`› ${action}`);
			expect(selected).toContain("↑↓ ←→");
			expect(await press(right)).toEqual(selected);
			expect(await press(left)).toEqual(summary);
			expect(await press(left)).toEqual(summary);
			expect(await press(down)).toEqual(selected);
			expect(await press(up)).toEqual(summary);
			await panel.handleInput(right);
			await panel.handleInput(enter);
			expect(await press()).toEqual(selected);
			expect(readFileSync(file, "utf8")).toBe(raw);
			summary = await press(enter);
		}
		expect(read()).toEqual({ ...active, permanent: null, presets: {} });
	},
);

test.each(["ru", "en"] as const)(
	"%s preset draft arrows retain the editor and only Enter opens a cancellable review",
	async (lang) => {
		const { press, panel, file, frame, read } = await setup(
			lang,
			undefined,
			{},
			2,
		);
		const ru = lang === "ru";
		const save = ru ? "› Сохранить изменения" : "› Save changes";
		const reason = ru ? "Укажите имя пресета." : "Enter a preset name.";
		const blank = await press(...library, enter, enter);
		for (const text of [
			"⌕",
			ru ? "Название пресета" : "Preset name",
			ru ? "Отмена" : "Cancel",
			"◆",
			"▾ strong",
		])
			expect(blank).toContain(text);
		const locked = await press(down);
		expect(withoutFocus(locked)).toEqual(withoutFocus(blank));
		expect(locked).toContain(save);
		expect(locked).toContain(reason);
		expect(locked).not.toContain("Enter " + save.slice(2));
		expect(await press(enter)).toBe(locked);
		expect(withoutFocus(await press(down))).toEqual(withoutFocus(blank));
		expect(await press(up, up)).toBe(blank);
		const named = await press(enter, "Atlas", enter);
		const focused = await press(down);
		expect(withoutFocus(focused)).toEqual(withoutFocus(named));
		expect(focused).toContain(save);
		expect(focused).not.toContain(reason);
		await panel.handleInput(enter);
		await panel.handleInput(enter);
		expect(existsSync(file)).toBe(false);
		const review = frame();
		expect(review).toContain("Enter " + save.slice(2));
		expect(review).toContain(
			ru
				? "Сохранение не включает пресет"
				: "Saving does not activate a preset",
		);
		expect(review).not.toContain("⌕");
		expect(await press(esc)).toBe(focused);
		expect(existsSync(file)).toBe(false);
		expect(await press(enter)).toBe(review);
		const receipt = await press(enter);
		expect(withoutFocus(await press(down))).toEqual(withoutFocus(receipt));
		expect(Object.values(read().presets).map((p) => p.name)).toEqual(["Atlas"]);
	},
);

test.each(screens)(
	"$lang $w×$h preset creation keeps the choices still as their hints change",
	async ({ lang, w, h }) => {
		const { press, size } = await setup(lang);
		Object.assign(size, { w, h });
		const choices = (frame: string) =>
			frame
				.split("\n")
				.findIndex((line) =>
					line.includes(
						lang === "ru" ? "Из текущих настроек" : "From current settings",
					),
				);
		const start = choices(await press(...library, enter));
		expect(start).toBeGreaterThan(0);
		for (const key of [down, down, down, up, up, up])
			expect(choices(await press(key))).toBe(start);
	},
);

test("preset editor does not scroll back when the previous agent is already visible", async () => {
	const { press, size } = await setup("en", undefined, {
		catalog: { architect: "strong", review: "strong", helper: "strong" },
	});
	size.w = 38;
	size.h = 16;
	const last = await press(...startEmpty, end);
	expect(last).toContain("›   helper");
	expect(last).toContain("review");
	const previous = await press(up);
	expect(previous).toContain("›   review");
	expect(withoutFocus(previous)).toEqual(withoutFocus(last));
});

test.each(screens)(
	"$lang $w×$h shows all available sections, library explanation and last preset actions",
	async ({ lang, w, h }) => {
		const ru = lang === "ru";
		const { press, frame, size } = await setup(
			lang,
			JSON.stringify({
				...active,
				permanent: null,
				roles: {
					"code-reviewer": {
						model: "openai-codex/gpt-5.3-codex",
						thinking: "xhigh",
					},
				},
			}),
			{
				catalog: {
					architect: "strong",
					"code-reviewer": "strong",
					detective: "standard",
					helper: "standard",
					writer: "standard",
					analyst: "cheap",
					planner: "cheap",
					documentation: "cheap",
					reviewer: "cheap",
					solo: null,
				},
				assignments: {
					project: {
						groups: {
							strong: { model: "anthropic/claude-opus-4-6", thinking: "high" },
						},
					},
				},
			},
			2,
		);
		Object.assign(size, { w, h });
		const agents = ru ? "Агенты 10" : "Agents 10";
		const presets = ru ? "Пресеты" : "Presets";
		const all = ru ? "Одна модель для всех" : "One model for all";
		const tabs =
			w === 38 ? `${agents} · ${all}` : `${agents}    [ ${presets} ]    ${all}`;
		const initial = frame();
		expect
			.soft(initial)
			.toContain(
				w === 38
					? `${presets} · ${all}`
					: `[ ${agents} ]    ${presets}    ${all}`,
			);
		expect(initial).toMatch(
			/▾ strong[\s\S]*› {3}architect[\s\S]*high[\s\S]*code-reviewer[\s\S]*xhigh *◆/,
		);
		if (w === 38) {
			expect
				.soft(initial)
				.toMatch(
					/anthropic\/claude-opus-4-6 +high[\s\S]*code-reviewer[\s\S]*openai-codex\/gpt-5.3-codex◆ xhigh◆/,
				);
			const project = ru ? "Проект · strong" : "Project · strong";
			expect(initial.split(project)).toHaveLength(3);
			expect(
				(await press(down)).split(ru ? "Мои настройки" : "My settings"),
			).toHaveLength(3);
		}
		const list = await press(...library);
		expect.soft(list).toContain(tabs);
		const note = ru
			? "«Включить» — для всех ваших сессий проекта. Временный выбор не меняет постоянный."
			: "Activate applies to all your sessions in this project. A temporary choice keeps your permanent selection intact.";
		expect
			.soft(visibleText(list))
			.toContain(`${note} › ＋ ${ru ? "Создать пресет" : "Create preset"}`);
		const expanded = await press(end, up, enter);
		expect.soft(expanded).toContain(tabs);
		expect(expanded).toContain("Atlas");
		expect(cardRows(expanded).slice(-3)).toEqual(
			ru
				? ["›   Переименовать", "    Создать копию", "    Удалить"]
				: ["›   Rename", "    Make a copy", "    Delete"],
		);
	},
);

test.each(screens)(
	"$lang $w×$h one model card opens Settings before and after editing without losing the choice",
	async ({ lang, w, h }) => {
		const { press, size, read, panel, frame } = await setup(
			lang,
			JSON.stringify(active),
			{},
			2,
		);
		Object.assign(size, { w, h });
		const ru = lang === "ru";
		const settings = ru ? "Настройки" : "Settings";
		const mine = ru ? "Мои настройки" : "My settings";
		const session = ru ? "Только эта сессия" : "This session only";
		const personalAudience = ru
			? "Только для вас в этом проекте. Действуют во всех ваших сессиях. Файлы проекта не изменятся."
			: "Only for you in this project. Applies across your sessions. No project files change.";
		const sessionAudience = ru
			? "Только для новых запусков в текущей сессии. В новой сессии эти настройки не действуют."
			: "Only for new launches in this session. These settings do not carry over to a new session.";
		const personalContext = `${mine} ${personalAudience}`;
		const sessionContext = `${session} ${sessionAudience}`;
		const scope = ru ? "Куда сохранять" : "Where to save";
		const to = ru ? "Куда сохранить?" : "Save to";
		const save = ru ? "Сохранить изменения" : "Save changes";
		const draft = ru ? "Черновик" : "Draft";
		const note = ru
			? "После сохранения одна модель будет действовать для новых запусков дочерних агентов."
			: "After saving, one model will apply to new child agent launches.";
		const restore = ru
			? "После отключения снова будут действовать обычные настройки агентов и групп."
			: "Turning this off will restore regular agent and group settings.";
		const pi = ru ? "По умолчанию в Pi" : "Pi default";
		let card = await press(...singleKeys);
		for (const dirty of [false, true]) {
			if (dirty) {
				const picker = await press(enter);
				expect(await press("\t")).toEqual(picker);
				expect.soft(visibleText(picker)).toContain(personalContext);
				expect
					.soft(visibleText(await press("alpha")))
					.toContain(personalContext);
				card = await press(enter);
				expect.soft(card).toContain(draft);
			} else expect.soft(card).not.toContain(draft);
			expect
				.soft(card)
				.toContain(dirty && w < 66 ? `${draft} · Tab` : `Tab ${settings}`);
			const body = visibleText(card);
			expect.soft(body).toContain(`${to} ${personalContext}`);
			const model = `› ${ru ? "Модель" : "Model"} ${dirty ? "demo/alpha" : ru ? "Выбор модели" : "Choose model"}`;
			const field = `Thinking low ${pi}`;
			expect.soft(body).toContain(`${model} ${field} ${note}`);
			expect
				.soft(card)
				.toMatch(new RegExp(`Thinking +low +│ *\\n *│ +${pi} +│`));
			if (w !== 38) expect.soft(body).toContain(`${note} ${restore} ${save}`);
			const thinking = await press(down);
			expect(thinking).toContain("› Thinking");
			expect(withoutFocus(thinking)).toEqual(withoutFocus(card));
			const saving = await press(down);
			if (w !== 38)
				expect(withoutFocus(saving)).toEqual(withoutFocus(thinking));
			expect
				.soft(visibleText(saving))
				.toContain(`${field} ${note} ${restore} › ${save}`);
			if (dirty) {
				expect(await press(enter)).toContain(
					ru ? "› Подтвердить" : "› Confirm",
				);
				expect(read()).toEqual(active);
				expect(await press(esc)).toEqual(saving);
			}
			expect(await press(up)).toEqual(thinking);
			expect(await press(up)).toEqual(card);
			const menu = await press("\t");
			expect
				.soft(visibleText(menu))
				.toContain(`› Language / Язык ${scope} ${mine}`);
			expect(await press(esc)).toEqual(card);
		}
		expect(await press("\t", enter)).toContain("Auto —");
		expect(await press(esc, esc)).toEqual(card);
		const picker = await press(down, enter);
		expect(await press("\t")).toEqual(picker);
		expect.soft(visibleText(picker)).toContain(personalContext);
		const withLevel = await press(down, enter);
		expect(withLevel).toMatch(/› Thinking +off/);
		expect(withLevel).not.toContain(pi);
		const choices = visibleText(await press("\t", down, enter, down));
		expect(choices).toContain(
			ru
				? "✓ Мои настройки Для вас в этом проекте, между сессиями. › Только эта сессия Только для новых запусков в этой сессии."
				: "✓ My settings For you in this project, across sessions. › This session only Only for new launches in this session.",
		);
		for (const key of [enter, down, enter]) await panel.handleInput(key);
		expect(frame()).toContain(
			ru ? "› Отменить правки и перейти" : "› Discard changes and switch",
		);
		expect(await press(esc)).toEqual(withLevel);
		const warning = await press("\t", down, enter, down, enter);
		expect(warning).toContain(
			ru ? "› Остаться и продолжить правку" : "› Stay and keep editing",
		);
		expect(warning).toContain(
			ru ? "Отменить правки и перейти" : "Discard changes and switch",
		);
		expect(visibleText(warning)).toContain(
			ru
				? `В области «${mine}» есть несохранённые изменения. При переходе в «${session}» они будут потеряны.`
				: `You have unsaved changes in “${mine}”. Switching to “${session}” will discard them.`,
		);
		expect(await press(esc)).toEqual(withLevel);
		expect(await press(home, enter, down, enter, enter)).toContain(
			"demo/alpha",
		);
		const clean = await press(home, enter, down, enter, down, enter);
		expect(clean).not.toContain(draft);
		expect(clean).not.toContain("demo/alpha");
		expect(clean).not.toMatch(/Thinking +off/);
		expect(visibleText(clean)).toContain(`Thinking low ${pi}`);
		expect(visibleText(clean)).toContain(`${to} ${sessionContext}`);
		expect
			.soft(visibleText(await press(down, enter)))
			.toContain(sessionContext);
		expect.soft(visibleText(await press("alpha"))).toContain(sessionContext);
		expect
			.soft(visibleText(await press(enter, down, enter)))
			.toContain(sessionContext);
		expect(read()).toEqual(active);
	},
);

test.each(screens)(
	"$lang $w×$h single model keeps an incompatible explicit level and blocks Save until corrected",
	async ({ lang, w, h }) => {
		const { press, size, read } = await setup(
			lang,
			JSON.stringify(active),
			{},
			2,
		);
		Object.assign(size, { w, h });
		const ru = lang === "ru";
		const issue = ru ? "Несовместимый Thinking" : "Incompatible Thinking";
		const save = ru ? "› Сохранить изменения" : "› Save changes";
		const confirm = ru ? "› Подтвердить" : "› Confirm";
		const changed = await press(
			...singleKeys,
			enter,
			enter,
			down,
			enter,
			end,
			enter,
			up,
			enter,
			down,
			enter,
		);
		expect(changed).toMatch(/Thinking +high/);
		expect
			.soft(visibleText(changed))
			.toContain("architect · demo/plain · high");
		const locked = await press(end);
		expect(locked).toContain(save);
		expect
			.soft(visibleText(locked))
			.toContain(
				`${issue} ${ru ? "Выберите доступный уровень" : "Choose a supported level"}: off ${ru ? "Модель" : "Model"} / Thinking`,
			);
		expect.soft(locked).not.toContain("Enter");
		expect(await press(enter)).toEqual(locked);
		const restored = await press(up, up, enter, up, enter);
		expect(restored).toMatch(/Thinking +high/);
		expect(restored).not.toContain(issue);
		expect(await press(end, enter)).toContain(confirm);
		const fixed = await press(
			esc,
			up,
			up,
			enter,
			down,
			enter,
			down,
			enter,
			end,
			enter,
		);
		expect(fixed).toMatch(/Thinking +off/);
		expect(fixed).not.toContain(issue);
		expect(await press(end, enter)).toContain(confirm);
		expect(read()).toEqual(active);
	},
);

test.each(["ru", "en"] as const)(
	"%s one model rejects incompatible Pi Thinking on model selection and restoring inheritance",
	async (lang) => {
		const { press, read } = await setup(lang, JSON.stringify(active), {}, 2);
		const ru = lang === "ru";
		const pi = ru ? "По умолчанию в Pi" : "Pi default";
		const issue = ru ? "Несовместимый Thinking" : "Incompatible Thinking";
		for (const keys of [
			[...singleKeys, enter, down, enter],
			[esc, up, enter, home, enter],
		]) {
			const draft = visibleText(await press(...keys));
			expect(draft).toContain(`Thinking ${pi}`);
			expect(draft).toContain(`architect · demo/plain · low ${issue}`);
			expect(draft).toContain(
				ru
					? "Выберите доступный уровень: off"
					: "Choose a supported level: off",
			);
			const locked = await press(end);
			expect(locked).not.toContain("Enter");
			expect(await press(enter)).toEqual(locked);
			const levels = visibleText(await press(up, enter));
			expect(levels).toContain(`› ✓ ${pi} off`);
			expect(levels).not.toContain("low");
			const fixed = await press(down, enter);
			expect(fixed).toMatch(/› Thinking +off/);
			expect(fixed).not.toContain(issue);
			const forecast = await press(end, enter);
			expect(forecast).toContain(ru ? "› Подтвердить" : "› Confirm");
			expect(forecast).toContain("demo/plain");
			expect(forecast).toContain("off");
			expect(read()).toEqual(active);
		}
		await press(enter);
		expect(read().permanent).toEqual({
			kind: "forceAllModel",
			model: "demo/plain",
			thinking: "off",
		});
	},
);

test("one model allows inherited Thinking when session off protects every agent", async () => {
	const { press, read } = await setup(
		"en",
		JSON.stringify(active),
		{ assignments: { session: { roles: { architect: { thinking: "off" } } } } },
		2,
	);
	const draft = await press(...singleKeys, enter, down, enter);
	expect(visibleText(draft)).toContain("Thinking Pi default");
	expect(draft).not.toContain("Incompatible Thinking");
	const forecast = await press(end, enter);
	expect(forecast).toContain("Exceptions · Model 0 · Thinking 1");
	expect(forecast).toContain("off");
	expect(forecast).toContain("› Confirm");
	expect(read()).toEqual(active);
	await press(enter);
	expect(read().permanent).toEqual({
		kind: "forceAllModel",
		model: "demo/plain",
	});
});

test.each([{}, sample.catalog])(
	"one model keeps inherited rejection without a verified agent forecast: %j",
	async (catalog) => {
		const { press, defaults } = await setup(
			"en",
			undefined,
			{ catalog, assignments: {} },
			2,
		);
		defaults.model = "demo/plain";
		const draft = await press(...singleKeys, enter, down, enter, end);
		expect(draft).toContain("demo/plain · low");
		expect(draft).toContain("Incompatible Thinking");
		expect(await press(enter)).toEqual(draft);
	},
);

test("one model still blocks an explicit unsupported level masked by session Thinking", async () => {
	const { press, read } = await setup(
		"en",
		JSON.stringify(active),
		{ assignments: { session: { roles: { architect: { thinking: "off" } } } } },
		2,
	);
	await press(...singleKeys, enter, enter, down, enter, end, enter);
	const draft = await press(up, enter, down, enter, end);
	expect(draft).toContain("demo/plain · high");
	expect(draft).toContain("Incompatible Thinking");
	expect(await press(enter)).toEqual(draft);
	expect(read()).toEqual(active);
});

test("one model refreshes explicit Thinking on Esc from a revised forecast", async () => {
	const { press, defaults, read } = await setup(
		"en",
		JSON.stringify(active),
		{},
		2,
	);
	defaults.plainLevels = ["off", "low", "high"];
	await press(...singleKeys, enter, down, enter, down, enter, end, enter);
	expect(await press(end, enter)).toContain("› Confirm");
	defaults.plainLevels = ["off", "low", "medium"];
	const revised = await press(enter);
	expect(revised).toContain("Settings changed. Review the draft.");
	expect(revised).not.toContain("Enter Confirm");
	const draft = await press(esc);
	expect(draft).toMatch(/Thinking +high/);
	expect(draft).toContain("architect · demo/plain · high");
	expect(draft).toContain("Choose a supported level: off, low, medium");
	expect(draft).not.toContain("Enter");
	expect(await press(enter)).toEqual(draft);
	const picker = await press(up, enter);
	expect(picker).not.toContain("high");
	expect(picker).toContain("medium");
	expect(await press(end, enter)).toMatch(/Thinking +medium/);
	expect(await press(end, enter)).toContain("› Confirm");
	expect(read()).toEqual(active);
});

test.each(["ru", "en"] as const)(
	"%s one model distinguishes missing child evidence, inherited off and explicit off",
	async (lang) => {
		const { press, defaults, read } = await setup(
			lang,
			JSON.stringify(active),
			{},
			2,
		);
		const pi = lang === "ru" ? "По умолчанию в Pi" : "Pi default";
		defaults.offline = true;
		expect(visibleText(await press(...singleKeys))).toContain(`Thinking ${pi}`);
		const unknown = visibleText(await press(enter, enter));
		expect(unknown).toContain(`Thinking ${pi}`);
		expect(unknown).not.toContain(
			lang === "ru" ? "Несовместимый Thinking" : "Incompatible Thinking",
		);
		defaults.offline = false;
		defaults.thinking = "off";
		expect(visibleText(await press(enter, down, enter))).toContain(
			`Thinking off ${pi}`,
		);
		expect(visibleText(await press(down, enter))).toContain(`› ✓ ${pi}`);
		const explicit = await press(down, enter);
		expect(explicit).toMatch(/› Thinking +off/);
		expect(explicit).not.toContain(pi);
		defaults.thinking = "high";
		expect(visibleText(await press(up, enter, up, enter))).toContain(
			"Thinking off",
		);
		expect(visibleText(await press(down, enter, home, enter))).toContain(
			`Thinking high ${pi}`,
		);
		await press(end, enter);
		defaults.thinking = "invalid";
		expect(visibleText(await press(esc))).toContain(`Thinking ${pi}`);
		defaults.thinking = "low";
		await press(end, enter, enter);
		expect(read().permanent).toEqual({
			kind: "forceAllModel",
			model: "demo/alpha",
		});
	},
);

test.each(["ru", "en"] as const)(
	"%s single model and library qualify personal activation under pause and temporary selection",
	async (lang) => {
		const ru = lang === "ru";
		const effect = ru
			? "Во всех ваших сессиях проекта без перекрытия"
			: "All your project sessions without overrides";
		for (const pause of [true, false]) {
			const data = pause
				? active
				: {
						...active,
						presets: {
							b: {
								name: "Beacon",
								groups: { strong: { model: "demo/plain", thinking: "off" } },
								roles: {},
							},
							...active.presets,
						},
					};
			const { press, size, read } = await setup(
				lang,
				JSON.stringify(data),
				{},
				2,
			);
			const agents = await press(
				...library,
				...(pause ? [down] : temporaryV2),
				enter,
				enter,
				esc,
			);
			if (!pause) expect(agents).toContain("Beacon");
			size.w = 38;
			size.h = 16;
			expect.soft(visibleText(await press(...library))).toContain(effect);
			const models = await press(esc, ...singleKeys, enter);
			expect.soft(visibleText(models)).toContain(effect);
			const card = await press(enter);
			expect.soft(visibleText(card)).toContain(effect);
			Object.assign(size, { w: 83, h: 27 });
			expect.soft(visibleText(await press(down, enter))).toContain(effect);
			const masked = visibleText(await press(esc));
			expect(masked).toContain(effect);
			expect(masked).not.toContain(
				ru ? "После отключения" : "Turning this off",
			);
			const summary = visibleText(await press(end, enter));
			expect(summary).toContain(
				pause
					? ru
						? "Снова использовать постоянные пресеты"
						: "Resume permanent presets"
					: ru
						? "Отключить временный набор"
						: "Disable temporary preset",
			);
			expect(summary).toContain("0/1");
			const temporaryCard = await press(
				esc,
				home,
				enter,
				down,
				enter,
				down,
				enter,
			);
			expect(temporaryCard).toContain(
				ru ? "Только эта сессия" : "This session only",
			);
			expect(visibleText(temporaryCard)).not.toContain(effect);
			expect(visibleText(temporaryCard)).toContain(
				pause
					? ru
						? "После отключения постоянные пресеты снова будут приостановлены."
						: "Turning this off will pause persistent presets again."
					: ru
						? "После отключения вернётся пресет «Atlas»."
						: "Turning this off will restore the “Atlas” preset.",
			);
			if (!pause) {
				expect(temporaryCard).not.toContain("Beacon");
				const enabled = await press(down, enter, enter, end, enter, enter);
				expect(enabled).toContain(
					ru
						? "Отключить режим «Одна модель для всех»"
						: "Turn off single model",
				);
				expect(await press(home, enter)).toContain("Atlas");
				const restored = await press(enter);
				expect(restored).toContain("Atlas");
				expect(restored).not.toContain("Beacon");
				expect(restored).toMatch(/architect +demo\/alpha +high/);
			}
			expect(read()).toEqual(data);
		}
	},
);

test("one model language switch saves only the profile and restores the draft focus", async () => {
	const { press, languageFile, read } = await setup(
		"en",
		JSON.stringify(active),
		{},
		2,
	);
	const review = await press(
		...singleKeys,
		enter,
		enter,
		down,
		"\t",
		enter,
		end,
	);
	expect(review).toContain("Personal preference across projects.");
	expect(review).toContain("Auto — English → Русский");
	const draft = await press(enter);
	expect(draft).toContain("Язык профиля сохранён: Русский");
	expect(draft).toContain("Черновик");
	expect(draft).toContain("demo/alpha");
	expect(draft).toContain("› Thinking");
	expect(read()).toEqual(active);
	expect(JSON.parse(readFileSync(languageFile, "utf8"))).toEqual({
		version: 1,
		language: "ru",
	});
});

test.each(["en", "ru"] as const)(
	"single model receipts follow language changes on Agents starting in %s",
	async (lang) => {
		const { press, read } = await setup(lang, JSON.stringify(active), {}, 2);
		const other = lang === "en" ? "ru" : "en";
		const switchTo = async (target: Language) => {
			const before = read();
			const choice = target === "ru" ? [end] : [home, down];
			const list = await press("\t", end, enter, ...choice, enter);
			expect(read()).toEqual(before);
			expect
				.soft(list)
				.not.toContain(target === "ru" ? "Saved ·" : "Сохранено ·");
			return visibleText(list);
		};
		const enabled = {
			en: "Saved · Activate · One model for all · demo/alpha · Pi default · My settings One model for all · demo/alpha · Pi default · My settings",
			ru: "Сохранено · Включить · Одна модель для всех · demo/alpha · По умолчанию в Pi · Мои настройки Одна модель для всех · demo/alpha · По умолчанию в Pi · Мои настройки",
		};
		const disabled = {
			en: "Saved · Turn off single model · My settings Ordinary assignments",
			ru: "Сохранено · Отключить режим «Одна модель для всех» · Мои настройки Обычные назначения",
		};
		const saved = await press(...singleKeys, enter, enter, end, enter, enter);
		expect(visibleText(saved)).toContain(enabled[lang]);
		const list = await switchTo(other);
		expect.soft(list).toContain(enabled[other]);
		expect(list).toContain(
			other === "ru"
				? "Home · Отключить режим «Одна модель для всех»"
				: "Home · Turn off single model",
		);
		const result = await press(home, enter, enter);
		expect(visibleText(result)).toContain(disabled[other]);
		expect(await switchTo(lang)).toContain(disabled[lang]);
	},
);

test("single model search and navigation accept batched Pi input before redraw", async () => {
	const { press, panel, frame } = await setup(
		"en",
		JSON.stringify(active),
		{},
		2,
	);
	await press(...singleKeys, enter);
	await Promise.all([..."plain"].map((key) => panel.handleInput(key)));
	expect(frame()).toContain("› demo/plain");
	expect(frame()).not.toContain("demo/alpha");
	await press(enter);
	await Promise.all([down, down].map((key) => panel.handleInput(key)));
	expect(frame()).toContain("› Save changes");
	expect(await press(home)).toContain("› Save to");
});
test.each([38, 83])(
	"single model policy warning stays above filtered agents and empty results at %i",
	async (w) => {
		const { press, size, cwd } = await setup(
			"en",
			JSON.stringify({
				...active,
				permanent: {
					kind: "forceAllModel",
					model: "demo/plain",
					thinking: "off",
				},
			}),
			{
				catalog: { architect: "strong", review: "strong" },
				assignments: {
					session: { roles: { architect: { model: "demo/alpha" } } },
				},
			},
			2,
		);
		size.w = w;
		size.h = w === 38 ? 16 : 27;
		writeFileSync(
			join(cwd, ".pi/agent-models.rules.json"),
			JSON.stringify({
				version: 1,
				deniedModels: ["demo/plain"],
				deniedProviders: [],
			}),
		);
		await press(...library, esc);
		const filtered = await press("arch");
		expect(filtered.split("⌕")[0]).toContain("Cannot launch: 1 of 2.");
		const full = w === 38 ? await press("\x1b[5~") : filtered;
		expect(full).toContain("review · 🔒 Project blocks this");
		expect(full).toContain("demo/plain");
		const empty = await press("zzz");
		expect(empty).toContain("Cannot launch: 1 of 2.");
		expect(empty).toContain("review · 🔒 Project blocks this");
	},
);
test("single model never selects forbidden models or unsupported levels", async () => {
	const { press, cwd } = await setup("en", JSON.stringify(active), {}, 2);
	writeFileSync(
		join(cwd, ".pi/agent-models.rules.json"),
		JSON.stringify({
			version: 1,
			deniedModels: ["demo/alpha"],
			deniedProviders: [],
		}),
	);
	const blocked = await press(...singleKeys, enter);
	expect(blocked).toContain("🔒 Project blocks this model");
	expect(await press(enter)).toEqual(blocked);
	const levels = await press(down, enter, down, enter);
	expect(levels).toContain("off");
	expect(levels).not.toContain("max");
});
test("single model retains the reviewed choice after failed writes and requires a new visible retry", async () => {
	const { storage } = await import("../src/infrastructure/index.js");
	const replace = vi
		.spyOn(storage, "replace")
		.mockResolvedValueOnce("backupFailed");
	const { press, panel, frame, read } = await setup(
		"en",
		JSON.stringify(active),
		{},
		2,
	);
	await press(...singleKeys, enter, enter, end, enter);
	await panel.handleInput(enter);
	await panel.handleInput(enter);
	expect(replace).toHaveBeenCalledOnce();
	expect(frame()).toContain("Cannot preserve");
	expect(frame()).toContain("› Confirm");
	expect(read().permanent).toEqual(active.permanent);
	expect(await press(enter)).toContain("Saved");
	expect(read().permanent?.kind).toBe("forceAllModel");
	replace.mockResolvedValueOnce("backupFailed");
	expect(await press(home, enter, enter)).toContain("Cannot preserve");
	expect(read().permanent?.kind).toBe("forceAllModel");
	await press(enter);
	expect(read().permanent).toBeNull();
});
test("single model uses one focus even with no matches; cancel returns to disable", async () => {
	const { press } = await setup(
		"en",
		JSON.stringify({
			...active,
			permanent: {
				kind: "forceAllModel",
				model: "demo/alpha",
				thinking: "high",
			},
		}),
		{},
		2,
	);
	const card = await press(enter);
	expect(card).not.toContain("Personal · Role");
	await press(esc);
	const empty = await press("zzz", home);
	expect(empty.match(/›/g)).toHaveLength(1);
	expect(await press(enter, esc)).toContain("› Turn off");
	expect(await press(enter)).toContain("› Confirm");
});
test("single model forecast keeps session exceptions outside folded and filtered results", async () => {
	const { press, size, read } = await setup(
		"en",
		JSON.stringify(active),
		{
			catalog: { architect: "strong", review: "strong", solo: null },
			assignments: {
				session: {
					roles: { review: { thinking: "off" }, solo: { model: "pi" } },
				},
			},
		},
		2,
	);
	size.w = 160;
	size.h = 49;
	const section = ["\t", down, down, enter, enter, "alpha", enter, end, enter];
	const full = await press(...section);
	expect(full).toContain("Exceptions · Model 1 · Thinking 1");
	expect(full).toContain("review");
	expect(full).toContain("solo");
	await press(esc, esc, down, enter);
	expect(await press("arch", left, ...section)).toEqual(full);
	await press(enter);
	expect(read().permanent?.kind).toBe("forceAllModel");
});
test("one model shows the replaced preset before confirmation and lets agents preview and cancel disabling", async () => {
	const { press, read } = await setup("en", JSON.stringify(active), {}, 2);
	expect(await press("\t", down, down, enter)).toContain("One model for all");
	const forecast = await press(enter, enter, end, enter);
	expect(forecast).toContain("Atlas");
	expect(forecast).toContain("Pi default");
	expect(read().permanent).toEqual(active.permanent);
	expect(await press(enter)).toContain("Turn off single model");
	expect(read().permanent).toEqual({
		kind: "forceAllModel",
		model: "demo/alpha",
	});
	expect(await press(home, enter)).toContain("Ordinary assignments");
	expect(await press(esc)).toContain("Turn off single model");
	expect(read().permanent?.kind).toBe("forceAllModel");
	await press(home, enter, enter);
	expect(read().permanent).toBeNull();
});
test.each(["ru", "en"] as const)(
	"%s single model keeps the complete confirmation on the minimum panel",
	async (lang) => {
		const { size, press, read } = await setup(
			lang,
			JSON.stringify(active),
			{},
			2,
		);
		size.w = 38;
		size.h = 16;
		const confirm = lang === "ru" ? "› Подтвердить" : "› Confirm";
		const summary = await press(
			"\t",
			down,
			down,
			enter,
			enter,
			enter,
			end,
			enter,
		);
		expect(summary).toContain(confirm);
		expect(summary).toContain("Atlas");
		const agents = await press(enter);
		const header = agents.split("strong")[0] ?? "";
		expect(header).toContain("demo/alpha");
		expect(header).toContain(
			lang === "ru" ? "По умолчанию в Pi" : "Pi default",
		);
		expect(header).toContain(
			lang === "ru" ? "Одна модель для всех" : "One model for all",
		);
		expect(agents).toContain("Home");
		expect(await press(home, enter)).toContain(confirm);
		await press(enter);
		expect(read().permanent).toBeNull();
	},
);
test.each(["ru", "en"] as const)(
	"%s v2 shows scope and requires a visible forecast before applying",
	async (lang) => {
		const { press, read, frame, panel } = await setup(
			lang,
			JSON.stringify({ ...active, permanent: null }),
			{},
			2,
		);
		const label = lang === "ru" ? "Включить" : "Activate";
		expect(cardRows(await press(...library, ...firstCardV2))).toContain(
			`› ${label}`,
		);
		await panel.handleInput(enter);
		await panel.handleInput(enter);
		expect(frame()).toContain("Atlas");
		expect(read().permanent).toBeNull();
		await press(esc);
		expect(read().permanent).toBeNull();
		const preview = await press(enter);
		expect(preview).toContain("Thinking");
		expect(preview).toContain("architect");
		await press(enter);
		expect(read().permanent).toEqual(active.permanent);
		await press(esc);
		expect(frame()).toContain("Atlas");
		expect(frame()).not.toContain("v1:");
	},
);
test("temporary preset masks same-scope assignments and only disabling the preset reveals them", async () => {
	const data = {
		...active,
		permanent: null,
		presets: { p: { ...original, name: "Engineering reviews" } },
	};
	const { press, size, read, frame } = await setup(
		"en",
		JSON.stringify(data),
		{},
		2,
	);
	await press(...library, ...temporaryV2, enter, enter, esc);
	const summary = await press(
		enter,
		"p",
		down,
		enter,
		"m",
		end,
		enter,
		"t",
		home,
		down,
		down,
		enter,
		"s",
		enter,
	);
	expect(summary).toContain("Disable temporary preset");
	expect(summary).toContain("demo/plain");
	size.w = 38;
	size.h = 16;
	const narrow = frame();
	if (narrow.includes("Enter Save")) {
		expect(narrow).toContain("Engineering reviews");
		expect(narrow).toContain("demo/plain");
		expect(narrow).toContain("off");
	} else expect(narrow).toContain("Enlarge");
	expect(read()).toEqual(data);
});
test("temporary preset role exceptions remain visible when group Thinking changes", async () => {
	const data = {
		...active,
		permanent: null,
		presets: { p: { ...original, roles: { architect: { thinking: "high" } } } },
	};
	const { press, size } = await setup("en", JSON.stringify(data), {}, 2);
	size.w = 104;
	size.h = 36;
	await press(...library, ...temporaryV2, enter, enter);
	expect(await press(down)).toContain("› Edit");
	const summary = await press(
		enter,
		enter,
		down,
		enter,
		home,
		enter,
		...apply,
		home,
		enter,
	);
	expect(summary).toContain("architect: Thinking");
});

test("temporary selection is identified in edit and masked permanent activation receipt", async () => {
	const { press, read } = await setup(
		"en",
		JSON.stringify({ ...active, permanent: null }),
		{},
		2,
	);
	const receipt = await press(...library, ...temporaryV2, enter, enter);
	expect(receipt).toContain("This session only");
	expect(read().permanent).toBeNull();
	expect(receipt).toContain("› Disable temporary preset");
	const edit = await press(down, enter);
	expect(edit).toContain("Active in: This session only");
	const summary = await press(esc, up, up, enter);
	expect(summary).toContain("Disable temporary preset");
	expect(await press(enter)).toContain("My settings");
});
test("ordinary session confirmation in v2 shows the effective preset Thinking", async () => {
	const { press } = await setup("en", JSON.stringify(active), {}, 2);
	const frame = await press(enter, "m", end, enter, "s", enter);
	expect(frame).toContain("Next launch");
	expect(frame).toContain("high");
});

const compact = (s: string) => s.replace(/[│\s]/gu, "");

test.each(["ru", "en"] as const)(
	"%s confirmation names Save changes even at 38×16",
	async (lang) => {
		const { size, press } = await setup(lang);
		size.w = 38;
		size.h = 16;
		const summary = await press(
			...startEmpty,
			enter,
			"Atlas",
			enter,
			down,
			enter,
		);
		expect(summary).toContain(
			lang === "ru" ? "Enter Сохранить изменения" : "Enter Save changes",
		);
		expect(summary).not.toContain("…");
	},
);

test.each(["ru", "en"] as const)(
	"%s list and ordinary assignment editor explain v1 refusal without losing editing",
	async (lang) => {
		const { press, frame, read, size } = await setup(
			lang,
			JSON.stringify(active),
		);
		const blocked =
			lang === "ru"
				? "v1: Пресет блокирует запуск"
				: "v1: Launch blocked by preset";
		size.w = 38;
		size.h = 16;
		for (const screen of [frame(), await press(enter)]) {
			expect(screen).toContain(blocked);
			expect(screen).toContain("Atlas");
			expect(screen).not.toContain("demo/alpha");
		}
		size.w = 83;
		size.h = 27;
		const draft = await press("t", end, enter, "s", enter);
		expect(draft).toContain(blocked);
		expect(draft).toContain("Atlas");
		expect(draft).not.toContain(
			lang === "ru" ? "Следующий запуск:" : "Next launch:",
		);
		expect(await press(enter)).toContain(blocked);
		expect(read()).toEqual({
			...active,
			roles: { architect: { model: "pi", thinking: "high" } },
		});
		expect(await press(...edit, home)).toContain("Atlas");
	},
);

test.each(["ru", "en"] as const)(
	"%s single role shows the permanent selection and v1 refusal, not unverified child facts",
	async (lang) => {
		const { frame, press } = await setup(
			lang,
			JSON.stringify({
				...active,
				permanent: {
					kind: "forceAllModel",
					model: "demo/plain",
					thinking: "off",
				},
			}),
			{ role: "architect" },
		);
		for (const screen of [frame(), await press(enter)]) {
			expect(screen).toContain(
				lang === "ru"
					? "v1: Пресет блокирует запуск"
					: "v1: Launch blocked by preset",
			);
			expect(screen).toContain("demo/plain");
			expect(screen).toContain("off");
			expect(screen).not.toContain("demo/alpha");
		}
	},
);

test("filtering out the last row cannot hide the permanent selection or refusal", async () => {
	const { press } = await setup("en", JSON.stringify(active));
	const empty = await press("xyz");
	expect(empty).toContain("No matches");
	expect(empty).toContain("Atlas");
	expect(empty).toContain("v1: Launch blocked by preset");
});

test("a group remains editable with permanent selection; its members are not presented as ordinary launches", async () => {
	const { press, read } = await setup("en", JSON.stringify(active));
	const group = await press(home, enter);
	expect(group).toContain("v1: Launch blocked by preset");
	expect(group).toContain("architect");
	expect(group).not.toContain("demo/alpha");
	const summary = await press("t", end, enter, "s", enter);
	expect(summary).toContain("Ordinary assignments only");
	expect(summary).toContain("Thinking: high");
	expect(summary).not.toContain("Next launch:");
	await press(enter);
	expect(read()).toEqual({
		...active,
		groups: { strong: { thinking: "high" } },
	});
});

test.each(["role", "group"])(
	"the session %s card names the incompatible preset pair and refuses confirmation",
	async (subject) => {
		const data = {
			...active,
			groups: { strong: { thinking: "off" } },
			presets: {
				p: { ...original, roles: { architect: { thinking: "max" } } },
			},
		};
		const { press, read } = await setup("en", JSON.stringify(data));
		if (subject === "group") await press(home);
		const blocked = await press(
			enter,
			"p",
			down,
			enter,
			"m",
			end,
			enter,
			"s",
			enter,
		);
		for (const text of [
			"v1: Launch blocked by preset",
			"architect",
			"demo/plain",
			"max",
			"Choose a supported level: off",
		])
			expect(blocked).toContain(text);
		expect(blocked).not.toContain("Enter Save");
		expect(read()).toEqual(data);
	},
);

test("a failed personal read during a name edit requires recheck and a freshly rendered summary", async () => {
	const raw = JSON.stringify(active);
	const { press, file, read, panel, frame } = await setup("en", raw);
	await press(...startEmpty, enter, "Retry");
	rmSync(file);
	mkdirSync(file);
	expect(await press(enter, down)).toContain("Enter Recheck");
	rmSync(file, { recursive: true });
	writeFileSync(file, raw);
	await panel.handleInput(enter);
	await panel.handleInput(enter);
	expect(read()).toEqual(active);
	expect(frame()).toContain("Enter Save changes");
	expect(await press(enter)).toContain("Saved");
	expect(Object.values(read().presets).map((p) => p.name)).toEqual([
		"Atlas",
		"Retry",
	]);
});

test("a transient proof failure at confirmation permits rechecking but requires a fresh visible summary", async () => {
	const { press, read, defaults, panel, frame } = await setup(
		"en",
		JSON.stringify(active),
	);
	await press(
		...edit,
		down,
		enter,
		down,
		enter,
		home,
		enter,
		...apply,
		home,
		enter,
	);
	defaults.offline = true;
	expect(await press(enter)).toContain("Launch not verified");
	expect(frame()).toContain("Enter Recheck");
	expect(read()).toEqual(active);
	defaults.offline = false;
	await panel.handleInput(enter);
	await panel.handleInput(enter);
	expect(read()).toEqual(active);
	expect(frame()).toContain("Enter Save changes");
	expect(await press(enter)).toContain("Saved");
	expect(read().presets.p?.roles).toEqual({ architect: { thinking: "pi" } });
});

test("a damaged shared layer leaves missing forecast sources unknown, not Pi", async () => {
	const { press, cwd, size } = await setup("en", undefined, {
		assignments: { personal: { roles: { architect: { model: "pi" } } } },
	});
	writeFileSync(join(cwd, ".pi/agent-models.json"), "{");
	size.w = 160;
	size.h = 49;
	const forecast = (
		await press(...startEmpty, enter, "Atlas", enter, down, enter)
	)
		.split("architect")
		.at(-1);
	expect(forecast).toContain("Pi default · Role");
	expect(forecast).toMatch(/Thinking +Unknown +Unknown/);
});

const temporary = {
	catalog: { architect: "strong", other: "strong", solo: null },
	assignments: {
		session: {
			roles: {
				architect: { thinking: "off", model: "demo/alpha" },
				other: { model: "demo/alpha" },
				solo: { thinking: "off" },
			},
		},
	},
};
test("only session fields masking the edited preset choice belong in summary and receipt", async () => {
	const { press, size } = await setup("en", JSON.stringify(active), temporary);
	size.w = 104;
	size.h = 36;
	const summary = await press(
		...edit,
		enter,
		down,
		enter,
		home,
		enter,
		...apply,
		home,
		enter,
	);
	expect(summary).toContain("architect: Thinking");
	expect(summary).not.toContain("architect: Model");
	expect(summary).not.toContain("other: Model");
	expect(summary).not.toContain("solo: Thinking");
	const receipt = await press(enter);
	expect(receipt).toContain("Session wins. Remove Thinking");
	expect(receipt).not.toContain("Session wins. Remove Model");
	expect(receipt).not.toContain("solo");
});

test("unrelated session assignments cannot crowd the save action out of the smallest frame", async () => {
	const { size, press } = await setup("en", JSON.stringify(active), temporary);
	size.w = 38;
	size.h = 16;
	const summary = await press(
		...edit,
		end,
		enter,
		enter,
		home,
		enter,
		...apply,
		home,
		enter,
	);
	expect(summary).toContain("Enter Save changes");
	expect(summary).not.toContain("This session only");
	expect(await press(enter)).toContain("Saved");
});

test("rename does not report any session masks", async () => {
	const { press } = await setup("en", JSON.stringify(active), temporary);
	const receipt = await press(
		...library,
		end,
		enter,
		enter,
		enter,
		"Nova",
		enter,
		down,
		enter,
		enter,
	);
	expect(receipt).toContain("Saved");
	expect(receipt).not.toContain("Session wins");
});

test("a successful library reread keeps the receipt in the newly selected language", async () => {
	const { press } = await setup();
	expect(
		await press(...startEmpty, enter, "Atlas", enter, down, enter, enter),
	).toContain("Saved · My settings");
	const translated = await press("\t", down, enter, end, enter);
	expect(translated).toContain("Сохранено · Мои настройки");
	expect(translated).not.toContain("Saved · My settings");
});

test("successful publication remains visible after a failed reread and is translated on language change", async () => {
	const { storage } = await import("../src/infrastructure/index.js");
	const { press, file, read } = await setup();
	await press(...startEmpty, enter, "Atlas", enter, down, enter);
	const replace = storage.replace;
	const get = storage.read;
	vi.spyOn(storage, "replace").mockImplementationOnce(async (...args) => {
		const result = await replace(...args);
		vi.spyOn(storage, "read").mockImplementation(async (path) =>
			path === file ? { error: "unreadable" } : get(path),
		);
		return result;
	});
	const receipt = await press(enter);
	expect(receipt).toContain("Cannot read personal settings");
	expect(receipt).toContain("Saved · My settings");
	expect(receipt).toContain("Atlas");
	const translated = await press("\t", down, enter, end, enter);
	expect(translated).toContain("Сохранено · Мои настройки");
	expect(translated).not.toContain("Saved · My settings");
	vi.restoreAllMocks();
	expect(await press(enter)).toContain("Atlas");
	expect(Object.keys(read().presets)).toHaveLength(1);
});

test.each(["ru", "en"] as const)(
	"%s one scratch draft retains group, role and explicit Pi across filtering, paging and resize",
	async (lang) => {
		const { press, size, frame, panel, file, read } = await setup(lang);
		const ru = lang === "ru";
		size.w = 38;
		size.h = 16;
		expect(
			await press(...startEmpty, enter, "Orion", enter, end, up),
		).toContain("› ▾ strong");
		expect(await press(left)).toContain("› ▸ strong");
		expect(await press("arc")).toContain("›   architect");
		expect(await press(esc)).toContain("› ▸ strong");
		expect(await press(right, enter, enter)).toContain(
			ru ? "› ✓ Снять" : "› ✓ Remove",
		);
		expect(await press("no-match")).toContain(
			ru ? "Нет совпадений" : "No matches",
		);
		expect(await press(esc, "demo/", "alpha")).toContain("› demo/alpha");
		expect(await press(enter, ...apply)).toContain("› ▾ strong");
		expect(await press(down, enter, enter)).toContain(
			ru ? "› ✓ Использовать модель группы" : "› ✓ Use group model",
		);
		expect(await press(home, enter, down, enter)).toContain("✓");
		expect(await press(end, enter, ...apply)).toContain("high ◆");
		const filtered = await press("arch", home, down);
		expect(await press(enter)).toContain(
			ru ? "Весь пресет · список сокращён" : "Entire preset · filtered list",
		);
		const summary = frame();
		expect(await press(esc)).toBe(filtered);
		expect(await press(enter)).toBe(summary);
		expect(await press(pgDown)).not.toBe(summary);
		await panel.handleInput(enter);
		await panel.handleInput(enter);
		expect(existsSync(file)).toBe(false);
		expect(frame()).toBe(summary);
		size.h = 15;
		await panel.handleInput(enter);
		expect(frame()).toContain(ru ? "Увеличьте панель" : "Enlarge window");
		size.h = 16;
		await panel.handleInput(enter);
		expect(existsSync(file)).toBe(false);
		expect(frame()).toBe(summary);
		await press(enter);
		expect(Object.values(read().presets)).toEqual([
			{
				name: "Orion",
				groups: { strong: { model: "demo/alpha" } },
				roles: { architect: { model: "pi", thinking: "high" } },
			},
		]);
	},
);

test("From another preset and Make a copy open independent editable drafts; Rename changes only the stable selection's name", async () => {
	const { press, read, size } = await setup("en", JSON.stringify(active));
	expect(await press(...library, enter, down, enter)).toContain(
		"Choose a preset to copy",
	);
	expect(await press(enter, enter, "Atlas", enter)).toContain(
		"Name in use. Choose another.",
	);
	expect(await press("\x15", enter)).toContain("Enter a preset name.");
	expect(await press("Orion", enter)).toContain("Independent copy of: Atlas");
	expect(await press(end, up, enter, down, enter, end, enter, esc)).toContain(
		"strong",
	);
	expect(await press(down, enter, down, enter, end, enter, ...apply)).toContain(
		"high",
	);
	expect(await press(home, down, enter)).toContain("Active in: Atlas");
	await press(enter);
	const after = read();
	expect(after.permanent).toEqual(active.permanent);
	expect(Object.values(after.presets)).toEqual([
		original,
		{ ...original, name: "Orion", roles: { architect: { thinking: "high" } } },
	]);
	const menu = await press(home, down, down, enter);
	expect(menu).toContain("›   Rename");
	expect(menu).toContain("Make a copy");
	expect(await press(down, enter, enter, "Vega", enter, esc)).toContain(
		"Stay and keep editing",
	);
	expect(await press(esc)).toContain("Vega");
	await press(esc, down, enter);
	expect(read()).toEqual(after);
	expect(await press(up, enter, enter, "Orion", enter)).toContain(
		"Name in use",
	);
	expect(await press(esc)).toContain("Atlas");
	size.w = 38;
	size.h = 16;
	const summary = await press(enter, "Новый", enter, down, enter);
	expect(summary).toContain("Atlas → Новый");
	expect(summary).toContain("Only the name changes");
	await press(enter);
	expect(read()).toEqual({
		...after,
		presets: { ...after.presets, p: { ...original, name: "Новый" } },
	});
});

test.each(["ru", "en"] as const)(
	"%s disabled preset Save stays next to Cancel with pageable reasons for every blocked member",
	async (lang) => {
		const catalog = {
			architect: "strong",
			reviewer: "strong",
			writer: "strong",
		};
		const { press, read, size } = await setup(
			lang,
			JSON.stringify(active),
			{ catalog },
			2,
		);
		Object.assign(size, { w: 38, h: 16 });
		const ru = lang === "ru";
		const save = ru ? "Сохранить изменения" : "Save changes";
		const cancel = ru ? "Отмена" : "Cancel";
		const issue = ru ? "Несовместимый Thinking" : "Incompatible Thinking";
		const supported = ru
			? "Выберите доступный уровень"
			: "Choose a supported level";
		expect(await press(...library, ...editV2, enter)).toContain("› ▾ strong");
		await press(enter, enter, end, enter, ...apply);
		const cancelled = await press(home, down);
		expect(cancelled).toContain(`› ${cancel}`);
		expect(visibleText(cancelled)).toContain(`${save} ${issue} › ${cancel}`);
		const locked = await press(up);
		expect(locked).toContain(`› ${save}`);
		expect(withoutFocus(locked)).toEqual(withoutFocus(cancelled));
		expect(locked).not.toContain("Enter");
		expect(await press(enter)).toBe(locked);
		expect(await press(down)).toBe(cancelled);
		expect(await press(up)).toBe(locked);
		// PgDn overlaps one row; omit it when joining the diagnostic paragraphs.
		const rows = locked.split("\n").slice(4, -2);
		for (let i = 0; i < 2; i++)
			rows.push(...(await press(pgDown)).split("\n").slice(5, -2));
		const details = visibleText(rows.join("\n"));
		for (const role of Object.keys(catalog))
			expect(details).toContain(
				`${role} · demo/plain · high ${issue} ${supported}: off ${ru ? "Модель" : "Model"} / Thinking`,
			);
		expect(await press(enter)).toBe(locked);
		expect(await press(enter)).toBe(locked);
		expect(read()).toEqual(active);
	},
);

test.each(["model", "thinking"] as const)(
	"an incompatible inherited pair blocks the save until %s is repaired on the same draft",
	async (repair) => {
		const { press, read, size } = await setup("en", JSON.stringify(active));
		size.w = 38;
		size.h = 16;
		expect(await press(...edit)).toContain("› ▾ strong");
		expect(await press(enter, enter)).toContain("› ✓ demo/alpha");
		const summary = await press(end, enter, ...apply, home);
		for (const value of [
			"architect",
			"demo/plain",
			"high",
			"Incompatible Thinking",
			"Choose a supported level: off",
			"› Save changes",
		])
			expect(summary).toContain(value);
		expect(summary).not.toContain("Enter Select");
		await press(enter);
		expect(read()).toEqual(active);
		if (repair === "model") {
			await press(end, enter, enter, "alpha", enter, ...apply);
		} else {
			const unavailable = await press(end, up, enter, down, enter);
			expect(unavailable).toContain("› Current choice unavailable");
			expect(await press(enter)).toBe(unavailable);
			await press(end, enter, ...apply);
		}
		const fixed = await press(home, enter);
		expect(fixed).toContain("Active in: Atlas");
		expect(fixed).not.toContain("Incompatible");
		expect(await press(enter)).toContain("Saved");
		const doc = read();
		expect(doc.permanent).toEqual(active.permanent);
		expect(doc.presets.p).toEqual({
			name: "Atlas",
			groups: {
				strong: {
					model: "demo/plain",
					thinking: repair === "model" ? "high" : "off",
				},
			},
			roles: repair === "model" ? { architect: { model: "demo/alpha" } } : {},
		});
	},
);

test("personal recovery never reports success if the replacement cannot be verified", async () => {
	const { press, file, read } = await setup("en", "{", {}, 2);
	writeFileSync(file + ".bak", JSON.stringify(active));
	await press(enter, down, enter, down);
	const { storage } = await import("../src/infrastructure/index.js");
	const check = vi
		.spyOn(storage, "read")
		.mockResolvedValueOnce({ error: "unreadable" });
	const message = await press(enter);
	expect(check).toHaveBeenCalledWith(file);
	expect(message).toContain("Could not verify");
	expect(message).not.toContain("Personal settings restored");
	expect(read()).toEqual(active);
});
test("personal recovery preserves spaced names and shows an ordinary assignment before confirmation", async () => {
	const { press, file, read } = await setup("en", "{", {}, 2);
	const doc = {
		...active,
		permanent: null,
		roles: { architect: { model: "demo/alpha", thinking: "high" } },
		presets: { p: { ...original, name: " Atlas " } },
	};
	writeFileSync(file + ".bak", JSON.stringify(doc));
	const { utimesSync, chmodSync } = await import("node:fs");
	const time = new Date("2025-03-10T12:23:34Z");
	utimesSync(file + ".bak", time, time);
	const preview = await press(enter, down, enter);
	expect(preview).toContain("demo/alpha");
	expect(preview).toContain("high");
	expect(preview).toContain("Later changes");
	expect(preview).toContain(
		new Intl.DateTimeFormat("en-GB", {
			dateStyle: "medium",
			timeStyle: "long",
		}).format(time),
	);
	chmodSync(file + ".bak", 0);
	const error = await press(down, enter);
	chmodSync(file + ".bak", 0o600);
	expect(error).toContain("access");
	expect(error).toContain("Retry reading the file");
	expect(readFileSync(file, "utf8")).toBe("{");
	expect(JSON.parse(readFileSync(file + ".bak", "utf8"))).toEqual(doc);
	await press(enter, down, enter);
	await press(down, enter);
	expect(read()).toEqual(doc);
});

test("personal recovery reports both broken files before retry", async () => {
	const { storage } = await import("../src/infrastructure/index.js");
	const read = storage.read;
	vi.spyOn(storage, "read").mockImplementation(async (path) =>
		path.endsWith("/.pi/agent-models.json")
			? { error: "invalidJson" }
			: read(path),
	);
	const { frame, size } = await setup("en", "{", {}, 2);
	size.h = 46;
	size.w = 160;
	expect(frame()).toContain("Invalid project settings JSON");
	expect(frame()).toContain("Invalid personal settings JSON");
});

test.each(["en", "ru"] as const)(
	"personal recovery in %s defaults to cancel and rechecks the backup",
	async (lang) => {
		const { file, frame, press, read, size } = await setup(lang, "{", {}, 2);
		const en = lang === "en";
		const restore = en
			? "Restore from backup"
			: "Восстановить из резервной копии";
		expect(frame()).toContain(en ? "No usable backup" : "Нет пригодной копии");
		writeFileSync(file + ".bak", JSON.stringify(active));
		expect(await press(enter, down)).toContain("› " + restore);
		const summary = await press(enter);
		expect(summary).toContain("Atlas");
		expect(summary).toContain("demo/alpha");
		expect(summary).toContain(en ? "› Cancel" : "› Отмена");
		await press(enter);
		expect(readFileSync(file, "utf8")).toBe("{");
		await press(enter, down);
		size.h = 7;
		await press(enter);
		expect(readFileSync(file, "utf8")).toBe("{");
		size.h = 27;
		frame();
		writeFileSync(file + ".bak", "{}");
		await press(enter);
		expect(readFileSync(file, "utf8")).toBe("{");
		writeFileSync(file + ".bak", JSON.stringify(active));
		await press(enter, down, enter, down, enter);
		expect(read()).toEqual(active);
		expect(JSON.parse(readFileSync(file + ".bak", "utf8"))).toEqual(active);
	},
);

test("an unreadable library never looks empty; a stale selection or edited file is never overwritten", async () => {
	const { press, file, read, size } = await setup("en", "{");
	size.w = 104;
	size.h = 36;
	const failure = await press(...library);
	expect(failure).toContain("Invalid personal settings JSON");
	expect(compact(failure)).toContain(file);
	expect(failure).not.toContain("No presets");
	writeFileSync(file, JSON.stringify(active));
	expect(await press(enter)).toContain("Atlas");
	writeFileSync(file, JSON.stringify(active) + " ");
	expect(await press(down, enter)).toContain("Settings changed");
	expect(
		await press(enter, end, enter, enter, enter, "Nova", enter, down, enter),
	).toContain("Only the name changes");
	writeFileSync(file, JSON.stringify(active) + "  ");
	const changed = await press(enter);
	expect(changed).toContain("The file has changed.");
	expect(changed).toContain("Nova");
	expect(changed).not.toContain("Saved ·");
	await press(enter);
	expect(read()).toEqual(active);
	expect(readFileSync(file, "utf8")).toBe(JSON.stringify(active) + "  ");
});

test("a failed save keeps the exact draft; Enter without a visible retry never writes or allocates another id", async () => {
	const { storage } = await import("../src/infrastructure/index.js");
	const create = vi.spyOn(storage, "newPresetId");
	const replace = vi
		.spyOn(storage, "replace")
		.mockResolvedValueOnce("backupFailed");
	const { press, panel, frame, file, read } = await setup();
	await press(...startEmpty, enter, "Atlas", enter);
	await panel.handleInput(down);
	await panel.handleInput(enter);
	expect(replace).not.toHaveBeenCalled();
	expect(frame()).toContain("› Save changes");
	await panel.handleInput(enter);
	await panel.handleInput(enter);
	expect(replace).toHaveBeenCalledOnce();
	expect(existsSync(file)).toBe(false);
	const retry = frame();
	expect(retry).toContain("Cannot preserve the previous version");
	expect(retry).toContain("Atlas");
	expect(await press(enter)).toContain("Saved");
	expect(create).toHaveBeenCalledOnce();
	expect(Object.keys(read().presets)).toHaveLength(1);
});

test("preset names from disk cannot inject terminal commands; oversized confirmation keeps the draft intact", async () => {
	const raw = JSON.stringify({
		...active,
		presets: { p: { ...original, name: "\x1b[31mABC\nTEST" } },
	});
	const { press, size, file } = await setup("ru", raw);
	size.w = 38;
	size.h = 16;
	const shown = await press(...library, end, enter);
	expect(shown).not.toContain("\x1b[31m");
	expect(shown).toContain("ABC");
	const long = "пример".repeat(55) + "尾";
	expect(await press(enter, enter, long)).toContain("尾▏");
	expect(await press(enter, down, enter)).toContain("Увеличьте");
	expect(readFileSync(file, "utf8")).toBe(raw);
	expect(await press(esc, up, enter)).toContain("尾▏");
});

test("preview separates per-field session Pi, fixed equal values and the stored preset on both sides", async () => {
	const { press, size, read } = await setup("en", undefined, {
		catalog: { architect: "strong", review: "strong", solo: null },
		assignments: {
			session: {
				roles: {
					architect: { model: "pi", thinking: "pi" },
					review: { model: "demo/alpha", thinking: "low" },
				},
			},
		},
	});
	size.w = 160;
	size.h = 49;
	const frame = await press(
		...library,
		enter,
		enter,
		enter,
		"Pair",
		enter,
		down,
		enter,
		f2,
	);
	expect(frame).toContain("Pi default · Agent in preset");
	expect(frame).toContain("Agent in preset");
	expect(frame).toContain("Ungrouped");
	expect(frame).not.toContain("demo/alpha ◆");
	expect(frame).toMatch(/Now +After saving/);
	expect(frame).toContain("Pi default · Role · This session only");
	expect(frame).toContain("demo/alpha · Role · This session only");
	await press(enter);
	expect(Object.values(read().presets)[0]?.roles).toEqual({
		architect: { model: "pi", thinking: "pi" },
		review: { model: "demo/alpha", thinking: "low" },
		solo: { model: "pi", thinking: "pi" },
	});
});

test("a changed launch forecast must be shown again before confirming a preset", async () => {
	const { press, panel, defaults, file, read } = await setup();
	await press(...startEmpty, enter, "Atlas", enter, down, enter);
	defaults.model = "demo/plain";
	defaults.thinking = "off";
	await panel.handleInput(enter);
	await panel.handleInput(enter);
	expect(existsSync(file)).toBe(false);
	expect(await press()).toContain("Settings changed. Review the draft.");
	expect(await press(enter)).toContain("Saved");
	expect(Object.values(read().presets)).toEqual([
		{ name: "Atlas", roles: {}, groups: {} },
	]);
});

test("a forbidden model is visible but cannot replace the checked method; cancelling an item retains the outer draft", async () => {
	const { press, size, cwd, file } = await setup();
	writeFileSync(
		join(cwd, ".pi/agent-models.rules.json"),
		JSON.stringify({
			version: 1,
			deniedModels: ["demo/plain"],
			deniedProviders: [],
		}),
	);
	size.w = 38;
	size.h = 16;
	await press(...startEmpty, enter, "New", enter, end, enter, enter);
	const locked = await press(end);
	expect(locked).toContain("› demo/plain");
	expect(locked).toContain("🔒 Project blocks this model");
	expect(locked).not.toContain("Enter Select");
	expect(await press(enter)).toBe(locked);
	expect(await press(up, enter, esc)).toContain("› Stay and keep editing");
	expect(await press(esc)).toContain("demo/alpha");
	expect(await press(esc, down, enter)).toContain("›   architect");
	expect(await press(home)).toContain("New");
	expect(existsSync(file)).toBe(false);
});

test("unsaved name, copy base, no matches, group folds and language restore their calling focus", async () => {
	const { press, file, read, size } = await setup(
		"en",
		JSON.stringify(active),
		{
			catalog: { architect: "strong", solo: null },
		},
	);
	expect(await press(...library, enter, down, enter, end, enter)).toContain(
		"› From another preset",
	);
	expect(await press(esc, end, enter)).toContain("›   Rename");
	expect(await press(esc)).toContain("› ▸ More actions");
	expect(await press("\t")).toContain("› Presets");
	expect(await press(down, enter, esc, esc)).toContain("› ▸ More actions");
	expect(await press(home, enter, down, down, enter, down, enter)).toContain(
		"Enter a preset name.",
	);
	expect(await press(up, enter, "Untitled", esc)).not.toContain("Untitled");
	expect(await press("/", "xyz")).toContain("› Clear search");
	expect(await press(enter, end, up, enter)).toContain("› ▸ Ungrouped");
	expect(await press(enter)).toContain("› ▾ Ungrouped");
	size.w = 38;
	size.h = 16;
	expect(await press()).toContain("› ▾ Ungrouped");
	expect(await press(pgUp)).toContain("Enter Show focus");
	expect(await press(enter)).toContain("› ▾ Ungrouped");
	expect(await press(esc)).toContain("› From scratch");
	expect(read()).toEqual(active);
	expect(readFileSync(file, "utf8")).toBe(JSON.stringify(active));
});

test.each(["preset", "all"])(
	"%s search shows every model denial before focus; keyboard selection cannot activate it",
	async (kind) => {
		const { press, size, cwd, file } = await setup("en", undefined, {}, 2);
		writeFileSync(
			join(cwd, ".pi/agent-models.rules.json"),
			JSON.stringify({
				version: 1,
				deniedModels: [],
				deniedProviders: ["demo"],
			}),
		);
		size.h = 36;
		size.w = 104;
		await press(
			...(kind === "all"
				? singleKeys
				: [...startEmpty, enter, "Atlas", enter, end, enter]),
			enter,
		);
		const denied = await press("demo");
		expect(denied.match(/🔒 Project blocks provider demo/g)).toHaveLength(2);
		expect(denied).not.toContain("Enter");
		expect(denied).toContain("Esc Clear");
		for (const key of [home, end]) {
			const focused = await press(key);
			expect(await press(enter)).toEqual(focused);
		}
		await press(esc);
		if (kind === "preset") {
			for (const key of [home, down]) {
				const focused = await press(key);
				expect(focused).not.toContain("Enter");
				expect(await press(enter)).toEqual(focused);
			}
		}
		expect(existsSync(file)).toBe(false);
	},
);

function denyModel(cwd: string, model: string) {
	writeFileSync(
		join(cwd, ".pi/agent-models.rules.json"),
		JSON.stringify({ version: 1, deniedModels: [model], deniedProviders: [] }),
	);
}

test.each(["before opening", "before applying"])(
	"preset model restriction changed %s keeps the filtered picker and original draft",
	async (when) => {
		const { press, cwd, file } = await setup("en", undefined, {}, 2);
		await press(
			...startEmpty,
			enter,
			"Atlas",
			enter,
			end,
			enter,
			enter,
			"plain",
			enter,
		);
		if (when === "before opening") denyModel(cwd, "demo/alpha");
		const picker = await press(enter);
		if (when === "before opening")
			expect(picker).toContain("🔒 Project blocks this model");
		const filtered = await press("alpha");
		if (when === "before applying") {
			expect(filtered).toContain("Enter Select");
			denyModel(cwd, "demo/alpha");
		} else expect(filtered).toContain("🔒 Project blocks this model");
		const locked = await press(enter);
		expect(locked).toContain("› demo/alpha");
		expect(locked).toContain("alpha▏");
		expect(locked).toContain("🔒 Project blocks this model");
		expect(locked).not.toContain("Enter Select");
		expect(await press(enter)).toEqual(locked);
		expect(await press(esc, esc)).toContain("demo/plain");
		expect(existsSync(file)).toBe(false);
	},
);

test("preset model restriction refresh covers a saved ID outside the catalog and a newly allowed replacement", async () => {
	const data = {
		...active,
		permanent: null,
		presets: {
			p: { ...original, roles: { architect: { model: "demo/old" } } },
		},
	};
	const { press, cwd } = await setup("en", JSON.stringify(data), {}, 2);
	denyModel(cwd, "demo/alpha");
	await press(...library, ...editV2, enter, end, enter);
	denyModel(cwd, "demo/old");
	const picker = await press(enter);
	expect(picker).toContain("› Current choice unavailable");
	expect(picker).toContain("demo/old");
	expect(picker).toContain("🔒 Project blocks this model");
	expect(await press(enter)).toEqual(picker);
	expect(await press("alpha")).toContain("Enter Select");
	expect(await press(enter)).toContain("demo/alpha");
});

test.each([true, false])(
	"preset restricted inheritance uses the focused method (group blocked: %s)",
	async (groupBlocked) => {
		const data = {
			...active,
			permanent: null,
			presets: {
				p: {
					name: "Atlas",
					groups: { strong: { model: "demo/plain" } },
					roles: { architect: { model: "demo/old" } },
				},
			},
		};
		const { press, read, cwd } = await setup("en", JSON.stringify(data), {}, 2);
		denyModel(cwd, groupBlocked ? "demo/plain" : "demo/alpha");
		const current = await press(
			...library,
			...editV2,
			enter,
			end,
			enter,
			enter,
		);
		expect(current).toContain("› Current choice unavailable");
		const blocked = await press(down, ...(groupBlocked ? [down] : []));
		expect(blocked).toContain(
			groupBlocked ? "› Use group model" : "› Use Pi’s default model",
		);
		expect(blocked).toContain("🔒 Project blocks this model");
		expect(blocked).not.toContain("Enter Select");
		expect(await press(enter)).toEqual(blocked);
		expect(blocked).toContain("demo/plain · Preset group · strong");
		const allowed = await press(groupBlocked ? up : down);
		expect(allowed).toContain(
			groupBlocked ? "› Use Pi’s default model" : "› Use group model",
		);
		expect(allowed).toContain("Enter Select");
		const draft = await press(enter);
		expect(draft).toContain("Draft");
		expect(draft).toContain(groupBlocked ? "demo/alpha" : "demo/plain");
		expect(draft).toContain(
			groupBlocked ? "Pi default · Agent in preset" : "Preset group · strong",
		);
		expect(read()).toEqual(data);
	},
);

test("external target change on single-model confirmation keeps the draft and asks to reopen", async () => {
	const { press, file } = await setup("en", JSON.stringify(active), {}, 2);
	const summary = await press(
		...singleKeys,
		enter,
		enter,
		down,
		enter,
		down,
		enter,
		end,
		enter,
	);
	expect(summary).toContain("› Confirm");
	const external = JSON.stringify({ ...active, permanent: null });
	writeFileSync(file, external);
	const conflict = await press(enter);
	expect(conflict).toContain("Conflicting edit. Reopen to review.");
	expect(conflict).not.toContain("Retry");
	expect(conflict).not.toContain("Enter");
	expect(conflict).toMatch(/Model +demo\/alpha/);
	expect(conflict).toMatch(/Thinking +off/);
	expect(conflict).toMatch(/Save to +My settings/);
	expect(conflict).toContain("› Save changes");
	expect(await press(enter)).toEqual(conflict);
	expect(await press(esc)).toContain("› Stay and keep editing");
	expect(readFileSync(file, "utf8")).toBe(external);
});

test.each(panelSizes)(
	"stale single model at %i×%i translates the warning and cannot switch scope before reopening",
	async (w, h) => {
		const { size, press, file } = await setup(
			"en",
			JSON.stringify(active),
			{},
			2,
		);
		Object.assign(size, { w, h });
		await press(
			...singleKeys,
			enter,
			enter,
			down,
			enter,
			down,
			enter,
			end,
			enter,
		);
		const external = JSON.stringify({ ...active, permanent: null });
		writeFileSync(file, external);
		expect(visibleText(await press(enter))).toContain(
			"Conflicting edit. Reopen to review.",
		);
		const translated = await press("\t", enter, end, enter);
		expect
			.soft(visibleText(translated))
			.toContain("Конфликт правок. Откройте заново.");
		expect.soft(translated).not.toContain("Conflicting edit");
		const target = await press("\t", down, enter, down);
		expect(target).toContain("› Только эта сессия");
		expect
			.soft(visibleText(target))
			.toContain("Конфликт правок. Откройте заново.");
		expect.soft(target).not.toContain("Enter");
		expect(await press(enter)).toEqual(target);
		const draft = await press(esc, enter);
		expect(draft).toContain("› Сохранить изменения");
		expect(draft).toMatch(/Модель +demo\/alpha/);
		expect(draft).toMatch(/Thinking +off/);
		expect(await press(home)).toContain("Мои настройки");
		expect(await press(enter, down, enter)).toEqual(target);
		expect(readFileSync(file, "utf8")).toBe(external);
	},
);

test("a changed single-model forecast still allows confirmation after review", async () => {
	const { press, defaults, read } = await setup(
		"en",
		JSON.stringify(active),
		{},
		2,
	);
	await press(...singleKeys, enter, enter, end, enter);
	defaults.thinking = "off";
	const revised = await press(enter);
	expect(revised).toContain("Settings changed. Review the draft.");
	expect(revised).toContain("off");
	expect(revised).toContain("› Confirm");
	expect(read()).toEqual(active);
	expect(await press(enter)).toContain("Saved");
	expect(read().permanent).toEqual({
		kind: "forceAllModel",
		model: "demo/alpha",
	});
});

test("new policy on single-model confirmation keeps the same draft, but locks the newly denied choice", async () => {
	const { press, read, cwd, defaults } = await setup(
		"en",
		JSON.stringify(active),
		{},
		2,
	);
	defaults.thinking = "off";
	const summary = await press(...singleKeys, enter, down, enter, end, enter);
	expect(summary).toContain("› Confirm");
	writeFileSync(
		join(cwd, ".pi/agent-models.rules.json"),
		JSON.stringify({
			version: 1,
			deniedModels: ["demo/plain"],
			deniedProviders: [],
		}),
	);
	const stale = await press(enter);
	expect(stale).toContain("🔒 Project blocks this model");
	expect(stale).not.toContain("Enter Confirm");
	expect(stale).not.toContain("↑↓");
	const locked = await press(esc, home, down, enter);
	expect(locked).toContain("› ✓ demo/plain");
	expect(locked).toContain("🔒 Project blocks this model");
	expect(await press(enter)).toEqual(locked);
	expect(await press("plain", esc)).toEqual(locked);
	expect(read()).toEqual(active);
});
