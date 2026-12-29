// Exercise a fresh copy of the installed editor with synthetic child evidence.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fixtureFacts, fixtureModels } from "./facts.ts";
import fixture from "./fixtures/shared-recovery.json" with { type: "json" };

const [, , entry, action] = process.argv;
const installed = (name) =>
	new URL(`../${name}/index.js`, pathToFileURL(entry));
const { createLiveSession, createOperations } = await import(
	installed("application")
);
const ports = await import(installed("infrastructure"));
const cwd = process.cwd();
const { version } = await import(new URL("./menu.js", pathToFileURL(entry)));
assert.equal(version, process.env.MODEL_VERSION);
const input = {
	cwd,
	protocolVersion: 2,
	discovery: true,
	user: "demo",
	session: "sample",
	assignments: {},
};
const live = createLiveSession();
function application(session) {
	return createOperations(
		version,
		fixtureFacts(cwd, process.env),
		ports,
		ports.storage,
		fixtureModels,
		undefined,
		session,
	);
}
const app = application(live);
const file = (await ports.findProject(input)).personalFile;
assert.equal(
	file,
	join(
		process.env.PI_CODING_AGENT_DIR,
		"agent-models/projects",
		`${process.env.EXPECTED_PROJECT}.json`,
	),
);
const backup = `${file}.bak`;
async function edit(operation, session = app) {
	const owner = await session.begin(input);
	assert.ok(!owner.kind, owner.reason);
	try {
		await operation(owner);
	} finally {
		owner.close();
	}
}
async function activate(scope) {
	await edit(async (owner) => {
		const library = await owner.library(input);
		const plan = await library.plan({ scope, id: "review" });
		assert.equal(plan.kind, "activation");
		assert.equal(plan.canSave, true);
		assert.equal(await plan.save(), "saved");
	});
}
try {
	if (action === "activate") {
		await activate("personal");
	} else if (action === "edit") {
		await edit(async (owner) => {
			const card = await owner.open(input, { role: "architect" }, "personal");
			assert.deepEqual(card.assignment, fixture.personal.roles.architect);
			const draft = await card.edit({ field: "model", value: "demo/alpha" });
			assert.equal(draft.canSave, true);
			assert.deepEqual(draft.assignment, { model: "demo/alpha" });
			assert.equal(await draft.save(), "saved");
		});
	} else if (action === "reopen") {
		await edit(async (owner) => {
			const personal = await owner.open(
				input,
				{ role: "architect" },
				"personal",
			);
			assert.deepEqual(personal.assignment, { model: "demo/alpha" });
			const shared = await owner.open(input, { group: "strong" }, "project");
			assert.deepEqual(shared.assignment, fixture.project.groups.strong);
			const library = await owner.library(input);
			assert.deepEqual(library.permanent, fixture.personal.permanent);
			assert.deepEqual(library.presets, [{ id: "review", name: "Review" }]);
		});
	} else {
		assert.equal(action, "recovery");
		// A separate live session still needs Review after its editor closes.
		await activate("session");
		const choice = async (session) =>
			(await session.preview({ ...input, role: "architect" })).current
				.activePreset.scope;
		const other = application();
		assert.equal(await choice(app), "session");
		assert.equal(await choice(other), "personal");
		const copy = JSON.stringify({
			...fixture.personal,
			presets: {},
			permanent: null,
		});
		writeFileSync(backup, copy);
		writeFileSync(file, "{");
		const recover = (status, expected) =>
			edit(async (owner) => {
				const plan = await owner.recovery();
				assert.deepEqual(plan.document, JSON.parse(copy));
				assert.equal(await plan.save(), status);
				assert.equal(readFileSync(file, "utf8"), expected);
				assert.equal(readFileSync(backup, "utf8"), copy);
			}, other);
		await recover("locked", "{");
		live.shutdown();
		await recover("saved", copy);
	}
} finally {
	live.shutdown();
}
