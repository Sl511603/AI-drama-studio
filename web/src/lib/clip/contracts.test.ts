import assert from "node:assert/strict";
import test from "node:test";

import {
    addClip,
    appendClip,
    clipEndMs,
    countRenderableMedia,
    createClipNodeState,
    createEmptyTimeline,
    formatDuration,
    readClipNodeState,
    removeClip,
    snapTimeline,
    splitClip,
    timelineDurationMs,
    updateClip,
} from "./contracts";

test("新建剪辑节点各自持有独立时间线", () => {
    const first = createClipNodeState();
    const second = createClipNodeState();
    assert.notEqual(first.timeline, second.timeline);
    assert.notEqual(first.timeline.tracks, second.timeline.tracks);
    first.timeline.clips.push({ id: "c1", kind: "video", nodeId: "", trackId: "track-video", startMs: 0, durationMs: 1000 });
    assert.equal(second.timeline.clips.length, 0);
});

test("缺省状态回退到空时间线且保留已存格式", () => {
    assert.equal(readClipNodeState(undefined).timeline.clips.length, 0);
    assert.equal(readClipNodeState({}).format.width, 1920);
    const custom = readClipNodeState({ clip: { ...createClipNodeState(), format: { width: 1080, height: 1920, fit: "crop" } } });
    assert.deepEqual(custom.format, { width: 1080, height: 1920, fit: "crop" });
});

test("追加片段落在同轨末尾并刷新总时长", () => {
    let timeline = createEmptyTimeline();
    timeline = appendClip(timeline, { trackId: "track-video", kind: "video", durationMs: 2000, title: "A" });
    timeline = appendClip(timeline, { trackId: "track-video", kind: "video", durationMs: 3000, title: "B" });
    assert.equal(timeline.clips.length, 2);
    assert.equal(timeline.clips[1].startMs, 2000);
    assert.equal(timelineDurationMs(timeline), 5000);
    assert.equal(timeline.durationMs, 5000);
});

test("裁剪与移动都做下界保护", () => {
    let timeline = createEmptyTimeline();
    timeline = appendClip(timeline, { trackId: "track-video", kind: "video", durationMs: 5000 });
    const id = timeline.clips[0].id;
    timeline = updateClip(timeline, id, { startMs: -800, durationMs: -50 });
    assert.equal(timeline.clips[0].startMs, 0);
    assert.equal(timeline.clips[0].durationMs, 1);
    timeline = updateClip(timeline, id, { volume: 5 });
    assert.equal(timeline.clips[0].volume, 2);
});

test("分割后两段共享源素材的不同区间", () => {
    let timeline = createEmptyTimeline();
    timeline = addClip(timeline, { trackId: "track-video", kind: "video", startMs: 1000, durationMs: 4000, sourceStartMs: 500 });
    const id = timeline.clips[0].id;
    timeline = splitClip(timeline, id, 3000);
    assert.equal(timeline.clips.length, 2);
    const [left, right] = [...timeline.clips].sort((a, b) => a.startMs - b.startMs);
    assert.equal(left.startMs, 1000);
    assert.equal(left.durationMs, 2000);
    assert.equal(right.startMs, 3000);
    assert.equal(right.durationMs, 2000);
    // 右段的源内起点随切割点后移 2000ms，导出时取的是源文件后半段。
    assert.equal(right.sourceStartMs, 2500);
});

test("在片段边界分割不产生空片段", () => {
    let timeline = createEmptyTimeline();
    timeline = addClip(timeline, { trackId: "track-video", kind: "video", startMs: 0, durationMs: 2000 });
    const id = timeline.clips[0].id;
    assert.equal(splitClip(timeline, id, 0).clips.length, 1);
    assert.equal(splitClip(timeline, id, 2000).clips.length, 1);
});

test("吸附把一帧内的空隙合上，保留更大的黑场", () => {
    let timeline = createEmptyTimeline();
    timeline = addClip(timeline, { trackId: "track-video", kind: "video", startMs: 0, durationMs: 1000 });
    timeline = addClip(timeline, { trackId: "track-video", kind: "video", startMs: 1020, durationMs: 1000 });
    timeline = addClip(timeline, { trackId: "track-video", kind: "video", startMs: 2400, durationMs: 1000 });
    const snapped = snapTimeline(timeline);
    const starts = snapped.clips.map((clip) => clip.startMs).sort((a, b) => a - b);
    assert.deepEqual(starts, [0, 1000, 2400]);
});

test("删除片段后总时长回退", () => {
    let timeline = createEmptyTimeline();
    timeline = appendClip(timeline, { trackId: "track-video", kind: "video", durationMs: 1500 });
    timeline = appendClip(timeline, { trackId: "track-video", kind: "video", durationMs: 2500 });
    timeline = removeClip(timeline, timeline.clips[1].id);
    assert.equal(timeline.clips.length, 1);
    assert.equal(timelineDurationMs(timeline), 1500);
    assert.equal(clipEndMs(timeline.clips[0]), 1500);
});

test("只统计带可解析媒体的片段", () => {
    let timeline = createEmptyTimeline();
    timeline = appendClip(timeline, {
        trackId: "track-video",
        kind: "video",
        durationMs: 1000,
        directMedia: { id: "r1", kind: "video", title: "成片", storageKey: "resource:abc" },
    });
    timeline = appendClip(timeline, { trackId: "track-video", kind: "video", durationMs: 1000, directMedia: { id: "r2", kind: "video", title: "空" } });
    timeline = appendClip(timeline, { trackId: "track-subtitle", kind: "subtitle", durationMs: 800, text: "字幕" });
    assert.equal(countRenderableMedia(timeline), 1);
});

test("时长格式化跨分钟与小时", () => {
    assert.equal(formatDuration(0), "00:00");
    assert.equal(formatDuration(65_000), "01:05");
    assert.equal(formatDuration(3_725_000), "1:02:05");
});
