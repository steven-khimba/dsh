import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fixtureEnvironment } from "./fixture-environment.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

/** @param {string} command @param {string[]} args @returns {Promise<void>} */
function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      env: fixtureEnvironment(process.env),
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited ${signal ? `after ${signal}` : `with code ${String(code)}`}.`));
    });
  });
}

await run(process.execPath, ["scripts/build-packages.mjs"]);
await run(process.execPath, [
  "scripts/run.mjs",
  "vitest",
  "run",
  "--config",
  "vitest.frontend-crm.config.ts",
]);
