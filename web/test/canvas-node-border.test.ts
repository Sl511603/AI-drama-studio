import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// 仓库里 CSS/TSX 是 CRLF，断言里的换行统一按 LF 归一，避免因行尾差异误报。
const read = (relative: string) => readFileSync(resolve(import.meta.dir, relative), "utf8").replace(/\r\n/g, "\n");
const css = read("../src/styles/globals.css");
const nodeSource = read("../src/components/canvas/canvas-node.tsx");

describe("canvas node border", () => {
    test("节点外壳常驻 1px 描边，颜色由主题 token 驱动", () => {
        // 描边宽度必须固定：状态切换只改颜色，否则选中时节点会跳动。
        expect(nodeSource).toContain('border: isComposerNode ? "0" : "1px solid var(--node-base-border)"');
        expect(nodeSource).toContain('"--node-base-border": theme.node.edge');
        expect(nodeSource).toContain('"--node-highlight": theme.node.activeStroke');
        expect(css).toContain("border-color: var(--node-active-border, var(--node-base-border, transparent));");
    });

    test("选中态叠一条沿边框顺时针跑的彗星尾巴，并在减弱动效时停住", () => {
        // conic-gradient 在矩形上的角速度不均匀（宽节点会整片变亮而不是一条光），因此改用 SVG 虚线环。
        expect(nodeSource).toContain('className="canvas-node-edge-ring"');
        expect(nodeSource).toContain("pathLength={300}");
        // 周期 100 + 归一长度 300 → 整圈 3 条尾巴，比连线更密；位移一个周期即首尾无缝。
        expect(nodeSource).toContain("const NODE_EDGE_BEAM_PERIOD = 100;");
        expect(css).toContain("@keyframes canvas-node-edge-beam");
        expect(css).toContain("stroke-dashoffset: calc(var(--node-beam-offset, 0px) - 100px);");
        // nodeState 里 focus 优先于 selected，漏掉 focus 会让点击选中后边框不动。
        expect(css).toContain('.canvas-node-shell:is([data-node-state="selected"], [data-node-state="target"], [data-node-state="focus"]) .canvas-node-edge-ring-beam');
        expect(css).toContain("animation: canvas-node-edge-beam 1.4s linear infinite;");
        expect(css).toContain(".no-motion .canvas-node-edge-ring-beam {\n        animation: none;");
    });

    test("彗尾由首尾相接的短段拼成：不重叠、头粗尾细", () => {
        // 段位置回退「自己」的长度（再压 0.5 单位糊住抗锯齿接缝），头为 0、尾部为负；
        // 正向累加会变成头前方一串碎光斑，用上一段长度回退则每段会错开一截。
        expect(nodeSource).toContain("start: previous ? previous.start - segment.length + NODE_EDGE_BEAM_OVERLAP : 0");
        expect(nodeSource).toContain('"--node-beam-offset": `${-layer.start}px`');
        // 只有头尾两端圆头，中间平头，接缝才不会被圆头压出小球。
        expect(nodeSource).toContain('cap: index === 0 || index === NODE_EDGE_BEAM_STEPS - 1 ? ("round" as const) : undefined');
        expect(nodeSource).toContain('strokeLinecap: layer.cap ?? "butt"');
        expect(css).toContain("stroke-linecap: butt;");
        // 段参数程序生成：段数够密（30 段、每段 2.2 单位），宽度/不透明度沿尾巴单调递减，才有「头粗尾细」的锥形。
        expect(nodeSource).toContain("const NODE_EDGE_BEAM_STEPS = 30;");
        expect(nodeSource).toContain("const NODE_EDGE_BEAM_HEAD_WIDTH = 5;");
        expect(nodeSource).toContain("const NODE_EDGE_BEAM_TAIL_WIDTH = 0.8;");
        expect(nodeSource).toContain("const NODE_EDGE_BEAM_SEGMENT_LENGTH = 2.2;");
        expect(nodeSource).toContain("width: NODE_EDGE_BEAM_HEAD_WIDTH - (NODE_EDGE_BEAM_HEAD_WIDTH - NODE_EDGE_BEAM_TAIL_WIDTH) * (1 - Math.pow(1 - t, 1.2)),");
        const steps = 30;
        const shape = Array.from({ length: steps }, (_, index) => {
            const t = index / (steps - 1);
            return { width: 5 - (5 - 0.8) * (1 - Math.pow(1 - t, 1.2)), opacity: 1 - 0.75 * (1 - Math.pow(1 - t, 1.1)) };
        });
        expect(shape[0].width).toBeCloseTo(5, 5);
        expect(shape[steps - 1].width).toBeCloseTo(0.8, 5);
        for (let index = 1; index < shape.length; index += 1) {
            expect(shape[index].width).toBeLessThan(shape[index - 1].width);
            expect(shape[index].opacity).toBeLessThan(shape[index - 1].opacity);
        }
        // 只在选中/目标/聚焦时挂载光束段，空闲节点不背 30 个 rect。
        expect(nodeSource).toContain('nodeState === "selected" || nodeState === "target" || nodeState === "focus"');
    });

    test("常驻白边画 2px，不改 DOM 边框宽度以免节点内容重排", () => {
        expect(css).toContain(".canvas-node-edge-ring-base {\n        stroke: var(--node-active-border, var(--node-base-border, transparent));\n        stroke-width: 2;");
    });

    test("选中态额外套一圈外发光，浅色/深色主题都跟随 activeStroke", () => {
        expect(nodeSource).toContain("0 0 0 1px color-mix(in srgb, ${theme.node.activeStroke} 26%, transparent)");
    });
});
