import { spawnSync } from 'node:child_process';

// Desktop applications use macOS system proxies; a standalone CLI may only read
// proxy environment variables. Mirror existing settings in the child process.
export function codexEnvironment(env = process.env, platform = process.platform, readProxy = () =>
  spawnSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 2000 }).stdout || '') {
  const result = { ...env };
  if (platform !== 'darwin' || ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'].some(key => env[key])
    || env.NO_PROXY === '*' || env.no_proxy === '*') return result;
  let settings; try { settings = readProxy(); } catch { return result; }
  const value = key => settings.match(new RegExp('^\\s*' + key + '\\s*:\\s*(\\S+)\\s*$', 'm'))?.[1];
  for (const [prefix, variable] of [['HTTP', 'HTTP_PROXY'], ['HTTPS', 'HTTPS_PROXY']]) {
    const host = value(prefix + 'Proxy'), port = Number(value(prefix + 'Port'));
    if (value(prefix + 'Enable') !== '1' || !host || !/^[\w.:[\]-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) continue;
    const address = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
    result[variable] = result[variable.toLowerCase()] = `http://${address}:${port}`;
  }
  if (result.HTTP_PROXY || result.HTTPS_PROXY) {
    const exceptions = settings.match(/ExceptionsList\s*:\s*<array>\s*\{([^}]+)\}/)?.[1]
      ?.split('\n').map(line => line.match(/\d+\s*:\s*(\S+)/)?.[1]).filter(Boolean) || [];
    const bypass = env.NO_PROXY || env.no_proxy || ['127.0.0.1', 'localhost', '::1', ...exceptions].join(',');
    result.NO_PROXY = result.no_proxy = bypass;
  }
  return result;
}
