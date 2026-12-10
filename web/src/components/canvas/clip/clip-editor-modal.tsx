import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App } from "antd";
import { Download, Film, Loader2, Maximize2, Music2, Pause, Play, Plus, Scissors, SkipBack, SplitSquareHorizontal, Trash2, Type, Volume2, X } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import { collectClipMediaCandidates, clipOutputUrl, findCanvasProjectForNode, type ClipMediaCandidate } from "@/lib/clip/clip-media";
import {
    addClip,
    appendClip,
    clipEndMs,
    createClipNodeState,
    formatDuration,
    groupClipsByTrack,
    readClipNodeState,
    removeClip,
    snapTimeline,
    splitClip,
    timelineDurationMs,
    updateClip,
    withRecomputedDuration,
    type CanvasClipNodeState,
} from "@/lib/clip/contracts";
import { createTimelineRenderTask, parseTimelineRenderResult, waitForTimelineRender } from "@/services/api/timeline";
import type { CanvasNodeData } from "@/types/canvas";
import type { TimelineClip, TimelineProject, TimelineTrackKind } from "@/types/timeline";

import "./clip-editor.css";

type ClipEditorModalProps = {
    open: boolean;
    node: CanvasNodeData;
    clip: CanvasClipNodeState;
    onClose: () => void;
    onSave: (next: CanvasClipNodeState) => void;
};

type DragState =
    | { mode: "move"; clipId: string; startX: number; originStart: number; originDuration: number }
    | { mode: "trim-start"; clipId: string; startX: number; originStart: number; originDuration: number; originSourceStart: number }
    | { mode: "trim-end"; clipId: string; startX: number; originDuration: number; originSourceStart: number; sourceDuration: number };

const MIN_ZOOM = 18;
const MAX_ZOOM = 320;
const DEFAULT_ZOOM = 64;
const TRACK_ROW_HEIGHT = 46;

const CLIP_KIND_LABEL: Record<string, string> = { video: "视频", image: "图片", audio: "音频", subtitle: "字幕", text: "文本" };

