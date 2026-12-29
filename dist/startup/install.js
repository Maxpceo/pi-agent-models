import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import manifest from "../../package.json" with { type: "json" };
console.log(`Pin pi-agent-models v${manifest.version} in this project's .pi/settings.json and install its Git package here.\nAdd extensions/agent-models to your Pi profile. Pi will load this code in all projects, even unrelated ones.\nType yes to continue:`);
const lines = createInterface({ input: process.stdin });
const answer = await lines[Symbol.asyncIterator]().next();
lines.close();
if (answer.value === "yes") {
    // RPC with closed stdin: a missing installer can never turn into a model prompt.
    const result = spawnSync("pi", [
        // Suppress Pi's automatic package fetches before setup can check paths.
        "--offline",
        "--no-session",
        "--no-extensions",
        "--mode",
        "rpc",
        "-e",
        fileURLToPath(new URL("./setup.js", import.meta.url)),
        "--install-agent-models",
    ], { input: "", encoding: "utf8" });
    if (result.status === 0 &&
        result.stderr
            .split("\n")
            .includes(`installed pi-agent-models v${manifest.version}`))
        console.log(`Installed pi-agent-models v${manifest.version}`);
    else {
        console.error("Installation failed. Check Pi, project trust, paths and the pinned release.");
        process.exitCode = 1;
    }
}
else
    process.exitCode = 1;
