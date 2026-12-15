import { spawn } from "node:child_process";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const configPath = join(projectRoot, "calculator-source.json");
const config = JSON.parse(await readFile(configPath, "utf8"));
const calculatorRoot = resolve(process.env.NOTEBOOKS_CALCULATOR_SOURCE || config.defaultPath);
const pinnedCommit = config.commit;

function run(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: "inherit", ...options });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${command} exited with status ${code}`));
    });
  });
}

async function git(...args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", ["-C", calculatorRoot, ...args], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolvePromise(stdout.trim());
      else reject(new Error(`git ${args[0]} exited with status ${code}`));
    });
  });
}

async function main() {
  await realpath(calculatorRoot);
  if (!pinnedCommit || !/^[0-9a-f]{40}$/i.test(pinnedCommit)) {
    throw new Error("calculator-source.json must contain a full pinned Calculator commit.");
  }
  const actualCommit = await git("rev-parse", "HEAD");
  if (actualCommit !== pinnedCommit) {
    throw new Error(`Local Calculator checkout must be at ${pinnedCommit}; found ${actualCommit}.`);
  }

  await git("fetch", "origin");
  const remoteCommit = await git("rev-parse", "origin/main");

  if (remoteCommit === pinnedCommit) {
    console.log(`Calculator already at pinned commit ${pinnedCommit}. No upgrade.`);
    return;
  }

  console.log(`Calculator upgrade available: ${pinnedCommit.slice(0, 7)} → ${remoteCommit.slice(0, 7)}`);

  config.commit = remoteCommit;
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);

  await run("pnpm", ["install"], { cwd: projectRoot });

  console.log(`Pinned Calculator to ${remoteCommit}. Rebuild with pnpm build.`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
