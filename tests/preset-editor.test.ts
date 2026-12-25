import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test, vi } from "vitest";
import { bindApi } from "../src/api/index.js";
import {
	createLiveSession,
	createOperations,
	type Facts,
	type LibraryDocument,
	type PersonalDocument,
	type PresetStart,
	type Storage,
} from "../src/application/index.js";
import { bindCli } from "../src/cli/index.js";
import { capturePreset, presetSelection } from "../src/domain/index.js";
import {
	findProject,
	readCatalog,
	readRules,
	storage,
} from "../src/infrastructure/index.js";
import { mockFacts } from "./facts.js";

const project = {
	profile: "/profile",
	project: "example",
	git: true,
	taskRoot: "/task",
	sharedRoot: "/main",
	catalogDir: "/main/agents",
	personalFile: "/profile/example.json",
};
const request = {
	cwd: "/task/src",
	user: "demo",
	session: "sample",
	protocolVersion: 1,
	discovery: true,
	assignments: {},
} as const;
const entries = [
	{ name: "detective", group: "strong" },
	{ name: "review", group: "strong" },
	{ name: "solo", group: null },
];
const pair = { model: "demo/alpha", thinking: "high" };
const pi = { model: "pi", thinking: "pi" };
const ordinary = {
	version: 1,
	roles: { review: pair },
	groups: { strong: { model: "demo/plain", thinking: "off" } },
} as const;
const original = {
	name: "Atlas",
	groups: { strong: pair },
	roles: { solo: { thinking: "pi" } },
};
function populated(): LibraryDocument {
	return structuredClone({
		...ordinary,
		version: 2,
		presets: { p: original },
		permanent: { kind: "named", id: "p" },
	});
}

async function setup(initial: PersonalDocument | null = ordinary) {
	const live = createLiveSession();
	const state = {
		raw: initial && JSON.stringify(initial),
		entries,
		profile: project.profile,
		deniedModels: [] as string[],
		defaults: { ...pair },
		fail: false,
		lost: false,
		beforeBegin: undefined as (() => void) | undefined,
		offline: false,
		badModels: false,
		sharedError: false,
		readFailure: null as "personal" | "project" | "catalog" | null,
	};
	const facts: Facts = async (actions, target) => {
		const model =
			actions.model.action === "send"
				? actions.model.value
				: state.defaults.model;
		if (state.offline) return null;
		return {
			actions,
			target,
			piVersion: "1.10.0",
			trusted: true,
			model,
			thinking:
				actions.thinking.action === "send"
					? actions.thinking.value
					: state.defaults.thinking,
			availability: "available",
			supported: model === "demo/plain" ? ["off"] : ["off", "high", "max"],
		};
	};
	const newPresetId = vi.fn(() => "new");
	const replace = vi.fn<Storage["replace"]>(
		async (_, previous, next, scope, publication) => {
			expect(scope).toBe("personal");
			expect(previous).toBe(state.raw);
			if (state.fail) return "backupFailed";
			state.beforeBegin?.();
			if (!publication?.begin()) return "writeFailed";
			state.raw = JSON.stringify(next);
			publication.published(state.raw);
			if (state.lost) throw Error("lost response");
			return "saved";
		},
	);
	const app = createOperations(
		"0.1.0",
		facts,
		{
			findProject: async () =>
				state.readFailure === "project"
					? { error: "project" }
					: { ...project, profile: state.profile },
			readRules: async () => ({
				deniedModels: [...state.deniedModels],
				deniedProviders: [],
			}),
			readCatalog: async () => {
				if (state.readFailure === "catalog") throw Error();
				return { entries: state.entries, malformed: [] };
			},
		},
		{
			acquireEditor: async () => () => {},
			sharedFile: () => "/shared",
			remember: async () => true,
			read: async (path) =>
				(path === "/shared" && state.sharedError) ||
				(path === project.personalFile && state.readFailure === "personal")
					? { error: "unreadable" }
					: path === project.personalFile && state.raw
						? { raw: state.raw, document: JSON.parse(state.raw) }
						: null,
			lock: async (_, run) => run(),
			replace,
			newPresetId,
		},
		async () => {
			if (state.badModels) throw Error();
			return ["demo/alpha", "demo/plain"];
		},
		undefined,
		live,
	);
	const started = await app.begin?.(request);
	if (!started || "reason" in started) throw Error("editor unavailable");
	const owner = started;
	async function open(start: PresetStart) {
		const library = await owner.library(request);
		if (library.kind === "denied") throw Error(library.reason);
		const draft = await library.open(start);
		if (draft.kind === "denied") throw Error(draft.reason);
		return draft;
	}
	return {
		open,
		owner,
		app,
		state,
		live,
		replace,
		newPresetId,
		disk: () => JSON.parse(state.raw ?? "null"),
	};
}