export function ClipEditorModal({ open, node, clip, onClose, onSave }: ClipEditorModalProps) {
    const { message } = App.useApp();
    const [draft, setDraft] = useState<CanvasClipNodeState>(() => readClipNodeState(node.metadata));
    const [selectedId, setSelectedId] = useState<string>("");
    const [playheadMs, setPlayheadMs] = useState(0);
    const [zoom, setZoom] = useState(DEFAULT_ZOOM);
    const [dirty, setDirty] = useState(false);
    const [exporting, setExporting] = useState(false);
    const [exportStage, setExportStage] = useState("");
    const [assetPanelOpen, setAssetPanelOpen] = useState(true);

    const dragRef = useRef<DragState | null>(null);
    const laneRef = useRef<HTMLDivElement | null>(null);
    const previewRef = useRef<HTMLVideoElement | null>(null);

    useEffect(() => {
        if (!open) return;
        setDraft(readClipNodeState(node.metadata));
        setSelectedId("");
        setPlayheadMs(0);
        setDirty(false);
        setExporting(false);
        setExportStage("");
    }, [open, node.metadata]);

    const timeline = draft.timeline;
    const groups = useMemo(() => groupClipsByTrack(timeline), [timeline]);
    const totalMs = timelineDurationMs(timeline);
    const clips = timeline.clips;

    const candidates = useMemo(() => (open ? collectClipMediaCandidates(node.id) : []), [open, node.id, timeline.clips.length]);
    const project = useMemo(() => findCanvasProjectForNode(node.id), [node.id]);
    const backendProjectId = project?.projectId || "";

    const selectedClip = clips.find((entry) => entry.id === selectedId) || null;
    const playingClip = useMemo(() => {
        const atPlayhead = clips.find((entry) => playheadMs >= entry.startMs && playheadMs < clipEndMs(entry) && (entry.kind === "video" || entry.kind === "image"));
        return atPlayhead || selectedClip || null;
    }, [clips, playheadMs, selectedClip]);

    const previewUrl = useMemo(() => {
        if (!playingClip) return "";
        const direct = playingClip.directMedia;
        if (direct?.url && /^https?:\/\//i.test(direct.url)) return direct.url;
        if (direct?.dataUrl) return direct.dataUrl;
        if (direct?.storageKey) return clipOutputUrl(direct.storageKey);
        return "";
    }, [playingClip]);

    const pxPerMs = zoom / 1000;

    const commit = useCallback((next: TimelineProject) => {
        setDraft((current) => ({ ...current, timeline: next }));
        setDirty(true);
    }, []);

    const patchClip = useCallback(
        (clipId: string, patch: Parameters<typeof updateClip>[2]) => {
            setDraft((current) => ({ ...current, timeline: updateClip(current.timeline, clipId, patch) }));
            setDirty(true);
        },
        [],
    );

    // 拖动与裁剪：统一挂 window 级监听，指针移出轨道也能继续，松开即吸附收尾。
    useEffect(() => {
        const handleMove = (event: PointerEvent) => {
            const drag = dragRef.current;
            if (!drag) return;
            const deltaMs = (event.clientX - drag.startX) / pxPerMs;
            if (drag.mode === "move") {
                patchClip(drag.clipId, { startMs: Math.max(0, drag.originStart + deltaMs) });
                return;
            }
            if (drag.mode === "trim-start") {
                const shift = Math.min(Math.max(deltaMs, -drag.originSourceStart), drag.originDuration - 34);
                patchClip(drag.clipId, {
                    startMs: drag.originStart + shift,
                    durationMs: drag.originDuration - shift,
                    sourceStartMs: drag.originSourceStart + shift,
                });
                return;
            }
            const maxExtend = Math.max(0, drag.sourceDuration - drag.originSourceStart);
            const nextDuration = Math.min(Math.max(drag.originDuration + deltaMs, 34), maxExtend > 0 ? maxExtend : drag.originDuration + deltaMs);
            patchClip(drag.clipId, { durationMs: nextDuration });
        };
        const handleUp = () => {
            if (!dragRef.current) return;
            dragRef.current = null;
            setDraft((current) => ({ ...current, timeline: snapTimeline(current.timeline) }));
        };
        window.addEventListener("pointermove", handleMove);
        window.addEventListener("pointerup", handleUp);
        return () => {
            window.removeEventListener("pointermove", handleMove);
            window.removeEventListener("pointerup", handleUp);
        };
    }, [patchClip, pxPerMs]);

    // 播放头变化时把预览跳到片段内的对应位置，保证画面与时间线一致。
    useEffect(() => {
        const video = previewRef.current;
        if (!video || !playingClip) return;
        const offset = playheadMs - playingClip.startMs + (playingClip.sourceStartMs ?? 0);
        const seconds = Math.max(0, offset) / 1000;
        if (Number.isFinite(seconds) && Math.abs(video.currentTime - seconds) > 0.25) {
            video.currentTime = seconds;
        }
    }, [playheadMs, playingClip]);

    const addCandidate = (candidate: ClipMediaCandidate) => {
        const trackKind: TimelineTrackKind = candidate.kind === "audio" ? "audio" : "video";
        const track = timeline.tracks.find((entry) => entry.kind === trackKind) || timeline.tracks[0];
        if (!track) return;
        const fallbackDuration = candidate.kind === "image" ? 3000 : 5000;
        const duration = Math.max(500, candidate.durationMs || fallbackDuration);
        const next = appendClip(timeline, {
            trackId: track.id,
            kind: candidate.kind,
            durationMs: duration,
            title: candidate.title,
            sourceDurationMs: duration,
            nodeId: candidate.nodeId,
            directMedia: {
                id: candidate.nodeId,
                kind: candidate.kind,
                title: candidate.title,
                storageKey: candidate.storageKey,
                url: candidate.url,
                durationMs: candidate.durationMs,
                width: candidate.width,
                height: candidate.height,
            },
        });
        commit(next);
        const added = next.clips[next.clips.length - 1];
        if (added) setSelectedId(added.id);
        message.success(`已加入「${candidate.title}」`);
    };

    const addSubtitleClip = () => {
        const track = timeline.tracks.find((entry) => entry.kind === "subtitle");
        if (!track) return;
        const next = appendClip(timeline, { trackId: track.id, kind: "subtitle", durationMs: 2000, title: "字幕", text: "双击编辑字幕文本" });
        commit(next);
    };

    const handleSplit = () => {
        if (!selectedClip) {
            message.info("先选中要分割的片段");
            return;
        }
        if (playheadMs <= selectedClip.startMs || playheadMs >= clipEndMs(selectedClip)) {
            message.info("把播放头拖到片段内部再分割");
            return;
        }
        commit(splitClip(timeline, selectedClip.id, playheadMs));
    };

    const handleDelete = () => {
        if (!selectedClip) return;
        commit(removeClip(timeline, selectedClip.id));
        setSelectedId("");
    };

    const persist = (next: CanvasClipNodeState) => {
        onSave(next);
        setDraft(next);
        setDirty(false);
    };

    const handleSave = () => {
        persist({ ...draft, timeline: withRecomputedDuration(timeline), lastError: undefined });
        message.success("剪辑内容已保存到节点");
    };

    const handleExport = async () => {
        const renderable = clips.filter((entry) => entry.kind === "video" || entry.kind === "image" || entry.kind === "audio");
        if (renderable.length === 0) {
            message.warning("时间线里还没有可渲染的媒体片段");
            return;
        }
        if (!backendProjectId) {
            message.warning("请先把画布保存到云端，再导出成片");
            return;
        }
        setExporting(true);
        setExportStage("提交渲染任务");
        try {
            const task = await createTimelineRenderTask({
                projectId: backendProjectId,
                timeline: { ...withRecomputedDuration(timeline), width: draft.format.width, height: draft.format.height, fit: draft.format.fit },
            });
            setExportStage("正在用 ffmpeg 合成");
            const finished = await waitForTimelineRender(task.id, {
                onProgress: (current) => setExportStage(current.stage || `合成中 ${current.progress ?? 0}%`),
            });
            if (finished.status !== "succeeded") {
                throw new Error(finished.error || "渲染失败");
            }
            const result = parseTimelineRenderResult(finished);
            if (!result) throw new Error("渲染完成但未拿到产物");
            const next: CanvasClipNodeState = {
                ...draft,
                timeline: withRecomputedDuration(timeline),
                output: {
                    storageKey: `resource:${result.resourceId}`,
                    fileName: result.fileName,
                    durationMs: result.durationMs,
                    size: result.size,
                    renderedAt: new Date().toISOString(),
                    taskId: finished.id,
                },
                lastError: undefined,
            };
            persist(next);
            message.success(`成片已生成：${result.fileName}`);
        } catch (error) {
            const reason = error instanceof Error ? error.message : "导出失败";
            setDraft((current) => ({ ...current, lastError: reason }));
            message.error(reason);
        } finally {
            setExporting(false);
            setExportStage("");
        }
    };

    const handleClose = () => {
        if (dirty && !exporting) {
            // 关闭时自动保存，避免用户关掉窗口丢掉刚调好的时间线。
            onSave({ ...draft, timeline: withRecomputedDuration(timeline) });
        }
        onClose();
    };

    const laneWidth = Math.max(900, totalMs * pxPerMs + 240);
    const playheadLeft = playheadMs * pxPerMs;

    return (
        <AppModal
            open={open}
            onCancel={handleClose}
            footer={null}
            closable={false}
            width="100vw"
            centered={false}
            className="clip-editor-modal"
            wrapClassName="clip-editor-modal-wrap"
            styles={{ body: { padding: 0, height: "100vh" } }}
        >
            <div className="clip-editor">
                <header className="clip-editor-header">
                    <div className="clip-editor-title">
                        <Scissors size={15} />
                        <span>{node.title || "剪辑"}</span>
                        <span className="clip-editor-sub">
                            {clips.length} 段 · {formatDuration(totalMs)}
                        </span>
                    </div>
                    <div className="clip-editor-actions">
                        <button type="button" className="clip-btn" onClick={() => setZoom((v) => Math.max(MIN_ZOOM, Math.round(v / 1.3)))} title="缩小时间线">
                            －
                        </button>
                        <button type="button" className="clip-btn" onClick={() => setZoom((v) => Math.min(MAX_ZOOM, Math.round(v * 1.3)))} title="放大时间线">
                            ＋
                        </button>
                        <button type="button" className="clip-btn" onClick={handleSplit} title="在播放头处分割">
                            <SplitSquareHorizontal size={14} /> 分割
                        </button>
                        <button type="button" className="clip-btn" onClick={handleDelete} disabled={!selectedClip} title="删除选中片段">
                            <Trash2 size={14} /> 删除
                        </button>
                        <button type="button" className="clip-btn" onClick={addSubtitleClip} title="新增字幕片段">
                            <Type size={14} /> 字幕
                        </button>
                        {/* 编辑动作与落盘动作分组：保存/导出是"产物"，前面都是"过程"。 */}
                        <span className="clip-actions-divider" aria-hidden="true" />
                        <button type="button" className="clip-btn" onClick={handleSave} title="保存到节点">
                            保存
                        </button>
                        <button type="button" className="clip-btn clip-btn-primary" onClick={handleExport} disabled={exporting} title="用后端 ffmpeg 合成成片">
                            {exporting ? <Loader2 size={14} className="clip-spin" /> : <Download size={14} />}
                            {exporting ? exportStage || "导出中" : "导出成片"}
                        </button>
                        <button type="button" className="clip-btn clip-btn-ghost" onClick={handleClose} title="关闭">
                            <X size={15} />
                        </button>
                    </div>
                </header>

                <div className="clip-editor-main">
                    {assetPanelOpen ? (
                        <aside className="clip-editor-assets">
                            <div className="clip-panel-title">
                                <Film size={13} /> 素材
                                <button type="button" className="clip-panel-collapse" onClick={() => setAssetPanelOpen(false)} title="收起素材面板">
                                    <X size={12} />
                                </button>
                            </div>
                            {candidates.length === 0 ? (
                                <p className="clip-panel-empty">项目里还没有可用的视频/图片/音频素材。先在画布上生成或导入。</p>
                            ) : (
                                <ul className="clip-asset-list">
                                    {candidates.map((candidate) => (
                                        <li key={candidate.nodeId}>
                                            <button type="button" className="clip-asset" onClick={() => addCandidate(candidate)}>
                                                <span className="clip-asset-icon">{candidate.kind === "audio" ? <Music2 size={13} /> : <Film size={13} />}</span>
                                                <span className="clip-asset-body">
                                                    <span className="clip-asset-name">{candidate.title}</span>
                                                    <span className="clip-asset-meta">
                                                        {CLIP_KIND_LABEL[candidate.kind]}
                                                        {candidate.durationMs ? ` · ${formatDuration(candidate.durationMs)}` : ""}
                                                        {candidate.upstream ? " · 上游" : ""}
                                                    </span>
                                                </span>
                                                <Plus size={13} />
                                            </button>
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </aside>
                    ) : (
                        <button type="button" className="clip-editor-assets-toggle" onClick={() => setAssetPanelOpen(true)} title="展开素材面板">
                            <Plus size={14} />
                        </button>
                    )}

                    <section className="clip-editor-stage">
                        <div className="clip-stage-frame">
                            {previewUrl ? (
                                <video
                                    ref={previewRef}
                                    key={previewUrl}
                                    src={previewUrl}
                                    className="clip-stage-video"
                                    controls
                                    preload="metadata"
                                    onLoadedMetadata={(event) => {
                                        const video = event.currentTarget;
                                        if (playingClip && !playingClip.sourceDurationMs && Number.isFinite(video.duration)) {
                                            patchClip(playingClip.id, { sourceDurationMs: Math.round(video.duration * 1000) });
                                        }
                                    }}
                                />
                            ) : draft.output?.storageKey ? (
                                <video className="clip-stage-video" src={clipOutputUrl(draft.output.storageKey)} controls preload="metadata" />
                            ) : (
                                <div className="clip-stage-empty">
                                    <Maximize2 size={26} strokeWidth={1.4} />
                                    <span>从左侧素材面板挑选素材加入时间线</span>
                                    <span className="clip-stage-empty-hint">选中片段后可在此预览，导出走本地 ffmpeg 合成</span>
                                </div>
                            )}
                        </div>
                        <div className="clip-stage-bar">
                            <button type="button" className="clip-btn clip-btn-ghost" onClick={() => setPlayheadMs(0)} title="回到开头">
                                <SkipBack size={14} />
                            </button>
                            <button
                                type="button"
                                className="clip-btn clip-btn-ghost"
                                onClick={() => {
                                    const video = previewRef.current;
                                    if (!video) return;
                                    if (video.paused) void video.play();
                                    else video.pause();
                                }}
                                title="播放/暂停预览"
                            >
                                {previewRef.current?.paused === false ? <Pause size={14} /> : <Play size={14} />}
                            </button>
                            <span className="clip-stage-time">{formatDuration(playheadMs)}</span>
                            <span className="clip-stage-divider">/</span>
                            <span className="clip-stage-time muted">{formatDuration(totalMs)}</span>
                            {draft.output?.fileName ? <span className="clip-stage-output">成片：{draft.output.fileName}</span> : null}
                        </div>
                    </section>

                    <aside className="clip-editor-inspector">
                        <div className="clip-panel-title">片段</div>
                        {!selectedClip ? (
                            <div className="clip-inspector-hint">
                                <Scissors size={18} strokeWidth={1.5} className="clip-inspector-hint-icon" />
                                <p className="clip-panel-empty">选中时间线上的片段后可调音量、淡入淡出与轨道。</p>
                                <p className="clip-panel-empty">从左侧素材面板挑选素材加入时间线，或让上游节点连到剪辑节点。</p>
                            </div>
                        ) : (
                            <div className="clip-inspector-body">
                                <label className="clip-field">
                                    <span>标题</span>
                                    <input value={selectedClip.title || ""} onChange={(event) => patchClip(selectedClip.id, { title: event.target.value })} />
                                </label>
                                <label className="clip-field">
                                    <span>轨道</span>
                                    <select
                                        value={selectedClip.trackId}
                                        onChange={(event) => patchClip(selectedClip.id, { trackId: event.target.value })}
                                    >
                                        {timeline.tracks.map((track) => (
                                            <option key={track.id} value={track.id}>
                                                {track.label}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                                <div className="clip-field-row">
                                    <label className="clip-field">
                                        <span>起点</span>
                                        <input
                                            type="number"
                                            value={Math.round(selectedClip.startMs)}
                                            onChange={(event) => patchClip(selectedClip.id, { startMs: Number(event.target.value) })}
                                        />
                                    </label>
                                    <label className="clip-field">
                                        <span>时长</span>
                                        <input
                                            type="number"
                                            value={Math.round(selectedClip.durationMs)}
                                            onChange={(event) => patchClip(selectedClip.id, { durationMs: Number(event.target.value) })}
                                        />
                                    </label>
                                </div>
                                {selectedClip.kind === "subtitle" || selectedClip.kind === "text" ? (
                                    <label className="clip-field">
                                        <span>文本</span>
                                        <textarea rows={3} value={selectedClip.text || ""} onChange={(event) => patchClip(selectedClip.id, { text: event.target.value })} />
                                    </label>
                                ) : (
                                    <>
                                        <label className="clip-field">
                                            <span>
                                                <Volume2 size={11} /> 音量 {Math.round((selectedClip.volume ?? 1) * 100)}%
                                            </span>
                                            <input
                                                type="range"
                                                min={0}
                                                max={200}
                                                value={Math.round((selectedClip.volume ?? 1) * 100)}
                                                onChange={(event) => patchClip(selectedClip.id, { volume: Number(event.target.value) / 100 })}
                                            />
                                        </label>
                                        <div className="clip-field-row">
                                            <label className="clip-field">
                                                <span>淡入(ms)</span>
                                                <input type="number" value={selectedClip.fadeInMs ?? 0} onChange={(event) => patchClip(selectedClip.id, { fadeInMs: Number(event.target.value) })} />
                                            </label>
                                            <label className="clip-field">
                                                <span>淡出(ms)</span>
                                                <input type="number" value={selectedClip.fadeOutMs ?? 0} onChange={(event) => patchClip(selectedClip.id, { fadeOutMs: Number(event.target.value) })} />
                                            </label>
                                        </div>
                                    </>
                                )}
                                {draft.lastError ? <p className="clip-inspector-error">{draft.lastError}</p> : null}
                            </div>
                        )}
                    </aside>
                </div>

                <div className="clip-editor-timeline">
                    <div className="clip-ruler-row">
                        <div className="clip-track-label clip-ruler-label">时间</div>
                        <div className="clip-ruler" onClick={(event) => {
                            const rect = event.currentTarget.getBoundingClientRect();
                            setPlayheadMs(Math.max(0, (event.clientX - rect.left) / pxPerMs));
                        }}>
                            <div className="clip-ruler-inner" style={{ width: "100%", minWidth: laneWidth }}>
                                {Array.from({ length: Math.ceil(Math.max(laneWidth, 1) / (pxPerMs * 1000)) + 1 }).map((_, index) => (
                                    <span key={index} className="clip-ruler-tick" style={{ left: index * pxPerMs * 1000 }}>
                                        {formatDuration(index * 1000)}
                                    </span>
                                ))}
                                <span className="clip-playhead" style={{ left: playheadLeft }} />
                            </div>
                        </div>
                    </div>
                    <div className="clip-lanes" ref={laneRef}>
                        {groups.map(({ track, clips: trackClips }) => (
                            <div key={track.id} className="clip-lane" style={{ height: TRACK_ROW_HEIGHT }}>
                                <div className="clip-track-label">
                                    <span className="clip-track-name" title={track.label}>
                                        {track.label}
                                    </span>
                                    <span className="clip-track-kind">{CLIP_KIND_LABEL[track.kind] || track.kind}</span>
                                </div>
                                <div
                                    className="clip-lane-body"
                                    style={{ width: "100%", minWidth: laneWidth }}
                                    onPointerDown={(event) => {
                                        // 空白处按下：定位播放头并取消选中。
                                        const rect = event.currentTarget.getBoundingClientRect();
                                        setPlayheadMs(Math.max(0, (event.clientX - rect.left) / pxPerMs));
                                        setSelectedId("");
                                    }}
                                >
                                    <span className="clip-playhead" style={{ left: playheadLeft }} />
                                    {trackClips.map((entry) => {
                                        const width = Math.max(8, entry.durationMs * pxPerMs);
                                        const left = entry.startMs * pxPerMs;
                                        const selected = entry.id === selectedId;
                                        return (
                                            <div
                                                key={entry.id}
                                                className={`clip-block${selected ? " is-selected" : ""} clip-block-${entry.kind}`}
                                                style={{ left, width }}
                                                onPointerDown={(event) => {
                                                    event.stopPropagation();
                                                    setSelectedId(entry.id);
                                                    dragRef.current = {
                                                        mode: "move",
                                                        clipId: entry.id,
                                                        startX: event.clientX,
                                                        originStart: entry.startMs,
                                                        originDuration: entry.durationMs,
                                                    };
                                                }}
                                                title={`${entry.title || CLIP_KIND_LABEL[entry.kind]} · ${formatDuration(entry.durationMs)}`}
                                            >
                                                <span
                                                    className="clip-handle clip-handle-start"
                                                    onPointerDown={(event) => {
                                                        event.stopPropagation();
                                                        setSelectedId(entry.id);
                                                        dragRef.current = {
                                                            mode: "trim-start",
                                                            clipId: entry.id,
                                                            startX: event.clientX,
                                                            originStart: entry.startMs,
                                                            originDuration: entry.durationMs,
                                                            originSourceStart: entry.sourceStartMs ?? 0,
                                                        };
                                                    }}
                                                />
                                                <span className="clip-block-label">{entry.title || CLIP_KIND_LABEL[entry.kind]}</span>
                                                <span
                                                    className="clip-handle clip-handle-end"
                                                    onPointerDown={(event) => {
                                                        event.stopPropagation();
                                                        setSelectedId(entry.id);
                                                        dragRef.current = {
                                                            mode: "trim-end",
                                                            clipId: entry.id,
                                                            startX: event.clientX,
                                                            originDuration: entry.durationMs,
                                                            originSourceStart: entry.sourceStartMs ?? 0,
                                                            sourceDuration: entry.sourceDurationMs ?? entry.durationMs,
                                                        };
                                                    }}
                                                />
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            </div>
        </AppModal>
    );
}
