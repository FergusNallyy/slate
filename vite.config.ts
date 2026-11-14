import { defineConfig } from 'vite';
import { fileURLToPath, URL } from 'node:url';

export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: { port: 5190, strictPort: false },
  clearScreen: false,
  build: { target: 'es2022', sourcemap: true },
});
