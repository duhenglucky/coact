// Old host processes may reconnect immediately during an idle upgrade.
// Installed launchers follow the latest locally installed receipt, never
// a workspace setting. Source checkouts and isolated tests stay independent.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { APP_ROOT, BUILD, DATA_ROOT } from './config.mjs';

const directory = resolve(APP_ROOT);
const base = join(existsSync(DATA_ROOT) ? realpathSync(DATA_ROOT) : DATA_ROOT,'runtime');
const receipt = join(DATA_ROOT,'runtime.json');
let target = join(directory,'src/runtime/service-main.mjs');
if (dirname(directory) === base && existsSync(receipt)) {
  const installed = JSON.parse(readFileSync(receipt,'utf8'));
  const candidate = realpathSync(installed.directory);
  if (candidate !== directory && dirname(candidate) === base) {
    const build = JSON.parse(readFileSync(join(candidate,'build.json'),'utf8'));
    if (build.built_at > BUILD.built_at && candidate === join(base, build.version + '-' + build.fingerprint))
      target = join(candidate,'src/runtime/service.mjs');
  }
}
await import(pathToFileURL(target).href);
