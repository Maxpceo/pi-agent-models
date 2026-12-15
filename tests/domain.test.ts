import { expect, test } from "vitest";
import {
	type Assignments,
	assess,
	buildCatalog,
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

test("personal reconciliation merges sparse pairs without restoring a removed field", async () => {
	const { reconcile } = await import("../src/domain/index.js");
	const group = { groups: { strong: { model: "demo/beta" } } };
	const base = { roles: { architect: { model: "pi", thinking: "high" } } };
	const draft = { roles: { architect: { thinking: "high" } } };
	const disk = {
		roles: { architect: { model: "pi", thinking: "off" } },
		...group,
	};
	expect(reconcile(base, disk, draft)).toEqual({
		roles: { architect: { thinking: "off" } },
		...group,
	});
	expect(reconcile(base, {}, {})).toEqual({ roles: {}, groups: {} });
	expect(
		reconcile(base, { roles: { architect: { model: "demo/alpha" } } }, draft),
	).toStrictEqual({
		kind: "roles",
		name: "architect",
		field: "model",
		saved: "demo/alpha",
		draft: undefined,
	});
	expect(reconcile(base, {}, disk)).toStrictEqual({
		kind: "roles",
		name: "architect",
		field: "thinking",
		saved: undefined,
		draft: "off",
	});
	expect(reconcile({}, group, group)).toEqual({ roles: {}, ...group });
	expect(
		reconcile({}, {}, JSON.parse('{"roles":{"__proto__":{"model":"pi"}}}')),
	).toEqual(JSON.parse('{"roles":{"__proto__":{"model":"pi"}},"groups":{}}'));
});

test("shared removal merges with an independent Thinking change while a personal group still wins", async () => {
	const { reconcile } = await import("../src/domain/index.js");
	const before = { roles: { architect: { model: "pi", thinking: "low" } } };
	const merged = reconcile(
		before,
		{ roles: { architect: { model: "pi", thinking: "off" } } },
		{ roles: { architect: { thinking: "low" } } },
	);
	expect(merged).toEqual({
		roles: { architect: { thinking: "off" } },
		groups: {},
	});
	if ("field" in merged) throw Error();
	expect(
		pick({
			project: merged,
			personal: { groups: { strong: { model: "demo/beta" } } },
		}),
	).toEqual({
		model: { ...group, scope: "personal", value: "demo/beta" },
		thinking: { ...role, value: "off" },
	});
});

test.each(["saved", "draft"] as const)(
	"reconcile binds %s to the shown field and persisted assignment, not the original base",
	async (keep) => {
		const { reconcile } = await import("../src/domain/index.js");
		const base = { groups: { strong: { model: "demo/alpha" } } };
		const draft = { groups: { strong: { model: "pi", thinking: "high" } } };
		const conflict = {
			kind: "groups",
			name: "strong",
			field: "model",
			saved: undefined,
			draft: "pi",
		} as const;
		expect(reconcile(base, {}, draft)).toStrictEqual(conflict);
		const answers = [{ ...conflict, keep }];
		expect(reconcile(base, {}, draft, answers)).toEqual({
			roles: {},
			groups: {
				strong: keep === "saved" ? { thinking: "high" } : draft.groups.strong,
			},
		});
		expect(reconcile(base, base, draft, answers)).toEqual({
			...conflict,
			saved: "demo/alpha",
		});
		expect(reconcile(base, draft, draft, answers)).toEqual({
			roles: {},
			...draft,
		});
		expect(
			reconcile(
				base,
				{ groups: { strong: { thinking: "off" } } },
				draft,
				answers,
			),
		).toEqual({ ...conflict, field: "thinking", saved: "off", draft: "high" });
	},
);

test("group differences compare only known values and reconcile modes, not display languages", async () => {
	const { differences, reconcileValue } = await import(
		"../src/domain/index.js"
	);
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
	expect(reconcileValue("auto", "ru", "en")).toBe("conflict");
	expect(reconcileValue("auto", "ru", "ru")).toBe("saved");
	expect(reconcileValue("auto", "ru", "auto")).toBe("saved");
	expect(reconcileValue("auto", "auto", "en")).toBe("draft");
	for (const keep of ["saved", "draft"] as const) {
		expect(reconcileValue("auto", "ru", "en", { saved: "ru", keep })).toBe(
			keep,
		);
		expect(reconcileValue("auto", "auto", "en", { saved: "ru", keep })).toBe(
			"conflict",
		);
	}
});
