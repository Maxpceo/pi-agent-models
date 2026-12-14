import { appendFileSync } from "node:fs";
import { text } from "node:stream/consumers";
import { runCli } from "../dist/startup/run-cli.js";
import { fixtureFacts } from "./facts.ts";

// This offline provider receives the actual child state, never the prediction.
if (process.argv[2] === "first-request") {
	const response = (await text(process.stdin))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line))
		.find((r) => r.command === "get_state" && r.success);
	const { provider, id } = response.data.model;
	const model = `${provider}/${id}`;
	appendFileSync(`${process.env.HOME}/requests`, `${model}\n`);
	console.error(`Synthetic request failed: ${model}`);
	process.exitCode = 2;
} else {
	const verify = fixtureFacts(process.cwd(), process.env);
	process.exitCode = await runCli(async (...args) => {
		appendFileSync(`${process.env.HOME}/checks`, "verify\n");
		return verify(...args);
	});
}
