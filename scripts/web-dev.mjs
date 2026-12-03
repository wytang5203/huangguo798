/**
 * Web 开发模式：同时启动
 *   1) Node 服务端（/rpc 与 /hg 的真实实现）  http://127.0.0.1:8787
 *   2) Vite 开发服务器（HMR，已配置上述两个前缀的代理） http://127.0.0.1:1420
 *
 * 打开 http://127.0.0.1:1420 即可以 Web 形态调试，桌面端行为不受影响。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isWin = process.platform === "win32";

const children = [];
let closing = false;

function run(label, command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: root,
    stdio: "inherit",
    shell: isWin,
    env: { ...process.env, FORCE_COLOR: "1" },
    ...options,
  });
  child.on("exit", (code) => {
    if (closing) return;
    console.log(`[web-dev] ${label} 退出（code=${code}），正在关闭另一个进程…`);
    shutdown(code ?? 1);
  });
  children.push(child);
  return child;
}

function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  for (const child of children) {
    if (!child.killed) child.kill();
  }
  setTimeout(() => process.exit(code), 800).unref();
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

run("server", process.execPath, [join(root, "server", "src", "index.mjs")]);

const viteBin = join(root, "node_modules", "vite", "bin", "vite.js");
if (existsSync(viteBin)) {
  run("vite", process.execPath, [viteBin]);
} else {
  console.log("[web-dev] 未找到本地 vite，回退到 npx（如未安装依赖请先 pnpm install）");
  run("vite", isWin ? "npx.cmd" : "npx", ["vite"]);
}