test("capture uses field choices before Pi values, preserving explicit inheritance and session overrides", () => {
	const assignments = {
		personal: ordinary,
		session: { roles: { detective: pi, solo: { thinking: "off" } } },
	};
	const members = new Map(entries.map(({ name, group }) => [name, group]));
	expect(capturePreset(assignments, null, members)).toEqual({
		groups: {},
		roles: {
			detective: pi,
			review: pair,
			solo: { model: "pi", thinking: "off" },
		},
	});
	const force = { kind: "forceAllModel", model: "demo/alpha" } as const;
	expect(presetSelection(assignments, force, "review", "strong")).toEqual({
		model: {
			source: "forceAllModel",
			value: "demo/alpha",
			preset: "forceAllModel",
			scope: "personal",
		},
		thinking: {
			source: "unset",
			value: null,
			preset: "forceAllModel",
			scope: null,
		},
	});
	expect(
		capturePreset(assignments, { ...force, thinking: "off" }, members).roles,
	).toMatchObject({
		detective: pi,
		review: { model: "demo/alpha", thinking: "off" },
	});
});

test("capture and first save retain ordinary settings, omit activation and do not touch the live layer", async () => {
	const { open, owner, state, live, disk, replace, app } = await setup();
	live.replace(project, 0, {
		roles: { detective: pi, solo: { thinking: "off" } },
	});
	const attempt = { ...request, role: "detective" };
	const before = await app.resolveLaunch(attempt);
	const draft = await open({ kind: "current" });
	expect(draft.preset.roles).toEqual({
		detective: pi,
		review: pair,
		solo: { model: "pi", thinking: "off" },
	});
	expect(draft.nameIssue).toBe("blank");
	const ready = await draft.edit({ name: "  Same  " });
	expect(ready).toMatchObject({
		scope: "personal",
		destination: project.personalFile,
		canSave: true,
	});
	expect(ready.groups[0]?.roles[0]?.current.model).toMatchObject({
		source: "role-pi",
		value: "demo/alpha",
		scope: "session",
	});
	expect(state.raw).toBe(JSON.stringify(ordinary));
	expect(await ready.save()).toBe("saved");
	expect(replace).toHaveBeenCalledTimes(1);
	expect(disk()).toEqual({
		...ordinary,
		version: 2,
		presets: { new: ready.preset },
		permanent: null,
	});
	expect(await owner.library(request)).toMatchObject({
		presets: [{ id: "new", name: "  Same  " }],
	});
	expect(await app.resolveLaunch(attempt)).toEqual(before);
	expect(live.read(project)?.revision).toBe(1);
});

test("current capture requires both choices for every role independently of a damaged shared layer", async () => {
	const { owner, state, live, disk } = await setup();
	state.sharedError = true;
	const library = await owner.library(request);
	if (library.kind === "denied") throw Error(library.reason);
	for (const [revision, field] of ["model", "thinking"].entries()) {
		live.replace(project, revision, { roles: { solo: { [field]: "pi" } } });
		expect(await library.open({ kind: "current" })).toMatchObject({
			kind: "denied",
			reason: "Cannot read project settings",
		});
	}
	live.replace(project, 2, {
		roles: { solo: pi, detective: { model: "demo/alpha" } },
	});
	const draft = await library.open({ kind: "current" });
	if (draft.kind === "denied") throw Error(draft.reason);
	expect(draft.fileNotice?.code).toBe("unreadableShared");
	expect(draft.preset.roles).toEqual({
		detective: { model: "demo/alpha", thinking: "off" },
		review: pair,
		solo: pi,
	});
	const ready = await draft.edit({ name: "Snapshot" });
	expect(await ready.save()).toBe("saved");
	expect(disk().presets.new).toEqual(ready.preset);
});

