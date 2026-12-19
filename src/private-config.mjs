import { openSync, writeFileSync, closeSync, unlinkSync } from 'node:fs';

// Keep the CLI's per-session credential only for the lifetime of its process.
// Never replace a pre-existing config, even if the requested launch fails.
export function launchWithConfig(path, config, launch) {
  const fd = openSync(path, 'wx', 0o600);
  let removed = false;
  function cleanup() {
    if (removed) return;
    try { unlinkSync(path); }
    catch (error) {
      if (error.code !== 'ENOENT') {
        process.emitWarning('Failed to remove private MCP configuration: ' + error.code);
        return;
      }
    }
    removed = true;
  }
  try {
    try { writeFileSync(fd, JSON.stringify(config)); }
    finally { closeSync(fd); }
    const child = launch();
    child.once('close', cleanup);
    child.once('error', () => { if (!child.pid) cleanup(); });
    return child;
  } catch (error) {
    cleanup();
    throw error;
  }
}
