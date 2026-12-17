import { execFile } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { validAccount, writeAtomic } from './client-config.mjs';
import { McpLifecycleError } from './lifecycle.mjs';

const service = 'lucy-memory-mcp';

export const invalidRoot = (environment, ...names) => ['APPDATA', 'SystemRoot', ...names].find((name) => {
  const root = environment[name];
  return root && (!isAbsolute(root) || /[\r\n\0]/.test(root));
});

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
      resolve(args[0] === 'search' ? stdout || stderr : stdout.replace(/\r?\n$/, ''));
    });
    child.stdin.on('error', () => reject(new McpLifecycleError('SECURE_STORE_ERROR')));
    child.stdin.end(input);
  });
}

export async function secureStore(action, account, {
  platform = process.platform, environment = process.env, home = homedir(), run = runHelper,
} = {}, token) {
  if (!validAccount(account)) throw new McpLifecycleError('SECURE_STORE_ERROR');
  if (platform === 'linux') {
    const attributes = ['service', service, 'account', account];
    const command = action === 'store' ? ['store', '--label=Lucy Memory MCP'] : [action];
    const result = await run('secret-tool', [...command, ...attributes], token);
    if (action === 'store' || (action === 'lookup' && result !== undefined)) return result;
    // Unlike lookup, search includes locked matches without requesting an unlock.
    if (await run('secret-tool', ['search', '--all', ...attributes]) !== '') throw new McpLifecycleError('SECURE_STORE_ERROR');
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
    if (invalidRoot(environment)) throw new McpLifecycleError('INVALID_STORE_PATH');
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
