#!/bin/bash
# Builds out/Microlens-darwin-arm64/Microlens.app: the same app as scripts/run.sh, double-clickable, and
# out/Microlens-<version>-arm64.zip to distribute. Signed with your Developer ID and notarized when the keychain has
# them, else signed ad hoc for this Mac only (see scripts/sign.mjs). MICROLENS_PACKAGE_OUT=dir builds it in another
# folder (say, while the app in out/ is running).
set -euo pipefail
cd "$(dirname "$0")/.."
outDir="${MICROLENS_PACKAGE_OUT:-out}"

if command -v fnm > /dev/null
then
	eval "$(fnm env)"
	fnm use > /dev/null 2>&1 || true
fi

[[ -f build/openxr/install/lib/libopenxr_loader.dylib ]] || npm run build:openxr
npm run build:native
npm run build:app
version="$(node -p "require('./package.json').version")"

# The icon: resources/Microlens.icon (Icon Composer) becomes the app's Assets.car (macOS 26's layered icon; the
# packager runs actool for it), plus an .icns beside it for older places that only read CFBundleIconFile.
iconDir=build/icon
rm -rf "$iconDir"
mkdir -p "$iconDir/compiled"
cp -R resources/Microlens.icon "$iconDir/"
xcrun actool "$iconDir/Microlens.icon" --compile "$iconDir/compiled" --output-format human-readable-text --errors \
	--output-partial-info-plist "$iconDir/compiled/info.plist" --app-icon Microlens --include-all-app-icons \
	--enable-on-demand-resources NO --development-region en --target-device mac --minimum-deployment-target 13.0 \
	--platform macosx > /dev/null
cp "$iconDir/compiled/Microlens.icns" "$iconDir/Microlens.icns"

# The licenses of what's bundled, in the app's Resources beside Microlens's own.
notices=build/ThirdPartyNotices.txt
{
	echo "Microlens includes the following third-party software."
	for entry in "IWER|node_modules/iwer/LICENSE" "gl-matrix|node_modules/gl-matrix/LICENSE.md" \
		"webxr-layers-polyfill|node_modules/webxr-layers-polyfill/LICENSE" "OpenXR SDK (loader)|third_party/OpenXR-SDK/LICENSE"
	do
		printf '\n\n==== %s ====\n\n' "${entry%%|*}"
		cat "${entry#*|}"
	done
} > "$notices"

# Only what runs (esbuild bundles every dependency, so no node_modules): the bundles, the shell page, test pages, the addon and its OpenXR loader. The addon folder stays
# outside the asar archive, since the addon loads the loader from beside it.
npx electron-packager . Microlens \
	--platform=darwin --arch=arm64 \
	--out="$outDir" --overwrite \
	--app-bundle-id=com.cruzgodar.microlens \
	--icon="$iconDir/Microlens.icon" \
	--asar.unpackDir=native/build/Release \
	--app-version="$version" \
	--build-version="$version" \
	--extend-info=resources/Info.plist \
	--extra-resource=LICENSE \
	--extra-resource="$notices" \
	--ignore='^/(logs|build|out|notes|resources|scripts|third_party)(/|$)' \
	--ignore='^/(Plan\.md|README\.md|LICENSE|tsconfig\.json|package-lock\.json|\.git.*|\.node-version|\.claude|\.DS_Store)(/|$)' \
	--ignore='^/[^/]+\.(png|jpe?g)$' \
	--ignore='^/app/.*\.ts$' \
	--ignore='^/native/(src|binding\.gyp)' \
	--ignore='^/native/build/(?!Release)' \
	--ignore='^/native/build/Release/(obj\.target|\.deps)' \
	--ignore='^/node_modules(/|$)'

app="$outDir/Microlens-darwin-arm64/Microlens.app"
node scripts/sign.mjs "$app"

# ditto keeps the signature and the stapled ticket intact (Finder's Compress can break them).
zip="$outDir/Microlens-$version-arm64.zip"
rm -f "$zip"
ditto -c -k --keepParent "$app" "$zip"
echo "built $app ($(du -sh "$app" | cut -f1)) and $zip ($(du -sh "$zip" | cut -f1))"
