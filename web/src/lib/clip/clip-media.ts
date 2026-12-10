import { resolveResourceUrl } from "@/services/api/resources";
import { useCanvasStore, type CanvasProject } from "@/stores/canvas/use-canvas-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

/**
 * 剪辑节点的素材候选。
 *
 * 画布节点组件拿不到整张图，但剪辑必须能看到"上游接进来的视频"和"项目里的其它素材"，
 * 因此这里直接从画布 store 反查节点所属项目：上游节点排在最前，其余同项目素材在后，
 * 供剪辑窗口的素材面板选择。
 */
export type ClipMediaCandidate = {
    nodeId: string;
    kind: "video" | "image" | "audio";
    title: string;
    storageKey?: string;
    durationMs?: number;
    width?: number;
    height?: number;
    url?: string;
    /** true 表示是直接连到剪辑节点的上游素材。 */
    upstream: boolean;
};

function draftProjects(): CanvasProject[] {
    const drafts = useCanvasStore.getState().drafts;
    return Object.values(drafts).map((entry) => entry.project);
}

export function findCanvasProjectForNode(nodeId: string): CanvasProject | null {
    const state = useCanvasStore.getState();
    const candidates = [...state.projects, ...draftProjects()];
    return candidates.find((project) => project.nodes.some((node) => node.id === nodeId)) ?? null;
}

function mediaKindOfNode(node: CanvasNodeData): ClipMediaCandidate["kind"] | null {
    switch (node.type) {
        case CanvasNodeType.Video:
            return "video";
        case CanvasNodeType.Image:
        case CanvasNodeType.Drawing:
        case CanvasNodeType.Panorama:
        case CanvasNodeType.ColorGrade:
            return "image";
        case CanvasNodeType.Audio:
            return "audio";
        default:
            return null;
    }
}

/** 节点的可播放地址：优先用节点上的直链，其次按资源键换取访问地址。 */
export function nodeMediaUrl(node: CanvasNodeData): string {
    const content = node.metadata?.content;
    if (content && /^https?:\/\//i.test(content)) return content;
    const fromKey = resolveResourceUrl(node.metadata?.storageKey);
    if (fromKey) return fromKey;
    if (content && content.startsWith("blob:")) return content;
    return "";
}

export function nodeMediaDurationMs(node: CanvasNodeData): number {
    const explicit = node.metadata?.durationMs;
    if (typeof explicit === "number" && explicit > 0) return explicit;
    return 0;
}

export function collectClipMediaCandidates(nodeId: string): ClipMediaCandidate[] {
    const project = findCanvasProjectForNode(nodeId);
    if (!project) return [];
    const upstreamIds = new Set(project.connections.filter((connection) => connection.toNodeId === nodeId).map((connection) => connection.fromNodeId));
    const result: ClipMediaCandidate[] = [];
    const seen = new Set<string>();
    for (const node of project.nodes) {
        if (node.id === nodeId || seen.has(node.id)) continue;
        const kind = mediaKindOfNode(node);
        if (!kind) continue;
        const storageKey = node.metadata?.storageKey;
        const url = nodeMediaUrl(node);
        // 没有可解析地址也没有资源键的节点放不进时间线，直接跳过。
        if (!storageKey && !url) continue;
        seen.add(node.id);
        result.push({
            nodeId: node.id,
            kind,
            title: node.title || node.metadata?.prompt?.slice(0, 24) || "素材",
            storageKey,
            durationMs: nodeMediaDurationMs(node),
            width: node.metadata?.naturalWidth,
            height: node.metadata?.naturalHeight,
            url,
            upstream: upstreamIds.has(node.id),
        });
    }
    // 上游优先，其次视频、图片、音频，最后按标题稳定排序。
    const kindWeight: Record<ClipMediaCandidate["kind"], number> = { video: 0, image: 1, audio: 2 };
    return result.sort((a, b) => {
        if (a.upstream !== b.upstream) return a.upstream ? -1 : 1;
        if (kindWeight[a.kind] !== kindWeight[b.kind]) return kindWeight[a.kind] - kindWeight[b.kind];
        return a.title.localeCompare(b.title);
    });
}

/** 剪辑节点自己的成片地址，用于卡片与窗口里的成片预览。 */
export function clipOutputUrl(storageKey: string | undefined): string {
    return resolveResourceUrl(storageKey);
}
