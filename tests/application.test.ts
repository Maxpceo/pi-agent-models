import { expect, test, vi } from "vitest";
import {
	createOperations,
	type Facts,
	type Input,
} from "../src/application/index.js";
import sample from "./fixtures/architect.json" with { type: "json" };

const input: Input = { ...sample, protocolVersion: 1 };
const pair = { model: "demo/alpha", thinking: "high" };
const model = {
	value: pair.model,
	source: "group",
	scope: "project",
	preset: null,
};
const thinking = {
	value: "high",
	source: "role",
	scope: "project",
	preset: null,
};
const fields = { model, thinking };
const actions = {
	model: { action: "send", value: pair.model },
	thinking: { action: "send", value: "high" },
};
const context = {
	project: "example",
	cwd: "/example",
	role: "architect",
	user: "demo",
	session: "sample",
};
const version = {
	packageVersion: "0.1.0",
	protocolVersion: 1,
	role: "architect",
};
test("current and proposed previews do not authorize a later attempt", async () => {
	const facts = vi
		.fn<Facts>()
		.mockResolvedValueOnce(pair)
		.mockResolvedValueOnce({ model: "demo/beta", thinking: "off" })
		.mockResolvedValue(null);
	const api = createOperations("0.1.0", facts);
	const draft = { project: { roles: { architect: { thinking: "off" } } } };
	const result = await api.preview({ ...input, draft });
	expect(result).toEqual({
		...version,
		kind: "preview",
		current: fields,
		proposed: {
			model: { ...model, scope: null, source: "unset", value: "demo/beta" },
			thinking: { ...thinking, value: "off" },
		},
	});
	expect(facts.mock.calls[1]).toEqual([
		{ model: { action: "omit" }, thinking: { action: "send", value: "off" } },
		context,
	]);
	expect(await api.resolveLaunch(input)).toMatchObject({
		...version,
		kind: "denied",
		...fields,
		reason: expect.any(String),
		fix: expect.any(String),
	});
	expect(facts).toHaveBeenCalledTimes(3);
});
test("a paused check and its response share a single snapshot, the next call is fresh", async () => {
	const source = structuredClone({ ...sample, protocolVersion: 1 as const });
	const wait = Promise.withResolvers<typeof pair>();
	const facts = vi
		.fn<Facts>()
		.mockReturnValueOnce(wait.promise)
		.mockResolvedValue({ model: "demo/beta", thinking: "off" });
	const api = createOperations("0.1.0", facts);
	const pending = api.resolveLaunch(source);
	expect(facts).toHaveBeenCalledWith(actions, context);
	source.assignments.project.groups.strong.model = "demo/beta";
	source.assignments.project.roles.architect.thinking = "off";
	source.catalog.architect = "weak";
	source.session = "changed";
	wait.resolve(pair);
	expect(await pending).toEqual({
		...version,
		kind: "allowed",
		...fields,
		actions,
	});
	source.catalog.architect = "strong";
	expect(await api.resolveLaunch(source)).toMatchObject({
		kind: "allowed",
		model: { value: "demo/beta" },
		thinking: { value: "off" },
	});
	expect(facts.mock.calls[1]?.[1].session).toBe("changed");
});
test.each([
	null,
	{ model: "demo/beta", thinking: "high" },
	{ model: "demo/alpha", thinking: "low" },
	{ model: "??", thinking: "" },
])("cannot substitute or authorize unproven facts %j", async (evidence) => {
	const result = await createOperations(
		"0.1.0",
		async () => evidence,
	).resolveLaunch(input);
	expect(result).toMatchObject({ kind: "denied", ...fields });
	expect(result).not.toHaveProperty("actions");
});
test.each([
	{ model: "missing-provider", thinking: "high" },
	{ model: "demo/alpha", thinking: "invalid" },
])("malformed proof %j cannot authorize omitted fields", async (evidence) => {
	const facts = vi.fn<Facts>().mockResolvedValue(evidence);
	const answer = await createOperations("0.1.0", facts).resolveLaunch({
		...input,
		assignments: {},
	});
	const omit = { action: "omit" };
	expect(facts).toHaveBeenCalledWith({ model: omit, thinking: omit }, context);
	const unset = { source: "unset", scope: null, value: null, preset: null };
	expect(answer).toMatchObject({
		...version,
		kind: "denied",
		model: unset,
		thinking: unset,
		reason: expect.stringMatching(/\S/),
		fix: expect.stringMatching(/\S/),
	});
	expect(answer).not.toHaveProperty("actions");
});
test("failed checks are not launch parameters or diagnostic leaks", async () => {
	const api = createOperations("0.1.0", async () => {
		throw Error("private");
	});
	const answer = await api.resolveLaunch(input);
	expect(answer.kind).toBe("denied");
	expect(JSON.stringify(answer)).not.toContain("private");
});

test("non-copyable inputs fail closed", async () => {
	const api = createOperations("0.1.0", async () => pair);
	expect((await api.resolveLaunch({ ...input, cwd: () => "" })).kind).toBe(
		"denied",
	);
});

test("draft and current fields are copied before preview pauses", async () => {
	const draft = {
		personal: { roles: { architect: { model: "demo/beta", thinking: "off" } } },
	};
	const api = createOperations("0.1.0", async ({ model, thinking }) => ({
		model: model.action === "send" ? model.value : "demo/alpha",
		thinking: thinking.action === "send" ? thinking.value : "high",
	}));
	const pending = api.preview({ ...input, draft });
	draft.personal.roles.architect.model = "demo/alpha";
	expect(await pending).toMatchObject({
		current: fields,
		proposed: { model: { scope: "personal", value: "demo/beta" } },
	});
});

test("ungrouped role does not invent a Pi value and preview explains missing proof", async () => {
	const raw = { ...input, catalog: { architect: null } };
	const api = createOperations("0.1.0");
	const result = await api.preview(raw);
	expect(result).toMatchObject({
		kind: "preview",
		current: {
			model: { scope: null, source: "unset", value: null },
			thinking,
			reason: "Unverified child pair",
			fix: expect.any(String),
		},
	});
	expect(result).not.toHaveProperty("actions");
});
