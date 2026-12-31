import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vitest/config';

// Tauri sets this for the commands it runs before a build.
const isDesktopBuild = Boolean(process.env.TAURI_ENV_PLATFORM);

export default defineConfig(() => {
  return {
    // Keep Vite 6's browser floor when upgrading the bundler.
    build: { target: ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14'] },
    assetsInclude: ['**/*.wgsl'],
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: [
        { find: '@', replacement: path.resolve(import.meta.dirname, '.') },
        ...(isDesktopBuild ? [{ find: /^\.\/rawReader$/, replacement: path.resolve(import.meta.dirname, 'src/utils/rawReaderDesktop.ts') }] : []),
      ],
    },
    server: {
      strictPort: true,
      hmr: process.env.DISABLE_HMR !== 'true',
    },
    test: {
      environment: 'jsdom',
      setupFiles: './vitest.setup.ts',
      // Local experiments and private scans.
      exclude: ['**/node_modules/**', '**/dist/**', 'target/**', 'Resources/**'],
    },
  };
});
