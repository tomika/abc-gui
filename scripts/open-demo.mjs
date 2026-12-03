import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const demo = fileURLToPath(new URL("../demo/index.html", import.meta.url));
const command = process.platform === "win32" ? "explorer.exe"
  : process.platform === "darwin" ? "open" : "xdg-open";
const opener = spawn(command, [demo], { detached: true, stdio: "ignore" });
opener.on("error", (error) => {
  console.error(`Could not open the demo: ${error.message}`);
  process.exitCode = 1;
});
opener.unref();
