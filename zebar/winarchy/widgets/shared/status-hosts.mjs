import { powerShellHostScript, hostQueryExec } from './powershell-host.mjs';
import { awakeStatusArgs } from './awake-model.mjs';
import { dndNative, dndResultScript, dndStatusArgs } from './dnd-model.mjs';
import { nightLightNative, nightLightResultScript, nightLightStatusArgs } from './night-light-model.mjs';
import { powerStatusArgs, powerStatusScript } from './battery-model.mjs';
import { bluetoothArgs, bluetoothCompileScript, bluetoothStatusScript } from './bluetooth-model.mjs';
import { globalProtectArgs, globalProtectAppScript, globalProtectStatusScript } from './globalprotect-model.mjs';
import { networkStatsCommand } from './network-stats.mjs';

// Each query reuses its model's exact status script; `args` is the one-shot
// command the model asks for, which the bar routes to the persistent host.
const addType = source => `Add-Type -TypeDefinition @'\n${source.trim()}\n'@`;
const exact = args => '^' + args.join(' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
function hostSpec(label, queries) {
  const args = ['-NoProfile', '-NonInteractive', '-Command', powerShellHostScript(queries)];
  return Object.freeze({ label, args, queries, permission: { program: 'powershell.exe', argsRegex: exact(args) } });
}

// Polled by every monitor bar; types are compiled once per host.
export const statusHost = hostSpec('Status host', [
  { name: 'awake', args: awakeStatusArgs, run: awakeStatusArgs[3] },
  { name: 'dnd', args: dndStatusArgs, init: addType(dndNative), run: `$dndAction = 'status'\n${dndResultScript}` },
  { name: 'night-light', args: nightLightStatusArgs, init: addType(nightLightNative),
    run: `$nightLightAction = 'status'\n${nightLightResultScript}` },
  { name: 'power', args: powerStatusArgs, init: 'Add-Type -AssemblyName System.Windows.Forms', run: powerStatusArgs[3] },
]);
// Background pollers run only in the bar holding the polling lease, so these
// hosts start lazily there. Bluetooth is separate: its slow WinRT reads and
// timeouts must not delay or restart network/VPN status.
export const networkHost = hostSpec('Network status host', [
  { name: 'network-stats', args: ['-NoProfile', '-NonInteractive', '-Command', networkStatsCommand], run: networkStatsCommand },
  { name: 'globalprotect', args: globalProtectArgs('status'), run: `${globalProtectAppScript}\n${globalProtectStatusScript}` },
]);
export const bluetoothHost = hostSpec('Bluetooth status host', [
  { name: 'bluetooth', args: bluetoothArgs('status'), init: bluetoothCompileScript, run: bluetoothStatusScript },
]);
export const statusHostPermissions = [statusHost, networkHost, bluetoothHost].map(spec => spec.permission);

// createHost(args, options) -> { query, close }, e.g. the native Zebar host.
export function startStatusHost(spec, createHost, options = {}) {
  const host = createHost(spec.args, { label: spec.label, ...options });
  return {
    exec: hostQueryExec(host, spec.queries.map(query => ['powershell.exe', query.args, query.name])),
    close: () => host.close(),
  };
}
