import { cp, mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const source = resolve(root, '../moe-buddy-workbench/dist');
const target = resolve(root, 'dist/workbench');
await mkdir(resolve(root, 'dist'), { recursive: true });
await rm(target, { recursive: true, force: true });
await cp(source, target, { recursive: true });
