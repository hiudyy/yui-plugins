import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pluginsDir = join(root, 'plugins');
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,31}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const STRING_FIELDS = ['id', 'name', 'version', 'entry', 'description'];

function pluginNames() {
  return readdirSync(pluginsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !entry.name.startsWith('_'))
    .map((entry) => entry.name)
    .sort();
}

function readManifest(name, problems) {
  const file = join(pluginsDir, name, 'plugin.json');

  if (!existsSync(file)) {
    problems.push(`${name}: plugin.json ausente`);
    return null;
  }

  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    problems.push(`${name}: JSON inválido (${error.message})`);
    return null;
  }
}

function validateEntry(name, dir, entry, problems) {
  if (typeof entry !== 'string' || entry.trim() === '') {
    problems.push(`${name}: campo "entry" obrigatório`);
    return;
  }

  const segments = entry.split(/[\\/]+/);

  if (isAbsolute(entry) || win32.isAbsolute(entry) || segments.includes('..')) {
    problems.push(`${name}: entry não pode ser absoluto nem conter ".."`);
    return;
  }

  if (!/\.(?:js|mjs)$/.test(entry)) {
    problems.push(`${name}: entry deve terminar em .js ou .mjs`);
    return;
  }

  if (!existsSync(join(dir, entry))) {
    problems.push(`${name}: entry "${entry}" não existe`);
  }
}

function validateSource(name, source, problems) {
  if (typeof source !== 'string' || !source.startsWith('https://')) {
    problems.push(`${name}: source deve ser uma URL https do repositório`);
    return;
  }

  if (!source.includes(`#path=plugins/${name}`)) {
    problems.push(`${name}: source deve apontar para "#path=plugins/${name}"`);
  }
}

function validatePlugin(name, problems) {
  const dir = join(pluginsDir, name);
  const manifest = readManifest(name, problems);

  if (!manifest) return;

  for (const field of STRING_FIELDS) {
    if (typeof manifest[field] !== 'string' || manifest[field].trim() === '') {
      problems.push(`${name}: campo "${field}" deve ser uma string não vazia`);
    }
  }

  if (manifest.id !== name) {
    problems.push(`${name}: id "${manifest.id}" difere do nome da pasta`);
  }

  if (!ID_PATTERN.test(manifest.id ?? '')) {
    problems.push(`${name}: id inválido (use minúsculas, números e hífen)`);
  }

  if (!VERSION_PATTERN.test(manifest.version ?? '')) {
    problems.push(`${name}: version deve ser semver (ex.: 1.0.0)`);
  }

  if (manifest.apiVersion !== 1) {
    problems.push(`${name}: apiVersion deve ser 1`);
  }

  validateEntry(name, dir, manifest.entry, problems);
  validateSource(name, manifest.source, problems);

  if (manifest.minHostVersion !== undefined && !VERSION_PATTERN.test(manifest.minHostVersion)) {
    problems.push(`${name}: minHostVersion deve ser semver`);
  }

  if (!existsSync(join(dir, 'index.test.js'))) {
    problems.push(`${name}: index.test.js ausente`);
  }
}

const names = pluginNames();
const problems = [];

if (names.length === 0) {
  problems.push('nenhum plugin encontrado em plugins/');
}

for (const name of names) {
  validatePlugin(name, problems);
}

if (problems.length > 0) {
  console.error(`✖ ${problems.length} problema(s) encontrado(s):`);

  for (const problem of problems) {
    console.error(`  - ${problem}`);
  }

  process.exitCode = 1;
} else {
  console.log(`✔ ${names.length} plugin(s) válido(s): ${names.join(', ')}`);
}
