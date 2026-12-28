// Only the synthetic adapter injects child evidence into the installed CLI wiring.
import { pathToFileURL } from "node:url";
import { fixtureFacts } from "./facts.ts";

const entry = new URL("./run-cli.js", pathToFileURL(process.env.VERIFIED_BIN));
const { runCli } = await import(entry.href);
process.exitCode = await runCli(fixtureFacts(process.cwd(), process.env));
