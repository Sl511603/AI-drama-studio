export const WORKSPACE_TOGGLE_COMMAND_PALETTE_EVENT = "yingce:workspace:toggle-command-palette";

/**
 * ⌘K / Ctrl+K 在应用启动期用原生监听注册。
 * 工作台外壳是懒加载分支，组件副作用可能因重挂载错过首帧；键盘入口放在这里可以保证全站只有一个监听，
 * 也不会随路由切换失效。是否真的可用仍由外壳决定：没有工作台外壳（后台、团队空间）时事件没有接收方。
 */
export function installCommandPaletteHotkey() {
    if (typeof window === "undefined") return () => undefined;
    const handler = (event: KeyboardEvent) => {
        if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k") return;
        // 输入法组字时的按键属于候选词操作，不触发面板。
        if (event.isComposing || event.keyCode === 229) return;
        const path = window.location.pathname;
        if (path === "/admin" || path.startsWith("/admin/") || path.startsWith("/teams/")) return;
        event.preventDefault();
        window.dispatchEvent(new Event(WORKSPACE_TOGGLE_COMMAND_PALETTE_EVENT));
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
}
