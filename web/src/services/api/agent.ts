import { hasSkillLibraryAccess } from "@/lib/skill-access";
import { http, apiBaseURL } from "@/services/api/request";
import { consumeTaskTextStream, createTaskTextStreamParser } from "@/services/api/task-text-stream";
import { assertCurrentUserSession, captureUserSession, isUserSessionInvalidated } from "@/lib/user-scope";

export type AgentPermissionMode = "read_only" | "auto" | "request_approval";

/**
 * 制作链路上的专精角色。总控（orchestrator）不收缩工具，其余角色各自有
 * 工具白名单与提示词硬约束，由后端 stage 注册表定义。
 */
export type AgentStageId = "orchestrator" | "script" | "storyboard" | "image" | "video" | "voice" | "edit" | "publish";

export type AgentStageInfo = {
    id: AgentStageId;
    label: string;
    mission: string;
    guidelines: string[];
    next: AgentStageId[];
    toolCount: number;
    orchestrator: boolean;
};
export type AgentReasoningMode = import("@/lib/text-thinking").ThinkingRequest;
export type AgentMediaSettings = {
    logicalModelId?: string;
    channelId?: string;
    channelModelKey?: string;
    size: string;
    imageResolution?: string;
    imageParameters?: string;
    quality: string;
    durationSeconds?: number;
    videoGenerateAudio?: boolean;
    videoWatermark?: boolean;
    videoArkPrivateAssetUpload?: boolean;
};
export type AgentProfileScope = "user" | "project" | "canvas";

export type AgentProfileLayer = {
    scope: AgentProfileScope;
    projectId?: string;
    canvasId?: string;
    content: string;
    revision: number;
    hash: string;
};

export type AgentProfileView = {
    revision: string;
    hash: string;
    layers: AgentProfileLayer[];
};

export type AgentApprovalPreviewOperation =
    | "add_node"
    | "update_node"
    | "connect_nodes"
    | "arrange_nodes"
    | "generate_media"
    | "generate_media_item"
    | "build_board"
    | "create_storyboard"
    | "edit_storyboard"
    | "create_character"
    | "plan_step"
    | "adopt_drama_media"
    | "update_drama_shot"
    | "update_drama_settings"
    | "create_drama_episode"
    | "update_drama_chapter"
    | "update_channel"
    | "page_control"
    | "create_canvas"
    | "previs_scene_create"
    | "previs_apply_patch";

export type AgentApprovalPreviewItem = {
    operation: AgentApprovalPreviewOperation;
    nodeId?: string;
    nodeTitle?: string;
    resultTitle?: string;
    nodeType?: string;
    nodeTypeLabel?: string;
    targetNodeId?: string;
    targetNodeTitle?: string;
    targetNodeType?: string;
    fields?: string[];
    details?: string[];
    summary: string;
};

export type AgentApprovalPreview = {
    kind: string;
    title: string;
    description: string;
    items: AgentApprovalPreviewItem[];
};

export type AgentApproval = {
    modelName?: string;
    approvalId: string;
    call: { id: string; function: { name: string; arguments: string } };
    callHash?: string;
    preview?: AgentApprovalPreview;
    decision?: "approve" | "reject";
    reason?: string;
};

export type AgentRun = {
    pageContext?: import("@/lib/agent-page-context").AgentPageContext;
    pendingPageObservation?: {
        callId: string;
        tool: string;
        action: string;
        arguments?: string;
        result?: Record<string, unknown>;
    };
    id: string;
    conversationId?: string;
    parentId?: string;
    userPrompt?: string;
    idempotencyKey?: string;
    canvasId: string;
    status: "queued" | "running" | "waiting_approval" | "waiting_user" | "completed" | "failed" | "cancelled" | "rejected";
    permissionMode: AgentPermissionMode;
    /** 本次运行所属链路角色；缺省视为总控（旧后端不返回该字段）。 */
    stage?: AgentStageId;
    revision?: number;
    cleanupPending?: boolean;
    failureMessage?: string;
    model?: string;
    createdAt: string;
    updatedAt: string;
    skills?: Array<{ id: string; name: string; version: string; hash: string }>;
    readableSkillCount?: number;
    events?: AgentEvent[];
    eventCount?: number;
    latestSeq?: number;
    eventsTruncated?: boolean;
    spentCredits?: number;
    step?: number;
    activeMessage?: { messageId: string; text: string };
    approval?: AgentApproval;
};

