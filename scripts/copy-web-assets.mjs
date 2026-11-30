import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..');
const webOutDir = resolve(repoRoot, 'dist/web');
const vendorOutDir = resolve(webOutDir, 'vendor');

await mkdir(vendorOutDir, { recursive: true });
await Promise.all([
  copyFile(resolve(repoRoot, 'src/web/index.html'), resolve(webOutDir, 'index.html')),
  copyFile(resolve(repoRoot, 'src/web/styles.css'), resolve(webOutDir, 'styles.css')),
  copyFile(
    resolve(repoRoot, 'node_modules/hls.js/dist/hls.min.js'),
    resolve(vendorOutDir, 'hls.min.js'),
  ),
]);
