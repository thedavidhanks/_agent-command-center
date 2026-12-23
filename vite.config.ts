// Vite serves the front end on 5173 in development and proxies the API and the
// WebSocket to the development server (CLAUDE.md, "Ports"; spec section 6.17).
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const apiPort = Number(process.env.ACC_PORT ?? (process.env.ACC_INSTANCE === 'daily' ? 4317 : 4318));
const target = `http://127.0.0.1:${apiPort}`;

export default defineConfig({
  root: fileURLToPath(new URL('./src/web', import.meta.url)),
  plugins: [react()],
  build: {
    outDir: fileURLToPath(new URL('./dist/web', import.meta.url)),
    emptyOutDir: true,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      // ws: true carries the browser terminal's WebSocket at /api/terminal/ws (milestone M21).
      '/api': { target, ws: true },
      '/ws': { target: target.replace('http', 'ws'), ws: true },
    },
  },
});
