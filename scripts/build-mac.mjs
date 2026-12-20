import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const dist = path.join(root, 'dist');
fs.rmSync(path.join(dist, 'mac-arm64'), { recursive: true, force: true });

const builder = path.join(root, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js');
const r = spawnSync(process.execPath, [builder, '--mac', 'dir', '--arm64'], { cwd: root, stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: '' } });
if (r.status !== 0) process.exit(r.status || 1);

const app = path.join(dist, 'mac-arm64', '指间轻转.app');
const sign = spawnSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
if (sign.status !== 0) process.exit(sign.status || 1);

const zip = path.join(dist, `zhijian-${pkg.version}-macos-arm64.zip`);
fs.rmSync(zip, { force: true });
const ditto = spawnSync('ditto', ['-c', '-k', '--keepParent', app, zip], { stdio: 'inherit' });
if (ditto.status !== 0) process.exit(ditto.status || 1);
console.log('built', zip);
