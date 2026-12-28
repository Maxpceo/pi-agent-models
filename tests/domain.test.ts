import { expect, test } from "vitest";
import {
	type Assignments,
	assess,
	buildCatalog,
	dependsOnAssignments,
	presetSelection,
	restrictionNotice,
	select,
} from "../src/domain/index.js";
import sample from "./fixtures/architect.json" with { type: "json" };

const pick = (assignments: Assignments, group: string | null = "strong") =>
	select(assignments, "architect", group);
const group = {
	value: "demo/alpha",
	source: "group",
	scope: "project",
	preset: null,
};
const role = { value: "high", source: "role", scope: "project", preset: null };
const none = { value: null, source: "unset", scope: null, preset: null };
const project = sample.assignments.project;
test("model and Thinking have independent sources", () => {
	expect(pick({ project })).toEqual({ model: group, thinking: role });
	expect(pick({ project }, null)).toEqual({ model: none, thinking: role });
});
test("assignment dependencies stop at explicit Pi, off or a preset's implicit Pi, never at one known field", () => {
	for (const pair of [{ model: "pi" }, { thinking: "off" }]) {
		const fields = pick({ personal: { roles: { architect: pair } } });
		expect(dependsOnAssignments(fields, "project")).toBe(true);
	}
	const mixed = pick({
		session: { groups: { strong: { model: "pi" } } },
		personal: { roles: { architect: { thinking: "off" } } },
	});
	expect(dependsOnAssignments(mixed, "project")).toBe(false);
	expect(dependsOnAssignments(mixed, "personal")).toBe(true);
	const forced = presetSelection(
		{},
		{ kind: "forceAllModel", scope: "session", model: "demo/beta" },
		"architect",
		"strong",
	);
	expect(dependsOnAssignments(forced, "project")).toBe(false);
	expect(dependsOnAssignments(forced, "personal")).toBe(false);
	const preset = presetSelection(
		{},
		{ kind: "named", layer: {} },
		"architect",
		"strong",
	);
	expect(dependsOnAssignments(preset, "project")).toBe(false);
	expect(dependsOnAssignments(preset, "personal")).toBe(true);
});
test("scope before role, removing one layer at a time", () => {
	const a: Assignments = {
		session: { roles: { architect: { model: "demo/gamma" } } },
		personal: { groups: { strong: { model: "demo/alpha" } } },
		project: { roles: { architect: { model: "demo/beta", thinking: "high" } } },
	};
	for (const [scope, source, value] of [
		["session", "role", "demo/gamma"],
		["personal", "group", "demo/alpha"],
		["project", "role", "demo/beta"],
	] as const) {
		expect(pick(a)).toEqual({
			model: { scope, source, value, preset: null },
			thinking: role,
		});
		if (scope === "project") a.project = { roles: project.roles };
		else delete a[scope];
	}
	expect(pick(a)).toEqual({ model: none, thinking: role });
});
test("Pi stops only its own field, off is explicit", () => {
	const fields = pick({
		project,
		personal: { roles: { architect: { model: "pi", thinking: "off" } } },
	});
	expect(fields.model).toEqual({
		value: null,
		scope: "personal",
		source: "role-pi",
		preset: null,
	});
	expect(fields.thinking).toEqual({ ...role, scope: "personal", value: "off" });
	expect(
		pick({ project, session: { groups: { strong: { thinking: "pi" } } } }),
	).toEqual({
		model: group,
		thinking: {
			value: null,
			scope: "session",
			source: "group-pi",
			preset: null,
		},
	});
});
test("same value still changes source", () => {
	expect(
		pick({
			project,
			personal: { roles: { architect: { model: "demo/alpha" } } },
		}).model,
	).toEqual({ ...group, scope: "personal", source: "role" });
});

test("catalog retains declared names, never the first or last duplicate", () => {
	const entries = [
		{ name: "architect", group: "strong" },
		{ name: "architect", group: null },
		{ name: "review", group: "strong" },
		{ name: "review", group: "strong" },
		{ name: "review", group: "other" },
		{ name: "__proto__", group: null },
		{ name: "other", group: "strong" },
	];
	for (const order of [entries, entries.toReversed()]) {
		const { members, conflicts } = buildCatalog(order);
		expect(members).toEqual(
			new Map([
				["__proto__", null],
				["other", "strong"],
			]),
		);
		expect(conflicts).toEqual(new Set(["architect", "review"]));
	}
	expect(buildCatalog([]).members.size).toBe(0);
});
test("group selection ignores every role, including one named like the group", () => {
	expect(
		select(
			{
				project,
				personal: {
					roles: {
						null: { thinking: "high" },
						strong: { model: "demo/beta" },
						architect: { thinking: "high" },
					},
				},
			},
			null,
			"strong",
		),
	).toEqual({
		model: group,
		thinking: { ...role, value: "low", source: "group" },
	});
});

