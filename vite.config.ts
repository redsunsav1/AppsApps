import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'sales-office-dev-route',
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          if (req.url === '/sales-office') req.url = '/sales-office.html';
          next();
        });
      },
    },
  ],
  build: {
    outDir: 'dist',
    rollupOptions: { input: { app: 'index.html', sales: 'sales-office.html' } },
  },
  server: {
    proxy: {
      '/api': 'http://localhost:3000',
    },
  },
});
