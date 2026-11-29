#!/usr/bin/env node
// Generate and verify the third-party license notice shipped in the Windows
// portable package.
//
// Scope:
// - Rust: runtime dependencies reachable from apps/moe-buddy-tauri/src-tauri
//   for x86_64-pc-windows-msvc. Build-only dependencies are not distributed and
//   are reported separately. Workspace crates are first-party and excluded.
// - npm: production dependency closures of the two bundled frontends
//   (apps/moe-buddy-tauri and apps/moe-buddy-workbench). Dev dependencies are
//   not distributed.
//
// The checked-in canonical texts in license-texts.mjs are used only when an
// upstream package omits its own license file. Everything else is reproduced
// from the upstream license files found in the local Cargo registry cache or
// node_modules.
//
// Usage:
//   node scripts/third-party-notices.mjs generate --out <file> [--inventory <json>]
//   node scripts/third-party-notices.mjs verify --package <dir> [--zip <file>] [--evidence <json>]
//
// Both modes are offline: cargo metadata runs with --locked --offline.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { canonicalLicenseTexts } from './license-texts.mjs';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const defaultManifest = 'apps/moe-buddy-tauri/src-tauri/Cargo.toml';
const defaultNpmDirs = ['apps/moe-buddy-tauri', 'apps/moe-buddy-workbench'];
const cargoTarget = 'x86_64-pc-windows-msvc';

const allowedLicenses = new Set([
    'MIT',
    'MIT-0',
    'Apache-2.0',
    'BSD-2-Clause',
    'BSD-3-Clause',
    'ISC',
    'Zlib',
    'Unicode-3.0',
    'MPL-2.0',
    'CC0-1.0',
    'Unlicense',
    '0BSD',
]);
const allowedExceptions = new Set(['LLVM-exception']);
const copyrightRequired = new Set(['MIT', 'MIT-0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'Zlib', '0BSD']);

function usage(message) {
    if (message) console.error(message);
    console.error('usage: node scripts/third-party-notices.mjs generate --out <file> [--inventory <json>]');
    console.error('       node scripts/third-party-notices.mjs verify --package <dir> [--zip <file>] [--evidence <json>]');
    process.exit(2);
}

function parseArgs(argv) {
    const [mode, ...rest] = argv;
    if (!mode || !['generate', 'verify'].includes(mode)) usage('unknown or missing mode');
    const options = { mode };
    for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i];
        const value = () => {
            const next = rest[i + 1];
            if (!next || next.startsWith('--')) usage(`missing value for ${arg}`);
            i += 1;
            return next;
        };
        if (arg === '--out') options.out = value();
        else if (arg === '--inventory') options.inventory = value();
        else if (arg === '--package') options.package = value();
        else if (arg === '--zip') options.zip = value();
        else if (arg === '--evidence') options.evidence = value();
        else if (arg === '--manifest') options.manifest = value();
        else if (arg === '--npm-dir') (options.npmDirs ??= []).push(value());
        else usage(`unknown option ${arg}`);
    }
    if (options.mode === 'generate' && !options.out) usage('generate requires --out');
    if (options.mode === 'verify' && !options.package) usage('verify requires --package');
    return options;
}

function sha256(value) {
    return createHash('sha256').update(value).digest('hex');
}

function normalizeText(value) {
    return value
        .replace(/^\uFEFF/, '')
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((line) => line.replace(/[ \t]+$/u, ''))
        .join('\n')
        .replace(/\n+$/u, '') + '\n';
}

function relativeToRepo(file) {
    const relative = path.relative(repoRoot, file);
    return relative.startsWith('..') ? file : relative.split(path.sep).join('/');
}

