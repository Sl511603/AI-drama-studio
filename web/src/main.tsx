import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import { reportStartupLoadFailure } from "@/lib/chunk-recovery";
import { installCommandPaletteHotkey } from "@/lib/command-palette-hotkey";
import { bootstrapAppearance } from "@/services/appearance-bootstrap";
import { isIsolatedPrevisRepro } from "@/lib/dev-repro";

// 工作台外壳是懒加载的，⌘K 在这里就先挂上原生监听，外壳挂载好之后只需要接收事件。
installCommandPaletteHotkey();

// The public film entry checks its availability independently of workspace bootstrap.
if (/^\/welcome\/?$/.test(window.location.pathname)) {
    void bootstrapAppearance().catch(() => undefined);
    void import("./welcome-application").catch(reportStartupLoadFailure);
} else {
    // The backend-free DEV lab must not make requests before AppProviders isolates it.
    const appearanceReady = isIsolatedPrevisRepro(import.meta.env.DEV, window.location.pathname) ? Promise.resolve() : bootstrapAppearance();
    void import("./application").catch(reportStartupLoadFailure);
    void appearanceReady.catch(() => undefined);
}