export type AgentConversationSummary = {
    id: string;
    canvasId: string;
    title: string;
    latestRunId: string;
    status: AgentRun["status"];
    revision: number;
    cleanupPending?: boolean;
    createdAt: string;
    updatedAt: string;
};

export type AgentEvent = {
    eventId: string;
    runId: string;
    seq: number;
    type: string;
    payload: Record<string, unknown>;
    createdAt: string;
    /** Local delivery order for synthetic snapshot events; never used as a resume cursor. */
    localSeq?: number;
};

/** 事件流本身不是 http 封装请求，单独保留状态码供 UI 区分旧后端/失效轮次。 */
export class AgentStreamError extends Error {
    readonly status: number;

    constructor(status: number) {
        super(`Agent 事件流不可用 (${status})`);
        this.name = "AgentStreamError";
        this.status = status;
    }
}

export type CreateAgentRunInput = {
    pageContext?: import("@/lib/agent-page-context").AgentPageContext;
    reasoningMode?: AgentReasoningMode;
    profileRevision?: string;
    /** 空字符串 = 平台级对话（未进入画布），后端不开放画布工具。 */
    canvasId: string;
    prompt: string;
    model?: string;
    logicalModelId?: string;
    channelId?: string;
    channelModelKey?: string;
    /** 对话固定或本条消息点名的技能；其余已安装技能由 Agent 按目录自动发现。 */
    pinnedSkillIds?: string[];
    focusNodeIds?: string[];
    focusNodeOmittedCount?: number;
    permissionMode?: AgentPermissionMode;
    contextScope?: string[];
    budget?: { maxCredits?: number; maxGenerationTasks?: number; maxVideoSeconds?: number; maxSteps?: number };
    idempotencyKey: string;
};

