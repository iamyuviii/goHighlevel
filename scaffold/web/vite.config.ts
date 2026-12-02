import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const { PORT = '4000' } = loadEnv(mode, fileURLToPath(new URL('../../', import.meta.url)), '');
  const backend = 'http://localhost:' + PORT;
  return {
    plugins: [react()],
    server: {
      port: 5173,
      proxy: {
        '/api': backend,
        '/auth': backend,
        '/healthz': backend,
        '/ws': { target: backend, ws: true },
      },
    },
  };
});