function cargoExecutable() {
    if (process.env.CARGO) return process.env.CARGO;
    const home = process.env.USERPROFILE || os.homedir();
    const candidate = path.join(home, '.cargo', 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo');
    return fs.existsSync(candidate) ? candidate : 'cargo';
}

function readCargoMetadata(manifest) {
    const raw = execFileSync(
        cargoExecutable(),
        ['metadata', '--format-version', '1', '--locked', '--offline', '--filter-platform', cargoTarget, '--manifest-path', manifest],
        { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return JSON.parse(raw);
}

function gitInfo() {
    try {
        const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
        const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: repoRoot, encoding: 'utf8' }).trim();
        return { commit, dirty: status.length > 0 };
    } catch {
        return { commit: 'unknown', dirty: null };
    }
}

function parseLicenseExpression(expression) {
    if (!expression || !expression.trim()) throw new Error('missing license metadata');
    const normalized = expression.replace(/\s*\/\s*/g, ' OR ');
    const tokens = normalized.match(/[A-Za-z0-9][A-Za-z0-9.+-]*/g) ?? [];
    const ids = [];
    for (const token of tokens) {
        if (['AND', 'OR', 'WITH'].includes(token)) continue;
        if (allowedExceptions.has(token)) continue;
        if (!ids.includes(token)) ids.push(token);
    }
    if (ids.length === 0) throw new Error(`cannot parse license expression: ${expression}`);
    return ids;
}

function licenseIdsOf(component) {
    return parseLicenseExpression(component.license);
}

function registryRoots() {
    const home = process.env.CARGO_HOME || path.join(process.env.USERPROFILE || os.homedir(), '.cargo');
    const sourceRoot = path.join(home, 'registry', 'src');
    if (!fs.existsSync(sourceRoot)) return [];
    return fs.readdirSync(sourceRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(sourceRoot, entry.name));
}

function findCrateDirectory(name, version, roots) {
    const candidates = [`${name}-${version}`, `${name.replace(/-/g, '_')}-${version}`];
    for (const root of roots) {
        for (const candidate of candidates) {
            const directory = path.join(root, candidate);
            if (fs.existsSync(directory) && fs.statSync(directory).isDirectory()) return directory;
        }
    }
    return null;
}

// Licenses required by source that a crate/package vendors or generates live in
// subdirectories (for example aws-lc-sys/aws-lc/third_party/fiat and
// ring/third_party/fiat). Scan nested runtime source too, but skip test/build
// trees and nested node_modules so unrelated copies are not pulled in.
function licenseFileNames(directory) {
    if (!directory || !fs.existsSync(directory)) return [];
    const names = [];
    const skip = /^(tests?|examples?|benches|target|\.git|node_modules|dist)$/i;
    function walk(current, relative, depth) {
        if (depth > 6) return;
        const entries = fs.readdirSync(current, { withFileTypes: true });
        for (const entry of entries) {
            const nextRelative = relative ? `${relative}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                if (skip.test(entry.name)) continue;
                walk(path.join(current, entry.name), nextRelative, depth + 1);
            } else if (entry.isFile()
                && /^(LICEN[CS]E|COPYING|COPYRIGHT|NOTICE|UNLICENSE)([-._][A-Za-z0-9._-]+)?$/i.test(entry.name)) {
                names.push(nextRelative);
            }
        }
    }
    walk(directory, '', 0);
    return [...new Set(names)].sort((a, b) => a.localeCompare(b));
}

function readLicenseFiles(directory) {
    if (!directory) return [];
    return licenseFileNames(directory).map((name) => ({
        name,
        content: normalizeText(fs.readFileSync(path.join(directory, ...name.split('/')), 'utf8')),
    }));
}

function resolveNpmDependency(packages, base, name) {
    for (let current = base; ;) {
        const candidate = `${current ? `${current}/` : ''}node_modules/${name}`;
        if (packages[candidate]) return candidate;
        if (!current) return null;
        const index = current.lastIndexOf('/node_modules/');
        current = index < 0 ? '' : current.slice(0, index);
    }
}

function npmPackageName(lockPath) {
    const index = lockPath.lastIndexOf('node_modules/');
    return index < 0 ? lockPath : lockPath.slice(index + 'node_modules/'.length);
}

function collectNpmComponents(relativeDir) {
    const directory = path.join(repoRoot, relativeDir);
    const lockPath = path.join(directory, 'package-lock.json');
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (lock.lockfileVersion !== 3) throw new Error(`${relativeDir}: expected package-lock.json v3`);
    const packages = lock.packages;
    const root = packages[''];
    if (!root) throw new Error(`${relativeDir}: lockfile has no root package`);
    const queue = [];
    for (const section of ['dependencies', 'optionalDependencies']) {
        for (const name of Object.keys(root[section] ?? {})) queue.push({ base: '', name });
    }
    const seen = new Map();
    while (queue.length > 0) {
        const { base, name } = queue.pop();
        const lockKey = resolveNpmDependency(packages, base, name);
        if (!lockKey || seen.has(lockKey)) continue;
        const entry = packages[lockKey];
        if (entry.dev === true) continue;
        // @types/* packages contain declarations only and are never emitted into
        // the Vite bundles; peer resolution can nevertheless pull them in.
        if (entry.name?.startsWith('@types/') || npmPackageName(lockKey).startsWith('@types/')) continue;
        seen.set(lockKey, entry);
        // Peer dependencies are deliberately not followed: they resolve to the
        // same runtime packages that are already direct dependencies, while
        // optional peers pull in compilers and type-only packages that Vite
        // does not emit into the bundles.
        for (const section of ['dependencies', 'optionalDependencies']) {
            for (const dependency of Object.keys(entry[section] ?? {})) {
                queue.push({ base: lockKey, name: dependency });
            }
        }
    }
    const group = `npm:${path.basename(relativeDir)}`;
    const components = [...seen.entries()].map(([lockKey, entry]) => {
        const name = entry.name ?? npmPackageName(lockKey);
        const version = entry.version;
        if (!entry.license) throw new Error(`${relativeDir}: ${name}@${version} has no license metadata`);
        return {
            ecosystem: 'npm',
            group,
            name,
            version,
            license: entry.license,
            source: entry.resolved ?? `https://www.npmjs.com/package/${name}/v/${version}`,
            directory: path.join(directory, lockKey),
            authors: [],
        };
    });
    const unique = new Map();
    for (const component of components) {
        unique.set(`${component.group}/${component.name}@${component.version}`, component);
    }
    return [...unique.values()];
}

