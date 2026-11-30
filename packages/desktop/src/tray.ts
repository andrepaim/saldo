import { Menu, nativeImage, Tray } from "electron";
import { type TrayModel, trayMenu } from "./sync-view.js";

export interface TrayActions { open(): void; syncNow(): void; quit(): void }

/** The tray icon and its menu, rebuilt from a TrayModel whenever the sync state changes. */
export function createTray(icons: { normal: string; attention: string }, actions: TrayActions) {
  const images = { normal: nativeImage.createFromPath(icons.normal), attention: nativeImage.createFromPath(icons.attention) };
  if (images.normal.isEmpty()) throw new Error(`The tray icon is missing: ${icons.normal}`);
  const tray = new Tray(images.normal);
  tray.on("click", actions.open);
  tray.on("double-click", actions.open);
  let shown: string | undefined;
  return {
    tray,
    update(model: TrayModel) {
      // Rebuilding an open menu closes it on some desktops, so only a change rebuilds.
      const key = JSON.stringify(model);
      if (key === shown) return;
      shown = key;
      tray.setImage(model.attention && !images.attention.isEmpty() ? images.attention : images.normal);
      tray.setToolTip(model.tooltip);
      const click = { open: actions.open, sync: actions.syncNow, quit: actions.quit };
      tray.setContextMenu(Menu.buildFromTemplate(trayMenu(model).map((item) => "separator" in item
        ? { type: "separator" as const }
        : { label: item.label, enabled: item.enabled, ...(item.action ? { click: click[item.action] } : {}) })));
    },
    destroy() { if (!tray.isDestroyed()) tray.destroy(); },
  };
}
