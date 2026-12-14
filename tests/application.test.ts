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

const discovery = {
	cwd: input.cwd,
	user: input.user,
	session: input.session,
	protocolVersion: 1,
	discovery: true,
	assignments: input.assignments,
} as const;
const project = {
	project: "digest",
	taskRoot: "/task",
	sharedRoot: "/main",
	catalogDir: "/task/roles",
	personalFile: "/profile/settings",
};
const ports = () => ({
	findProject: vi.fn(async () => project),
	readCatalog: vi.fn(async () => ({
		entries: [
			{ name: "solo", group: null },
			{ name: "architect", group: "strong" },
			{ name: "review", group: "strong" },
		],
		malformed: ["broken.md"],
	})),
});
test("list describes the entire snapshot with group defaults independent of role exceptions", async () => {
	const source = ports();
	const api = createOperations("0.1.0", undefined, source);
	const assignments = {
		project: {
			...sample.assignments.project,
			roles: {
				architect: { thinking: "high" },
				review: { model: "demo/beta" },
				stale: { model: "demo/missing" },
			},
		},
	};
	const pending = api.list({ ...discovery, assignments });
	assignments.project.roles.architect.thinking = "off";
	const result = await pending;
	expect(source.findProject).toHaveBeenCalledExactlyOnceWith({
		cwd: input.cwd,
	});
	expect(source.readCatalog).toHaveBeenCalledExactlyOnceWith(
		project.catalogDir,
	);
	expect(result).toMatchObject({
		kind: "list",
		malformed: ["broken.md"],
		conflicts: [],
		groups: [
			{
				name: "strong",
				header: {
					model,
					thinking: { ...thinking, value: "low", source: "group" },
				},
				roles: [
					{ role: "architect", current: fields },
					{
						role: "review",
						current: {
							model: { ...model, source: "role", value: "demo/beta" },
							thinking: { ...thinking, value: "low", source: "group" },
						},
					},
				],
			},
			{ name: null, header: null, roles: [{ role: "solo" }] },
		],
	});
	expect(JSON.stringify(result)).not.toContain("actions");
});
test("each attempt reloads the catalog, refuses conflicts before verification and preserves the actual cwd", async () => {
	const source = ports();
	const facts = vi.fn<Facts>().mockResolvedValue(pair);
	const api = createOperations("0.1.0", facts, source);
	const request = { ...discovery, role: "architect" };
	expect(await api.preview(request)).toMatchObject({
		kind: "preview",
		current: fields,
	});
	expect(await api.resolveLaunch(request)).toMatchObject({
		kind: "allowed",
		...fields,
	});
	expect(facts).toHaveBeenCalledTimes(2);
	expect(facts).toHaveBeenLastCalledWith(actions, {
		...context,
		project: "digest",
	});
	source.readCatalog.mockResolvedValue({
		entries: [
			{ name: "architect", group: null },
			{ name: "architect", group: "strong" },
		],
		malformed: [],
	});
	for (const result of [
		await api.resolveLaunch(request),
		await api.preview(request),
	]) {
		expect(result).toMatchObject({
			kind: "denied",
			reason: "Ambiguous launch name",
			role: "architect",
		});
		expect(result).not.toHaveProperty("actions");
	}
	expect(await api.list(discovery)).toMatchObject({
		groups: [],
		conflicts: ["architect"],
	});
	expect(source.readCatalog).toHaveBeenCalledTimes(5);
	expect(facts).toHaveBeenCalledTimes(2);
});
test("an explicit catalog replaces discovery, even when empty", async () => {
	const source = ports();
	const api = createOperations("0.1.0", undefined, source);
	expect(await api.list({ ...discovery, catalog: {} })).toMatchObject({
		kind: "list",
		groups: [],
	});
	const replacement = { ...discovery, catalog: { manual: null } };
	expect(await api.list(replacement)).toMatchObject({
		groups: [{ name: null, roles: [{ role: "manual" }] }],
	});
	expect(
		await api.preview({ ...replacement, role: "architect" }),
	).toMatchObject({ kind: "denied", reason: "Unknown launch name" });
	expect(await api.preview({ ...replacement, role: "manual" })).toMatchObject({
		kind: "preview",
	});
	expect(source.readCatalog).not.toHaveBeenCalled();
});
test("discovery and explicit project are exclusive, incomplete paths and role-less public requests fail closed", async () => {
	const source = ports();
	const api = createOperations("0.1.0", undefined, source);
	for (const raw of [
		discovery,
		{ ...input, discovery: true },
		{ ...discovery, role: "x", discovery: false },
		{ ...discovery, role: "x", catalogDir: "x" },
		{ ...discovery, role: "x", projectRoot: "x" },
		{ ...discovery, role: "x", catalogDir: "x", projectRoot: "y", catalog: {} },
		{ ...discovery, role: "x", catalog: undefined },
	]) {
		for (const answer of [await api.preview(raw), await api.resolveLaunch(raw)])
			expect(answer).toMatchObject({
				kind: "denied",
				reason: "Invalid request",
			});
	}
	expect(source.findProject).not.toHaveBeenCalled();
});
test("an unavailable catalog or project is not an empty list and does not expose paths", async () => {
	const source = ports();
	source.readCatalog.mockRejectedValue(Error("/private/path"));
	for (const [code, reason] of [
		["git", "Git discovery failed"],
		["main", "Main worktree not verified"],
		["project", "Project root not verified"],
	] as const) {
		const api = createOperations("0.1.0", undefined, {
			...source,
			findProject: async () => ({ error: code }),
		});
		expect(await api.list(discovery)).toMatchObject({ kind: "denied", reason });
	}
	expect(source.readCatalog).not.toHaveBeenCalled();
	const result = await createOperations("0.1.0", undefined, source).list(
		discovery,
	);
	expect(result).toMatchObject({
		kind: "denied",
		reason: "Catalog read failed",
	});
	expect(JSON.stringify(result)).not.toContain("/private");
});

test("an inherited header uses the group pair, not the exceptions or their sources", async () => {
	const facts = vi.fn<Facts>(async ({ model, thinking }) => ({
		model: model.action === "send" ? model.value : "demo/alpha",
		thinking: thinking.action === "send" ? thinking.value : "low",
	}));
	const assignments = {
		project: {
			groups: { strong: { model: "pi" } },
			roles: {
				architect: { model: "demo/beta" },
				review: { thinking: "high" },
			},
		},
	};
	const api = createOperations("0.1.0", facts, ports());
	const list = await api.list({
		...discovery,
		assignments,
		catalog: { architect: "strong", review: "strong" },
	});
	expect(list).toMatchObject({
		groups: [
			{
				header: {
					model: { source: "group-pi", value: "demo/alpha" },
					thinking: { source: "unset", value: "low" },
				},
				roles: [
					{ role: "architect", current: { model: { value: "demo/beta" } } },
					{ role: "review", current: { thinking: { value: "high" } } },
				],
			},
		],
	});
	expect(list).not.toHaveProperty("actions");
});