test("a copy is independent, contains both group and role edits and never checks a hidden pair as the launch", async () => {
	const { open, disk, newPresetId } = await setup(populated());
	const draft = await open({ kind: "copy", id: "p" });
	expect(draft.preset).toEqual({ ...original, name: "" });
	const duplicate = await draft.edit({ name: "Atlas" });
	expect(duplicate.nameIssue).toBe("taken");
	expect(duplicate.canSave).toBe(false);
	expect(await duplicate.save()).toBe("changed");
	const named = await duplicate.edit({ name: "Copy" });
	const group = await named.edit({
		group: "strong",
		field: "model",
		value: "demo/plain",
	});
	const ready = await group.edit({
		role: "detective",
		field: "thinking",
		value: "max",
	});
	expect(ready.groups[0]?.roles[0]).toMatchObject({
		contents: { model: { value: "demo/plain" }, thinking: { value: "max" } },
		current: { model: { value: "demo/alpha", preset: "named" } },
		proposed: { model: { value: "demo/alpha", preset: "named" } },
		blocked: false,
	});
	expect(await ready.save()).toBe("saved");
	expect(disk()).toEqual({
		...populated(),
		presets: {
			p: original,
			new: {
				name: "Copy",
				groups: { strong: { ...pair, model: "demo/plain" } },
				roles: { ...original.roles, detective: { thinking: "max" } },
			},
		},
	});
	expect(newPresetId).toHaveBeenCalledTimes(1);
});

test("blank creation, cancellation and repeated saves never publish an unconfirmed revision", async () => {
	const { open, replace, disk } = await setup(null);
	const blank = await open({ kind: "empty" });
	expect(blank.preset).toEqual({ name: "", groups: {}, roles: {} });
	expect(blank.groups.map((group) => group.name)).toEqual(["strong", null]);
	expect(blank.groups[0]?.header?.contents.model).toMatchObject({
		source: "unset",
		value: pair.model,
	});
	const spaces = await blank.edit({ name: "  \t" });
	expect(spaces.nameIssue).toBe("blank");
	const cancel = await spaces.edit({ name: "Cancelled" });
	cancel.cancel();
	expect(await cancel.save()).toBe("changed");
	expect(disk()).toBeNull();
	const fresh = await open({ kind: "empty" });
	const named = await fresh.edit({ name: "New" });
	const assigned = await named.edit({
		group: "strong",
		field: "thinking",
		value: "off",
	});
	const ready = await assigned.edit({
		role: "review",
		field: "model",
		value: "pi",
	});
	expect(await ready.save({ previewOnly: true })).toMatchObject({
		kind: "preset",
		canSave: true,
	});
	expect(replace).not.toHaveBeenCalled();
	expect(await ready.save()).toBe("saved");
	expect(await ready.save()).toBe("changed");
	expect(disk()).toEqual({
		version: 2,
		groups: {},
		roles: {},
		permanent: null,
		presets: { new: ready.preset },
	});
	expect(replace).toHaveBeenCalledTimes(1);
});

test("rename never replaces the identity, content or selection, even across a lost response", async () => {
	const { open, disk, newPresetId, state, replace } = await setup(populated());
	const draft = await open({ kind: "rename", id: "p" });
	expect(draft.changed).toBe(false);
	expect(draft.nameIssue).toBeNull();
	await expect(
		draft.edit({ role: "solo", field: "model", value: "demo/plain" }),
	).rejects.toThrow();
	const ready = await draft.edit({ name: "Atlas II" });
	expect(ready).toMatchObject({
		activePreset: { id: "p", name: "Atlas" },
		proposedPreset: { id: "p", name: "Atlas II" },
	});
	state.lost = true;
	expect(await ready.save()).toBe("saved");
	expect(disk()).toEqual({
		...populated(),
		presets: { p: { ...original, name: "Atlas II" } },
	});
	expect(newPresetId).not.toHaveBeenCalled();
	expect(replace).toHaveBeenCalledTimes(1);
});

test.each(["model", "thinking"] as const)(
	"incompatible effective pair retains draft for %s correction",
	async (field) => {
		const { open, disk, replace } = await setup(populated());
		const edit = await open({ kind: "edit", id: "p" });
		const group = await edit.edit({
			group: "strong",
			field: "model",
			value: "demo/plain",
		});
		expect(group.groups[0]?.roles.every((row) => row.blocked)).toBe(true);
		const blocked = await group.edit({
			role: "detective",
			field: "thinking",
			value: "max",
		});
		expect(blocked.groups[0]?.roles[0]).toMatchObject({
			role: "detective",
			blocked: true,
			supported: ["off"],
			proposed: {
				model: { source: "group", value: "demo/plain" },
				thinking: { source: "role", value: "max" },
				reason: "Incompatible Thinking",
			},
		});
		expect(blocked.groups[0]?.roles[1]?.proposed.thinking.source).toBe("group");
		expect(blocked.canSave).toBe(false);
		expect(await blocked.save()).toBe("changed");
		expect(replace).not.toHaveBeenCalled();
		const fixed = await blocked.edit({
			group: "strong",
			field: "thinking",
			value: "off",
		});
		const ready = await fixed.edit({
			role: "detective",
			field,
			value: field === "thinking" ? "off" : "demo/alpha",
		});
		expect(ready.preset.groups.strong).toEqual({
			model: "demo/plain",
			thinking: "off",
		});
		expect(ready.canSave).toBe(true);
		expect(await ready.save()).toBe("saved");
		expect(disk()).toEqual({ ...populated(), presets: { p: ready.preset } });
	},
);