const rules = { deniedProviders: ["blocked"], deniedModels: ["demo/beta"] };
const access = {
	availability: "available" as const,
	supported: ["off", "low", "high"],
};
test.each([
	["blocked/beta", "providerDenied"],
	["blocked/family/model", "providerDenied"],
	["demo/beta", "modelDenied"],
	["other/beta", null],
	["blocked-plus/beta", null],
	["demo/beta-plus", null],
	["demo/beta/plus", null],
])("checks exact effective ID %s", (model, expected) => {
	expect(assess(model, "high", access, rules)).toBe(expected);
});
test("unverified rules and missing evidence never authorize even off", () => {
	for (const error of ["invalidRules", "unreadableRules"] as const)
		expect(assess("demo/beta", "off", access, { error })).toBe(error);
	expect(assess("demo/beta", "off", null, rules)).toBe("modelDenied");
	expect(assess("demo/custom", "off", null, rules)).toBe("unverified");
	expect(assess("unknown/unknown", "off", access, rules)).toBe("unavailable");
	expect(
		assess(
			"demo/local",
			"off",
			{ ...access, availability: "unavailable" },
			rules,
		),
	).toBe("unavailable");
	expect(
		assess("demo/local", "off", { ...access, availability: "offline" }, rules),
	).toBe("offline");
	expect(assess(null, "max", access, rules)).toBe("unavailable");
	expect(assess("demo/plain", null, access, rules)).toBe("unverified");
	expect(assess("demo/plain", "off", { ...access, supported: [] }, rules)).toBe(
		"unverified",
	);
});
test("only an explicitly compatible pair passes; no implicit downgrade", () => {
	const unrestricted = { deniedModels: [], deniedProviders: [] };
	const plain = { availability: "available" as const, supported: ["off"] };
	expect(assess("demo/alpha", "max", access, unrestricted)).toBe(
		"incompatible",
	);
	expect(assess("demo/alpha", "high", access, unrestricted)).toBeNull();
	expect(assess("demo/plain", "high", plain, unrestricted)).toBe(
		"incompatible",
	);
	expect(assess("demo/plain", "off", plain, unrestricted)).toBeNull();
});

test("assignment changes compare fields independent of key order, without restoring a removal", async () => {
	const { changedAssignments } = await import("../src/domain/index.js");
	const base = { roles: { architect: { model: "pi", thinking: "high" } } };
	expect(
		changedAssignments(base, {
			roles: { architect: { thinking: "high", model: "pi" } },
			groups: {},
		}),
	).toBe(false);
	expect(
		changedAssignments(base, { roles: { architect: { thinking: "high" } } }),
	).toBe(true);
	expect(
		changedAssignments({}, { groups: { strong: { thinking: "off" } } }),
	).toBe(true);
	expect(
		changedAssignments(
			{},
			JSON.parse('{"roles":{"__proto__":{"model":"pi"}}}'),
		),
	).toBe(true);
	expect(
		changedAssignments({ roles: { constructor: { model: "pi" } } }, {}),
	).toBe(true);
});
test("group differences compare only known values", async () => {
	const { differences } = await import("../src/domain/index.js");
	const header = select({ project }, null, "strong");
	expect(differences(pick({ project }), header)).toEqual(["thinking"]);
	expect(differences(pick({}), header)).toEqual([]);
	expect(differences(pick({ project }), null)).toEqual([]);
	expect(
		differences(
			pick({
				project,
				personal: {
					roles: { architect: { model: "demo/beta", thinking: "off" } },
				},
			}),
			header,
		),
	).toEqual(["model", "thinking"]);
});

test("editor distinguishes an unknown Pi choice from a confirmed denial and a rule read error", () => {
	expect(restrictionNotice(null, rules)).toEqual({ kind: "unverifiedModel" });
	expect(
		restrictionNotice(null, {
			deniedModels: ["demo/beta"],
			deniedProviders: [],
		}),
	).toEqual({ kind: "unverifiedModel" });
	expect(
		restrictionNotice(null, { deniedModels: [], deniedProviders: [] }),
	).toBeUndefined();
	expect(restrictionNotice(null, { error: "unreadableRules" })).toBeUndefined();
	expect(restrictionNotice("blocked/family/a", rules)).toEqual({
		kind: "providerDenied",
		provider: "blocked",
	});
	expect(restrictionNotice("demo/beta", rules)).toEqual({
		kind: "modelDenied",
		model: "demo/beta",
	});
	expect(restrictionNotice("demo/beta-plus", rules)).toBeUndefined();
	expect(
		assess(
			"demo/beta-plus",
			"xhigh",
			{ ...access, supported: ["high", "xhigh"] },
			rules,
		),
	).toBeNull();
});
