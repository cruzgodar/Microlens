#!/usr/bin/env bash
# Builds the Khronos OpenXR loader (third_party/OpenXR-SDK) as an arm64 dylib into build/openxr/install.
# Re-running is cheap: CMake only rebuilds what changed. FORCE=1 starts from a clean build dir.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/third_party/OpenXR-SDK"
BUILD="$ROOT/build/openxr"
INSTALL="$BUILD/install"

if [[ ! -f "$SRC/CMakeLists.txt" ]]; then
	echo "OpenXR-SDK submodule missing: run git submodule update --init" >&2
	exit 1
fi

[[ "${FORCE:-0}" == 1 ]] && rm -rf "$BUILD"

# Xcode 27 doesn't install the offline Metal toolchain, and without it the SDK's FindMetalTools turns off
# XR_USE_GRAPHICS_API_METAL. We never compile .metal files offline (shaders are compiled at runtime), so any
# executable satisfies the check.
cmake -S "$SRC" -B "$BUILD" \
	-DCMAKE_BUILD_TYPE=Release \
	-DCMAKE_OSX_ARCHITECTURES=arm64 \
	-DCMAKE_OSX_DEPLOYMENT_TARGET=14.2 \
	-DCMAKE_INSTALL_PREFIX="$INSTALL" \
	-DDYNAMIC_LOADER=ON \
	-DBUILD_TESTS=OFF \
	-DBUILD_API_LAYERS=OFF \
	-DMetalTools_METAL_EXECUTABLE=/usr/bin/true \
	-DMetalTools_METALLIB_EXECUTABLE=/usr/bin/true \
	> "$BUILD.configure.log" 2>&1 || { tail -30 "$BUILD.configure.log"; exit 1; }
grep -E "Enabling Metal support" "$BUILD.configure.log" || { echo "Metal support not enabled, see $BUILD.configure.log" >&2; exit 1; }

cmake --build "$BUILD" -j "$(sysctl -n hw.ncpu)" > "$BUILD.build.log" 2>&1 || { tail -30 "$BUILD.build.log"; exit 1; }
cmake --install "$BUILD" > /dev/null

LIB="$(find "$INSTALL/lib" -name 'libopenxr_loader*.dylib' -type f | head -1)"
echo "loader: $LIB"
echo "arch: $(lipo -archs "$LIB")  install name: $(otool -D "$LIB" | tail -1)"