test.each(["role", "group"])(
	"session %s edits validate the effective preset pair and keep v1 refusal",
	async (subject) => {
		const data = populated();
		const group = subject === "group";
		if (group) {
			data.roles = {};
			data.presets.p = {
				...original,
				groups: { strong: { ...pair, thinking: "off" } },
				roles: { detective: { thinking: "high" } },
			};
		}
		const { owner, open, live, app, replace } = await setup(data);
		const editor = await owner.open(
			request,
			group ? { group: "strong" } : { role: "detective" },
			"session",
		);
		if ("kind" in editor) throw Error(editor.reason);
		const blocked = await editor.edit({ field: "model", value: "demo/plain" });
		expect(blocked.canSave).toBe(false);
		const row = group ? blocked.members[0] : blocked;
		expect(row?.proposed).toMatchObject({
			model: { scope: "session", value: "demo/plain" },
			thinking: {
				source: subject === "role" ? "group" : "role",
				preset: "named",
				value: "high",
			},
			reason: "Incompatible Thinking",
			fix: "Choose a supported level: off",
		});
		expect(await blocked.save()).toBe("changed");
		expect(live.read(project)).toBeUndefined();
		const preset = await open({ kind: "edit", id: "p" });
		expect(preset.groups[0]?.roles[0]?.current).toEqual(row?.current);
		const fixed = await blocked.edit({
			...(group ? { member: "detective" } : {}),
			field: "thinking",
			value: "off",
		});
		expect(await fixed.save()).toBe("saved");
		const reopened = await open({ kind: "edit", id: "p" });
		expect(reopened.groups[0]?.roles[0]?.current).toEqual(
			group ? fixed.members[0]?.proposed : fixed.proposed,
		);
		const attempt = { ...request, role: "detective" };
		for (const response of [
			await app.preview(attempt),
			await app.resolveLaunch(attempt),
		])
			expect(response).toMatchObject({
				kind: "denied",
				reason: "Protocol v1 cannot describe an active preset",
				model: { preset: null },
				thinking: { preset: null },
			});
		expect(replace).not.toHaveBeenCalled();
	},
);

test("session group checks only changed role pairs, not the header or an unchanged invalid role", async () => {
	const data = populated();
	data.presets.p = { ...original, roles: { detective: { thinking: "off" } } };
	const { owner, live, open } = await setup(data);
	live.replace(project, 0, { roles: { review: { model: "demo/plain" } } });
	const editor = await owner.open(request, { group: "strong" }, "session");
	if ("kind" in editor) throw Error(editor.reason);
	const draft = await editor.edit({ field: "model", value: "demo/plain" });
	expect(draft.members[0]?.proposed.thinking).toMatchObject({
		value: "off",
		preset: "named",
	});
	expect(draft.canSave).toBe(true);
	expect(await draft.save()).toBe("saved");
	const preset = await open({ kind: "edit", id: "p" });
	expect(preset.groups[0]?.roles[0]?.current).toEqual(
		draft.members[0]?.proposed,
	);
});

test("a permanent preset change invalidates an otherwise compatible session confirmation", async () => {
	const { owner, state, live } = await setup();
	const editor = await owner.open(request, { role: "detective" }, "session");
	if ("kind" in editor) throw Error(editor.reason);
	const draft = await editor.edit({ field: "model", value: "demo/plain" });
	expect(draft.canSave).toBe(true);
	state.raw = JSON.stringify(populated());
	expect(await draft.save()).toMatchObject({
		canSave: false,
		proposed: { reason: "Incompatible Thinking" },
	});
	expect(live.read(project)).toBeUndefined();
});

test("a higher priority model determines compatibility, not the hidden model or an unchanged invalid role", async () => {
	const { open, live } = await setup(populated());
	live.replace(project, 0, {
		roles: {
			detective: { model: "demo/plain" },
			solo: { model: "demo/plain" },
		},
	});
	const edit = await open({ kind: "edit", id: "p" });
	const blocked = await edit.edit({
		group: "strong",
		field: "thinking",
		value: "max",
	});
	expect(blocked.groups[0]?.roles[0]).toMatchObject({
		blocked: true,
		supported: ["off"],
		proposed: {
			model: { scope: "session", preset: null, value: "demo/plain" },
			thinking: { source: "group", value: "max" },
		},
	});
	const ready = await blocked.edit({
		role: "detective",
		field: "thinking",
		value: "off",
	});
	expect(ready.groups[1]?.roles[0]).toMatchObject({
		blocked: false,
		proposed: { reason: "Incompatible Thinking" },
	});
	expect(await ready.save()).toBe("saved");
});