function collectRustComponents(metadata, roots) {
    const workspace = new Set(metadata.workspace_members);
    const packages = new Map(metadata.packages.map((entry) => [entry.id, entry]));
    const nodes = new Map(metadata.resolve.nodes.map((entry) => [entry.id, entry]));
    const root = metadata.resolve.root;
    if (!root) throw new Error('cargo metadata has no root package');

    function walk(followBuild) {
        const found = new Set();
        const stack = [root];
        while (stack.length > 0) {
            const id = stack.pop();
            if (found.has(id)) continue;
            found.add(id);
            const node = nodes.get(id);
            if (!node) continue;
            for (const dependency of node.deps) {
                const kinds = dependency.dep_kinds.map((kind) => kind.kind);
                if (kinds.every((kind) => kind === 'dev')) continue;
                if (!followBuild && kinds.every((kind) => kind === 'build')) continue;
                stack.push(dependency.pkg);
            }
        }
        return found;
    }

    const runtime = walk(false);
    const all = walk(true);
    const components = [];
    for (const id of runtime) {
        if (workspace.has(id)) continue;
        const entry = packages.get(id);
        if (!entry) continue;
        if (!entry.license) throw new Error(`${entry.name}@${entry.version} has no license metadata`);
        components.push({
            ecosystem: 'rust',
            group: 'rust',
            name: entry.name,
            version: entry.version,
            license: entry.license,
            source: entry.repository ?? `https://crates.io/crates/${entry.name}/${entry.version}`,
            directory: findCrateDirectory(entry.name, entry.version, roots),
            authors: entry.authors ?? [],
        });
    }
    const buildOnly = [...all]
        .filter((id) => !runtime.has(id) && !workspace.has(id))
        .map((id) => packages.get(id))
        .filter(Boolean)
        .map((entry) => `${entry.name}@${entry.version} (${entry.license})`)
        .sort();
    return {
        components,
        runtimeThirdParty: components.length,
        workspaceFirstParty: workspace.size,
        buildOnlyExcluded: buildOnly.length,
        allThirdPartyIncludingBuild: components.length + buildOnly.length,
        buildOnly,
    };
}

function canonicalCopyrightLine(component) {
    const authors = (component.authors ?? []).filter((entry) => entry.trim().length > 0);
    if (authors.length > 0) return `Copyright (c) ${authors.join(', ')}`;
    return 'Copyright (c) the upstream contributors listed in the package metadata';
}

function canonicalText(licenseId, component) {
    const template = canonicalLicenseTexts[licenseId];
    if (!template) throw new Error(`no canonical license text for ${licenseId} (${component.name}@${component.version})`);
    let text = template;
    if (copyrightRequired.has(licenseId)) {
        const line = canonicalCopyrightLine(component);
        if (text.includes('{{copyright}}')) text = text.replace(/\{\{copyright\}\}/g, line);
        else text = `${line}\n\n${text}`;
    }
    return normalizeText(text);
}

function addText(texts, key, name, content, component, canonical) {
    const digest = sha256(content);
    let entry = texts.get(digest);
    if (!entry) {
        entry = {
            sha256: digest,
            names: [],
            content,
            components: [],
            canonical,
        };
        texts.set(digest, entry);
    }
    if (!entry.names.includes(name)) entry.names.push(name);
    if (canonical) entry.canonical = true;
    const componentKey = `${component.group}/${component.name}@${component.version}`;
    if (!entry.components.includes(componentKey)) entry.components.push(componentKey);
}

