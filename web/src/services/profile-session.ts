import { invalidateAuthSessionCache } from "@/services/api/auth";
import { getUserProfile } from "@/services/api/profile";
import { useUserStore } from "@/stores/use-user-store";

export async function loadProfileSession(userId: string | undefined, signal: AbortSignal) {
    const profile = await getUserProfile(signal);
    // 资料页所有分区都依赖 profile.user；骨架残缺时给出可重试的错误，不在渲染处读 undefined 崩整页。
    if (!profile?.user) throw new Error("用户资料不完整，请刷新重试");
    if (!signal.aborted && useUserStore.getState().user?.id === userId && profile.user.id === userId) {
        invalidateAuthSessionCache();
        useUserStore.getState().setUser(profile.user);
    }
    return profile;
}
