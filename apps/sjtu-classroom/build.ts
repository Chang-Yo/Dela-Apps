import { build } from 'vite';
import { builtinModules } from 'node:module';
import { resolve } from 'node:path';
import { copyFile } from 'node:fs/promises';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
await build({
  configFile: false,
  envDir: false,
  build: {
    target: 'node24',
    outDir: 'dist',
    license: { fileName: 'server-licenses.txt' },
    emptyOutDir: true,
    lib: { entry: 'src/server/index.ts', formats: ['cjs'], fileName: () => 'server.cjs' },
    rolldownOptions: {
      platform: 'node',
      external: [...builtinModules, /^node:/],
      output: { codeSplitting: false },
    },
  },
});
await build({
  configFile: false,
  envDir: false,
  root: 'src/view',
  base: './',
  plugins: [react(), tailwindcss()],
  build: {
    outDir: resolve('dist/view'),
    emptyOutDir: true,
    target: 'es2023',
    license: { fileName: 'view-licenses.txt' },
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react', test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
          ],
        },
      },
    },
  },
});
await copyFile('../../LICENSE', 'dist/LICENSE.txt');
await copyFile('../../LICENSES/beautiful-ui.txt', 'dist/beautiful-ui.txt');
