import assert from 'node:assert/strict';
import test from 'node:test';
import { createPowerShellHost, hostQueryExec, powerShellHostScript } from '../widgets/shared/powershell-host.mjs';

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
function fixture(options = {}) {
  const processes = [];
  const timers = new Map();
  const errors = [];
  let time = 0;
  let nextTimer = 0;
  let spawnError;
  let killError;
  let killHang = false;
  let holdSpawn = null;
  const host = createPowerShellHost(async (program, args) => {
    if (spawnError) throw spawnError;
    const process = { program, args, handlers: {}, writes: [], kills: 0 };
    for (const name of ['Stdout', 'Stderr', 'Exit']) {
      process[`on${name}`] = callback => { process.handlers[name] = callback; };
    }
    process.write = async text => { process.writes.push(text); };
    processes.push(process);
    if (holdSpawn) await new Promise(resolve => { holdSpawn = resolve; });
    return process;
  }, async process => {
    process.kills++;
    if (killHang) return new Promise(() => {});
    if (killError) throw killError;
  }, ['-Command', 'host'], {
    schedule: (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, at: time + delay }); return id; },
    cancel: id => timers.delete(id),
    now: () => time,
    reportError: error => errors.push(error.message),
    restartDelays: [1000, 5000],
    ...options,
  });
  const env = {
    host, processes, timers, errors,
    get last() { return processes.at(-1); },
    set spawnError(value) { spawnError = value; },
    set killError(value) { killError = value; },
    set killHang(value) { killHang = value; },
    holdSpawn() { holdSpawn = true; },
    finishSpawn() { holdSpawn(); holdSpawn = null; },
    advance(ms) {
      time += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= time && timers.has(id)) { timers.delete(id); timer.callback(); }
      }
    },
    ready(process = env.last) { process.handlers.Stdout('{"ready":true}\r\n'); },
    request(process = env.last, index = -1) { return process.writes.at(index).trim().split(' '); },
    reply(process, id, body) { process.handlers.Stdout(JSON.stringify({ id: Number(id), ...body })); },
  };
  return env;
}

test('one persistent process serves serialized queries in exec result shape', async () => {
  const env = fixture();
  const awake = env.host.query('awake');
  const power = env.host.query('power');
  await settle();
  assert.equal(env.processes.length, 1);
  assert.deepEqual(env.last.args, ['-Command', 'host']);
  assert.deepEqual(env.last.writes, [], 'Requests wait until the host reports ready');
  env.ready();
  await settle();
  assert.deepEqual(env.last.writes, [`1 awake\n`], 'Only one request is in flight');
  env.last.handlers.Stdout('WARNING: not protocol output');
  env.reply(env.last, 99, { ok: true, data: 'stale' });
  env.reply(env.last, 1, { ok: true, data: '{"enabled":true}' });
  assert.deepEqual(await awake, { code: 0, stdout: '{"enabled":true}', stderr: '' });
  await settle();
  assert.deepEqual(env.request(), ['2', 'power']);
  env.reply(env.last, 2, { ok: false, error: 'Access denied' });
  assert.deepEqual(await power, { code: 1, stdout: '', stderr: 'Access denied' });
  const again = env.host.query('awake');
  await settle();
  env.reply(env.last, 3, { ok: true, data: 'null' });
  assert.equal((await again).stdout, 'null');
  assert.equal(env.processes.length, 1, 'No process is spawned per query');
  assert.equal(env.timers.size, 0);
});

test('duplicate queries share one request and the queue is bounded', async () => {
  const env = fixture({ maxQueue: 2 });
  const first = env.host.query('awake');
  assert.equal(env.host.query('awake'), first);
  const second = env.host.query('dnd');
  await assert.rejects(env.host.query('power'), /busy/);
  await assert.rejects(env.host.query('Bad Name'), /Invalid/);
  await settle();
  env.ready();
  await settle();
  env.reply(env.last, 1, { ok: true, data: '1' });
  await settle();
  env.reply(env.last, 2, { ok: true, data: '2' });
  assert.equal((await first).stdout, '1');
  assert.equal((await second).stdout, '2');
  assert.deepEqual(env.last.writes, ['1 awake\n', '2 dnd\n']);
});