function buildInventory(options) {
    const manifest = path.join(repoRoot, options.manifest ?? defaultManifest);
    const npmDirs = options.npmDirs ?? defaultNpmDirs;
    const metadata = readCargoMetadata(manifest);
    const rust = collectRustComponents(metadata, registryRoots());
    const npm = npmDirs.flatMap((directory) => collectNpmComponents(directory));
    const components = [...rust.components, ...npm].sort((a, b) => (
        a.group.localeCompare(b.group) || a.name.localeCompare(b.name) || a.version.localeCompare(b.version)
    ));

    const texts = new Map();
    const missingLicenseFiles = [];
    const unknownLicenses = [];
    for (const component of components) {
        let ids;
        try {
            ids = licenseIdsOf(component);
        } catch (error) {
            unknownLicenses.push(`${component.group}/${component.name}@${component.version}: ${error.message}`);
            continue;
        }
        for (const id of ids) {
            if (!allowedLicenses.has(id)) unknownLicenses.push(`${component.group}/${component.name}@${component.version}: ${id}`);
        }
        const files = readLicenseFiles(component.directory);
        if (files.length > 0) {
            for (const file of files) addText(texts, `${component.name}/${file.name}`, file.name, file.content, component, false);
        } else {
            missingLicenseFiles.push(`${component.group}/${component.name}@${component.version}`);
            for (const id of ids) {
                if (!canonicalLicenseTexts[id]) {
                    throw new Error(`no license file and no canonical text for ${id} (${component.group}/${component.name}@${component.version})`);
                }
                addText(texts, `canonical-${id}`, `${id} (canonical)`, canonicalText(id, component), component, true);
            }
        }
    }
    if (unknownLicenses.length > 0) {
        throw new Error(`license policy review required:\n${unknownLicenses.join('\n')}`);
    }

    const licenseDistribution = {};
    const licenseIds = new Set();
    for (const component of components) {
        licenseDistribution[component.license] = (licenseDistribution[component.license] ?? 0) + 1;
        for (const id of licenseIdsOf(component)) licenseIds.add(id);
    }
    const sortedLicenses = [...licenseIds].sort();
    const sortedDistribution = Object.fromEntries(Object.entries(licenseDistribution).sort(([a], [b]) => a.localeCompare(b)));
    const mplComponents = components
        .filter((component) => licenseIdsOf(component).includes('MPL-2.0'))
        .map((component) => ({
            group: component.group,
            name: component.name,
            version: component.version,
            source: component.source,
            sourceForm: component.ecosystem === 'rust'
                ? `https://crates.io/api/v1/crates/${component.name}/${component.version}/download`
                : component.source,
        }));

    const info = gitInfo();
    const lines = [];
    lines.push('Moe Buddy - Third-Party License Notices');
    lines.push('========================================');
    lines.push('');
    lines.push('Generated from the locked dependency graphs used to build the Windows x64');
    lines.push('portable package. The notice is generated by scripts/third-party-notices.mjs.');
    lines.push('');
    lines.push(`Source commit: ${info.commit}${info.dirty === true ? ' (working tree contains uncommitted changes)' : ''}`);
    lines.push(`Cargo target: ${cargoTarget}`);
    lines.push('');
    lines.push('Scope');
    lines.push('-----');
    lines.push(`- Rust runtime dependencies: ${rust.runtimeThirdParty} third-party packages reachable from ${relativeToRepo(manifest)}.`);
    lines.push(`- Rust build-only dependencies: ${rust.buildOnlyExcluded} packages. Their crate code is not linked as a distributed third-party component; they generate the package.`);
    lines.push(`- First-party workspace crates: ${rust.workspaceFirstParty}. They are not third-party works.`);
    lines.push(`- npm production dependencies: ${npmDirs.length} locked frontends, ${npm.length} packages in total. Dev, peer-only and type-only @types/* packages are not distributed.`);
    lines.push('- The npm list is the locked runtime closure. It is intentionally conservative and can include compiler packages that the bundler tree-shakes.');
    lines.push('- Microsoft Edge WebView2 Evergreen Runtime is required by the application but is NOT bundled in this package. It is a Microsoft system component governed by Microsoft terms; no WebView2 license is granted by this file.');
    lines.push('- Windows system DLLs imported by the executable are part of the operating system and are not redistributed.');
    lines.push('');
    lines.push('Summary');
    lines.push('-------');
    lines.push(`Third-party components: ${components.length} (Rust runtime: ${rust.runtimeThirdParty}; npm: ${npm.length}; Rust build-only excluded: ${rust.buildOnlyExcluded})`);
    lines.push(`License identifiers: ${sortedLicenses.join(', ')}`);
    lines.push(`MPL-2.0 components: ${mplComponents.length}. Their unmodified source form is available from the package URLs below and from the linked repositories.`);
    lines.push('');
    lines.push('Third-party components');
    lines.push('----------------------');
    lines.push('');
    for (const group of [...new Set(components.map((component) => component.group))]) {
        lines.push(`### ${group}`);
        for (const component of components.filter((entry) => entry.group === group)) {
            lines.push(`- [${component.group}] ${component.name} ${component.version} | ${component.license} | ${component.source}`);
        }
        lines.push('');
    }
    lines.push('Included source-derived works');
    lines.push('-----------------------------');
    lines.push('- infinite-canvas (basketikun/infinite-canvas), MIT. The required copyright and');
    lines.push('  permission notice is included separately as LICENSE.infinite-canvas.txt.');
    lines.push('');
    lines.push('MPL-2.0 source availability');
    lines.push('---------------------------');
    if (mplComponents.length === 0) {
        lines.push('No MPL-2.0 components are distributed in this package.');
    } else {
        lines.push('The following MPL-2.0 components are distributed unmodified as part of the');
        lines.push('release binary. Their source form is available at no cost from these URLs:');
        for (const component of mplComponents) {
            lines.push(`- ${component.name} ${component.version}: ${component.sourceForm}`);
        }
    }
    lines.push('');
    lines.push('License texts');
    lines.push('-------------');
    lines.push('Every distinct upstream license/NOTICE file is reproduced below. Canonical');
    lines.push('texts are used only where the published package omits its own license file.');
    lines.push('License expressions reflect upstream metadata; where an expression offers a');
    lines.push('choice (OR), the texts shipped by the upstream package are reproduced, and not');
    lines.push('every alternative in the expression is necessarily present.');
    lines.push('');
    const sortedTexts = [...texts.values()].sort((a, b) => a.sha256.localeCompare(b.sha256));
    for (const [index, text] of sortedTexts.entries()) {
        const expressions = [...new Set(text.components.map((key) => {
            const component = components.find((entry) => `${entry.group}/${entry.name}@${entry.version}` === key);
            return component ? component.license : 'unknown';
        }))].sort();
        lines.push(`----------------------------------------------------------------------`);
        lines.push(`${text.canonical ? 'Canonical text' : 'Text'} ${index + 1}/${sortedTexts.length} | sha256 ${text.sha256}`);
        lines.push(`Files: ${text.names.join(', ')}`);
        lines.push(`License expressions: ${expressions.join('; ')}`);
        lines.push(`Applies to (${text.components.length}): ${text.components.join(', ')}`);
        lines.push(`----------------------------------------------------------------------`);
        lines.push(text.content.replace(/\n$/, ''));
        lines.push('');
    }
    const notice = `${lines.join('\n').replace(/\n+$/, '')}\n`;
    const deflated = zlib.deflateRawSync(Buffer.from(notice, 'utf8')).length;

    return {
        notice,
        noticeBytes: Buffer.byteLength(notice, 'utf8'),
        noticeDeflatedBytes: deflated,
        noticeSha256: sha256(notice),
        components,
        rust,
        npmCounts: Object.fromEntries(npmDirs.map((directory) => [
            path.basename(directory),
            npm.filter((component) => component.group === `npm:${path.basename(directory)}`).length,
        ])),
        npmTotal: npm.length,
        licenseIds: sortedLicenses,
        licenseDistribution: sortedDistribution,
        mplComponents,
        missingLicenseFiles,
        textCount: sortedTexts.length,
        canonicalTextCount: sortedTexts.filter((text) => text.canonical).length,
        generatedAt: new Date().toISOString(),
        sourceCommit: info.commit,
        sourceDirty: info.dirty,
    };
}

