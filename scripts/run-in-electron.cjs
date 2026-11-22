// Kjør et script med Electron sin Node-ABI (NODE_MODULE_VERSION 140),
// slik at native moduler som better-sqlite3 lastes riktig.
const { spawnSync } = require('child_process');
const path = require('path');

const root = path.join(__dirname, '..');
const electronBin = path.join(root, 'node_modules', '.bin', 'electron');
const target = process.argv[2];

if (!target) {
  console.error('Bruk: node scripts/run-in-electron.cjs <script.cjs> [args...]');
  process.exit(2);
}

const res = spawnSync(electronBin, [target, ...process.argv.slice(3)], {
  stdio: 'inherit',
  cwd: root,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
});

if (res.error) {
  console.error('Spawn feilet:', res.error.message);
  process.exit(1);
}
process.exit(res.status === null ? 1 : res.status);
