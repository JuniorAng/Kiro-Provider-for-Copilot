const { spawnSync } = require("node:child_process");
const { name, version } = require("../package.json");

const out = `${name}-${version}.vsix`;
const result = spawnSync("npx", ["@vscode/vsce", "package", "--no-dependencies", "-o", out], {
  stdio: "inherit",
  shell: process.platform === "win32",
});
process.exit(result.status ?? 1);
