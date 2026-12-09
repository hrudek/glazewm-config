// One long-lived powershell.exe serves fixed, read-only status queries over
// stdin/stdout. Spawning a process per poll burned CPU, triggered EDR scans and
// failed noisily (0xc0000142) while Windows tore down the desktop at shutdown.
// stdin only selects a query by name, so the exact shell allowlist still
// covers every line of PowerShell that can run. Actions stay one-shot.

const namePattern = /^[a-z][a-z-]{0,31}$/;

// Each query may compile its types once (init) and then runs in a child scope.
// A failed init only breaks that query; the others remain available.
export function powerShellHostScript(queries, { idleTimeout = 120000 } = {}) {
  const blocks = queries.map(({ name, init = '', run }) => {
    if (!namePattern.test(name)) throw new Error(`Invalid PowerShell host query name: ${name}`);
    return `try {
${init}
$winarchyQueries['${name}'] = {
${run}
}
} catch { $winarchyBroken['${name}'] = $_.Exception.GetBaseException().Message }`;
  });
  // Working-tree line endings must not change the allowlisted command.
  return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$winarchyQueries = @{}
$winarchyBroken = @{}
${blocks.join('\n')}
$winarchyInput = [System.IO.StreamReader]::new([Console]::OpenStandardInput())
[Console]::Out.WriteLine('{"ready":true}')
[Console]::Out.Flush()
while ($true) {
  $winarchyRead = $winarchyInput.ReadLineAsync()
  # Orphaned hosts (widget reloaded without cleanup) exit when idle; EOF means Zebar is gone.
  if (-not $winarchyRead.Wait(${idleTimeout})) { exit 0 }
  $winarchyLine = $winarchyRead.Result
  if ($null -eq $winarchyLine) { exit 0 }
  if ($winarchyLine -notmatch '^(\\d{1,9}) ([a-z][a-z-]{0,31})$') { continue }
  $winarchyId = $Matches[1]
  $winarchyName = $Matches[2]
  try {
    if ($winarchyBroken.ContainsKey($winarchyName)) { throw $winarchyBroken[$winarchyName] }
    if (-not $winarchyQueries.ContainsKey($winarchyName)) { throw "Unknown status query: $winarchyName" }
    $winarchyData = (& $winarchyQueries[$winarchyName]) -join ''
    $winarchyReply = '{"id":' + $winarchyId + ',"ok":true,"data":' + (ConvertTo-Json -InputObject ([string]$winarchyData) -Compress) + '}'
  } catch {
    $winarchyReply = '{"id":' + $winarchyId + ',"ok":false,"error":' + (ConvertTo-Json -InputObject ([string]$_.Exception.GetBaseException().Message) -Compress) + '}'
  }
  [Console]::Out.WriteLine($winarchyReply)
  [Console]::Out.Flush()
}`.replace(/\r\n/g, '\n');
}

// Requests are serialized: one line in flight, a bounded queue and one entry per
// query name. A timed-out query kills the host; restarts are lazy (driven by the
// next poll). Only a first hung query restarts at once; other and repeated
// failures back off, so a failing host never spawns in a tight loop.
// Results use the exec shape ({ code, stdout, stderr }) so models stay unchanged.
export function createPowerShellHost(spawn, kill, args, {
  program = 'powershell.exe', label = 'PowerShell status host',
  schedule = setTimeout, cancel = clearTimeout, now = Date.now,
  startTimeout = 60000, restartDelays = [30000, 60000, 120000, 300000],
  maxQueue = 8, maxRequests = 10000, reportError = console.error,
} = {}) {
  let closed = false;
  let current = null;
  let zombie = null;
  let stopping = 0;
  let failures = 0;
  let retryAt = 0;
  let nextId = 0;
  let inflight = null;
  const queue = [];

  const unavailable = () => new Error(`${label} unavailable; retrying in ${Math.max(1, Math.ceil((retryAt - now()) / 1000))} s.`);
  function settle(task, error, result) {
    if (task.done) return;
    task.done = true;
    if (task.timer !== undefined) cancel(task.timer);
    if (error) task.reject(error);
    else task.resolve(result);
  }
  function failAll(error) {
    const tasks = inflight ? [inflight, ...queue.splice(0)] : queue.splice(0);
    inflight = null;
    for (const task of tasks) settle(task, error);
  }
  function detach(host) {
    current = null;
    if (host.startTimer !== undefined) cancel(host.startTimer);
    host.startTimer = undefined;
  }
  // No replacement is spawned until the old process is confirmed stopped. A kill
  // that never settles is bounded too and then counts as failed (zombie).
  function stop(host) {
    if (!host.process || host.exited || host.stopping) return;
    host.stopping = true;
    stopping++;
    let deadline;
    Promise.race([
      Promise.resolve().then(() => kill(host.process)),
      new Promise((_, reject) => { deadline = schedule(() => reject(new Error('kill timed out')), startTimeout); }),
    ]).then(() => { host.exited = true; }, error => {
      if (!host.exited) {
        zombie = host;
        retryAt = Math.max(retryAt, now() + restartDelays[0]);
      }
      reportError(new Error(`Could not stop ${label}: ${error?.message ?? error}`));
    }).finally(() => {
      cancel(deadline);
      host.stopping = false;
      stopping--;
      start();
    });
  }
  // A first hung query restarts at once; repeated failures back off.
  function fail(host, error, { exited = false, hung = false } = {}) {
    if (host !== current) return;
    detach(host);
    failures++;
    const step = hung ? failures - 1 : failures;
    retryAt = step ? now() + restartDelays[Math.min(step, restartDelays.length) - 1] : 0;
    failAll(error);
    if (exited) host.exited = true;
    else stop(host);
  }
  function start() {
    if (closed || current || stopping || !queue.length) return;
    if (now() < retryAt) { failAll(unavailable()); return; }
    if (zombie) {
      const host = zombie;
      zombie = null;
      stop(host);
      return;
    }
    const host = { process: null, ready: false, exited: false, served: 0, stderr: '' };
    current = host;
    host.startTimer = schedule(() => fail(host, new Error(`${label} did not start in time.`)), startTimeout);
    Promise.resolve().then(() => spawn(program, args)).then(process => {
      host.process = process;
      process.onExit(status => exited(host, status));
      // Closed or failed while spawning: the late process still needs cleanup.
      if (host !== current) { stop(host); return; }
      process.onStdout(line => receive(host, line));
      process.onStderr(line => { host.stderr = `${host.stderr}${line}\n`.slice(-2000); });
    }).catch(error => fail(host, error, { exited: !host.process }));
  }
  function pump() {
    const host = current;
    if (!host) { start(); return; }
    if (!host.ready || inflight || !queue.length) return;
    const task = queue.shift();
    inflight = task;
    task.timer = schedule(() => {
      if (inflight !== task) return;
      inflight = null;
      settle(task, new Error(task.timeoutMessage));
      fail(host, new Error(`${label} was restarted after a timed-out query.`), { hung: true });
    }, task.timeout);
    Promise.resolve().then(() => host.process.write(`${task.id} ${task.name}\n`)).catch(error => {
      // A proven host that just went idle: replay the read once on a fresh host.
      if (host === current && inflight === task && host.served > 0 && !task.retried) {
        inflight = null;
        cancel(task.timer);
        task.timer = undefined;
        task.retried = true;
        queue.unshift(task);
        detach(host);
        stop(host);
        return;
      }
      fail(host, new Error(`${label} request failed: ${error?.message ?? error}`));
    });
  }
  function receive(host, line) {
    if (host !== current) return;
    let message;
    try {
      message = JSON.parse(String(line).replace(/^﻿/, '').trim());
    } catch {
      return; // Not protocol output (for example a stray PowerShell warning).
    }
    if (message?.ready === true && !host.ready) {
      host.ready = true;
      cancel(host.startTimer);
      host.startTimer = undefined;
      pump();
      return;
    }
    const task = inflight;
    if (!task || message?.id !== task.id) return;
    inflight = null;
    failures = 0;
    host.served++;
    settle(task, null, message.ok === true
      ? { code: 0, stdout: String(message.data ?? ''), stderr: '' }
      : { code: 1, stdout: '', stderr: String(message.error || `${label} query failed.`) });
    // Recycle long-lived hosts so slow native leaks cannot accumulate.
    if (host.served >= maxRequests) {
      detach(host);
      stop(host);
      return;
    }
    pump();
  }
  function exited(host, status) {
    host.exited = true;
    if (host === zombie) {
      zombie = null;
      start();
      return;
    }
    if (host !== current) return;
    const code = status?.code ?? status?.exitCode ?? null;
    // Exit 0 is an idle timeout or closed stdin. Queries are read-only, so an
    // interrupted one is retried once by a fresh host, but only after this host
    // proved it works; otherwise a broken stdin would respawn in a tight loop.
    if (code === 0 && host.served > 0) {
      detach(host);
      if (inflight) {
        const task = inflight;
        inflight = null;
        if (task.timer !== undefined) cancel(task.timer);
        task.timer = undefined;
        if (task.retried) settle(task, new Error(`${label} stopped during the query.`));
        else {
          task.retried = true;
          queue.unshift(task);
        }
      }
      start();
      return;
    }
    const detail = host.stderr.trim().split('\n').at(-1);
    fail(host, new Error(`${label} exited${code === null ? '' : ` with code ${code}`}${detail ? `: ${detail}` : '.'}`), { exited: true });
  }
  return {
    query(name, { timeout = 15000, timeoutMessage = 'Status query timed out.' } = {}) {
      if (closed) return Promise.reject(new Error(`${label} closed.`));
      if (!namePattern.test(name)) return Promise.reject(new Error(`Invalid PowerShell host query: ${name}`));
      const existing = inflight?.name === name ? inflight : queue.find(task => task.name === name);
      if (existing) return existing.promise;
      if (!current && now() < retryAt) return Promise.reject(unavailable());
      if (queue.length + (inflight ? 1 : 0) >= maxQueue) {
        return Promise.reject(new Error(`${label} is busy; no query was queued.`));
      }
      nextId = nextId % 999999999 + 1;
      const task = { id: nextId, name, timeout, timeoutMessage, done: false };
      task.promise = new Promise((resolve, reject) => { task.resolve = resolve; task.reject = reject; });
      queue.push(task);
      pump();
      return task.promise;
    },
    close() {
      if (closed) return;
      closed = true;
      failAll(new Error(`${label} closed.`));
      const host = current;
      if (host) {
        detach(host);
        stop(host);
      }
      if (zombie) {
        const host = zombie;
        zombie = null;
        stop(host);
      }
    },
  };
}

// Routes the models' exact status commands to named host queries.
export function hostQueryExec(host, routes) {
  const names = new Map(routes.map(([program, args, name]) => [JSON.stringify([program, args]), name]));
  return (program, args, options) => {
    const name = names.get(JSON.stringify([program, args]));
    return name ? host.query(name, options)
      : Promise.reject(new Error('This command is not served by the persistent PowerShell host.'));
  };
}
