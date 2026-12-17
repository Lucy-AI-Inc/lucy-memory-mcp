import { execFile } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeAtomic } from './client-config.mjs';
import { McpLifecycleError } from './lifecycle.mjs';

export const clients = ['claude', 'cursor', 'codex'];
const service = 'lucy-memory-mcp';

function runHelper(file, args, input) {
  const env = { ...process.env };
  delete env.LUCY_MEMORY_TOKEN;
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { env, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        if (file === '/usr/bin/security' && args[0] === 'delete-generic-password' && error.code === 44) return resolve();
        if (file === 'secret-tool' && args[0] === 'clear' && error.code === 1 && !stderr) return resolve();
        return reject(new McpLifecycleError('SECURE_STORE_ERROR'));
      }
      resolve(stdout.replace(/\r?\n$/, ''));
    });
    child.stdin.on('error', () => reject(new McpLifecycleError('SECURE_STORE_ERROR')));
    child.stdin.end(input);
  });
}

export async function secureStore(action, client, {
  platform = process.platform, environment = process.env, home = homedir(), run = runHelper,
} = {}, token) {
  if (!clients.includes(client)) throw new McpLifecycleError('SECURE_STORE_ERROR');
  if (platform === 'linux') {
    const attributes = ['service', service, 'account', client];
    const command = action === 'store' ? ['store', '--label=Lucy Memory MCP'] : [action];
    return run('secret-tool', [...command, ...attributes], token);
  }
  if (platform === 'darwin') {
    const file = '/usr/bin/security';
    if (action === 'store') {
      // Interactive mode keeps the password out of argv; -X accepts only hex data.
      const hex = Buffer.from(token).toString('hex');
      const input = `add-generic-password -U -s ${service} -a ${client} -X ${hex}\n`;
      if (input.length >= 4096) throw new McpLifecycleError('SECURE_STORE_ERROR');
      return run(file, ['-i'], input);
    }
    const command = action === 'clear' ? ['delete-generic-password'] : ['find-generic-password', '-w'];
    return run(file, [...command, '-s', service, '-a', client]);
  }
  if (platform === 'win32') {
    const path = join(environment.APPDATA || join(home, 'AppData', 'Roaming'), service, `${client}.dpapi`);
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
    return run(file, [...args, decrypt], readFileSync(path, 'utf8'));
  }
  throw new McpLifecycleError('SECURE_STORE_ERROR');
}
