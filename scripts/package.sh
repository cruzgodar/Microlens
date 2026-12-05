#!/bin/bash
# Builds out/Tidepool-darwin-arm64/Tidepool.app: the same app as scripts/run.sh, double-clickable. Ad-hoc signed
# for this Mac only (no Developer ID, not notarized). Copy it to /Applications to keep it. TIDEPOOL_PACKAGE_OUT=dir
# builds it in another folder (say, while the app in out/ is running).
set -euo pipefail
cd "$(dirname "$0")/.."
outDir="${TIDEPOOL_PACKAGE_OUT:-out}"

if command -v fnm > /dev/null
then
	eval "$(fnm env)"
	fnm use > /dev/null 2>&1 || true
fi

[[ -f build/openxr/install/lib/libopenxr_loader.dylib ]] || npm run build:openxr
npm run build:native
npm run build:app

# Only what runs (esbuild bundles every dependency, so no node_modules): the bundles, the shell page, test pages, the addon and its OpenXR loader. The addon folder stays
# outside the asar archive, since the addon loads the loader from beside it.
npx electron-packager . Tidepool \
	--platform=darwin --arch=arm64 \
	--out="$outDir" --overwrite \
	--app-bundle-id=local.tidepool \
	--asar.unpackDir=native/build/Release \
	--app-version="$(node -p "require('./package.json').version")" \
	--ignore='^/(logs|build|out|notes|scripts|third_party)(/|$)' \
	--ignore='^/(Plan\.md|tsconfig\.json|package-lock\.json|\.git.*|\.node-version|\.claude|\.DS_Store)(/|$)' \
	--ignore='^/[^/]+\.(png|jpe?g)$' \
	--ignore='^/app/.*\.ts$' \
	--ignore='^/native/(src|binding\.gyp)' \
	--ignore='^/native/build/(?!Release)' \
	--ignore='^/native/build/Release/(obj\.target|\.deps)' \
	--ignore='^/node_modules(/|$)'

app="$outDir/Tidepool-darwin-arm64/Tidepool.app"
codesign --force --deep --sign - "$app"
codesign --verify --deep "$app"
echo "built $app ($(du -sh "$app" | cut -f1))"
