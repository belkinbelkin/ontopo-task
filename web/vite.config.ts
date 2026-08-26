import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 3000,
    // In local dev the API runs on 4000; proxying keeps the browser on one
    // origin so there is no CORS surprise between dev and the built image.
    proxy: {
      '/api': { target: process.env.API_ORIGIN ?? 'http://localhost:4000', changeOrigin: true },
    },
  },
});
