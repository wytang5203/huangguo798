#!/usr/bin/env node
/**
 * 把本机 licenses/codes.txt 写进 GitHub Actions secret HG_LICENSE_CODES_B64。
 *
 *   node scripts/push-codes-secret.js            # token 从 git 凭据管理器取
 *   GITHUB_TOKEN=ghp_xxx node scripts/push-codes-secret.js
 *
 * 码表大时会自动 gzip 压缩（GitHub 单个 secret 加密后上限 48KB），
 * 仓库里的 mobile.yml 会识别 gzip 并解压，两种格式都兼容。
 *
 * 依赖 libsodium-wrappers 做 sealed box 加密（GitHub 只认 libsodium 的
 * crypto_box_seal；tweetnacl 的 box 输出不被接受，别换成它）。
 * 这个仓库用 pnpm，别往项目里塞 npm 依赖，装到临时目录再用 NODE_PATH 指过去即可（只需一次）：
 *   npm i --prefix %TEMP%\nacl libsodium-wrappers
 *   $env:NODE_PATH = "$env:TEMP\nacl\node_modules"
 *   node scripts\push-codes-secret.cjs
 */
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { execFileSync } = require("child_process");

const REPO = "wytang5203/huangguo798";
const NAME = "HG_LICENSE_CODES_B64";
const CODES = path.join(__dirname, "..", "licenses", "codes.txt");
/** encrypted_value 是 base64 字符串，GitHub 限制 48KB = 49152 字符 */
const MAX_ENCRYPTED_B64 = 49152;

let sodium;
try {
  sodium = require("libsodium-wrappers");
} catch {
  console.error("缺少 libsodium-wrappers，请先执行：npm i --prefix %TEMP%\\nacl libsodium-wrappers");
  process.exit(1);
}

function token() {
  const env = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (env) return env.trim();
  try {
    const out = execFileSync("git", ["credential", "fill"], {
      input: "protocol=https\nhost=github.com\n\n",
      encoding: "utf8",
      timeout: 15000,
      env: { ...process.env, GCM_INTERACTIVE: "false", GIT_TERMINAL_PROMPT: "0" },
    });
    const m = out.match(/^password=(.+)$/m);
    if (m) return m[1].trim();
  } catch {
    /* 忽略，走下面的报错 */
  }
  return "";
}

const H = (tok) => ({
  Authorization: `Bearer ${tok}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
});

(async () => {
  await sodium.ready;
  const tok = token();
  if (!tok) {
    console.error("拿不到 GitHub token：请设置 GITHUB_TOKEN 环境变量");
    process.exit(2);
  }
  if (!fs.existsSync(CODES)) {
    console.error("找不到码表：", CODES);
    process.exit(3);
  }

  const raw = fs.readFileSync(CODES);
  let payload = raw;
  let mode = "plain";
  // sealed = base64 文本长度 + 48；再 base64 后不能超过 48KB
  if (Math.ceil((raw.length * 4) / 3) + 48 > 36864) {
    payload = zlib.gzipSync(raw, { level: 9 });
    mode = "gzip";
  }
  const b64 = payload.toString("base64");
  if (b64.length + 48 > 36864) {
    console.error("码表仍然太大（压缩后 base64 =", b64.length, "），请拆分成多个 secret");
    process.exit(4);
  }

  const kr = await fetch(`https://api.github.com/repos/${REPO}/actions/secrets/public-key`, { headers: H(tok) });
  if (!kr.ok) {
    console.error("取 public-key 失败:", kr.status, (await kr.text()).slice(0, 300));
    process.exit(5);
  }
  const { key, key_id } = await kr.json();

  const sealed = Buffer.from(
    sodium.crypto_box_seal(new Uint8Array(Buffer.from(b64, "utf8")), new Uint8Array(Buffer.from(key, "base64"))),
  );
  const encrypted_value = sealed.toString("base64");
  if (encrypted_value.length > MAX_ENCRYPTED_B64) {
    console.error("加密后仍超过 GitHub 上限：", encrypted_value.length);
    process.exit(7);
  }

  const pr = await fetch(`https://api.github.com/repos/${REPO}/actions/secrets/${NAME}`, {
    method: "PUT",
    headers: { ...H(tok), "Content-Type": "application/json" },
    body: JSON.stringify({ encrypted_value, key_id }),
  });
  if (!pr.ok) {
    console.error("写入 secret 失败:", pr.status, (await pr.text()).slice(0, 300));
    process.exit(6);
  }

  const lines = raw.toString("utf8").split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#"));
  const counts = { 永久: 0, 月卡: 0, 年卡: 0, 其它: 0 };
  for (const l of lines) {
    const suffix = l.trim().split(":")[1];
    if (!suffix) counts.永久++;
    else if (/^30d?$/i.test(suffix.trim())) counts.月卡++;
    else if (/^365d?$/i.test(suffix.trim())) counts.年卡++;
    else counts.其它++;
  }
  console.log(`✓ 已写入 ${NAME}`);
  console.log(`  码表 ${raw.length} bytes → ${mode} → base64 ${b64.length} → 加密 ${encrypted_value.length}`);
  console.log(`  码数 ${lines.length}：永久 ${counts.永久} / 月卡 ${counts.月卡} / 年卡 ${counts.年卡}${counts.其它 ? ` / 其它 ${counts.其它}` : ""}`);
})();