test("removing a role field restores preset fallback, not ordinary personal assignments", async () => {
	const { open } = await setup(populated());
	const edit = await open({ kind: "edit", id: "p" });
	const cleared = await edit.edit({ group: "strong", field: "model" });
	expect(cleared.groups[0]?.roles[1]?.proposed.model).toEqual({
		value: "demo/alpha",
		scope: null,
		source: "unset",
		preset: "named",
	});
	const reset = await cleared.edit({ group: "strong", undo: true });
	expect(reset.changed).toBe(false);
	const removed = await reset.edit({ role: "solo" });
	expect(removed.preset.roles).toEqual({});
	await expect(
		reset.edit({ role: "missing", field: "model" }),
	).rejects.toThrow();
});

test("failure and retry reuse a single ID and a protected revision, ignoring changes to the view", async () => {
	const { open, disk, state, newPresetId, replace } = await setup();
	const draft = await open({ kind: "empty" });
	const ready = await draft.edit({ name: "Retry" });
	state.fail = true;
	expect(await ready.save()).toBe("backupFailed");
	expect(disk()).toEqual(ordinary);
	ready.preset.name = "Injected";
	ready.preset.groups.strong = pair;
	state.fail = false;
	expect(await ready.save()).toBe("saved");
	expect(disk().presets).toEqual({
		new: { name: "Retry", roles: {}, groups: {} },
	});
	expect(newPresetId).toHaveBeenCalledTimes(1);
	expect(replace).toHaveBeenCalledTimes(2);
});

test.each(["personal", "project", "catalog"] as const)(
	"a failed %s refresh during editing permits preview only against the original revision",
	async (failure) => {
		const { state, open, owner, replace } = await setup();
		const draft = await open({ kind: "empty" });
		state.readFailure = failure;
		const blocked = await draft.edit({ name: "Retry" });
		expect(blocked).toMatchObject({ canSave: false, canRecheck: true });
		expect(blocked.assignmentIssue).toBeDefined();
		state.readFailure = null;
		expect(await blocked.save()).toBe("changed");
		const preview = () => blocked.save({ previewOnly: true });
		const previous = state.raw;
		state.raw += " ";
		expect(await preview()).toBe("changed");
		state.raw = previous;
		state.entries = entries.slice(1);
		expect(await preview()).toBe("conflict");
		state.entries = entries;
		expect(await preview()).toMatchObject({
			kind: "preset",
			canSave: true,
			preset: blocked.preset,
			id: draft.id,
		});
		owner.close();
		expect(await preview()).toBe("writeFailed");
		expect(replace).not.toHaveBeenCalled();
	},
);

test("target, ownership, profile and membership are rechecked before publication", async () => {
	const { open, owner, state, replace } = await setup(populated());
	const edit = await open({ kind: "edit", id: "p" });
	const ready = await edit.edit({
		role: "review",
		field: "thinking",
		value: "off",
	});
	const raw = state.raw;
	state.raw += " ";
	expect(await ready.save()).toBe("changed");
	state.raw = raw;
	state.entries = entries.slice(1);
	expect(await ready.save()).toBe("conflict");
	state.entries = entries;
	state.profile = "/another";
	expect(await ready.save()).toMatchObject({ kind: "denied" });
	state.profile = project.profile;
	owner.close();
	expect(await ready.save()).toBe("writeFailed");
	expect(replace).not.toHaveBeenCalled();
});

test("changes to Pi, session and rules invalidate confirmation without losing the draft", async () => {
	const { open, state, live, replace } = await setup(populated());
	const edit = await open({ kind: "edit", id: "p" });
	const ready = await edit.edit({
		role: "review",
		field: "model",
		value: "demo/plain",
	});
	const fixed = await ready.edit({
		role: "review",
		field: "thinking",
		value: "off",
	});
	state.defaults.thinking = "off";
	const retry = await fixed.save();
	if (typeof retry === "string" || retry.kind !== "preset")
		throw Error("missing new forecast");
	expect(retry.preset).toEqual(fixed.preset);
	live.replace(project, 0, {});
	expect(await retry.save()).toMatchObject({ kind: "preset" });
	state.deniedModels = ["demo/plain"];
	expect(await retry.save()).toMatchObject({
		kind: "preset",
		canSave: false,
		preset: fixed.preset,
	});
	expect(replace).not.toHaveBeenCalled();
});

