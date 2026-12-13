#!/usr/bin/env node
// Launch from the installed package so a project's bunfig preloads and .env
// cannot select the CLI's credentials or intercept the authorization flow.
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');
const cli = join(__dirname, '..', 'dist', 'index.mjs');
const result = spawnSync('bun', ['--no-env-file', cli, ...process.argv.slice(2)], {
    cwd: __dirname,
    stdio: 'inherit',
    env: { ...process.env, OR3_MARKETPLACE_START_DIRECTORY: process.cwd() },
});
if (result.error) process.stderr.write('Install Bun 1.3.14 or later to use or3-marketplace.\n');
process.exitCode = result.status ?? 1;
