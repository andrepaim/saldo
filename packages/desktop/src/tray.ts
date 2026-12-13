import { Menu, nativeImage, Tray } from "electron";
import { type TrayModel, trayMenu } from "./sync-view.js";

export interface TrayActions {
  updates?: { enabled: () => boolean; check(): void; toggle(): void };
  open(): void; syncNow(): void; quit(): void;
}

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
      const key = JSON.stringify([model, actions.updates?.enabled()]);
      if (key === shown) return;
      shown = key;
      tray.setImage(model.attention && !images.attention.isEmpty() ? images.attention : images.normal);
      tray.setToolTip(model.tooltip);
      const click = { open: actions.open, sync: actions.syncNow, quit: actions.quit };
      const items: Electron.MenuItemConstructorOptions[] = trayMenu(model).map((item) => "separator" in item
        ? { type: "separator" as const }
        : { label: item.label, enabled: item.enabled, ...(item.action ? { click: click[item.action] } : {}) });
      const updates = actions.updates;
      if (updates) {
        items.splice(-1, 0,
          { label: "Check for app updates", click: updates.check },
          { label: "Automatically download app updates", type: "checkbox", checked: updates.enabled(),
            click: (item) => { updates.toggle(); item.checked = updates.enabled(); } },
          { type: "separator" });
      }
      tray.setContextMenu(Menu.buildFromTemplate(items));
    },
    destroy() { if (!tray.isDestroyed()) tray.destroy(); },
  };
}