test.each(["cancel", "session"])(
	"withdraw publication before rename on %s",
	async (reason) => {
		const { open, state, disk, live } = await setup();
		const draft = await open({ kind: "empty" });
		const ready = await draft.edit({ name: "Never" });
		state.beforeBegin = () => {
			if (reason === "cancel") ready.cancel();
			else live.replace(project, 0, {});
		};
		expect(await ready.save()).not.toBe("saved");
		expect(disk()).toEqual(ordinary);
	},
);

test("reopened drafts reflect a fresh preexisting selection, not the unrelated ordinary assignments", async () => {
	const data = populated();
	data.permanent = { kind: "forceAllModel", model: "demo/plain" };
	const { open, live, disk } = await setup(data);
	live.replace(project, 0, {
		roles: { review: { model: "pi", thinking: "off" } },
	});
	const captured = await open({ kind: "current" });
	expect(captured.activePreset).toEqual({
		...data.permanent,
		scope: "personal",
	});
	expect(captured.preset.roles).toEqual({
		detective: { model: "demo/plain", thinking: "pi" },
		review: { model: "pi", thinking: "off" },
		solo: { model: "demo/plain", thinking: "pi" },
	});
	const ready = await captured.edit({ name: "Independent" });
	expect(await ready.save()).toBe("saved");
	expect(disk()).toEqual({
		...data,
		presets: { ...data.presets, new: ready.preset },
	});
});

test("fresh role changes use the session override and count only affected launches, not headers or filtered views", async () => {
	const { open, live } = await setup(populated());
	const started = await open({ kind: "edit", id: "p" });
	live.replace(project, 0, {
		roles: { detective: { model: "demo/plain", thinking: "off" } },
	});
	const edit = await started.edit({
		group: "strong",
		field: "thinking",
		value: "max",
	});
	expect(edit.groups[0]?.roles[0]?.proposed.thinking).toMatchObject({
		scope: "session",
		value: "off",
	});
	expect(edit.impact).toEqual({ total: 3, changed: 1, model: 0, thinking: 1 });
	expect(edit.groups[0]?.roles[0]?.changes).toEqual([]);
	expect(edit.groups[0]?.roles[1]?.changes).toEqual(["thinking"]);
	expect(await edit.save()).toBe("saved");
});

test("damaged settings, stale library rows, ID collisions, inaccessible models and broken captures are not empty presets", async () => {
	const { owner, state, newPresetId, replace } = await setup(populated());
	const library = await owner.library(request);
	if (library.kind === "denied") throw Error(library.reason);
	expect(await library.open({ kind: "copy", id: "toString" })).toMatchObject({
		kind: "denied",
	});
	newPresetId.mockReturnValueOnce("p");
	expect(await library.open({ kind: "empty" })).toMatchObject({
		kind: "denied",
	});
	state.badModels = true;
	expect(await library.open({ kind: "edit", id: "p" })).toMatchObject({
		kind: "denied",
	});
	state.badModels = false;
	const draft = await library.open({ kind: "edit", id: "p" });
	if (draft.kind === "denied") throw Error(draft.reason);
	const ready = await draft.edit({
		role: "review",
		field: "thinking",
		value: "off",
	});
	state.raw = "{}";
	expect(await owner.library(request)).toMatchObject({
		kind: "denied",
		fix: expect.stringContaining(project.personalFile),
	});
	expect(await library.open({ kind: "edit", id: "p" })).toMatchObject({
		kind: "denied",
	});
	expect(await ready.save()).toBe("personalVersion");
	state.raw = null;
	expect(await library.open({ kind: "edit", id: "p" })).toMatchObject({
		kind: "denied",
	});
	state.sharedError = true;
	const broken = await owner.library(request);
	if (broken.kind === "denied") throw Error(broken.reason);
	expect(await broken.open({ kind: "current" })).toMatchObject({
		kind: "denied",
	});
	expect(replace).not.toHaveBeenCalled();
});

test("an unavailable proof stops changed launch pairs but not unrelated hidden choices; model rules remain separate", async () => {
	const { state, open } = await setup(populated());
	state.offline = true;
	const edit = await open({ kind: "edit", id: "p" });
	const changed = await edit.edit({
		role: "review",
		field: "thinking",
		value: "off",
	});
	expect(changed.canSave).toBe(false);
	expect(changed.groups[0]?.roles[1]?.proposed.reason).toBe(
		"Unverified child pair",
	);
	changed.cancel();
	state.deniedModels = ["demo/plain"];
	const blank = await open({ kind: "empty" });
	expect(blank.models[1]?.issue?.reason).toContain("Model denied");
	const named = await blank.edit({ name: "Local" });
	const denied = await named.edit({
		role: "review",
		field: "model",
		value: "demo/plain",
	});
	expect(denied.canSave).toBe(false);
	const invalid = await named.edit({
		role: "review",
		field: "model",
		value: "invalid",
	});
	expect(invalid.canSave).toBe(false);
	const local = await named.edit({
		role: "review",
		field: "model",
		value: "demo/alpha",
	});
	expect(await local.save()).toBe("saved");
});

