import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5182,
    proxy: {
      '/api': 'http://127.0.0.1:4197',
      '/healthz': 'http://127.0.0.1:4197',
    },
  },
  build: {
    outDir: 'dist/client',
    emptyOutDir: true,
  },
});