test('a timed-out query kills the host; one hang restarts at once, repeated hangs back off', async () => {
  const env = fixture();
  const stuck = env.host.query('bluetooth', { timeout: 20000, timeoutMessage: 'Bluetooth timed out.' });
  const queued = env.host.query('awake');
  await settle();
  env.ready();
  await settle();
  const failures = [assert.rejects(stuck, /Bluetooth timed out/), assert.rejects(queued, /restarted after a timed-out query/)];
  env.advance(20000);
  await Promise.all(failures);
  await settle();
  assert.equal(env.processes[0].kills, 1);
  const again = env.host.query('awake', { timeout: 100 });
  await settle();
  assert.equal(env.processes.length, 2, 'A single hung query does not block the other statuses');
  env.ready();
  await settle();
  env.advance(100);
  await assert.rejects(again, /timed out/);
  await settle();
  await assert.rejects(env.host.query('awake'), /unavailable; retrying in 1 s/);
  assert.equal(env.processes.length, 2, 'No restart during backoff');
  env.advance(1000);
  const retry = env.host.query('awake');
  await settle();
  assert.equal(env.processes.length, 3);
  env.ready();
  await settle();
  env.reply(env.last, env.request()[0], { ok: true, data: 'ok' });
  assert.equal((await retry).stdout, 'ok');
});

test('unexpected exits and spawn failures back off with growing delays instead of looping', async () => {
  const env = fixture();
  const pending = env.host.query('awake');
  await settle();
  env.last.handlers.Stderr('powershell.exe failed to initialize');
  env.last.handlers.Exit({ code: -1073741502, success: false, signal: null });
  await assert.rejects(pending, /exited with code -1073741502: powershell.exe failed to initialize/);
  assert.equal(env.last.kills, 0, 'An exited host is not killed again');
  env.advance(1000);
  env.spawnError = new Error('Spawn denied');
  await assert.rejects(env.host.query('awake'), /Spawn denied/);
  env.advance(1000);
  await assert.rejects(env.host.query('awake'), /retrying in 4 s/, 'Second failure uses the next delay');
  env.advance(4000);
  env.spawnError = null;
  const recovered = env.host.query('awake');
  await settle();
  env.ready();
  await settle();
  env.reply(env.last, env.request()[0], { ok: true, data: 'ok' });
  assert.equal((await recovered).stdout, 'ok');
  assert.equal(env.processes.length, 2);
});

test('an idle exit after serving restarts lazily and retries the interrupted read once', async () => {
  const env = fixture();
  const first = env.host.query('awake');
  await settle();
  env.ready();
  await settle();
  env.reply(env.last, 1, { ok: true, data: 'one' });
  await first;
  env.last.handlers.Exit({ code: 0, success: true, signal: null });
  const second = env.host.query('awake');
  await settle();
  assert.equal(env.processes.length, 2, 'Clean idle exit needs no backoff');
  env.ready();
  await settle();
  const secondFailure = assert.rejects(second, /exited with code 0/, 'A host that never served is a failure, not a respawn loop');
  env.last.handlers.Exit({ code: 0, success: true, signal: null });
  await secondFailure;
  await settle();
  assert.equal(env.processes.length, 2);

  const env2 = fixture();
  const read = env2.host.query('dnd');
  await settle();
  env2.ready();
  await settle();
  env2.reply(env2.last, 1, { ok: true, data: 'first' });
  await read;
  const interrupted = env2.host.query('dnd');
  await settle();
  env2.last.handlers.Exit({ code: 0, success: true, signal: null });
  await settle();
  assert.equal(env2.processes.length, 2);
  env2.ready();
  await settle();
  assert.deepEqual(env2.request(), ['2', 'dnd'], 'The read-only request is replayed with its id');
  env2.reply(env2.last, 2, { ok: true, data: 'second' });
  assert.equal((await interrupted).stdout, 'second');
});

test('a host that never becomes ready is killed after the startup deadline', async () => {
  const env = fixture({ startTimeout: 30000 });
  const pending = env.host.query('awake');
  await settle();
  const failure = assert.rejects(pending, /did not start in time/);
  env.advance(30000);
  await failure;
  await settle();
  assert.equal(env.last.kills, 1);
});

test('close kills the host and rejects work; a spawn finishing after close is killed too', async () => {
  const env = fixture();
  const pending = env.host.query('awake');
  await settle();
  env.ready();
  await settle();
  env.host.close();
  await assert.rejects(pending, /closed/);
  await settle();
  assert.equal(env.last.kills, 1);
  assert.equal(env.timers.size, 0);
  await assert.rejects(env.host.query('awake'), /closed/);

  const late = fixture();
  late.holdSpawn();
  const waiting = late.host.query('awake');
  await settle();
  late.host.close();
  await assert.rejects(waiting, /closed/);
  late.finishSpawn();
  await settle();
  assert.equal(late.last.kills, 1);
});

test('a failed kill never lets a replacement run beside the old host', async () => {
  const env = fixture();
  const pending = env.host.query('awake', { timeout: 100 });
  await settle();
  env.ready();
  await settle();
  env.killError = new Error('kill denied');
  env.advance(100);
  await assert.rejects(pending, /timed out/);
  await settle();
  assert.match(env.errors.at(-1), /Could not stop .*kill denied/);
  await assert.rejects(env.host.query('awake'), /unavailable/);
  env.advance(1000);
  env.killError = null;
  const fresh = env.host.query('awake');
  await settle();
  assert.equal(env.processes[0].kills, 2, 'The old host is stopped before a replacement starts');
  assert.equal(env.processes.length, 2);
  env.ready();
  await settle();
  env.reply(env.last, env.request()[0], { ok: true, data: 'ok' });
  assert.equal((await fresh).stdout, 'ok');
});