// Only Agent admission endpoints have server-side fingerprint/idempotency protection.
// Never apply this policy to arbitrary provider generation POSTs.
async function submitAgentRequest(path: string, input: CreateAgentRunInput) {
    const body = JSON.parse(JSON.stringify(input)) as CreateAgentRunInput;
    const session = captureUserSession();
    for (let attempt = 0; ; attempt++) {
        assertCurrentUserSession(session);
        try {
            const result = await http.post<{ run: AgentRun }>(path, body, { timeout: 15_000 });
            assertCurrentUserSession(session);
            return result;
        } catch (cause) {
            const error = cause as { retryable?: boolean; retryAfterMs?: number };
            if (!error.retryable || attempt >= 2) throw cause;
            const delay = Math.max(500 * 2 ** attempt * (0.75 + Math.random() * 0.5), error.retryAfterMs || 0);
            // Long rate-limit waits return control to the user with the original
            // pending request intact instead of keeping the composer hung.
            if (delay > 10_000) throw cause;
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
    }
}

export async function createAgentRun(input: CreateAgentRunInput) {
    return submitAgentRequest("/agent/runs", { ...input, pinnedSkillIds: hasSkillLibraryAccess() ? input.pinnedSkillIds : [], contextScope: hasSkillLibraryAccess() ? input.contextScope : input.contextScope?.filter((scope) => scope !== "skills") });
}

export async function sendAgentMessage(runId: string, input: CreateAgentRunInput) {
    return submitAgentRequest(`/agent/runs/${encodeURIComponent(runId)}/messages`, {
        ...input,
        pinnedSkillIds: hasSkillLibraryAccess() ? input.pinnedSkillIds : [],
        contextScope: hasSkillLibraryAccess() ? input.contextScope : input.contextScope?.filter((scope) => scope !== "skills"),
    });
}

export function sendAgentInterjection(runId: string, input: { text: string; messageId: string }) {
    return http.post<{ accepted: boolean; pending: number }>(`/agent/runs/${encodeURIComponent(runId)}/interjections`, input, { timeout: 20_000 });
}

export type AgentPageControlObservation = {
    callId: string;
    action: "inspect" | "locate" | "search" | "invoke" | "form" | "navigate";
    message: string;
    controls?: Array<{ label: string; type: string; executable: boolean }>;
};

export function sendAgentPageObservation(runId: string, input: AgentPageControlObservation) {
    return http.post<{ accepted: boolean }>(`/agent/runs/${encodeURIComponent(runId)}/page-observations`, input, { timeout: 15_000 });
}

/** 撤回尚未送达模型的插话；不会停止本轮，也不会取消已提交的生成任务。 */
export function withdrawAgentInterjection(runId: string, messageId: string) {
    return http.delete<{ withdrawn: boolean }>(`/agent/runs/${encodeURIComponent(runId)}/interjections/${encodeURIComponent(messageId)}`, { timeout: 15_000 });
}

export type AgentWebSearchStatus = { providers: string[] };

export type AgentCapabilities = {
    version: number;
    permissionModes: AgentPermissionMode[];
    contextScopes: string[];
    skills: boolean;
    writeTools: boolean;
    capabilitySetVersion?: string;
    capabilitySetHash?: string;
    nodeTypes?: string[];
    stages?: AgentStageInfo[];
    webSearch?: AgentWebSearchStatus;
};

export function getAgentCapabilities() {
    return http.get<AgentCapabilities>("/agent/capabilities", {
        timeout: 15_000,
    });
}

/**
 * 阶段目录的本地镜像：只在能力接口未返回 stages（旧后端）或网络失败时兜底，
 * 让选择器始终可用而不是整块消失。文案与后端 stage 注册表保持一致。
 */
export const AGENT_STAGE_FALLBACK: AgentStageInfo[] = [
    { id: "orchestrator", label: "总控", mission: "理解意图、判断阶段、派发给专精 Agent 并合并结果。", guidelines: [], next: ["script", "storyboard", "image", "video", "voice", "edit", "publish"], toolCount: 0, orchestrator: true },
    { id: "script", label: "剧本 Agent", mission: "把想法或资料变成可拍摄的剧本。", guidelines: [], next: ["storyboard"], toolCount: 0, orchestrator: false },
    { id: "storyboard", label: "分镜 Agent", mission: "把剧本拆成可执行的镜头表。", guidelines: [], next: ["image"], toolCount: 0, orchestrator: false },
    { id: "image", label: "画面 Agent", mission: "按分镜产出关键帧与角色三视图。", guidelines: [], next: ["video"], toolCount: 0, orchestrator: false },
    { id: "video", label: "视频 Agent", mission: "把关键帧变成镜头视频。", guidelines: [], next: ["voice", "edit"], toolCount: 0, orchestrator: false },
    { id: "voice", label: "配音 Agent", mission: "把台词变成配音与音效。", guidelines: [], next: ["edit"], toolCount: 0, orchestrator: false },
    { id: "edit", label: "剪辑 Agent", mission: "把素材串成成片并提交渲染。", guidelines: [], next: ["publish"], toolCount: 0, orchestrator: false },
    { id: "publish", label: "发布 Agent", mission: "成片交付前的规格核对与物料整理。", guidelines: [], next: [], toolCount: 0, orchestrator: false },
];

let agentStageCatalogCache: AgentStageInfo[] | null = null;
let agentStageCatalogPending: Promise<AgentStageInfo[]> | null = null;
let agentCapabilitiesCache: AgentCapabilities | null = null;
let agentCapabilitiesPending: Promise<AgentCapabilities> | null = null;

/** 能力接口的进程内缓存：阶段目录与联网通道状态都来自同一次请求。 */
export function loadAgentCapabilities(): Promise<AgentCapabilities> {
    if (agentCapabilitiesCache) return Promise.resolve(agentCapabilitiesCache);
    if (agentCapabilitiesPending) return agentCapabilitiesPending;
    agentCapabilitiesPending = getAgentCapabilities()
        .then((capabilities) => {
            agentCapabilitiesCache = capabilities;
            return capabilities;
        })
        .finally(() => {
            agentCapabilitiesPending = null;
        });
    return agentCapabilitiesPending;
}

/** 读取链路阶段目录（失败时回退本地镜像，不阻塞首屏）。 */
export function loadAgentStages(): Promise<AgentStageInfo[]> {
    if (agentStageCatalogCache) return Promise.resolve(agentStageCatalogCache);
    if (agentStageCatalogPending) return agentStageCatalogPending;
    agentStageCatalogPending = loadAgentCapabilities()
        .then((capabilities) => {
            const stages = Array.isArray(capabilities.stages) && capabilities.stages.length ? capabilities.stages : AGENT_STAGE_FALLBACK;
            agentStageCatalogCache = stages;
            return stages;
        })
        .catch(() => AGENT_STAGE_FALLBACK)
        .finally(() => {
            agentStageCatalogPending = null;
        });
    return agentStageCatalogPending;
}

/** 把任意历史值归一成一个真实存在的阶段标识，避免下拉框出现空选项。 */
export function resolveAgentStage(id: string | undefined, stages: AgentStageInfo[]): AgentStageId {
    const found = stages.find((item) => item.id === id);
    if (found) return found.id;
    return stages.find((item) => item.orchestrator)?.id ?? "orchestrator";
}

/** 阶段名去掉「 Agent」后缀，用于链路条这种横向空间紧张的位置。 */
export function agentStageShortLabel(info: AgentStageInfo): string {
    return info.label.replace(/\s*Agent$/, "");
}

export function agentStageLabel(id: string | undefined, stages: AgentStageInfo[]): string {
    const found = stages.find((item) => item.id === id);
    return found ? found.label : "总控";
}

export function getAgentProfile(options: { projectId?: string; canvasId?: string; scope?: AgentProfileScope } = {}) {
    const params = new URLSearchParams();
    if (options.projectId) params.set("projectId", options.projectId);
    if (options.canvasId) params.set("canvasId", options.canvasId);
    if (options.scope) params.set("scope", options.scope);
    const query = params.toString();
    return http.get<AgentProfileView>(`/agent/profile${query ? `?${query}` : ""}`, { timeout: 15_000 });
}

export function updateAgentProfile(input: { scope: AgentProfileScope; projectId?: string; canvasId?: string; content: string; revision: number }) {
    return http.patch<AgentProfileView>("/agent/profile", input, { timeout: 15_000 });
}

export function getAgentRun(runId: string, signal?: AbortSignal, options: { sinceSeq?: number; eventLimit?: number; fromStart?: boolean } = {}) {
    return http.get<{ run: AgentRun }>(`/agent/runs/${encodeURIComponent(runId)}`, { signal, params: options });
}

export function listAgentConversations(options: { canvasId: string; before?: string; limit?: number; signal?: AbortSignal }) {
    const { signal, ...params } = options;
    return http.get<{ items: AgentConversationSummary[]; nextCursor?: string }>("/agent/conversations", { signal, params });
}

/** 单个对话的最新轮次摘要，只含控制列；用于判断目录之外的已选对话是否变化。 */
export function getAgentConversation(conversationId: string, signal?: AbortSignal) {
    return http.get<AgentConversationSummary>(`/agent/conversations/${encodeURIComponent(conversationId)}`, { signal });
}

export function listAgentConversationRuns(conversationId: string, options: { after?: string; limit?: number; signal?: AbortSignal } = {}) {
    const { signal, ...params } = options;
    return http.get<{ items: AgentRun[]; nextCursor?: string }>(`/agent/conversations/${encodeURIComponent(conversationId)}/runs`, { signal, params });
}

export function deleteAgentConversation(conversationId: string) {
    return http.delete<{ deleted: boolean }>(`/agent/conversations/${encodeURIComponent(conversationId)}`, { timeout: 20_000 });
}

export function cancelAgentRun(runId: string) {
    return http.post<{ accepted: boolean }>(`/agent/runs/${encodeURIComponent(runId)}/cancel`, undefined, { timeout: 15_000 });
}

export function undoAgentCanvasRun(runId: string, input: { stepId?: string; expectedSnapshotHash: string; reason?: string }, signal?: AbortSignal) {
    return http.post<{ accepted: boolean; snapshotHash: string }>(`/agent/runs/${encodeURIComponent(runId)}/undo`, input, { signal });
}

export async function decideAgentApproval(runId: string, approvalId: string, decision: "approve" | "reject", reason?: string, signal?: AbortSignal, mediaSettings?: AgentMediaSettings) {
    return http.post<{ accepted: boolean }>(`/agent/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(approvalId)}/decision`, { decision, reason: reason?.trim() || undefined, ...(mediaSettings ? { mediaSettings } : {}) }, { signal });
}

export function subscribeAgentEvents(
    runId: string,
    onEvent: (event: AgentEvent) => void,
    options: { after?: number; onError?: (error: unknown) => void; onConnectionChange?: (status: "connecting" | "connected" | "reconnecting" | "disconnected") => void; timeoutMs?: number } = {},
) {
    const controller = new AbortController();
    const session = captureUserSession(true);
    const abortSession = () => controller.abort();
    session.signal.addEventListener("abort", abortSession, { once: true });
    let localSeq = 0;
    let cursor = Number.isSafeInteger(options.after) && (options.after as number) > 0 ? (options.after as number) : 0;
    let lastActiveMessageKey = "";
    let lastStatusKey = "";
    let lastPendingPageObservationKey = "";
    const emit = (type: string, payload: Record<string, unknown>) => {
        if (controller.signal.aborted) return;
        onEvent({ eventId: `${runId}:snapshot:${++localSeq}`, runId, seq: 0, type, payload, localSeq, createdAt: new Date().toISOString() });
    };
    void (async () => {
        let failures = 0;
        while (!controller.signal.aborted) {
            let terminal = false;
            let retryAfterMs = 0;
            const attempt = new AbortController();
            const abortAttempt = () => attempt.abort();
            controller.signal.addEventListener("abort", abortAttempt, { once: true });
            let watchdog: ReturnType<typeof setTimeout>;
            const touch = () => {
                clearTimeout(watchdog);
                watchdog = setTimeout(abortAttempt, options.timeoutMs ?? 45_000);
            };
            touch();
            options.onConnectionChange?.(failures ? "reconnecting" : "connecting");
            try {
                assertCurrentUserSession(session);
                const response = await fetch(`${String(apiBaseURL).replace(/\/+$/, "")}/agent/runs/${encodeURIComponent(runId)}/events?after=${cursor}`, {
                    credentials: "include",
                    signal: attempt.signal,
                    headers: { Accept: "text/event-stream", ...(cursor || failures ? { "Last-Event-ID": String(cursor) } : {}), "X-Canvas-Expected-User": session.scope },
                });
                assertCurrentUserSession(session);
                if (!response.ok) {
                    const error = new AgentStreamError(response.status);
                    const header = response.headers.get("retry-after");
                    if (header) retryAfterMs = Math.max(0, /^\d+(\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()) || 0;
                    if (retryAfterMs > 300_000) {
                        await response.body?.cancel();
                        options.onConnectionChange?.("disconnected");
                        options.onError?.(error);
                        return;
                    }
                    await response.body?.cancel();
                    if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) {
                        options.onConnectionChange?.("disconnected");
                        options.onError?.(error);
                        return;
                    }
                    throw error;
                }
                if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw new AgentStreamError(response.status);
                const reader = response.body.getReader();
                const decoder = new TextDecoder();
                const parser = createTaskTextStreamParser();
                const connectedAt = Date.now();
                touch();
                const cancelReader = () => {
                    void reader.cancel().catch(() => undefined);
                };
                attempt.signal.addEventListener("abort", cancelReader, { once: true });
                try {
                    while (!controller.signal.aborted && !attempt.signal.aborted) {
                        const { value, done } = await reader.read();
                        if (value?.length) touch();
                        consumeTaskTextStream(
                            parser,
                            decoder.decode(value, { stream: !done }),
                            (item) => {
                                assertCurrentUserSession(session);
                                if (controller.signal.aborted) return;
                                if (item.event === "agent_event") {
                                    const event = item.data as AgentEvent;
                                    if (event.runId !== runId || !Number.isSafeInteger(event.seq) || event.seq <= cursor) return;
                                    cursor = event.seq;
                                    failures = 0;
                                    options.onConnectionChange?.("connected");
                                    onEvent({ ...event, localSeq: ++localSeq });
                                } else if (item.event === "run_snapshot") {
                                    const run = item.data as AgentRun;
                                    if (run.id !== runId) return;
                                    options.onConnectionChange?.("connected");
                                    if (run.activeMessage) {
                                        const messageKey = `${run.activeMessage.messageId}\u0000${run.activeMessage.text}`;
                                        if (messageKey !== lastActiveMessageKey) {
                                            lastActiveMessageKey = messageKey;
                                            emit("assistant_message", run.activeMessage);
                                        }
                                    }
                                    const statusPayload = {
                                        status: run.status,
                                        revision: run.revision,
                                        cleanupPending: run.cleanupPending,
                                        failureMessage: run.failureMessage,
                                        skills: run.skills,
                                        spentCredits: run.spentCredits,
                                        step: run.step,
                                        approval: run.approval,
                                        pendingPageObservation: run.pendingPageObservation,
                                    };
                                    const statusKey = JSON.stringify(statusPayload);
                                    if (statusKey !== lastStatusKey) {
                                        lastStatusKey = statusKey;
                                        emit("run_status", statusPayload);
                                    }
                                    const pending = run.pendingPageObservation;
                                    const pendingKey = pending ? `${pending.callId}:${run.revision}` : "";
                                    if (pending && pendingKey !== lastPendingPageObservationKey) {
                                        lastPendingPageObservationKey = pendingKey;
                                        emit("page_observation_retry", {
                                            toolName: pending.tool,
                                            callId: pending.callId,
                                            action: pending.action,
                                            arguments: pending.arguments,
                                            result: pending.result,
                                            text: "正在恢复页面操作",
                                        });
                                    } else if (!pending) {
                                        lastPendingPageObservationKey = "";
                                    }
                                    terminal = !run.cleanupPending && ["completed", "failed", "cancelled", "rejected"].includes(run.status);
                                } else if (item.event === "error") throw new Error("Agent 状态读取失败");
                            },
                            done,
                        );
                        // A repeated initial snapshot is not a healthy connection.
                        // Sustained heartbeat traffic or advancing events reset the budget.
                        if (Date.now() - connectedAt >= 30_000 && value?.length) failures = 0;
                        if (done || terminal) break;
                    }
                } finally {
                    attempt.signal.removeEventListener("abort", cancelReader);
                    await reader.cancel().catch(() => undefined);
                    reader.releaseLock();
                }
                if (terminal) return;
                throw new Error("Agent 连接已中断，运行仍保留，可重新连接");
            } catch (error) {
                // 看门狗只取消当前连接；账号失效或主动退订才终止整个订阅。
                if (isUserSessionInvalidated() || controller.signal.aborted || session.signal.aborted) return;
                if (++failures >= 5) {
                    options.onConnectionChange?.("disconnected");
                    options.onError?.(error);
                    return;
                }
            } finally {
                clearTimeout(watchdog!);
                controller.signal.removeEventListener("abort", abortAttempt);
                attempt.abort();
            }
            options.onConnectionChange?.("reconnecting");
            await new Promise<void>((resolve) => {
                const finish = () => {
                    clearTimeout(timer);
                    controller.signal.removeEventListener("abort", finish);
                    resolve();
                };
                const backoff = Math.min(1000 * 2 ** failures, 15000) * (0.75 + Math.random() * 0.5);
                const timer = setTimeout(finish, Math.max(backoff, Math.min(retryAfterMs, 300_000)));
                controller.signal.addEventListener("abort", finish, { once: true });
                if (controller.signal.aborted) finish();
            });
        }
    })().finally(() => session.signal.removeEventListener("abort", abortSession));
    return () => controller.abort();
}
