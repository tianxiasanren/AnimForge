#!/usr/bin/env node
import { resolve } from 'node:path';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createServer } from '../../mcp/src/index.js';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const workspace = resolve(arg('--workspace') ?? process.cwd());
const exposure = (arg('--exposure') ?? 'compact') as 'compact' | 'full';
const compat = process.argv.includes('--compat');

process.stderr.write(`[anim-mcp] workspace=${workspace} exposure=${exposure} compat=${compat}\n`);

serveStdio(
  () => createServer({ workspace, exposure, compat }),
  { legacy: compat ? 'serve' : 'serve' },
);
