import { keepPreviousData, useQuery } from "@tanstack/react-query";

import { useSkillLibraryAccess } from "@/lib/skill-access";
import { listDramas, type DramaListItem } from "@/services/api/drama";
import { listSkills, type Skill } from "@/services/api/skills";
import { listRemoteAssetsPage, listRemoteCanvasProjectsPage, type CanvasLibrarySummary } from "@/services/api/user-data";
import type { Asset } from "@/stores/use-asset-store";

const PALETTE_PAGE_SIZE = 6;

export type WorkspaceSearchResult = {
    canvases: CanvasLibrarySummary[];
    dramas: DramaListItem[];
    assets: Asset[];
    skills: Skill[];
    loading: boolean;
};

/**
 * ⌘K 命令面板的全局搜索数据源：空关键字不发起请求，四类资源各自独立取前几条。
 * 任一接口失败都只把该组降级为空，不影响其它分组和页面入口，避免面板整体卡在错误态。
 */
export function useWorkspaceSearch(keyword: string, enabled: boolean, shortDramaEnabled: boolean): WorkspaceSearchResult {
    const canUseSkills = useSkillLibraryAccess();
    const query = keyword.trim();
    const active = enabled && query.length > 0;

    const canvasesQuery = useQuery({
        queryKey: ["palette-search", "canvas-projects", query],
        queryFn: ({ signal }) => listRemoteCanvasProjectsPage({ page: 1, pageSize: PALETTE_PAGE_SIZE, query, signal }),
        enabled: active,
        placeholderData: keepPreviousData,
        staleTime: 30_000,
    });

    // 作品和作品列表页共用同一个接口，服务端支持关键字检索，不必再拉全量本地过滤。
    const dramasQuery = useQuery({
        queryKey: ["palette-search", "dramas", query],
        queryFn: ({ signal }) => listDramas({ page: 1, pageSize: PALETTE_PAGE_SIZE, q: query }, signal),
        enabled: active && shortDramaEnabled,
        placeholderData: keepPreviousData,
        staleTime: 30_000,
    });

    const assetsQuery = useQuery({
        queryKey: ["palette-search", "assets", query],
        queryFn: ({ signal }) => listRemoteAssetsPage({ page: 1, pageSize: PALETTE_PAGE_SIZE, query, signal }),
        enabled: active,
        placeholderData: keepPreviousData,
        staleTime: 30_000,
    });

    const skillsQuery = useQuery({
        queryKey: ["palette-search", "skills", query],
        queryFn: ({ signal }) => listSkills({ page: 1, pageSize: PALETTE_PAGE_SIZE, search: query }, signal),
        enabled: active && canUseSkills,
        placeholderData: keepPreviousData,
        staleTime: 30_000,
    });

    return {
        canvases: canvasesQuery.data?.projects ?? [],
        dramas: shortDramaEnabled ? (dramasQuery.data?.items ?? []) : [],
        assets: assetsQuery.data?.assets ?? [],
        skills: skillsQuery.data?.skills ?? [],
        loading: active && (canvasesQuery.isFetching || assetsQuery.isFetching || skillsQuery.isFetching || (shortDramaEnabled && dramasQuery.isFetching)),
    };
}
