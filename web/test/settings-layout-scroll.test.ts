import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (path: string) => readFileSync(resolve(import.meta.dir, path), "utf8").replace(/\r\n/g, "\n");

test("设置导航在侧栏内独立滚动，窗口变矮时最后几项仍然可点", () => {
    const shell = read("../src/pages/settings/index.tsx");
    // 卡片是 overflow: hidden，nav 若由内容撑开就会连同最后两组分类一起被裁掉。
    expect(shell).toContain("settings-nav-panel w-full shrink-0 md:flex md:min-h-0 md:w-[200px] md:flex-col");
    expect(shell).toContain("md:min-h-0 md:flex-1 md:overflow-x-hidden md:overflow-y-auto md:overscroll-contain");
    // 直达链接指向靠后的分类时，当前项要自己滚进可视区。
    expect(shell).toContain('.querySelector<HTMLElement>(\'[aria-current="page"]\')?.scrollIntoView({ block: "nearest", inline: "nearest" })');
});

test("切换分类后内容区回到顶部，不继承上一页的滚动位置", () => {
    const shell = read("../src/pages/settings/index.tsx");
    expect(shell).toContain("const contentScrollRef = useRef<HTMLDivElement | null>(null);");
    expect(shell).toContain("contentScrollRef.current?.scrollTo({ top: 0, left: 0 });");
    // 内容区是同一个滚动容器，不复位会让新分类看起来「缺了上半截」。
    expect(shell).toContain("}, [activeTab]);");
});

test("设置页恢复被 spatial 工作区藏掉的滚动条，且不退回带箭头的系统滚动条", () => {
    const css = read("../src/pages/settings/settings-page.css");
    // .app-spatial-workspace .app-workspace-scroll 全局把轨道设为 none，表单页需要这个提示。
    expect(css).toContain(".app-user-workspace .settings-page .settings-scroll-area {\n    scrollbar-width: auto;\n}");
    expect(css).toContain("display: block;\n    width: 10px;\n    height: 10px;");
    // 写了 scrollbar-color / scrollbar-width: thin 这类声明时 Chromium 会忽略下面这些伪元素规则，
    // 结果是带上下箭头的系统滚动条，所以这里只能靠 webkit 伪元素并显式去掉箭头按钮。
    expect(css).not.toContain("scrollbar-color:");
    expect(css).not.toContain("scrollbar-width: thin");
    expect(css).toContain("::-webkit-scrollbar-button {\n    display: none;");
    expect(css).toContain("border: 3px solid transparent;");
});

test("设置页隐藏会压住输入框的悬浮助手", () => {
    const css = read("../src/pages/settings/settings-page.css");
    expect(css).toContain("body:has(.settings-page) .canvas-agent-launcher,");
    expect(css).toContain("body:has(.settings-page) .canvas-agent-launcher-toggle {\n    display: none !important;\n}");
});
