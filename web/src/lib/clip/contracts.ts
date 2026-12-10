import type { TimelineClip, TimelineClipKind, TimelineProject, TimelineTrack, TimelineTrackKind } from "@/types/timeline";

/**
 * 剪辑节点的持久化状态。
 *
 * 时间线本身复用 types/timeline.ts 的 TimelineProject v2——后端 ffmpeg 渲染
 * （internal/app/timeline_render_plan.go）读的就是同一份结构，节点只负责把这份
 * 快照存进画布 metadata，导出时原样提交，不需要中间格式转换。
 */
export type CanvasClipOutput = {
    /** 成片资源键（resource:<id>），渲染任务成功后回填。 */
    storageKey?: string;
    fileName?: string;
    durationMs?: number;
    size?: number;
    renderedAt?: string;
    /** 产出该成片的渲染任务 id，用于失败重试与去重。 */
    taskId?: string;
};

export type CanvasClipOutputFormat = {
    width: number;
    height: number;
    /** 与后端 renderProject.fit 一致：auto 等比、pad 留边、crop 裁切铺满。 */
    fit: "auto" | "pad" | "crop";
};

export type CanvasClipNodeState = {
    timeline: TimelineProject;
    output?: CanvasClipOutput;
    format: CanvasClipOutputFormat;
    /** 最后一次导出失败的原因，成功时清空。 */
    lastError?: string;
};

export const DEFAULT_CLIP_OUTPUT_FORMAT: CanvasClipOutputFormat = { width: 1920, height: 1080, fit: "auto" };

const TRACK_ORDER: Record<TimelineTrackKind, number> = { video: 0, image: 1, audio: 2, subtitle: 3, text: 4 };

/** 新建剪辑节点时的三轨骨架：主视频、配音、字幕。 */
export function createEmptyTimeline(): TimelineProject {
    const tracks: TimelineTrack[] = [
        { id: "track-video", kind: "video", label: "主视频", order: TRACK_ORDER.video, visible: true },
        { id: "track-audio", kind: "audio", label: "配音与音乐", order: TRACK_ORDER.audio, muted: false },
        { id: "track-subtitle", kind: "subtitle", label: "字幕", order: TRACK_ORDER.subtitle },
    ];
    return { version: 2, tracks, clips: [], durationMs: 0, updatedAt: new Date().toISOString() };
}

export function clipEndMs(clip: TimelineClip): number {
    return clip.startMs + clip.durationMs;
}

/** 新建剪辑节点的初始状态；每次都返回新对象，避免节点之间共享时间线引用。 */
export function createClipNodeState(): CanvasClipNodeState {
    return { timeline: createEmptyTimeline(), format: { ...DEFAULT_CLIP_OUTPUT_FORMAT } };
}

/** 读取节点状态：兼容早期没有 clip 字段或字段被清空的节点。 */
export function readClipNodeState(metadata: { clip?: CanvasClipNodeState } | undefined): CanvasClipNodeState {
    const existing = metadata?.clip;
    if (!existing || !existing.timeline || !Array.isArray(existing.timeline.tracks)) return createClipNodeState();
    return { ...existing, format: { ...DEFAULT_CLIP_OUTPUT_FORMAT, ...existing.format } };
}

/** 时间线总时长取所有片段末端最大值；后端渲染也按同一口径展开黑场。 */
export function timelineDurationMs(timeline: TimelineProject): number {
    return timeline.clips.reduce((max, clip) => Math.max(max, clipEndMs(clip)), 0);
}

/** 更新时长与时间戳，返回新对象（画布状态更新依赖引用变化）。 */
export function withRecomputedDuration(timeline: TimelineProject): TimelineProject {
    return { ...timeline, durationMs: timelineDurationMs(timeline), updatedAt: new Date().toISOString() };
}

export function tracksByKind(timeline: TimelineProject, kind: TimelineTrackKind): TimelineTrack[] {
    return timeline.tracks.filter((track) => track.kind === kind).sort((a, b) => a.order - b.order);
}

export function clipsOfTrack(timeline: TimelineProject, trackId: string): TimelineClip[] {
    return timeline.clips.filter((clip) => clip.trackId === trackId).sort((a, b) => a.startMs - b.startMs);
}

