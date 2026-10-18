import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 3000,
    proxy: {
      '/api-av1': {
        target: 'https://animeav1.com',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api-av1/, ''),
        headers: {
          'Origin': 'https://animeav1.com',
          'Referer': 'https://animeav1.com/'
        }
      },
      '/api-jkanime': {
        target: 'https://jkanime.net',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api-jkanime/, ''),
        headers: {
          'Origin': 'https://jkanime.net',
          'Referer': 'https://jkanime.net/'
        }
      }
    }
  }
});
