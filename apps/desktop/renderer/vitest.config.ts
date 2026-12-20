import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // 组件测试（.tsx）要真渲染 React 组件，必须带 React 插件；
  // 之前只有 include: ["src/**/*.test.ts"]，workspaces.test.tsx 从没跑过。
  plugins: [react()],
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    restoreMocks: true,
  },
});
