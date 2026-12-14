import { appendFileSync } from "node:fs";
import { runCli } from "../dist/startup/run-cli.js";
import { fixtureFacts } from "./facts.ts";

const verify = fixtureFacts(
	process.cwd(),
	process.env.PROFILE === "scoped",
	process.env.EXPECTED_PROJECT,
);
process.exitCode = await runCli(async (...args) => {
	appendFileSync(`${process.env.HOME}/checks`, "verify\n");
	return verify(...args);
});
