import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (path: string) => readFileSync(resolve(import.meta.dir, "..", path), "utf8");

describe("create page shares the workspace shell", () => {
    test("外壳不按路由切换皮肤", () => {
        const shell = read("src/components/layout/app-top-nav.tsx");

        // 曾经 shell 会挂 is-creation-workspace，于是点「创作」时 stage 底色、顶栏分割线、
        // 侧栏折叠几何全变一套，和点其它导航项的观感对不上。外壳必须对所有路由一致。
        expect(shell).not.toContain("is-creation-workspace");
        expect(shell).toContain('spatialWorkbench && "is-spatial")');
        // 极光原本由外壳按路由插入，现在归页面自己渲染。
        expect(shell).not.toContain("creation-aurora-backdrop");
    });

    test("极光渲染在创作页内部，只影响内容区", () => {
        const page = read("src/pages/create/index.tsx");
        expect(page).toContain('className="creation-aurora-backdrop"');
        expect(page).toContain('className="creation-home relative flex h-full min-h-0 flex-col overflow-hidden"');
        // 极光节点必须排在 creation-home 的开头，内容滚动层 z-10 才能压在它上面。
        expect(page.indexOf('className="creation-aurora-backdrop"')).toBeLessThan(page.indexOf('className="creation-home-scroll'));
    });

    test("没有任何样式继续给共享外壳做创作特例", () => {
        const globals = read("src/styles/globals.css");
        const creation = read("src/pages/create/creation-product.css");

        expect(globals).not.toContain(".app-workspace-shell.is-creation-workspace");
        // 注释里可以提到这个类名，但不允许真的以它为祖先选择共享外壳元件。
        expect(creation).not.toMatch(/\.is-creation-workspace\s+\.app-workspace-(?:topbar|sidebar|stage|account|workspace)/);
    });

    test("侧栏表面仍然只有一个来源", () => {
        const styles = read("src/styles/globals.css");

        expect(styles).toContain("background: var(--user-sidebar-bg) !important;");
        expect(styles).toContain("--user-sidebar-bg: #1b1b1d;");
        expect(styles).toContain("--user-nav-pill: rgba(255, 255, 255, 0.09);");
    });
});