test("first preset publication persists only the complete supplied personal layer and preserves every forecast", async () => {
	const { owner, app, disk, live } = await setup(null);
	live.replace(project, 0, { roles: { detective: pi } });
	const personal = {
		roles: { review: pair, hidden: pi },
		groups: { strong: { model: "demo/plain", thinking: "off" }, unused: pi },
	};
	const input = {
		...request,
		assignments: {
			personal,
			project: { roles: { solo: pair } },
			session: { roles: { detective: pi } },
		},
	};
	const library = await owner.library(input);
	if (library.kind === "denied") throw Error(library.reason);
	const draft = await library.open({ kind: "empty" });
	if (draft.kind === "denied") throw Error(draft.reason);
	const ready = await draft.edit({ name: "Atlas" });
	expect(ready.impact.changed).toBe(0);
	expect(await ready.save()).toBe("saved");
	expect(disk()).toEqual({
		...personal,
		version: 2,
		permanent: null,
		presets: { new: ready.preset },
	});
	for (const row of ready.groups.flatMap((g) => g.roles)) {
		const launch = await app.resolveLaunch({ ...input, role: row.role });
		expect(launch).toMatchObject({ kind: "allowed", ...row.proposed });
	}
});

test("first preset save cannot publish an invalid hidden personal assignment", async () => {
	const { owner, replace } = await setup(null);
	const library = await owner.library({
		...request,
		assignments: { personal: { groups: { unused: { thinking: "invalid" } } } },
	});
	if (library.kind === "denied") throw Error(library.reason);
	const draft = await library.open({ kind: "empty" });
	if (draft.kind === "denied") throw Error(draft.reason);
	const ready = await draft.edit({ name: "Atlas" });
	expect(ready.canSave).toBe(false);
	expect(ready.assignmentIssue?.reason).toContain("Invalid personal");
	expect(await ready.save()).toBe("changed");
	expect(replace).not.toHaveBeenCalled();
});

test("real protected publication from a subdirectory reopens at root with unchanged preview, API and CLI choices", async () => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "editor-")));
	const root = join(home, "root"),
		child = join(root, "src");
	vi.stubEnv("HOME", home);
	vi.stubEnv("PI_CODING_AGENT_DIR", join(home, "profile"));
	try {
		mkdirSync(join(root, ".pi/agents"), { recursive: true });
		mkdirSync(child);
		const catalog = { detective: "strong", review: "strong" };
		const location = await findProject({ cwd: root });
		if ("error" in location) throw Error(location.error);
		mkdirSync(dirname(location.personalFile), { recursive: true });
		const raw = JSON.stringify({
			...ordinary,
			roles: { detective: pi, review: pair },
		});
		writeFileSync(location.personalFile, raw);
		const app = createOperations(
			"0.1.0",
			mockFacts(pair),
			{ findProject, readCatalog, readRules },
			storage,
			async () => ["demo/alpha"],
		);
		const api = bindApi(app),
			cli = bindCli(app);
		let id: string | undefined;
		for (const cwd of [child, root]) {
			const input = { ...request, cwd, catalog };
			const session = await app.begin?.(input);
			if (!session || "kind" in session) throw Error("No session");
			try {
				const library = await session.library(input);
				if (library.kind === "denied") throw Error(library.reason);
				if (cwd === root)
					expect(library.presets).toEqual([{ id, name: "Snapshot" }]);
				const draft = await library.open(
					id ? { kind: "edit", id } : { kind: "current" },
				);
				if (draft.kind === "denied") throw Error(draft.reason);
				expect(draft.preset.roles).toEqual({ detective: pi, review: pair });
				if (!id) {
					id = draft.id;
					const ready = await draft.edit({ name: "Snapshot" });
					expect(await ready.save()).toBe("saved");
					expect(readFileSync(`${location.personalFile}.bak`, "utf8")).toBe(
						raw,
					);
				}
				for (const row of draft.groups[0]?.roles ?? []) {
					const attempt = { ...input, role: row.role };
					const preview = await api.preview(attempt);
					expect(preview).toMatchObject({
						kind: "preview",
						current: row.proposed,
					});
					const launch = await api.resolveLaunch(attempt);
					const actions =
						row.role === "detective"
							? { model: { action: "omit" }, thinking: { action: "omit" } }
							: {
									model: { action: "send", value: pair.model },
									thinking: { action: "send", value: pair.thinking },
								};
					expect(launch).toMatchObject({
						kind: "allowed",
						...row.proposed,
						actions,
					});
					const out: string[] = [];
					const stdin = async function* () {
						yield JSON.stringify(attempt);
					};
					expect(
						await cli(
							["resolve-launch"],
							stdin(),
							(line) => out.push(line),
							() => {},
						),
					).toBe(0);
					expect(out.map((line) => JSON.parse(line))).toEqual([launch]);
				}
			} finally {
				session.close();
			}
		}
	} finally {
		vi.unstubAllEnvs();
		rmSync(home, { recursive: true, force: true });
	}
});

