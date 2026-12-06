// node scripts/sign.mjs <Microlens.app>: signs the app for distribution and notarizes it (scripts/package.sh runs it).
//
// Signs with the keychain's "Developer ID Application" identity (MICROLENS_SIGN_IDENTITY picks one), inside out,
// with the hardened runtime and resources/entitlements.plist. Without one, signs ad hoc (runs on this Mac only).
// Then notarizes and staples, with the notarytool keychain profile "microlens" (MICROLENS_NOTARY_PROFILE picks
// another), made once with:
//
//   xcrun notarytool store-credentials microlens --apple-id <Apple ID> --team-id <team ID>
//
// MICROLENS_NOTARIZE=0 skips notarizing (it takes a few minutes).
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { notarize } from "@electron/notarize";
import { sign } from "@electron/osx-sign";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = path.resolve(process.argv[2] ?? "");
const entitlements = path.join(root, "resources", "entitlements.plist");

function developerId()
{
	if (process.env.MICROLENS_SIGN_IDENTITY)
	{
		return process.env.MICROLENS_SIGN_IDENTITY;
	}

	const identities = execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
	return identities.match(/"(Developer ID Application: [^"]+)"/)?.[1];
}

function hasNotaryProfile(profile)
{
	try
	{
		execFileSync("xcrun", ["notarytool", "history", "--keychain-profile", profile], { stdio: "ignore" });
		return true;
	}

	catch
	{
		return false;
	}
}

const identity = developerId();
if (!identity)
{
	console.warn("no Developer ID Application identity in the keychain: signing ad hoc (this Mac only, not notarized)");
	execFileSync("codesign", ["--force", "--deep", "--sign", "-", app], { stdio: "inherit" });
	execFileSync("codesign", ["--verify", "--deep", app], { stdio: "inherit" });
	process.exit(0);
}

console.log(`signing with ${identity}`);
await sign({
	app,
	identity,
	platform: "darwin",
	optionsForFile: () => ({ hardenedRuntime: true, entitlements }),
});
execFileSync("codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });

const profile = process.env.MICROLENS_NOTARY_PROFILE ?? "microlens";
if (process.env.MICROLENS_NOTARIZE === "0")
{
	console.log("not notarizing (MICROLENS_NOTARIZE=0)");
}

else if (!hasNotaryProfile(profile))
{
	console.warn(`no notarytool keychain profile "${profile}": signed but not notarized (see the top of scripts/sign.mjs)`);
}

else
{
	console.log("notarizing (a few minutes)");
	await notarize({ appPath: app, keychainProfile: profile });
	execFileSync("xcrun", ["stapler", "validate", app], { stdio: "inherit" });
	execFileSync("spctl", ["--assess", "--type", "execute", "--verbose", app], { stdio: "inherit" });
}
