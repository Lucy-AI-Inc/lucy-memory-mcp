#!/usr/bin/env node
import { main } from './stdio.mjs';

if (process.argv.length === 2) await main();
else {
  const { runInstaller } = await import('./install.mjs');
  process.exitCode = await runInstaller(process.argv.slice(2));
}