test('hosts are recycled after a request budget without failing queued work', async () => {
  const env = fixture({ maxRequests: 1 });
  const first = env.host.query('awake');
  const second = env.host.query('dnd');
  await settle();
  env.ready();
  await settle();
  env.reply(env.last, 1, { ok: true, data: 'a' });
  assert.equal((await first).stdout, 'a');
  await settle();
  assert.equal(env.processes[0].kills, 1);
  assert.equal(env.processes.length, 2);
  env.ready();
  await settle();
  env.reply(env.last, 2, { ok: true, data: 'b' });
  assert.equal((await second).stdout, 'b');
});

test('exec adapter routes only the exact model commands to host queries', async () => {
  const calls = [];
  const exec = hostQueryExec({ query: async (name, options) => { calls.push([name, options]); return { code: 0 }; } }, [
    ['powershell.exe', ['-Command', 'status'], 'awake'],
  ]);
  await exec('powershell.exe', ['-Command', 'status'], { timeout: 5 });
  assert.deepEqual(calls, [['awake', { timeout: 5 }]]);
  await assert.rejects(exec('powershell.exe', ['-Command', 'toggle']), /not served/);
  await assert.rejects(exec('cmd.exe', ['-Command', 'status']), /not served/);
});

test('host script has fixed queries, validated names and line-ending independent text', () => {
  const script = powerShellHostScript([{ name: 'awake', init: 'Add-Type -AssemblyName X\r\n', run: "'a'\r\n'b'" }], { idleTimeout: 5 });
  assert(!script.includes('\r'));
  assert.match(script, /\$winarchyQueries\['awake'\] = \{\n'a'\n'b'\n\}/);
  assert(script.includes('.Wait(5)'));
  assert(!/Invoke-Expression|iex |\[scriptblock\]::Create/i.test(script), 'stdin must never be evaluated as code');
  assert.throws(() => powerShellHostScript([{ name: "x'; Remove-Item", run: '1' }]), /Invalid/);
});

test('a kill that never settles is bounded and cannot freeze later queries', async () => {
  const env = fixture({ startTimeout: 5000 });
  const pending = env.host.query('awake', { timeout: 100 });
  await settle();
  env.ready();
  await settle();
  env.killHang = true;
  env.advance(100);
  await assert.rejects(pending, /timed out/);
  await settle();
  env.advance(5000);
  await settle();
  assert.match(env.errors.at(-1), /kill timed out/);
  env.killHang = false;
  await assert.rejects(env.host.query('awake'), /unavailable/, 'Queries fail fast instead of waiting forever');
  env.advance(1000);
  const fresh = env.host.query('awake');
  await settle();
  assert.equal(env.processes[0].kills, 2);
  assert.equal(env.processes.length, 2);
  env.ready();
  await settle();
  env.reply(env.last, env.request()[0], { ok: true, data: 'ok' });
  assert.equal((await fresh).stdout, 'ok');
});

test('a write to a just-idled host replays the read on a fresh host without backoff', async () => {
  const env = fixture();
  const first = env.host.query('awake');
  await settle();
  env.ready();
  await settle();
  env.reply(env.last, 1, { ok: true, data: 'one' });
  await first;
  env.last.write = async () => { throw new Error('pipe closed'); };
  const second = env.host.query('awake');
  await settle();
  assert.equal(env.processes[0].kills, 1);
  assert.equal(env.processes.length, 2);
  env.ready();
  await settle();
  assert.deepEqual(env.request(), ['2', 'awake']);
  env.reply(env.last, 2, { ok: true, data: 'two' });
  assert.equal((await second).stdout, 'two');
});

test('a late spawn whose kill fails is cleared by its exit event', async () => {
  const env = fixture();
  env.holdSpawn();
  const waiting = env.host.query('awake');
  await settle();
  const failure = assert.rejects(waiting, /did not start/);
  env.advance(60000);
  await failure;
  env.killError = new Error('kill denied');
  env.finishSpawn();
  await settle();
  assert.equal(env.processes[0].kills, 1);
  env.killError = null;
  env.processes[0].handlers.Exit({ code: 1 });
  env.advance(1000);
  const fresh = env.host.query('awake');
  await settle();
  assert.equal(env.processes[0].kills, 1, 'An exited zombie is not killed again');
  assert.equal(env.processes.length, 2);
  env.ready();
  await settle();
  env.reply(env.last, env.request()[0], { ok: true, data: 'ok' });
  assert.equal((await fresh).stdout, 'ok');
});
