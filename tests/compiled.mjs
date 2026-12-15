// Exercise Node's package self-reference, outside the test runner's resolver.
import { realpathSync } from "node:fs";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import * as api from "pi-agent-models";
import { wire } from "../dist/startup/wire.js";

const input = JSON.parse(await text(process.stdin));
console.log(
	JSON.stringify({
		entry: realpathSync(fileURLToPath(import.meta.resolve("pi-agent-models"))),
		menu: (await wire().menu(input, "en")).response,
		preview: await api.preview(input),
		decision: await api.resolveLaunch(input),
	}),
);