function inventorySummary(inventory) {
    return {
        schema: 1,
        generatedAt: inventory.generatedAt,
        cargoTarget,
        sourceCommit: inventory.sourceCommit,
        sourceDirty: inventory.sourceDirty,
        rust: {
            runtimeThirdParty: inventory.rust.runtimeThirdParty,
            workspaceFirstParty: inventory.rust.workspaceFirstParty,
            buildOnlyExcluded: inventory.rust.buildOnlyExcluded,
            allThirdPartyIncludingBuild: inventory.rust.allThirdPartyIncludingBuild,
            buildOnly: inventory.rust.buildOnly,
        },
        npm: inventory.npmCounts,
        npmTotal: inventory.npmTotal,
        totals: {
            thirdPartyComponents: inventory.components.length,
            licenseTexts: inventory.textCount,
            canonicalTexts: inventory.canonicalTextCount,
        },
        licenses: inventory.licenseIds,
        licenseDistribution: inventory.licenseDistribution,
        mplComponents: inventory.mplComponents,
        missingLicenseFiles: inventory.missingLicenseFiles,
        policy: {
            allowed: true,
            allowedLicenses: [...allowedLicenses].sort(),
            forbidden: ['GPL', 'LGPL', 'AGPL', 'SSPL'],
        },
        notice: {
            bytes: inventory.noticeBytes,
            deflatedBytes: inventory.noticeDeflatedBytes,
            sha256: inventory.noticeSha256,
        },
    };
}

function writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function generate(options) {
    const inventory = buildInventory(options);
    fs.mkdirSync(path.dirname(path.resolve(options.out)), { recursive: true });
    fs.writeFileSync(options.out, inventory.notice, 'utf8');
    if (options.inventory) writeJson(path.resolve(options.inventory), inventorySummary(inventory));
    console.log(`notice: ${path.resolve(options.out)}`);
    console.log(`bytes: ${inventory.noticeBytes} (deflate: ${inventory.noticeDeflatedBytes})`);
    console.log(`components: ${inventory.components.length} (rust ${inventory.rust.runtimeThirdParty}, npm ${inventory.npmTotal})`);
    console.log(`licenses: ${inventory.licenseIds.join(', ')}`);
    console.log(`sha256: ${inventory.noticeSha256}`);
    return 0;
}

