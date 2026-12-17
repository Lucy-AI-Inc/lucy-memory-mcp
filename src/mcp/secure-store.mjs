import { execFile } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeAtomic } from './client-config.mjs';
import { McpLifecycleError } from './lifecycle.mjs';

const service = 'lucy-memory-mcp';

function runHelper(file, args, input) {
  const env = { ...process.env };
  delete env.LUCY_MEMORY_TOKEN;
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { env, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        if (file === '/usr/bin/security' && ['find-generic-password', 'delete-generic-password'].includes(args[0]) && error.code === 44) return resolve();
        if (file === 'secret-tool' && ['lookup', 'clear'].includes(args[0]) && error.code === 1 && !stderr) return resolve();
        return reject(new McpLifecycleError('SECURE_STORE_ERROR'));
      }
      resolve(stdout.replace(/\r?\n$/, ''));
    });
    child.stdin.on('error', () => reject(new McpLifecycleError('SECURE_STORE_ERROR')));
    child.stdin.end(input);
  });
}

export async function secureStore(action, account, {
  platform = process.platform, environment = process.env, home = homedir(), run = runHelper,
} = {}, token) {
  if (typeof account !== 'string' || !/^(?:claude|cursor|codex)-[a-f0-9]{24}$/.test(account)) {
    throw new McpLifecycleError('SECURE_STORE_ERROR');
  }
  if (platform === 'linux') {
    const attributes = ['service', service, 'account', account];
    const command = action === 'store' ? ['store', '--label=Lucy Memory MCP'] : [action];
    const result = await run('secret-tool', [...command, ...attributes], token);
    if (action !== 'clear' || result !== undefined) return result;
    // A silent exit 1 can also mean the matching keyring was locked.
    const remaining = await run('secret-tool', ['lookup', ...attributes]);
    if (remaining !== undefined) throw new McpLifecycleError('SECURE_STORE_ERROR');
    return;
  }
  if (platform === 'darwin') {
    const file = '/usr/bin/security';
    if (action === 'store') {
      // Interactive mode keeps the password out of argv; -X accepts only hex data.
      const hex = Buffer.from(token).toString('hex');
      const input = `add-generic-password -U -s ${service} -a ${account} -X ${hex}\n`;
      if (input.length >= 4096) throw new McpLifecycleError('SECURE_STORE_ERROR');
      return run(file, ['-i'], input);
    }
    const command = action === 'clear' ? ['delete-generic-password'] : ['find-generic-password', '-w'];
    return run(file, [...command, '-s', service, '-a', account]);
  }
  if (platform === 'win32') {
    const path = join(environment.APPDATA || join(home, 'AppData', 'Roaming'), service, `${account}.dpapi`);
    if (action === 'clear') return rmSync(path, { force: true });
    const file = join(environment.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const args = ['-NoProfile', '-NonInteractive', '-Command'];
    if (action === 'store') {
      const encrypt = "$ErrorActionPreference='Stop'; ConvertTo-SecureString -String ([Console]::In.ReadToEnd()) -AsPlainText -Force | ConvertFrom-SecureString";
      const encrypted = await run(file, [...args, encrypt], token);
      if (!/^01000000[0-9a-f]+$/i.test(encrypted)) throw new McpLifecycleError('SECURE_STORE_ERROR');
      return writeAtomic(path, encrypted);
    }
    const decrypt = "$ErrorActionPreference='Stop'; $s=ConvertTo-SecureString -String ([Console]::In.ReadToEnd()); [Net.NetworkCredential]::new('', $s).Password";
    let encrypted;
    try {
      encrypted = readFileSync(path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    return run(file, [...args, decrypt], encrypted);
  }
  throw new McpLifecycleError('SECURE_STORE_ERROR');
}
