/** The flag a login start carries, so the app opens in the tray instead of showing its window. */
export const HIDDEN_FLAG = "--hidden";

/** The arguments Windows starts Saldo with at login. An unpackaged app is the Electron binary plus the app's
 * folder, so the folder goes first; Windows matches the entry by executable and arguments, so reading the setting
 * back uses the same list. */
export function loginArguments(packaged: boolean, appPath: string): string[] {
  return packaged ? [HIDDEN_FLAG] : [appPath, HIDDEN_FLAG];
}
