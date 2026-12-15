import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// process.cwd() is the NoteBooks-App package root when scripts run via pnpm.
// root   -> src/web   (index.html + main.tsx live here)
// outDir -> dist/web  (Capacitor webDir target; consumed by capacitor.config.ts)
export default defineConfig({
  root: path.resolve(process.cwd(), "src/web"),
  build: {
    outDir: path.resolve(process.cwd(), "dist/web"),
    emptyOutDir: true,
  },
  plugins: [react()],
});
