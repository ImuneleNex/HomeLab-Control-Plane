import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The UI is served behind the backend (reverse proxy or the same origin).
// In development the backend runs on :8080 and the UI on :5173 with a proxy
// so API calls are same-origin — no CORS headaches.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    host: '0.0.0.0',
    proxy: {
      '/api': {
        target: process.env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
      '/api/ws': {
        target: process.env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:8080',
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
