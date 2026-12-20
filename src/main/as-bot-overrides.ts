// AS Bot fork only. Upstream never has this file, so merges of official releases do not conflict on it.
// `index.ts` calls `applyAsBotIdentity` right after the official `app.setName`, and
// `asBotWindowsAppId` where it sets the official AppUserModelId.
// Updates come from the fork through `publish` in electron-builder.yml, not from this file.
import { join } from "node:path";
import { app } from "electron";

/** Do not change: real user data and build/installer.nsh depend on this path. */
const PACKAGED_USER_DATA_DIRECTORY = "OpenBot";

/**
 * Replaces the official Windows AppUserModelId with the AS Bot one, which has the same value as
 * `appId` in electron-builder.yml. Windows uses it for the taskbar, the shortcut and notifications.
 */
export function asBotWindowsAppId(official: string): string {
  return official.replace("app.openbot.desktop", "com.asbot.desktop");
}

/**
 * Replaces the official app name and keeps the official user data folder. Call it before anything
 * reads `userData`. `commandLineUserDataDirectory` is the trimmed `--user-data-dir` value; when it is
 * set, or in development, `index.ts` already chose `userData`.
 */
export function applyAsBotIdentity(commandLineUserDataDirectory: string): void {
  // productName "AS Bot" would move the packaged default to %APPDATA%\AS Bot and lose the user data.
  if (!commandLineUserDataDirectory && app.isPackaged)
    app.setPath("userData", join(app.getPath("appData"), PACKAGED_USER_DATA_DIRECTORY));
  app.setName("AS Bot");
}
