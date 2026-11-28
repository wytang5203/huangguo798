#!/usr/bin/env bash
# CI 用安卓打包：只出 arm64 + strip，避免产出 190MB 的 universal debug 包。
# 前置：
#   - 已 `pnpm tauri android init --ci`
#   - 已恢复固定 debug keystore 到 ~/.android/debug.keystore（保证和本地同签名，能覆盖安装）
#   - 环境变量 NDK_HOME 指向 NDK
set -euo pipefail

V="$(node -p "require('./src-tauri/tauri.conf.json').version")"
mkdir -p artifacts

# 1) 用 tauri CLI 编 Rust .so（顺带会产出一个 universal APK，这里不用它）
pnpm tauri android build --apk --debug --target aarch64

SO_SRC="src-tauri/target/aarch64-linux-android/debug/libhuangguo_client_lib.so"
SO_DST="src-tauri/gen/android/app/src/main/jniLibs/arm64-v8a/libhuangguo_client_lib.so"
test -f "$SO_SRC"
mkdir -p "$(dirname "$SO_DST")"

LLVM_STRIP="${NDK_HOME:-}/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip"
if [ -x "$LLVM_STRIP" ]; then
  echo "[strip] $SO_SRC -> $SO_DST"
  "$LLVM_STRIP" --strip-unneeded -o "$SO_DST" "$SO_SRC"
else
  echo "[strip] llvm-strip 不存在，直接 copy"
  cp -f "$SO_SRC" "$SO_DST"
fi
ls -lh "$SO_DST"

# 2) 显式指定 debug 签名用的 keystore。
#    不能依赖 AGP 的默认行为：CI 上它会自己现生成一把 key，导致每次包签名都不同、装不上去。
if [ -n "${HG_DEBUG_KEYSTORE:-}" ] && [ -f "$HG_DEBUG_KEYSTORE" ]; then
  echo "[sign] 显式使用 $HG_DEBUG_KEYSTORE"
  cat >> src-tauri/gen/android/app/build.gradle.kts <<'KOT'

// ---- injected by scripts/build-android-ci.sh ----
android {
    signingConfigs {
        getByName("debug") {
            storeFile = file(System.getenv("HG_DEBUG_KEYSTORE"))
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
        }
    }
}
KOT
else
  echo "[sign] 警告：HG_DEBUG_KEYSTORE 未设置，将用 AGP 默认（签名不稳定）"
fi

# 3) 直接驱动 gradle：跳过 tauri 的 rustBuild（那步需要 dev server 的 addr 文件）
rm -rf src-tauri/gen/android/app/build/outputs/apk
(
  cd src-tauri/gen/android
  ./gradlew assembleDebug --no-daemon \
    -x rustBuildArmDebug -x rustBuildArm64Debug -x rustBuildX86Debug -x rustBuildX86_64Debug
)

APK="$(find src-tauri/gen/android/app/build/outputs/apk/arm64 -name '*.apk' | head -n1)"
test -n "$APK"

# 诊断：确认产物到底是用哪把 key 签的（用来和本地核对）
APKSIGNER="$(ls -d "${ANDROID_HOME:-$ANDROID_SDK_ROOT}"/build-tools/*/apksigner 2>/dev/null | head -n1)"
if [ -n "${APKSIGNER:-}" ]; then
  "$APKSIGNER" verify --print-certs "$APK" | grep -i "certificate SHA-256" || true
fi
echo "[keystore] $HOME/.android/debug.keystore"
ls -l "$HOME/.android/debug.keystore" || true
keytool -list -v -keystore "$HOME/.android/debug.keystore" -storepass android 2>/dev/null | grep -i "SHA256:" || true

cp "$APK" "artifacts/黄果短剧_${V}_arm64_debug.apk"
ls -lh artifacts
