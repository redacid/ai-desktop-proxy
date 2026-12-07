import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

const shared = { '@shared': resolve(__dirname, 'src/shared') }

export default defineConfig({
  main: {
    resolve: { alias: shared },
    // headless.js is the server build (plain Node, no Electron) for the container image.
    build: { rollupOptions: { input: { index: resolve(__dirname, 'src/main/index.ts'), headless: resolve(__dirname, 'src/main/headless.ts') } } }
  },
  preload: { resolve: { alias: shared } },
  renderer: { resolve: { alias: shared }, plugins: [react()] }
})
