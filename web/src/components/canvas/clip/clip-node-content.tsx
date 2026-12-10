import { lazy, Suspense, useMemo, useState } from "react";
import { Clapperboard, Scissors, Wand2 } from "lucide-react";

import { useCanvasNodeActions } from "@/components/canvas/canvas-node-action-context";
import { clipOutputUrl } from "@/lib/clip/clip-media";
import { countRenderableMedia, formatDuration, groupClipsByTrack, readClipNodeState, timelineDurationMs } from "@/lib/clip/contracts";
import type { CanvasNodeData } from "@/types/canvas";

import "./clip-editor.css";

const ClipEditorModal = lazy(() => import("@/components/canvas/clip/clip-editor-modal").then((module) => ({ default: module.ClipEditorModal })));

const TRACK_COLOR: Record<string, string> = {
    video: "var(--clip-track-video, #4f8cff)",
    image: "var(--clip-track-video, #4f8cff)",
    audio: "var(--clip-track-audio, #4ecb8a)",
    subtitle: "var(--clip-track-subtitle, #d9b45b)",
    text: "var(--clip-track-subtitle, #d9b45b)",
};

/**
 * 剪辑节点卡片。
 *
 * 只做两件事：呈现时间线概览、进入全屏剪辑窗口。真正的编辑都在窗口里完成，
 * 卡片保持轻量，避免在画布拖动缩放时反复重排大量片段 DOM。
 */
export function ClipNodeContent({ node }: { node: CanvasNodeData }) {
    const clip = useMemo(() => readClipNodeState(node.metadata), [node.metadata]);
    const { updateMetadata } = useCanvasNodeActions();
    const [open, setOpen] = useState(false);

    const timeline = clip.timeline;
    const groups = useMemo(() => groupClipsByTrack(timeline), [timeline]);
    const totalMs = timelineDurationMs(timeline);
    const mediaCount = countRenderableMedia(timeline);
    const clipCount = timeline.clips.length;
    const outputUrl = clipOutputUrl(clip.output?.storageKey);
    const hasOutput = Boolean(clip.output?.storageKey);

    return (
        <div className="clip-node flex h-full w-full flex-col overflow-hidden rounded-xl">
            <div className="clip-node-preview relative flex min-h-0 flex-1 items-center justify-center">
                {outputUrl ? (
                    <video className="h-full w-full object-contain" src={outputUrl} controls preload="metadata" />
                ) : (
                    <button type="button" className="clip-node-empty flex flex-col items-center gap-2 px-6 text-center" onClick={() => setOpen(true)}>
                        <span className="clip-node-empty-icon">
                            <Scissors size={22} strokeWidth={1.6} />
                        </span>
                        <span className="clip-node-empty-title">把素材放上时间线</span>
                        <span className="clip-node-empty-hint">接上游视频/图片，或从素材面板挑选后开始剪辑</span>
                        {/* 整块都是点击区，但没人会去点一片空白：给一个看得见的入口。
                            这里是 span 而不是 button——button 不能嵌套 button。 */}
                        <span className="clip-node-empty-cta">
                            <Wand2 size={13} /> 打开剪辑
                        </span>
                    </button>
                )}
                {hasOutput ? (
                    <span className="clip-node-badge">
                        <Clapperboard size={11} /> 成片 {formatDuration(clip.output?.durationMs || totalMs)}
                    </span>
                ) : null}
            </div>

            <div className="clip-node-timeline">
                {groups.map(({ track, clips }) => (
                    <div key={track.id} className="clip-node-track">
                        <span className="clip-node-track-label">{track.label}</span>
                        <div className="clip-node-track-bar">
                            {clips.length === 0 ? (
                                <span className="clip-node-track-empty" />
                            ) : (
                                clips.map((entry) => (
                                    <span
                                        key={entry.id}
                                        className="clip-node-track-block"
                                        style={{
                                            left: totalMs > 0 ? `${(entry.startMs / totalMs) * 100}%` : "0%",
                                            width: totalMs > 0 ? `${Math.max(1, (entry.durationMs / totalMs) * 100)}%` : "0%",
                                            background: TRACK_COLOR[entry.kind] || TRACK_COLOR.video,
                                        }}
                                        title={`${entry.title || entry.kind} · ${formatDuration(entry.durationMs)}`}
                                    />
                                ))
                            )}
                        </div>
                    </div>
                ))}
            </div>

            <div className="clip-node-footer">
                <span className="clip-node-stats">
                    {clipCount} 段 · {formatDuration(totalMs)} · {mediaCount} 个可渲染素材
                </span>
                <button type="button" className="clip-node-open" onClick={() => setOpen(true)}>
                    <Wand2 size={13} /> 打开剪辑
                </button>
            </div>

            {open ? (
                <Suspense fallback={null}>
                    <ClipEditorModal
                        open={open}
                        node={node}
                        clip={clip}
                        onClose={() => setOpen(false)}
                        onSave={(next) => {
                            updateMetadata?.(node.id, { clip: next });
                        }}
                    />
                </Suspense>
            ) : null}
        </div>
    );
}
