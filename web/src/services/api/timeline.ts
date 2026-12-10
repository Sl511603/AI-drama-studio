import { http } from "@/services/api/request";
import { queryGenerationTask, type GenerationTask } from "@/services/api/task-center";
import type { TimelineProject } from "@/types/timeline";

/** 时间线渲染入参与后端 internal/app.TimelineRenderCreateRequest 对齐。 */
export type TimelineRenderInput = {
    projectId: string;
    timeline: TimelineProject & {
        width?: number;
        height?: number;
        fit?: "auto" | "pad" | "crop";
    };
};

/** 后端 timelineRenderResult：资源键由 resourceId 拼出，见 lib/clip/contracts.ts。 */
export type TimelineRenderResult = {
    resourceId: string;
    fileName: string;
    size: number;
    durationMs: number;
    subtitleSrt?: string;
};

export function createTimelineRenderTask(input: TimelineRenderInput) {
    return http.post<GenerationTask>("/timeline/render", input);
}

export function parseTimelineRenderResult(task: GenerationTask): TimelineRenderResult | null {
    if (!task.resultJson) return null;
    try {
        const parsed = JSON.parse(task.resultJson) as Partial<TimelineRenderResult>;
        if (!parsed || typeof parsed.resourceId !== "string" || !parsed.resourceId) return null;
        return {
            resourceId: parsed.resourceId,
            fileName: parsed.fileName || `timeline-render-${task.id}.mp4`,
            size: Number(parsed.size) || 0,
            durationMs: Number(parsed.durationMs) || 0,
            subtitleSrt: parsed.subtitleSrt,
        };
    } catch {
        return null;
    }
}

const TERMINAL: ReadonlyArray<GenerationTask["status"]> = ["succeeded", "failed", "cancelled"];

/**
 * 轮询渲染任务直到终态。
 *
 * 用轮询而不是订阅：时间线渲染是本地 ffmpeg 数秒到数分钟的同步作业，
 * 不需要逐帧事件；轮询间隔随进度退避，避免长任务刷接口。
 */
export async function waitForTimelineRender(
    taskId: string,
    options: { signal?: AbortSignal; onProgress?: (task: GenerationTask) => void; timeoutMs?: number } = {},
): Promise<GenerationTask> {
    const timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
    const startedAt = Date.now();
    let delay = 800;
    for (;;) {
        if (options.signal?.aborted) throw new Error("导出已取消");
        const task = await queryGenerationTask(taskId, { signal: options.signal });
        options.onProgress?.(task);
        if (TERMINAL.includes(task.status)) return task;
        if (Date.now() - startedAt > timeoutMs) throw new Error("导出超时，请稍后在任务中心查看结果");
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(4000, Math.round(delay * 1.4));
    }
}
