import childProcess from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, win32 } from 'node:path';
import { validAccount, writeAtomic } from './client-config.mjs';
import { McpLifecycleError } from './lifecycle.mjs';

const service = 'lucy-memory-mcp', security = '/usr/bin/security';

export function invalidRoot(environment, platform, client, home) {
  const names = platform === 'win32' ? ['APPDATA', 'SystemRoot'] : [];
  if (client === 'claude') names.push('CLAUDE_CONFIG_DIR');
  if (client === 'codex') names.push('CODEX_HOME');
  // Only drive-absolute and UNC roots are longer than "C:" on Windows.
  const invalid = (path) => /[\r\n\0]/.test(path) || (platform === 'win32' ? win32.parse(path).root.length <= 2 : !isAbsolute(path));
  if (home !== undefined && invalid(home)) return 'Home';
  if (client === 'hermes' && Object.hasOwn(environment, 'HERMES_HOME')
      && environment.HERMES_HOME !== undefined && invalid(environment.HERMES_HOME)) return 'HERMES_HOME';
  return names.find((name) => environment[name] && invalid(environment[name]));
}

function runHelper(file, args, input) {
  const names = process.platform === 'win32' ? ['SystemRoot', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'TEMP', 'TMP', 'ComSpec', 'PATHEXT']
    : ['PATH', 'HOME', 'USER', 'LANG', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'DISPLAY', 'XAUTHORITY'];
  const env = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  return new Promise((resolve, reject) => {
    const child = childProcess.execFile(file, args, { env, windowsHide: true, timeout: 60_000, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
      if (error) {
        // This localized search diagnostic can also mask a lookup failure.
        if (file === security && error.code === 44 && ['find-generic-password', 'delete-generic-password'].includes(args[0])
            && !stdout && /^security: SecKeychainSearchCopyNext: \S[^\r\n]*\r?\n?$/.test(stderr)) return resolve();
        if (file === 'secret-tool' && ['lookup', 'clear'].includes(args[0]) && error.code === 1 && !stderr) return resolve();
        return reject(new McpLifecycleError('SECURE_STORE_ERROR'));
      }
      if (file === security && args[0] === '-i' && stderr.includes('security:')) return reject(new McpLifecycleError('SECURE_STORE_ERROR'));
      resolve(args[0] === 'search' ? stdout || stderr : stdout.replace(/\r?\n$/, ''));
    });
    child.stdin.on('error', () => reject(new McpLifecycleError('SECURE_STORE_ERROR')));
    child.stdin.end(input);
  });
}

export async function secureStore(action, account, { platform = process.platform, environment = process.env, home = homedir(), run = runHelper } = {}, token) {
  if (!validAccount(account)) throw new McpLifecycleError('SECURE_STORE_ERROR');
  if (platform === 'linux') {
    const attributes = ['service', service, 'account', account];
    if (action === 'store') {
      await run('secret-tool', ['store', '--label=Lucy Memory MCP', ...attributes], token);
      if (await run('secret-tool', ['lookup', ...attributes]) !== token) throw new McpLifecycleError('SECURE_STORE_ERROR');
      return;
    }
    const result = await run('secret-tool', [action, ...attributes]);
    if (action === 'lookup' && result !== undefined) return result;
    // Unlike lookup, search includes locked matches without requesting an unlock.
    if (await run('secret-tool', ['search', '--all', ...attributes]) !== '') throw new McpLifecycleError('SECURE_STORE_ERROR');
    return;
  } else if (platform === 'darwin') {
    const attributes = ['-s', service, '-a', account];
    if (action === 'clear') {
      if (await run(security, ['delete-generic-password', ...attributes]) === undefined
          || await run(security, ['find-generic-password', ...attributes]) !== undefined) throw new McpLifecycleError('SECURE_STORE_ERROR');
      return;
    }
    const lookup = ['find-generic-password', '-w', ...attributes];
    if (action === 'lookup') return run(security, lookup);
    if (action === 'store' || action === 'create') {
      // Interactive mode keeps the password out of argv; -X accepts only hex data.
      const update = action === 'store' ? ' -U' : '';
      const input = `add-generic-password${update} ${attributes.join(' ')} -X ${Buffer.from(token).toString('hex')}\n`;
      if (input.length >= 4096) throw new McpLifecycleError('SECURE_STORE_ERROR');
      await run(security, ['-i'], input);
      if (await run(security, lookup) !== token) throw new McpLifecycleError('SECURE_STORE_ERROR');
      return;
    }
  } else if (platform === 'win32') {
    if (invalidRoot(environment, platform, undefined, home)) throw new McpLifecycleError('INVALID_STORE_PATH');
    const path = join(environment.APPDATA || join(home, 'AppData', 'Roaming'), service, `${account}.dpapi`);
    if (action === 'clear') return rmSync(path, { force: true });
    const file = join(environment.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const args = ['-NoProfile', '-NonInteractive', '-Command'];
    if (action === 'store') {
      const encrypt = "$ErrorActionPreference='Stop'; ConvertTo-SecureString -String ([Console]::In.ReadToEnd()) -AsPlainText -Force | ConvertFrom-SecureString";
      const encrypted = await run(file, [...args, encrypt], token);
      if (!/^01000000[0-9a-f]+$/i.test(encrypted)) throw new McpLifecycleError('SECURE_STORE_ERROR');
      writeAtomic(path, encrypted);
      if (await secureStore('lookup', account, { platform, environment, home, run }) !== token) throw new McpLifecycleError('SECURE_STORE_ERROR');
      return;
    }
    const decrypt = "$ErrorActionPreference='Stop'; $s=ConvertTo-SecureString -String ([Console]::In.ReadToEnd()); [Net.NetworkCredential]::new('', $s).Password";
    let encrypted;
    try { encrypted = readFileSync(path, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    return run(file, [...args, decrypt], encrypted);
  }
  throw new McpLifecycleError('SECURE_STORE_ERROR');
}
