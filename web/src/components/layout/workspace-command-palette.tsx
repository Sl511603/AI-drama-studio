import { Bot, Clapperboard, Command, Home, Images, Layers3, Loader2, Plus, Search, Sparkles, X } from "lucide-react";
import { useGlobalAgentStore } from "@/stores/use-global-agent-store";
import { useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { useNavigate } from "react-router";

import { navigationTools } from "@/constant/navigation-tools";
import { Kbd } from "@/components/ui/base/kbd";
import { cn } from "@/lib/utils";
import { openWorkspaceWallet } from "@/lib/workspace-wallet";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { workspacePath } from "@/lib/workspace-routes";
import { useUserStore } from "@/stores/use-user-store";
import { useSkillLibraryAccess } from "@/lib/skill-access";
import { useTranslation } from "react-i18next";
import { useWorkspaceSearch } from "./use-workspace-search";

type PaletteIcon = ComponentType<{ className?: string; strokeWidth?: number }>;

type PaletteRow = {
    id: string;
    title: string;
    hint?: string;
    icon: PaletteIcon;
    to?: string;
    run?: () => void;
};

type PaletteGroup = {
    id: string;
    label?: string;
    rows: PaletteRow[];
};

/** 顶栏搜索 / ⌘K 命令面板：空关键字列页面入口，有关键字时并行检索画布、作品、素材与技能。 */
export function WorkspaceCommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
    const navigate = useNavigate();
    const features = useUserStore((state) => state.features);
    const canUseSkills = useSkillLibraryAccess();
    const [query, setQuery] = useState("");
    const [highlight, setHighlight] = useState(0);
    const inputRef = useRef<HTMLInputElement>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const { t, i18n } = useTranslation();
    // 输入时按 180ms 防抖再发请求，避免每个按键都打四条接口。
    const debouncedQuery = useDebouncedValue(query.trim(), 180);
    const searching = debouncedQuery.length > 0;
    const search = useWorkspaceSearch(debouncedQuery, open, features.shortDramaEnabled);

    const pageRows = useMemo<PaletteRow[]>(() => {
        const toolEntry = (slug: string, to?: string): PaletteRow => {
            const tool = navigationTools.find((item) => item.slug === slug);
            return { id: slug, title: tool ? t(tool.labelKey) : slug, icon: tool?.icon ?? Home, to };
        };
        return [
            { id: "home", title: t("shell.palette.home"), icon: Home, to: workspacePath("/") },
            ...(features.shortDramaEnabled ? [toolEntry("projects", workspacePath("/projects"))] : []),
            toolEntry("canvas", workspacePath("/canvas")),
            ...(features.taskCenterEnabled ? [toolEntry("tasks", workspacePath("/tasks"))] : []),
            toolEntry("assets", workspacePath("/assets")),
            ...(canUseSkills ? [toolEntry("skills", workspacePath("/skills"))] : []),
            ...(features.creditsEnabled ? [{ ...toolEntry("wallet"), run: () => openWorkspaceWallet() }] : []),
            toolEntry("settings", workspacePath("/settings")),
            // 与 ⌘/Ctrl+J 相同：打开平台 Agent 面板。
            { id: "agent", title: t("shell.palette.agent"), icon: Bot, run: () => useGlobalAgentStore.getState().openAgent() },
        ];
    }, [features, t, i18n.language, canUseSkills]);

    const actionRows = useMemo<PaletteRow[]>(() => {
        if (!features.shortDramaEnabled) {
            return [{ id: "new-canvas", title: t("shell.palette.actionNewCanvas"), icon: Plus, to: workspacePath("/canvas?mode=new") }];
        }
        return [
            { id: "new-canvas", title: t("shell.palette.actionNewCanvas"), icon: Plus, to: workspacePath("/canvas?mode=new") },
            { id: "new-project", title: t("shell.palette.actionNewProject"), icon: Clapperboard, to: workspacePath("/projects/new") },
        ];
    }, [features.shortDramaEnabled, t]);

    const groups = useMemo<PaletteGroup[]>(() => {
        const keyword = query.trim().toLowerCase();
        if (!keyword) {
            return [
                { id: "actions", label: t("shell.palette.group.actions"), rows: actionRows },
                { id: "pages", label: t("shell.palette.group.pages"), rows: pageRows },
            ];
        }
        const matchedPages = pageRows.filter((row) => row.title.toLowerCase().includes(keyword));
        const contentGroups: PaletteGroup[] = [
            {
                id: "canvas",
                label: t("shell.palette.group.canvases"),
                rows: search.canvases.map((item) => ({
                    id: `canvas-${item.id}`,
                    title: item.title || t("shell.palette.untitled"),
                    hint: t("shell.palette.hintNodes", { count: item.nodeCount }),
                    icon: Layers3,
                    to: workspacePath(`/canvas/${encodeURIComponent(item.id)}`),
                })),
            },
            {
                id: "project",
                label: t("shell.palette.group.projects"),
                rows: search.dramas.map((item) => ({
                    id: `project-${item.project.id}`,
                    title: item.project.name,
                    hint: t("shell.palette.hintUnits", { count: item.episodeCount }),
                    icon: Clapperboard,
                    to: workspacePath(`/projects/${encodeURIComponent(item.project.id)}`),
                })),
            },
            {
                id: "asset",
                label: t("shell.palette.group.assets"),
                rows: search.assets.map((item) => ({
                    id: `asset-${item.id}`,
                    title: item.title || t("shell.palette.untitled"),
                    hint: t(`library.assets.kind.${item.kind}`, { defaultValue: item.kind }),
                    icon: Images,
                    // 素材没有单独详情路由，带关键字跳到素材库让用户直接看到筛选结果。
                    to: `${workspacePath("/assets")}?q=${encodeURIComponent(item.title || "")}`,
                })),
            },
            {
                id: "skill",
                label: t("shell.palette.group.skills"),
                rows: search.skills.map((item) => ({
                    id: `skill-${item.skillId}`,
                    title: item.skillName,
                    hint: `v${item.version}`,
                    icon: Sparkles,
                    to: `${workspacePath("/skills")}?q=${encodeURIComponent(item.skillName)}`,
                })),
            },
        ];
        return [...contentGroups.filter((group) => group.rows.length > 0), ...(matchedPages.length ? [{ id: "pages", label: t("shell.palette.group.pages"), rows: matchedPages }] : [])];
    }, [actionRows, pageRows, query, search.assets, search.canvases, search.dramas, search.skills, t]);

    // 键盘导航在“所有分组拍平后的行”上移动，渲染时再把全局序号映射回组内位置。
    const flatRows = useMemo(() => groups.flatMap((group) => group.rows), [groups]);

    const activate = (row: PaletteRow) => {
        onClose();
        if (row.run) {
            row.run();
            return;
        }
        if (row.to) navigate(row.to);
    };

    useEffect(() => {
        if (open) {
            setQuery("");
            window.setTimeout(() => inputRef.current?.focus(), 20);
        }
    }, [open]);

    useEffect(() => {
        setHighlight(0);
    }, [flatRows.length, open, searching]);

    // 搜索结果异步刷新后行数可能变少，把游标收回到有效范围，避免 Enter 落在空行上。
    useEffect(() => {
        setHighlight((index) => (index > flatRows.length - 1 ? Math.max(flatRows.length - 1, 0) : index));
    }, [flatRows.length]);

    // 方向键移动时把当前行滚进可视区，长列表里不会出现“选中了却看不到”的情况。
    useEffect(() => {
        listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    }, [highlight]);

    useEffect(() => {
        if (!open) return;
        const handler = (event: KeyboardEvent) => {
            // 中文输入法组字时的回车/方向键属于候选词操作，不能拿来选中条目。
            if (event.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape") {
                event.preventDefault();
                onClose();
                return;
            }
            if (event.key === "ArrowDown") {
                event.preventDefault();
                setHighlight((index) => Math.min(index + 1, Math.max(flatRows.length - 1, 0)));
                return;
            }
            if (event.key === "ArrowUp") {
                event.preventDefault();
                setHighlight((index) => Math.max(index - 1, 0));
                return;
            }
            if (event.key === "Enter" && flatRows[highlight]) {
                event.preventDefault();
                activate(flatRows[highlight]);
            }
        };
        window.addEventListener("keydown", handler);
        return () => window.removeEventListener("keydown", handler);
    }, [flatRows, highlight, onClose, open]);

    if (!open) return null;

    let rowIndex = -1;
    const showLoading = searching && search.loading && flatRows.length === 0;

    return (
        <div className="absolute inset-0 z-50 flex items-start justify-center bg-background/40 px-4 pt-28 backdrop-blur-sm lg:pt-32">
            <div className="absolute inset-0" onClick={onClose} />
            <div className="relative w-full max-w-xl overflow-hidden rounded-xl border border-[var(--workspace-border)] bg-[var(--workspace-surface-strong)] shadow-2xl animate-in fade-in zoom-in-95 duration-200">
                <div className="p-3 pb-2">
                    <div className="flex h-10 items-center gap-2 rounded-[var(--r-md)] border border-[var(--workspace-border)] bg-foreground/5 px-3 transition-colors hover:border-[var(--workspace-border-strong)] focus-within:border-[var(--workspace-border-strong)] focus-within:bg-foreground/[.06]">
                        {searching && search.loading ? (
                            <Loader2 className="size-4 shrink-0 animate-spin text-foreground/45" strokeWidth={1.6} />
                        ) : (
                            <Search className="size-4 shrink-0 text-foreground/45" strokeWidth={1.6} />
                        )}
                        <input
                            ref={inputRef}
                            value={query}
                            onChange={(event) => setQuery(event.target.value)}
                            className="min-w-0 flex-1 bg-transparent text-[var(--fs-body)] outline-none placeholder:text-foreground/45"
                            placeholder={t("shell.palette.placeholder")}
                            aria-label={t("shell.palette.placeholder")}
                        />
                        <Kbd onClick={onClose} className="hidden shrink-0 cursor-pointer transition-colors hover:bg-surface-hover hover:text-foreground sm:inline-flex">
                            ⌘K
                        </Kbd>
                        <button type="button" onClick={onClose} className="ml-0.5 shrink-0 rounded-md p-1 text-foreground/50 transition-colors hover:bg-surface-hover hover:text-foreground" aria-label={t("shell.palette.close")}>
                            <X className="size-4" strokeWidth={1.6} />
                        </button>
                    </div>
                </div>

                <div ref={listRef} className="max-h-[22rem] overflow-y-auto p-2" role="listbox" aria-label={t("shell.palette.placeholder")}>
                    {showLoading ? (
                        <div className="flex items-center justify-center gap-2 py-8 text-[var(--fs-caption)] font-medium text-foreground/55">
                            <Loader2 className="size-3.5 animate-spin" strokeWidth={1.8} />
                            {t("shell.palette.searching")}
                        </div>
                    ) : flatRows.length ? (
                        <div className="flex flex-col gap-1.5">
                            {groups.map((group) => (
                                <div key={group.id}>
                                    {group.label ? <p className="px-3 pb-1 pt-1 text-[var(--fs-caption)] font-medium text-foreground/42">{group.label}</p> : null}
                                    <ul className="flex flex-col gap-0.5">
                                        {group.rows.map((row) => {
                                            rowIndex += 1;
                                            const index = rowIndex;
                                            const Icon = row.icon;
                                            const active = index === highlight;
                                            return (
                                                <li key={row.id}>
                                                    <button
                                                        type="button"
                                                        role="option"
                                                        aria-selected={active}
                                                        onMouseEnter={() => setHighlight(index)}
                                                        onClick={() => activate(row)}
                                                        className={cn(
                                                            "flex w-full items-center gap-2 rounded-[var(--r-sm)] px-3 py-2 text-left text-[var(--fs-body)] transition-colors",
                                                            active ? "bg-surface-hover text-foreground" : "text-foreground/65",
                                                        )}
                                                    >
                                                        <Icon className={cn("size-4 shrink-0", active ? "text-foreground" : "text-foreground/55")} strokeWidth={1.6} />
                                                        <span className="min-w-0 flex-1 truncate">{row.title}</span>
                                                        {row.hint ? <span className="shrink-0 text-[var(--fs-caption)] text-foreground/45">{row.hint}</span> : null}
                                                    </button>
                                                </li>
                                            );
                                        })}
                                    </ul>
                                </div>
                            ))}
                        </div>
                    ) : (
                        <div className="flex flex-col items-center justify-center py-8">
                            <Command className="mb-2 size-6 text-foreground/30" strokeWidth={1.5} />
                            <p className="text-[var(--fs-caption)] font-medium text-foreground/55">{t("shell.palette.empty", { query })}</p>
                        </div>
                    )}
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-[var(--workspace-border)] px-3 py-2 text-[var(--fs-caption)] text-foreground/42">
                    <span>{t("shell.palette.footerHint")}</span>
                    {searching ? <span>{t("shell.palette.resultCount", { count: flatRows.length })}</span> : null}
                </div>
            </div>
        </div>
    );
}
