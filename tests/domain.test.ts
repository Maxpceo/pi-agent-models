import { expect, test } from "vitest";
import { type Assignments, select } from "../src/domain/index.js";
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
