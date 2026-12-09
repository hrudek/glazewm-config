import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { createPowerShellHost, powerShellHostScript } from '../widgets/shared/powershell-host.mjs';
import { statusHost, networkHost, startStatusHost } from '../widgets/shared/status-hosts.mjs';
import { queryAwake } from '../widgets/shared/awake-model.mjs';
import { queryDnd } from '../widgets/shared/dnd-model.mjs';
import { queryNightLight } from '../widgets/shared/night-light-model.mjs';
import { queryPowerStatus } from '../widgets/shared/battery-model.mjs';
import { executeGlobalProtect } from '../widgets/shared/globalprotect-model.mjs';
import { networkStatsCommand, networkStatsValid } from '../widgets/shared/network-stats.mjs';

// Line-buffered like Zebar's shell_spawn, including CRLF/UTF-8 handling.
function nodeSpawn(program, args) {
  const child = spawn(program, args, { stdio: 'pipe', windowsHide: true });
  const handlers = {};
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', data => {
    buffer += data;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      handlers.Stdout?.(buffer.slice(0, index + 1));
      buffer = buffer.slice(index + 1);
    }
  });
  child.stderr.on('data', data => handlers.Stderr?.(String(data)));
  const exited = new Promise(resolve => child.on('exit', code => { handlers.Exit?.({ code }); resolve(code); }));
  return {
    child, exited,
    onStdout: callback => { handlers.Stdout = callback; },
    onStderr: callback => { handlers.Stderr = callback; },
    onExit: callback => { handlers.Exit = callback; },
    write: text => new Promise((resolve, reject) => child.stdin.write(text, error => error ? reject(error) : resolve())),
  };
}

const windows = process.platform === 'win32';
test('real status host compiles once and serves every bar status query', { skip: !windows, timeout: 60000 }, async () => {
  const processes = [];
  const create = (args, options) => createPowerShellHost((program, args) => {
    const process = nodeSpawn(program, args);
    processes.push(process);
    return process;
  }, process => process.child.kill(), args, options);
  const status = startStatusHost(statusHost, create);
  const network = startStatusHost(networkHost, create);
  try {
    for (let round = 0; round < 2; round++) {
      const awake = await queryAwake(status.exec);
      assert.equal(typeof awake.available, 'boolean');
      assert.equal(typeof (await queryDnd(status.exec)).enabled, 'boolean');
      assert.equal(typeof (await queryNightLight(status.exec)).available, 'boolean');
      assert.equal(typeof (await queryPowerStatus(status.exec)).ac, 'string');
      const stats = await network.exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', networkStatsCommand]);
      assert.equal(stats.code, 0, stats.stderr);
      assert(JSON.parse(stats.stdout).every(networkStatsValid));
      assert.equal(typeof (await executeGlobalProtect(network.exec, 'status')).connected, 'boolean');
    }
    assert.equal(processes.length, 2, 'Two rounds of polling use one process per host');
  } finally {
    status.close();
    network.close();
  }
  await Promise.all(processes.map(process => process.exited));
});

test('real host reports query errors in-band, keeps UTF-8 and exits on EOF or idle', { skip: !windows, timeout: 30000 }, async () => {
  const script = powerShellHostScript([
    { name: 'text', run: "[pscustomobject]@{ text = 'Grüße ✓ \"x\"' } | ConvertTo-Json -Compress" },
    { name: 'fail', run: "throw 'native failure'" },
    { name: 'broken', init: "throw 'init failure'", run: '1' },
  ], { idleTimeout: 1500 });
  const process = nodeSpawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
  const host = createPowerShellHost(() => process, () => process.child.kill(), []);
  assert.deepEqual(JSON.parse((await host.query('text')).stdout), { text: 'Grüße ✓ "x"' });
  assert.deepEqual(await host.query('fail'), { code: 1, stdout: '', stderr: 'native failure' });
  assert.deepEqual(await host.query('broken'), { code: 1, stdout: '', stderr: 'init failure' });
  assert.equal((await host.query('missing')).stderr, 'Unknown status query: missing');
  assert.equal(await process.exited, 0, 'An idle host exits on its own');

  const eof = nodeSpawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
  eof.child.stdin.end();
  assert.equal(await eof.exited, 0, 'Closed stdin (Zebar gone) ends the host');
});
