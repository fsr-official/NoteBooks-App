import type { CapacitorConfig } from "@capacitor/core";

const config: CapacitorConfig = {
  appId: "org.notebooks.app",
  appName: "NoteBooks",
  // Shared web bundle produced by `pnpm build:web` (Vite, src/web/).
  // Electron keeps serving the pinned Client export under app://notebooks;
  // Capacitor loads this web bundle natively on iOS/Android.
  webDir: "dist/web",
  // The native Capacitor projects added via `pnpm cap:add:ios` / `cap:add:android`
  // ship their own web runtime, so the runtime is not bundled into the www output.
  bundledWebRuntime: false,
};

export default config;
