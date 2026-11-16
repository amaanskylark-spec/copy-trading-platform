import { defineConfig } from 'tsup';

/**
 * Production bundle. Workspace packages (@ct/*) ship TypeScript source, so they are bundled in;
 * third-party packages stay external and are resolved from node_modules at runtime.
 */
export default defineConfig({
  entry: ['src/worker.ts', 'src/market-worker.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node20',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  noExternal: [/^@ct\//],
  external: ['@prisma/client', '.prisma/client', 'bcrypt'],
  // Bundled CommonJS dependencies call require(); provide it inside the ESM bundle.
  banner: { js: "import { createRequire as __ctCreateRequire } from 'node:module'; const require = __ctCreateRequire(import.meta.url);" },
});
