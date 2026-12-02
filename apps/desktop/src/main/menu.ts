import { app, Menu, shell, type MenuItemConstructorOptions } from "electron";

/**
 * The application menu: Electron's standard menus, plus "Check for Updates…"
 * (in the app menu on macOS, under Help elsewhere).
 */
export function installMenu(onCheckForUpdates: () => void): void {
  const checkForUpdates: MenuItemConstructorOptions = { label: "Check for Updates…", click: onCheckForUpdates };
  const mac = process.platform === "darwin";
  const template: MenuItemConstructorOptions[] = [
    ...(mac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" },
              checkForUpdates,
              { type: "separator" },
              { role: "services" },
              { type: "separator" },
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              { type: "separator" },
              { role: "quit" },
            ],
          } satisfies MenuItemConstructorOptions,
        ]
      : []),
    { role: "fileMenu" },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
    {
      role: "help",
      submenu: mac ? [{ label: "Tessera on GitHub", click: openRepo }] : [checkForUpdates, { type: "separator" }, { label: "Tessera on GitHub", click: openRepo }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function openRepo(): void {
  void shell.openExternal("https://github.com/tessera-code/tessera");
}