test("reopen the same library after each confirmed creation, edit and rename, preserving every other ID", async () => {
	const { open, owner, newPresetId, disk } = await setup();
	newPresetId
		.mockReturnValueOnce("a")
		.mockReturnValueOnce("b")
		.mockReturnValueOnce("c");
	const captured = await open({ kind: "current" });
	expect(await (await captured.edit({ name: "From choices" })).save()).toBe(
		"saved",
	);
	const copied = await open({ kind: "copy", id: "a" });
	expect(await (await copied.edit({ name: "Copy" })).save()).toBe("saved");
	const empty = await open({ kind: "empty" });
	expect(await (await empty.edit({ name: "Blank" })).save()).toBe("saved");
	const edit = await open({ kind: "edit", id: "b" });
	const group = await edit.edit({
		group: "strong",
		field: "model",
		value: "demo/alpha",
	});
	const role = await group.edit({ role: "detective", field: "model" });
	expect(role.groups[0]?.roles[0]?.contents.model.source).toBe("group");
	expect(await role.save()).toBe("saved");
	const rename = await open({ kind: "rename", id: "b" });
	expect((await rename.edit({ name: "Blank" })).nameIssue).toBe("taken");
	expect(await (await rename.edit({ name: "Independent" })).save()).toBe(
		"saved",
	);
	expect(await owner.library(request)).toMatchObject({
		presets: [
			{ id: "a", name: "From choices" },
			{ id: "b", name: "Independent" },
			{ id: "c", name: "Blank" },
		],
		activePreset: null,
	});
	expect(disk()).toEqual({
		...ordinary,
		version: 2,
		permanent: null,
		presets: {
			a: { ...captured.preset, name: "From choices" },
			b: { ...role.preset, name: "Independent" },
			c: { name: "Blank", roles: {}, groups: {} },
		},
	});
	expect(newPresetId).toHaveBeenCalledTimes(3);
});

test("equal values keep the new author without inventing a changed pair or blocking on a hidden default", async () => {
	const { open } = await setup(populated());
	const draft = await open({ kind: "edit", id: "p" });
	const equal = await draft.edit({
		role: "review",
		field: "model",
		value: pair.model,
	});
	expect(equal.groups[0]?.roles[1]).toMatchObject({
		current: { model: { source: "group" } },
		proposed: { model: { source: "role" } },
		changes: [],
		differences: [],
	});
	const both = await equal.edit({
		role: "detective",
		field: "model",
		value: "pi",
	});
	const hidden = await both.edit({
		group: "strong",
		field: "model",
		value: "demo/plain",
	});
	expect(hidden.groups[0]?.header?.proposed.reason).toBe(
		"Incompatible Thinking",
	);
	expect(hidden.impact.changed).toBe(0);
	expect(hidden.canSave).toBe(true);
	expect(await hidden.save()).toBe("saved");
});

test("an external edit during field input preserves the draft but cannot silently adopt the new revision", async () => {
	const { open, state, replace } = await setup(populated());
	const draft = await open({ kind: "edit", id: "p" });
	const previous = state.raw;
	state.raw += "\n";
	const blocked = await draft.edit({
		role: "review",
		field: "thinking",
		value: "off",
	});
	expect(blocked.preset.roles.review).toEqual({ thinking: "off" });
	expect(blocked.canSave).toBe(false);
	expect(blocked.assignmentIssue?.reason).toContain("changed");
	expect(blocked.canRecheck).toBe(false);
	expect(await blocked.save({ previewOnly: true })).toBe("changed");
	state.raw = previous;
	expect(await blocked.save({ previewOnly: true })).toMatchObject({
		kind: "preset",
		canSave: true,
		preset: blocked.preset,
	});
	expect(replace).not.toHaveBeenCalled();
});
