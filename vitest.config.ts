import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    // Тесты чистой логики main-процесса: без Electron, без сети.
    globals: false,
    reporters: ['default']
  }
})