function readJson(file, label) {
    if (!fs.existsSync(file)) throw new Error(`${label} missing: ${file}`);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function peImportNames(buffer) {
    if (buffer.length < 64 || buffer.readUInt16LE(0) !== 0x5a4d) throw new Error('not an MZ executable');
    const pe = buffer.readUInt32LE(0x3c);
    if (pe + 24 > buffer.length || buffer.readUInt32LE(pe) !== 0x00004550) throw new Error('missing PE signature');
    const coff = pe + 4;
    const sectionCount = buffer.readUInt16LE(coff + 2);
    const optionalSize = buffer.readUInt16LE(coff + 16);
    const optional = coff + 20;
    const magic = buffer.readUInt16LE(optional);
    if (magic !== 0x20b && magic !== 0x10b) throw new Error('unsupported optional header');
    const dataDirectory = optional + (magic === 0x20b ? 112 : 96);
    const sections = [];
    for (let index = 0; index < sectionCount; index += 1) {
        const header = optional + optionalSize + index * 40;
        if (header + 40 > buffer.length) throw new Error('truncated section table');
        sections.push({
            virtualAddress: buffer.readUInt32LE(header + 12),
            virtualSize: Math.max(buffer.readUInt32LE(header + 8), buffer.readUInt32LE(header + 16)),
            rawPointer: buffer.readUInt32LE(header + 20),
        });
    }
    const rvaToOffset = (rva) => {
        for (const section of sections) {
            if (rva >= section.virtualAddress && rva < section.virtualAddress + section.virtualSize) {
                const offset = section.rawPointer + (rva - section.virtualAddress);
                return offset >= 0 && offset < buffer.length ? offset : null;
            }
        }
        return null;
    };
    const readAscii = (rva) => {
        const offset = rvaToOffset(rva);
        if (offset === null) return null;
        let end = offset;
        while (end < buffer.length && buffer[end] !== 0) end += 1;
        return buffer.toString('ascii', offset, end);
    };
    const names = new Set();
    for (const [directoryIndex, stride, nameOffset] of [[1, 20, 12], [13, 32, 4]]) {
        const rva = buffer.readUInt32LE(dataDirectory + directoryIndex * 8);
        if (!rva) continue;
        const base = rvaToOffset(rva);
        if (base === null) continue;
        for (let index = 0; index < 4096; index += 1) {
            const offset = base + index * stride;
            if (offset + stride > buffer.length) break;
            const nameRva = buffer.readUInt32LE(offset + nameOffset);
            if (!nameRva) break;
            const name = readAscii(nameRva);
            if (name) names.add(name);
        }
    }
    return [...new Set([...names].map((name) => name.toLowerCase()))].sort((a, b) => a.localeCompare(b));
}

const systemDlls = new Set([
    'advapi32.dll', 'avrt.dll', 'bcrypt.dll', 'bcryptprimitives.dll', 'combase.dll', 'comctl32.dll',
    'comdlg32.dll', 'crypt32.dll', 'cryptbase.dll', 'd2d1.dll', 'd3d11.dll', 'dbghelp.dll', 'dcomp.dll',
    'dnsapi.dll', 'dwmapi.dll', 'dwrite.dll', 'dxgi.dll', 'gdi32.dll', 'imagehlp.dll', 'imm32.dll',
    'iphlpapi.dll', 'kernel32.dll', 'kernelbase.dll', 'mpr.dll', 'msimg32.dll', 'msvcrt.dll', 'ncrypt.dll',
    'netapi32.dll', 'ntdll.dll', 'ole32.dll', 'oleaut32.dll', 'opengl32.dll', 'powrprof.dll', 'profapi.dll',
    'propsys.dll', 'psapi.dll', 'rpcrt4.dll', 'secur32.dll', 'setupapi.dll', 'shcore.dll', 'shell32.dll',
    'shlwapi.dll', 'sspicli.dll', 'urlmon.dll', 'user32.dll', 'userenv.dll', 'version.dll', 'winhttp.dll',
    'wininet.dll', 'winmm.dll', 'wintrust.dll', 'windows.storage.dll', 'ws2_32.dll', 'wtsapi32.dll',
]);

function isSystemDll(name) {
    const lower = name.toLowerCase();
    return systemDlls.has(lower) || lower.startsWith('api-ms-win-') || lower.startsWith('ext-ms-win-');
}

function verify(options) {
    const packageDir = path.resolve(options.package);
    if (!fs.existsSync(packageDir) || !fs.statSync(packageDir).isDirectory()) {
        throw new Error(`package directory missing: ${packageDir}`);
    }
    const requiredFiles = [
        'Moe Buddy.exe',
        'moe-buddy.portable',
        'README.txt',
        'LICENSE.infinite-canvas.txt',
        'THIRD-PARTY-LICENSES.txt',
        'BUILD-INFO.json',
    ];
    const failures = [];
    for (const name of requiredFiles) {
        if (!fs.existsSync(path.join(packageDir, name))) failures.push(`missing package file: ${name}`);
    }
    if (failures.length > 0) throw new Error(failures.join('\n'));

    const buildInfo = readJson(path.join(packageDir, 'BUILD-INFO.json'), 'BUILD-INFO.json');
    const notice = fs.readFileSync(path.join(packageDir, 'THIRD-PARTY-LICENSES.txt'));
    const noticeText = notice.toString('utf8');
    const actualNoticeSha = sha256(noticeText);
    const readmeText = fs.readFileSync(path.join(packageDir, 'README.txt'), 'utf8');
    const canvasLicense = fs.readFileSync(path.join(packageDir, 'LICENSE.infinite-canvas.txt'), 'utf8');
    const inventory = buildInventory(options);

    if (noticeText !== inventory.notice) failures.push('third-party notice differs from current locked dependency texts');

    if (!buildInfo.thirdParty) failures.push('BUILD-INFO.json has no thirdParty summary');
    else {
        if (buildInfo.thirdParty.notice !== 'THIRD-PARTY-LICENSES.txt') failures.push('BUILD-INFO thirdParty.notice mismatch');
        if (buildInfo.thirdParty.noticeSha256 !== actualNoticeSha) failures.push('BUILD-INFO thirdParty.noticeSha256 mismatch');
        if (buildInfo.thirdParty.noticeBytes !== notice.length) failures.push('BUILD-INFO thirdParty.noticeBytes mismatch');
        if (buildInfo.thirdParty.components !== inventory.components.length) failures.push('BUILD-INFO thirdParty.components mismatch');
        if (buildInfo.thirdParty.rustComponents !== inventory.rust.runtimeThirdParty) failures.push('BUILD-INFO thirdParty.rustComponents mismatch');
        if (buildInfo.thirdParty.npmComponents !== inventory.npmTotal) failures.push('BUILD-INFO thirdParty.npmComponents mismatch');
        const infoLicenses = [...(buildInfo.thirdParty.licenseIds ?? [])].sort();
        if (JSON.stringify(infoLicenses) !== JSON.stringify(inventory.licenseIds)) failures.push('BUILD-INFO thirdParty.licenseIds mismatch');
        if (buildInfo.thirdParty.policy !== 'allowed') failures.push('BUILD-INFO thirdParty.policy is not allowed');
    }
    for (const component of inventory.components) {
        const line = `- [${component.group}] ${component.name} ${component.version} | ${component.license} | ${component.source}`;
        if (!noticeText.includes(line)) failures.push(`notice is missing component: ${line}`);
    }
    if (!noticeText.includes('Microsoft Edge WebView2')) failures.push('notice does not disclose the WebView2 runtime boundary');
    if (!noticeText.includes('infinite-canvas')) failures.push('notice does not reference the infinite-canvas notice');
    if (!noticeText.includes('MPL-2.0 source availability')) failures.push('notice has no MPL-2.0 source availability section');
    if (!/MIT License/i.test(canvasLicense)) failures.push('LICENSE.infinite-canvas.txt is not an MIT license text');
    if (!readmeText.includes('THIRD-PARTY-LICENSES.txt')) failures.push('README.txt does not point at THIRD-PARTY-LICENSES.txt');
    if (!/WebView2/i.test(readmeText)) failures.push('README.txt does not disclose the WebView2 runtime boundary');
    for (const licenseId of inventory.licenseIds) {
        if (!noticeText.includes(licenseId)) failures.push(`notice does not mention license identifier ${licenseId}`);
    }
    if (inventory.missingLicenseFiles.length > 0) {
        for (const component of inventory.missingLicenseFiles) {
            if (!noticeText.includes(component)) failures.push(`notice does not disclose missing upstream license file: ${component}`);
        }
    }

    const dlls = fs.readdirSync(packageDir).filter((name) => name.toLowerCase().endsWith('.dll'));
    if (dlls.length > 0) failures.push(`unexpected redistributed DLLs: ${dlls.join(', ')}`);
    if (fs.existsSync(path.join(packageDir, 'data'))) failures.push('package contains a data directory');
    const entries = fs.readdirSync(packageDir);
    const unexpected = entries.filter((name) => !requiredFiles.includes(name));
    if (unexpected.length > 0) failures.push(`unexpected package entries: ${unexpected.join(', ')}`);

    const binary = fs.readFileSync(path.join(packageDir, 'Moe Buddy.exe'));
    if (buildInfo.binarySha256 !== sha256(binary)) failures.push('BUILD-INFO binarySha256 mismatch');
    if (binary.length < 1024) failures.push('executable is suspiciously small');
    const peOffset = binary.readUInt32LE(0x3c);
    if (binary[0] !== 0x4d || binary[1] !== 0x5a) failures.push('executable does not start with MZ');
    if (binary.readUInt16LE(peOffset + 4) !== 0x8664) failures.push('executable is not x64');
    let imports = [];
    try {
        imports = peImportNames(binary);
    } catch (error) {
        failures.push(`cannot parse PE imports: ${error.message}`);
    }
    const nonSystemImports = imports.filter((name) => !isSystemDll(name));
    if (nonSystemImports.length > 0) failures.push(`non-system PE imports require review: ${nonSystemImports.join(', ')}`);

    if (failures.length > 0) throw new Error(`release package verification failed:\n${failures.join('\n')}`);

    const fileBytes = Object.fromEntries(entries.map((name) => [name, fs.statSync(path.join(packageDir, name)).size]));
    const packageBytes = Object.values(fileBytes).reduce((sum, value) => sum + value, 0);
    const evidence = {
        schema: 1,
        verifiedAt: new Date().toISOString(),
        package: path.basename(packageDir),
        files: fileBytes,
        packageBytes,
        binaryBytes: fileBytes['Moe Buddy.exe'],
        noticeBytes: fileBytes['THIRD-PARTY-LICENSES.txt'],
        noticeDeflatedBytes: zlib.deflateRawSync(fs.readFileSync(path.join(packageDir, 'THIRD-PARTY-LICENSES.txt'))).length,
        noticeShareOfPackage: Number((fileBytes['THIRD-PARTY-LICENSES.txt'] / packageBytes).toFixed(4)),
        components: inventory.components.length,
        rustComponents: inventory.rust.runtimeThirdParty,
        npmComponents: inventory.npmTotal,
        rustBuildOnlyExcluded: inventory.rust.buildOnlyExcluded,
        licenses: inventory.licenseIds,
        licenseDistribution: inventory.licenseDistribution,
        mplComponents: inventory.mplComponents,
        missingLicenseFiles: inventory.missingLicenseFiles,
        noticeSha256: actualNoticeSha,
        binarySha256: sha256(binary),
        dlls,
        dataDirectory: false,
        imports: {
            dlls: imports,
            systemOnly: nonSystemImports.length === 0,
        },
        frontend: frontendAssetSizes(),
    };
    if (options.zip) {
        const zipPath = path.resolve(options.zip);
        if (!fs.existsSync(zipPath)) throw new Error(`zip missing: ${zipPath}`);
        execFileSync('powershell', [
            '-NoProfile', '-File', path.join(repoRoot, 'scripts/verify-package-zip.ps1'),
            '-Package', packageDir, '-Zip', zipPath,
        ], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
        const zipBytes = fs.statSync(zipPath).size;
        evidence.zip = {
            name: path.basename(zipPath),
            bytes: zipBytes,
            sha256: sha256(fs.readFileSync(zipPath)),
            compressionRatio: Number((zipBytes / packageBytes).toFixed(4)),
        };
    }
    if (options.evidence) writeJson(path.resolve(options.evidence), evidence);
    console.log(`verified: ${packageDir}`);
    console.log(`components: ${evidence.components} (rust ${evidence.rustComponents}, npm ${evidence.npmComponents})`);
    console.log(`notice: ${evidence.noticeBytes} bytes (deflate ${evidence.noticeDeflatedBytes}), package ${packageBytes} bytes`);
    if (evidence.zip) console.log(`zip: ${evidence.zip.bytes} bytes, ratio ${evidence.zip.compressionRatio}`);
    return 0;
}

function frontendAssetSizes() {
    const result = {};
    const vueDist = path.join(repoRoot, 'apps/moe-buddy-tauri/dist');
    if (fs.existsSync(vueDist)) {
        const files = walkFiles(vueDist).filter((file) => (
            /\.(js|css)$/.test(file)
            && !path.relative(vueDist, file).split(path.sep)[0].startsWith('workbench')
        ));
        result.vue = summarizeAssetFiles(vueDist, files);
    }
    const workbenchDist = path.join(repoRoot, 'apps/moe-buddy-tauri/dist/workbench');
    if (fs.existsSync(workbenchDist)) {
        const files = walkFiles(workbenchDist).filter((file) => /\.(js|css)$/.test(file));
        result.workbench = summarizeAssetFiles(workbenchDist, files);
    }
    return result;
}

function walkFiles(directory) {
    const found = [];
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) found.push(...walkFiles(full));
        else if (entry.isFile()) found.push(full);
    }
    return found;
}

function summarizeAssetFiles(root, files) {
    const summary = { jsBytes: 0, cssBytes: 0, files: [] };
    for (const file of files) {
        const relative = path.relative(root, file).split(path.sep).join('/');
        const bytes = fs.statSync(file).size;
        if (file.endsWith('.js')) summary.jsBytes += bytes;
        else summary.cssBytes += bytes;
        summary.files.push({ file: relative, bytes });
    }
    summary.files.sort((a, b) => a.file.localeCompare(b.file));
    return summary;
}

try {
    const options = parseArgs(process.argv.slice(2));
    process.exit(options.mode === 'generate' ? generate(options) : verify(options));
} catch (error) {
    console.error(`third-party-notices: ${error.message}`);
    process.exit(1);
}
