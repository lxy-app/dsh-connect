import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

export default defineConfig({
  main: {
    build: { outDir: 'dist/main' },
  },
  preload: {
    build: {
      outDir: 'dist/preload',
      rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs' } },
    },
  },
  renderer: {
    // Brand tiles are a few KB each; inlining keeps them out of the dsh-shell:// file handler.
    build: { outDir: 'dist/renderer', assetsInlineLimit: 16 * 1024 },
    plugins: [react()],
  },
})
