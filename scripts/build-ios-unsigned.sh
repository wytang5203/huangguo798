#!/usr/bin/env bash
set -euo pipefail

VERSION="${1:?Usage: build-ios-unsigned.sh VERSION}"
ROOT="$(pwd)"
LOG="$ROOT/ios-build-session.log"
ADDR_FILE="$(node -p "require('os').tmpdir() + '/' + require('./src-tauri/tauri.conf.json').identifier + '-server-addr'")"
mkdir -p artifacts
rm -f "$ADDR_FILE"

# Tauri 2.10.1 has no ios --no-sign flag. Keep its release options server
# alive for the generated Xcode 'Build Rust Code' phase instead.
pnpm tauri ios build --open --ci --features custom-protocol >"$LOG" 2>&1 &
SESSION_PID=$!
cleanup() {
  kill "$SESSION_PID" 2>/dev/null || true
  cat "$LOG"
}
trap cleanup EXIT
for ((attempt = 0; attempt < 180; attempt++)); do
  if ! kill -0 "$SESSION_PID" 2>/dev/null; then
    echo 'Tauri build session exited before becoming ready' >&2
    exit 1
  fi
  if [[ -s "$ADDR_FILE" ]]; then
    break
  fi
  sleep 1
done
if [[ ! -s "$ADDR_FILE" ]]; then
  echo 'Timed out waiting for the Tauri build options server' >&2
  exit 1
fi

# Tauri generates lowercase debug/release configurations. Using Release
# silently selected debug in the original workflow.
# 前端资源必须自己先构建、先灌进 gen/apple/assets。
# `pnpm tauri ios build --open --ci` 是后台进程，它内部的前端构建与 xcodebuild 并发，
# dist 经常晚于 Xcode 的 CpResource 才落盘 → .app/assets 是空目录 → 白壳子（和 Android 同一个坑）。
pnpm build >/dev/null
DIST="$ROOT/dist"
test -f "$DIST/index.html"
mkdir -p src-tauri/gen/apple/assets
cp -R "$DIST"/. src-tauri/gen/apple/assets/
test -f src-tauri/gen/apple/assets/index.html
echo "[assets-src] $(find src-tauri/gen/apple/assets -type f | wc -l) files"

XCODE_TOOLCHAIN="$(xcode-select -p)/Toolchains/XcodeDefault.xctoolchain"
test -d "$XCODE_TOOLCHAIN/usr/lib/swift/iphoneos"
xcodebuild build \
  -toolchain com.apple.dt.toolchain.XcodeDefault \
  -project src-tauri/gen/apple/huangguo-client.xcodeproj \
  -scheme huangguo-client_iOS \
  -configuration release \
  -sdk iphoneos \
  -destination 'generic/platform=iOS' \
  -derivedDataPath "$ROOT/build_output" \
  TOOLCHAIN_DIR="$XCODE_TOOLCHAIN" \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY=""

# .app 名字跟 tauri.conf.json 的 productName 走（现在叫「黄果短剧」），
# 不能再写死 HGhub.app，否则 PlistBuddy 读不到 Info.plist 直接退出。
PRODUCT_NAME="$(node -p "require('./src-tauri/tauri.conf.json').productName")"
APP="$ROOT/build_output/Build/Products/release-iphoneos/${PRODUCT_NAME}.app"
echo "app bundle: $APP"
EXECUTABLE=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Info.plist")
test -s "$APP/$EXECUTABLE"
file "$APP/$EXECUTABLE" | grep 'Mach-O.*arm64'
# Avoid grep -q with pipefail: early pipe closure can hide a match.
strings "$APP/$EXECUTABLE" > "$ROOT/ios-binary-strings.txt"
if grep -F 'localhost:1420' "$ROOT/ios-binary-strings.txt"; then
  echo 'Refusing to package a development build' >&2
  exit 1
fi

PACKAGE_DIR=$(mktemp -d)
mkdir -p "$PACKAGE_DIR/Payload"

# 前端资源必须自己灌进 .app：Xcode 里 tauri 的拷贝阶段在 release 下没把 dist 带进来，
# 出来的 .app/assets 是空目录 —— 装上去就是个白壳子（和 Android 空壳包同一个坑）。
DIST="$ROOT/dist"
test -f "$DIST/index.html"
mkdir -p "$APP/assets"
cp -R "$DIST"/. "$APP/assets"/
test -f "$APP/assets/index.html"
echo "[assets] $(find "$APP/assets" -type f | wc -l) files -> $APP/assets"

# 必须 -L：Xcode 的 CpResource 把 .app/assets 做成了指向 gen/apple/assets 的符号链接，
# 直接 zip 只会存下链接本身，ipa 里就没有 index.html（空的）。
cp -RL "$APP" "$PACKAGE_DIR/Payload/"
test -f "$PACKAGE_DIR/Payload/$(basename "$APP")/assets/index.html"
IPA="$ROOT/artifacts/HGhub_${VERSION}_ios.ipa"
rm -f "$IPA"
(cd "$PACKAGE_DIR" && zip -qr "$IPA" Payload)
unzip -tq "$IPA"

# IPA 校验：解压到临时目录、在文件系统层面找，不再解析 unzip 的中文路径列表。
# 包内中文名是非 UTF-8 字节，BSD grep 会按二进制处理、pipefail 下还拿不到计数，
# 上一版就是因此把「明明有 index.html 的好包」误判成空壳。
VERIFY_DIR=$(mktemp -d)
unzip -q "$IPA" -d "$VERIFY_DIR"
ENTRY=$(find "$VERIFY_DIR" -path '*/assets/index.html' -type f | head -n1)
if [[ -z "$ENTRY" || ! -s "$ENTRY" ]]; then
  echo 'ERROR: IPA 里没有前端资源，拒绝上传空壳包' >&2
  find "$VERIFY_DIR" -maxdepth 4 -type d | head -n 20 >&2
  exit 1
fi
grep -aq 'id="root"' "$ENTRY"
echo "[verify] assets/index.html 已在 ipa 内（$(wc -c < "$ENTRY" | tr -d ' ') bytes）"
rm -rf "$VERIFY_DIR"
ls -lh "$IPA"