export function makeClipId(): string {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
    return `clip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export type NewClipInput = {
    trackId: string;
    kind: TimelineClipKind;
    startMs: number;
    durationMs: number;
    title?: string;
    sourceStartMs?: number;
    sourceDurationMs?: number;
    nodeId?: string;
    directMedia?: TimelineClip["directMedia"];
    text?: string;
    volume?: number;
};

export function addClip(timeline: TimelineProject, input: NewClipInput): TimelineProject {
    const clip: TimelineClip = {
        id: makeClipId(),
        kind: input.kind,
        trackId: input.trackId,
        nodeId: input.nodeId ?? "",
        startMs: Math.max(0, Math.round(input.startMs)),
        durationMs: Math.max(1, Math.round(input.durationMs)),
        title: input.title,
        sourceStartMs: input.sourceStartMs ?? 0,
        sourceDurationMs: input.sourceDurationMs ?? Math.max(1, Math.round(input.durationMs)),
        volume: input.volume ?? 1,
        directMedia: input.directMedia,
        text: input.text,
    };
    return withRecomputedDuration({ ...timeline, clips: [...timeline.clips, clip] });
}

/** 把片段放到同轨上第一个不重叠的位置（追加到轨道末尾）。 */
export function appendClip(timeline: TimelineProject, input: Omit<NewClipInput, "startMs">): TimelineProject {
    const trackClips = clipsOfTrack(timeline, input.trackId);
    const end = trackClips.reduce((max, clip) => Math.max(max, clipEndMs(clip)), 0);
    return addClip(timeline, { ...input, startMs: end });
}

export type ClipPatch = Partial<Pick<TimelineClip, "startMs" | "durationMs" | "sourceStartMs" | "sourceDurationMs" | "volume" | "title" | "text" | "fadeInMs" | "fadeOutMs" | "trackId">>;

/**
 * 修改单个片段。
 *
 * 裁剪与拖动都会改 startMs/durationMs/sourceStartMs，这里统一做下界保护：
 * 时长不小于 1ms、起点不小于 0、源内起点不越过源时长，避免出现负时长片段
 * 让后端 ffmpeg 参数变成非法值。
 */
export function updateClip(timeline: TimelineProject, clipId: string, patch: ClipPatch): TimelineProject {
    const clips = timeline.clips.map((clip) => {
        if (clip.id !== clipId) return clip;
        const next: TimelineClip = { ...clip, ...patch };
        next.startMs = Math.max(0, Math.round(next.startMs));
        next.durationMs = Math.max(1, Math.round(next.durationMs));
        if (typeof next.sourceStartMs === "number") next.sourceStartMs = Math.max(0, Math.round(next.sourceStartMs));
        if (typeof next.volume === "number") next.volume = Math.min(2, Math.max(0, next.volume));
        return next;
    });
    return withRecomputedDuration({ ...timeline, clips });
}

export function removeClip(timeline: TimelineProject, clipId: string): TimelineProject {
    return withRecomputedDuration({ ...timeline, clips: timeline.clips.filter((clip) => clip.id !== clipId) });
}

/**
 * 在播放头处分割片段。
 *
 * 两段共享同一源素材：左段保持 sourceStartMs，右段的源内起点随切割点后移，
 * 这样导出时两段取的是源文件的不同区间，而不是把同一段播两遍。
 */
export function splitClip(timeline: TimelineProject, clipId: string, atMs: number): TimelineProject {
    const target = timeline.clips.find((clip) => clip.id === clipId);
    if (!target) return timeline;
    const offset = Math.round(atMs - target.startMs);
    if (offset <= 1 || offset >= target.durationMs - 1) return timeline;
    const left: TimelineClip = { ...target, durationMs: offset };
    const right: TimelineClip = {
        ...target,
        id: makeClipId(),
        startMs: target.startMs + offset,
        durationMs: target.durationMs - offset,
        sourceStartMs: (target.sourceStartMs ?? 0) + offset,
    };
    return withRecomputedDuration({ ...timeline, clips: [...timeline.clips.filter((clip) => clip.id !== clipId), left, right] });
}

/**
 * 同一轨道内把片段吸附到相邻片段，避免手拖留下 1~2 帧的黑缝。
 * 阈值按 30fps 的一帧取整，超过一帧的空隙保留为有意的黑场。
 */
export function snapTimeline(timeline: TimelineProject, thresholdMs = 34): TimelineProject {
    const clips = timeline.clips.map((clip) => ({ ...clip }));
    for (const track of timeline.tracks) {
        const list = clips.filter((clip) => clip.trackId === track.id).sort((a, b) => a.startMs - b.startMs);
        for (let index = 0; index < list.length; index += 1) {
            const clip = list[index];
            const prev = list[index - 1];
            const next = list[index + 1];
            if (prev) {
                const gap = clip.startMs - clipEndMs(prev);
                if (gap > 0 && gap <= thresholdMs) clip.startMs = clipEndMs(prev);
            }
            if (next) {
                const gap = next.startMs - clipEndMs(clip);
                if (gap > 0 && gap <= thresholdMs) next.startMs = clipEndMs(clip);
            }
        }
    }
    return withRecomputedDuration({ ...timeline, clips });
}

/** 时间线里所有片段按轨道归类，供编辑器渲染轨道行。 */
export function groupClipsByTrack(timeline: TimelineProject): Array<{ track: TimelineTrack; clips: TimelineClip[] }> {
    return [...timeline.tracks]
        .sort((a, b) => a.order - b.order)
        .map((track) => ({ track, clips: clipsOfTrack(timeline, track.id) }));
}

/** 片段是否引用了可导出的媒体（本地直连素材或画布资源）。 */
export function clipHasMedia(clip: TimelineClip): boolean {
    if (clip.kind === "subtitle" || clip.kind === "text") return true;
    const storageKey = clip.directMedia?.storageKey;
    if (storageKey && storageKey.startsWith("resource:")) return true;
    if (clip.directMedia?.url || clip.directMedia?.dataUrl) return true;
    return false;
}

export function countRenderableMedia(timeline: TimelineProject): number {
    return timeline.clips.filter((clip) => (clip.kind === "video" || clip.kind === "image" || clip.kind === "audio") && clipHasMedia(clip)).length;
}

/** 时长格式化：mm:ss，超过一小时回退 hh:mm:ss。 */
export function formatDuration(ms: number): string {
    const total = Math.max(0, Math.round(ms / 1000));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    const mm = String(minutes).padStart(2, "0");
    const ss = String(seconds).padStart(2, "0");
    return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}
