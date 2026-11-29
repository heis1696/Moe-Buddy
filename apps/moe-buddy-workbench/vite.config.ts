import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
    // 相对子路径：产物由 Vue 外壳复制到 dist/workbench/ 后以本地 iframe 装载（W2a 契约）。
    base: "./",
    plugins: [react()],
    resolve: {
        // `@/` 保留给上游裁剪模块，映射关系见 README「复用模块清单」。
        alias: { "@": resolve(root, "src/upstream") },
    },
    test: {
        environment: "node",
        include: ["src/**/*.test.ts", "tests/**/*.test.{ts,tsx}"],
    },
});
