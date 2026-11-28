import { defineConfig } from 'vitest/config'
import { resolve } from 'path'

export default defineConfig({
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src/renderer/src'),
      '@shared': resolve(__dirname, 'src/shared')
    }
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/renderer/src/lib/**/*.ts'],
      // Deliberately below the current baseline so CI stays green; ratchet up
      // as more lib helpers gain dedicated tests.
      thresholds: {
        lines: 45,
        functions: 40,
        branches: 55,
        statements: 45
      }
    }
  }
})
