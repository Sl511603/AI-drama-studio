import { create } from "zustand";
import { persist } from "zustand/middleware";

export type ThemeName = "light" | "dark";
/** 用户可选的主题偏好。「system」由操作系统深浅色决定实际生效外观。 */
export type ThemePreference = ThemeName | "system";

type ThemeStore = {
    /** 用户选择的偏好，可能是 system。 */
    preference: ThemePreference;
    /** 实际生效的外观：只有 light / dark，样式与组件统一读它。 */
    theme: ThemeName;
    /** theme 的语义别名，避免把「偏好」和「生效值」混用。 */
    resolvedTheme: ThemeName;
    setTheme: (next: ThemePreference) => void;
};

const SYSTEM_QUERY = "(prefers-color-scheme: dark)";
const VALID_PREFERENCES: ThemePreference[] = ["system", "light", "dark"];

function systemPrefersDark() {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
    return window.matchMedia(SYSTEM_QUERY).matches;
}

/** 偏好 → 生效外观。跟随系统时读系统深浅色，其余原样返回。 */
export function resolveTheme(preference: ThemePreference): ThemeName {
    if (preference === "system") return systemPrefersDark() ? "dark" : "light";
    return preference;
}

export const useThemeStore = create<ThemeStore>()(
    persist(
        (set) => ({
            // 默认用黑底白字；「跟随系统」在设置里可切换。
            preference: "dark",
            theme: resolveTheme("dark"),
            resolvedTheme: resolveTheme("dark"),
            // 写入前校验：非法偏好直接忽略，防止 syncRemoteUserData 等路径绕过 merge 写入坏值
            setTheme: (next) =>
                set((state) => {
                    if (!VALID_PREFERENCES.includes(next)) return state;
                    const theme = resolveTheme(next);
                    return { ...state, preference: next, theme, resolvedTheme: theme };
                }),
        }),
        {
            name: "yingce:theme_store",
            partialize: (state) => ({ preference: state.preference }),
            // 旧版本只持久化 theme（light/dark），迁移成同名偏好；缺失时默认跟随系统。
            merge: (persisted, current) => {
                const stored = (persisted || {}) as { preference?: unknown; theme?: unknown };
                const preference = VALID_PREFERENCES.includes(stored.preference as ThemePreference)
                    ? (stored.preference as ThemePreference)
                    : stored.theme === "light" || stored.theme === "dark"
                      ? (stored.theme as ThemeName)
                      : "dark";
                const theme = resolveTheme(preference);
                return { ...current, preference, theme, resolvedTheme: theme };
            },
        },
    ),
);

// 跟随系统时必须响应系统深浅色切换（macOS / Windows 定时切换日/夜间主题）。
if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    window.matchMedia(SYSTEM_QUERY).addEventListener("change", () => {
        const { preference, setTheme } = useThemeStore.getState();
        if (preference === "system") setTheme("system");
    });
}
