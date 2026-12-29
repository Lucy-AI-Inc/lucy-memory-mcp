#!/usr/bin/env node
import { versionEvidence } from '../operability.mjs';

const args = process.argv.slice(2);
if (!args.length) {
  const { main } = await import('./stdio.mjs');
  await main();
} else if (args.length === 1 && ['--version', '-v'].includes(args[0])) {
  console.log(versionEvidence().package_version);
} else {
  const { runInstaller, usage } = await import('./install.mjs');
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(`${usage}
       lucy-memory-mcp --help | -h
       lucy-memory-mcp --version | -v

With no arguments, lucy-memory-mcp starts the MCP server over stdio.`);
  } else process.exitCode = await runInstaller(args);
}
