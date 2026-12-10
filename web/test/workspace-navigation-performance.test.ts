import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (path: string) => readFileSync(resolve(import.meta.dir, "..", path), "utf8");

describe("工作区导航保持即时响应", () => {
    test("侧栏导航不再用整页 view transition 快照", () => {
        const sidebar = read("src/components/layout/workspace-sidebar-nav.tsx");

        // View Transitions 会在导航开始时把整个页面重新 raster 成快照（实测 drawImage ~340ms），
        // 快照没画完 DOM 不更新，点侧栏要 400ms 后才看到变化。入场观感改由 CSS 承担。
        expect(sidebar).not.toContain("viewTransition");
    });

    test("路由内容不再声明 view-transition-name，入场动效由 CSS 承担", () => {
        const globals = read("src/styles/globals.css");

        expect(globals).not.toContain("view-transition-name: workspace-page");
        expect(globals).toContain(".workspace-route-content > :first-child");
        expect(globals).toContain("animation: workspace-page-enter");
    });

    test("侧栏在空闲时预热即将打开的页面", () => {
        const sidebar = read("src/components/layout/workspace-sidebar-nav.tsx");

        expect(sidebar).toContain("preloadWhenIdle");
        expect(sidebar).toContain("preloadWorkspaceRoute(");
        // 开发态是逐模块编译，预热会和当前页抢主线程；只在生产构建执行。
        expect(sidebar).toContain("import.meta.env.DEV");
    });

    test("提示音解锁不把 AudioContext 构造压在首次点击上", () => {
        const sound = read("src/services/notification-sound.ts");

        // 构造 AudioContext 要初始化音频设备（20~50ms），同步做在 pointerdown 里就是首次点击卡顿。
        expect(sound).toContain("requestIdleCallback");
    });
});
