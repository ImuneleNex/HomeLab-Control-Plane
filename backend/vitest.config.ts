import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 20000,
    hookTimeout: 30000,
    env: {
      NODE_ENV: 'test',
      DB_DRIVER: 'sqlite',
      SQLITE_PATH: ':memory:',
      ALLOW_REGISTRATION: 'true',
      LOG_LEVEL: 'silent',
      LOG_PRETTY: 'false',
      JWT_SECRET: 'test-secret-test-secret-test-secret!!',
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'admin-test-password',
      ENCRYPTION_KEY: '0000000000000000000000000000000000000000000000000000000000000000',
      METRICS_POLL_INTERVAL_MS: '60000',
      DISCOVERY_SUBNETS: '192.168.1.0/24',
    },
    server: {
      deps: {
        // Vite's pre-bundler tries to resolve every import, including Node
        // builtins. Newer builtins like `node:sqlite` (Node 22.5+) are not in
        // Vite's built-in list, so it fails with "Failed to load url sqlite".
        // Mark them external so Node's own loader handles them at runtime.
        external: ['node:sqlite', /^node:/],
      },
    },
  },
  optimizeDeps: {
    exclude: ['node:sqlite'],
  },
  resolve: {
    alias: [
      // Vite strips `node:` from `node:sqlite` and then can't find a package
      // called "sqlite". Map the bare name back to the builtin so Node's
      // native loader handles it.
      { find: /^sqlite$/, replacement: 'node:sqlite' },
    ],
  },
  ssr: {
    // Belt-and-braces alongside `test.server.deps.external` — covers the SSR
    // transform path vitest uses when test files cross the package boundary.
    external: ['node:sqlite'],
  },
});
