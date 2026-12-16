import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    // 避免 Windows 上 Vite 监听到 Rust 构建产物（exe 被占用会 EBUSY 崩溃）
    watch: {
      ignored: ["**/src-tauri/**", "**/dist/**"],
    },
  },
});
