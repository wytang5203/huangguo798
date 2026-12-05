import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const host = process.env.TAURI_DEV_HOST;
const { version } = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
) as { version: string };

/* ===================================================================
   把构建产物里的 CSS @layer 拆平（去掉包裹，保留内部规则与原顺序）

   原因：Tailwind v4 把所有工具类都输出在 `@layer utilities{…}` 里。
   旧版 Android WebView（Chromium < 99）不认识 @layer，会把整段 at-rule
   直接丢弃 —— 结果就是「自定义样式（index.css 里没包 layer 的部分）在，
   但 .absolute / .flex / .h-full 这些布局工具类全部失效」，
   页面上所有元素退化成普通文档流，首页因此变成「一屏一屏堆在一起、
   右侧操作栏横着排、整页还能上下滚」。

   拆平后新老内核行为一致：
   - 老内核：不再被 @layer 丢弃，工具类正常生效；
   - 新内核：顺序与原来一致（Tailwind 层在前、我们的自定义 CSS 在后），
     层叠结果不变。
   =================================================================== */
/* 旧内核兜底（必须在压缩之后追加，否则长写会被压回 inset 简写）：
   `inset` 简写到 Chromium 87 才有，更老的 WebView 会整条丢弃 `.inset-0`。 */
const LEGACY_CSS = `
.inset-0{top:0;right:0;bottom:0;left:0}
.inset-x-0{left:0;right:0}
.inset-y-0{top:0;bottom:0}
`;

function flattenCssLayers(): Plugin {
  const unwrap = (css: string) => {
    // 1) 先删掉「层序声明」：@layer theme, base, components, utilities;
    let out = css.replace(/@layer[^{};]*;/g, "");
    // 2) 再逐个拆掉 @layer name{...} 包裹（可能嵌套，循环处理）
    for (let guard = 0; guard < 50; guard++) {
      const at = out.indexOf("@layer");
      if (at < 0) break;
      const open = out.indexOf("{", at);
      if (open < 0) break;
      let depth = 0;
      let close = -1;
      for (let i = open; i < out.length; i++) {
        const ch = out[i];
        if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) { close = i; break; }
        }
      }
      if (close < 0) break;
      out = out.slice(0, at) + out.slice(open + 1, close) + out.slice(close + 1);
    }
    return out;
  };

  return {
    name: "hg-flatten-css-layers",
    apply: "build",
    // 必须最后执行：index.html 是 vite:build-html 在 generateBundle 里产出的，
    // 早于它跑就改写不到 <link href>。
    enforce: "post",
    generateBundle(_options, bundle) {
      for (const [key, file] of Object.entries(bundle)) {
        if (file.type !== "asset" || !file.fileName.endsWith(".css") || typeof file.source !== "string") continue;
        const finalCss = unwrap(file.source) + LEGACY_CSS;
        // 文件名要跟着「最终内容」走：上面的处理发生在 Vite 算完 hash 之后，
        // 若沿用原名，内容变了文件名不变，安卓 WebView 可能一直命中旧 CSS 缓存。
        const hash = createHash("sha256").update(finalCss).digest("hex").slice(0, 8);
        const oldName = file.fileName;
        const newName = oldName.replace(/\.css$/, `.${hash}.css`);
        file.source = finalCss;
        file.fileName = newName;
        delete bundle[key];
        bundle[newName] = file;
        // 同步改写 index.html / JS chunk 里对旧文件名的引用
        for (const other of Object.values(bundle)) {
          if (other.type === "asset" && typeof other.source === "string" && other.fileName.endsWith(".html")) {
            other.source = other.source.split(oldName).join(newName);
          } else if (other.type === "chunk") {
            other.code = other.code.split(oldName).join(newName);
          }
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), flattenCssLayers()],
  clearScreen: false,
  // 版本号只维护 package.json（CI 会按 tag 改写它），界面里的版本由这里注入，避免写死后漂移
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
  server: {
    port: 1420,
    strictPort: true,
    // 默认绑 IPv4 回环：部分 Windows 环境没有可用的 IPv6 ::1，
    // Vite 默认的 localhost(::1) 会导致前端页面完全打不开。
    // 移动端真机调试时仍可用 TAURI_DEV_HOST 指定局域网地址。
    host: host || "127.0.0.1",
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    watch: { ignored: ["**/src-tauri/**"] },
    // 开发模式：业务 RPC 与媒体代理转给 node server/src/index.mjs
    proxy: {
      "/rpc": { target: "http://127.0.0.1:8787", changeOrigin: false },
      "/hg": { target: "http://127.0.0.1:8787", changeOrigin: false },
    },
  },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  build: {
    target: "es2021",
    minify: "esbuild",
    sourcemap: false,
  },
});
