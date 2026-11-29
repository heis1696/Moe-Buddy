import { create } from "zustand";
import { persist } from "zustand/middleware";

export type ThemeName = "light" | "dark";

type ThemeStore = {
    theme: ThemeName;
    setTheme: (theme: ThemeName) => void;
};

// 缺省跟随系统深浅色；持久化键与 index.html 内联脚本保持一致。
const prefersDark = typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-color-scheme: dark)").matches);

export const useThemeStore = create<ThemeStore>()(
    persist(
        (set) => ({
            theme: prefersDark ? "dark" : "light",
            setTheme: (theme) => set({ theme }),
        }),
        { name: "moe-workbench:theme" },
    ),
);
