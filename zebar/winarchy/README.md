# Winarchy

Omarchy-inspired desktop bar for Windows, powered by Zebar.

## Startup

`zebar/settings.json` selects `winarchy / bar / default` as the only startup widget. GlazeWM launches Zebar on startup and stops it on shutdown; the existing Windows GlazeWM autostart therefore also starts Winarchy after sign-in. Restarting Zebar or GlazeWM loads Winarchy automatically. The popup is preloaded by the bar, not separately configured as a startup widget.

## Source layout

The widget HTML files contain markup only. `widgets/bar/bar.css` and
`widgets/bar/bar.mjs` own the bar's styles and behavior. The reusable popup loads
`widgets/popup/popup.css` and `widgets/popup/bootstrap.mjs`, which resets the
session DOM and starts the calendar or system dispatcher.

`widgets/popup/system.mjs` dispatches to the individual Audio, Network, Battery,
Bluetooth, Display and GlobalProtect renderers. Shared popup DOM helpers live in
`dom.mjs`; shared SVG icons, including the Network/GlobalProtect external-link
arrow, live in `widgets/shared/icons.mjs`. `providers.mjs` handles session-scoped
provider subscriptions. Models, native bridges, caches and window lifecycle
helpers remain under `widgets/shared`.
All assets are included by the existing widget file globs; no build step is needed.

After changing a native command, run `node scripts\sync-winarchy-permissions.mjs`
from the `.glzr` directory to regenerate the exact shell allowlists in
`zpack.json`. `--check` verifies them without writing; the test suite also runs
this check. Only shell command permissions are generated; widget layout and
other pack settings stay unchanged.

Obsolete system/drive rendering and session-action helpers, styles and permissions
have been removed. Restart Zebar after updating to unload the old shutdown,
logout and lock permissions.

## Bar background

The bar uses Catppuccin Mocha Base (`#1e1e2e`) and the normal native window layer, so browser/video and GlazeWM fullscreen can cover it without custom fullscreen detection or layer switching. It does not dock or reserve Windows work area. GlazeWM alone keeps tiled windows below it with a DPI-scaled `gaps.outer_gap.top` of `28px`, matching the bar height; fullscreen ignores that gap. Floating and unmanaged windows can cover the bar if moved over it. Window shadows may fall over the bar because it is deliberately not topmost. Left-side workspace and tiling-direction controls do not highlight on mouseover; focused-workspace indicators and keyboard-focus outlines remain unchanged. Restart Zebar and reload GlazeWM configuration after changing the layer, docking or gap settings.

## PowerToys Awake toggle

A coffee icon sits immediately left of the centered clock without moving it.
While Awake is on it is always visible; while off it only fades in when the
pointer is over the bar (or when keyboard-focused) and hides again as soon as
the pointer leaves. Off uses the muted color; on uses normal foreground.
Because WebView2 can miss the leave event when the cursor exits the bar
quickly, the bar also checks the native cursor position every 250 ms while
hovered and hides the off icons once the cursor is outside the bar window.
Clicking switches PowerToys Awake between passive and indefinite mode. Screen,
timer and other PowerToys settings are preserved. Enable Awake in PowerToys
Settings first; the button is disabled when its settings or process are missing.

The bar reads the live process/settings at startup, every ten seconds and on
hover, so changes in PowerToys also update the icon. Clicks re-read the native
state under a cross-monitor mutex before toggling; no duplicate Awake process
is launched. Failures appear in the bar's existing error indicator. Normal
Windows sleep behavior resumes in passive mode; Awake does not bypass the
Windows lock screen. Restart Zebar after updating to load the new exact shell
permissions.

## Windows Do not disturb toggle

A 10px muted-bell icon sits left of Awake and follows the same visibility
(always shown when on, hover-only when off) and muted/off versus normal/on colors. It toggles Windows Do not
disturb itself, not application notification permissions or a Focus timer.
State is read at startup, on hover and every ten seconds.

Windows exposes no public setter for this switch. The native helper uses the
Quiet Hours COM interface to switch between unrestricted and priority-only
notifications, then verifies the effective profile before reporting success.
Turning off also dismisses an active automatic quiet moment without deleting
its configured rule. Scheduled/fullscreen rules may activate again later,
just as when using the Windows switch. Alarms-only counts as enabled.
No registry blobs are edited and no keyboard shortcuts or Windows panels
are opened. Unsupported interfaces, policy restrictions and native failures
are reported in the bar instead of pretending the toggle succeeded.
Restart Zebar to load the exact read/toggle shell permissions.

## Windows Night light toggle

A 10px moon icon sits left of Do not disturb and Awake. Like the other two,
it is always shown when on and appears on bar hover or keyboard focus when off, muted when off and normal when on.
Clicking toggles Windows Night light; its schedule and color temperature are
not changed. External and scheduled changes refresh on hover and every ten
seconds. Unsupported displays disable the button.

There is no public Windows Night light toggle API. The helper validates the
current CloudStore/Bond CompactBinary state before updating only its on/off
state and manual-transition timestamps. It does not use fixed byte offsets,
change the settings blob, simulate keyboard input or open Settings. Unknown
formats/fields are rejected without writing, and failures use the bar error
indicator. Monitor-bar clicks are serialized with a native mutex; a changed
snapshot is not overwritten. Restart Zebar to load the exact shell permissions.

## Persistent status hosts

The bar no longer starts a new `powershell.exe` for each status poll. Each
monitor bar keeps one long-lived PowerShell status host for Awake, Do not
disturb, Night light and power status. The bar holding the polling lease
starts two more hosts on first use: one for network statistics and
GlobalProtect status, and one for Bluetooth status. Bluetooth has its own host
so that its slow WinRT reads cannot delay or restart network status. Before a
host reports ready it compiles its `Add-Type`/C# helpers once. After that, the
bar writes `<id> <query>` lines to its stdin. The host answers with one JSON
line per request, using the same id. stdin can only pick a fixed query by
name. The full host script, including every status script, is the exact
`zpack.json` allowlist entry, and stdin is never evaluated as code. Each host
script is generated from the same model scripts as the one-shot commands.

Requests are serialized, with a bounded queue and one entry per query, and
keep their existing 15/20-second deadlines. A timed-out query kills its host.
A host that fails to start, exits unexpectedly or cannot be stopped is
restarted only when the next poll needs it, with a backoff of 30 s, 60 s,
2 min and then 5 min. The affected icons show their unavailable state
meanwhile; there is no fallback to spawning per poll. No replacement starts
until the old process is confirmed stopped. Hosts exit on their own after two
minutes without requests or when Zebar closes their stdin, so widget reloads
and Zebar crashes cannot leave orphans behind. A host is also recycled after
10,000 requests. Toggles and all popup actions/queries keep their existing
one-shot commands. Regenerate permissions after changing a status script, and
restart Zebar to load the host permissions.

## Reusable popups

Restart Zebar after updating. Bar startup preloads one native popup WebView and all its modules in the background. It starts as a transparent, nonfocused 1px surface outside the entire virtual desktop, then hides itself without rendering providers or waiting for animation frames. All monitor bars share one startup lock and cache, so they do not create duplicate windows. Once startup finishes, even the first click reuses the loaded WebView. A click during startup waits for completion; if prewarming fails, a real click retries normally.

Subsequent openings, type changes and moves between monitor bars reuse the same WebView. Every opening reasserts the native topmost layer after showing the window, without stealing focus, so reused popups stay above ordinary and floating windows. Closing hides the window instead of destroying it. One hidden WebView stays alive until Zebar exits. No extra npm build or local SDK bundle is needed.

Each opening gets fresh content and a new request ID. Hiding or replacing a session stops its providers, timers, sizing observer and storage/resize listeners; no popup polling continues while hidden. Provider unsubscriptions finish before the next session subscribes to the same config. Stale focus/outside-click requests cannot dismiss a replacement, and a destroyed or failed cached window is recreated on the next click. The native window is shown while CSS is still transparent before waiting for paint, because hidden WebViews can suspend animation frames.

## Audio crash workaround

The Audio popup shows input volume and device selection below the matching
output controls, separated by a divider without an extra heading or input toggle.
Each section independently follows its Windows default device;
selection changes all three Windows default roles for that direction.

Only the persistent monitor bars subscribe to Zebar's native audio provider. The Audio popup receives serializable playback and recording snapshots through `BroadcastChannel` and routes volume/mute commands to one responding bar, so multi-monitor desktops do not execute a command twice. Closing/replacing the popup closes only its channel, timer and pending requests; it never creates, stops or restarts the native audio provider. Device selection uses narrowly permitted one-shot popup shell commands for playback and recording endpoints; subsequent state comes from the bar.

This avoids Zebar 3.3.1 stopping its shared audio provider on popup close and leaving an endpoint notification callback registered after freeing it. Command failures/timeouts are reported without automatic retries. Missing bars disable controls; there is deliberately no fallback native popup provider. This is a lifecycle workaround, not a fix for all native audio bugs. Restart Zebar after updating to load the recording-device selection permission and discard any callbacks left behind by the old code. No upstream changes are required.

## Display popup

The Display popup is a minimal, read-only panel matching the other Omarchy-style popups: monospace typography, square accent border, flat sections and monitor rows. It shows the current monitor's Windows scale and connected displays, with the current monitor highlighted. Resolution and per-monitor scale are available in each row's tooltip. There are no settings links, brightness/text-size controls, refresh buttons or explanatory footers. Data is refreshed on each opening using Zebar's monitor API; no shell commands or extra display permissions are needed. Restart Zebar to unload the previously added display-helper permissions.

## Battery popup

The compact battery popup shows charge, a charge bar, full-charge capacity (Wh), cycles, time to full and charging/discharging watts. Missing firmware data is shown as `—`. Capacity is queried once per opening with a read-only Windows CIM command; the other values come from Zebar. System/drive details, health and session actions are removed. Power-profile controls are intentionally omitted because Windows power modes are not uniformly available through simple power-plan commands. Restart Zebar to load the added capacity-query permission.

The bar's power-status read goes through its persistent status host (see
below). The popup's capacity read uses the bounded read-only query executor.
Both reads fail after 15 seconds; reopening
the popup cannot start a duplicate capacity process while its previous read is
still active. A successful `null` firmware result remains unavailable (`—`).
Execution failures, timeouts and malformed responses are reported instead of
being treated as missing firmware.

## Bluetooth background status

The bar refreshes the status of known/paired Bluetooth devices every 30 seconds, including while the popup is closed. One monitor bar holds a polling lease to avoid duplicate background queries. Only paired/connected devices are cached; nearby discovery runs exclusively while the popup is open (every 10 seconds, with an eight-second native search and no overlapping scans). The popup displays the paired cache immediately, then refreshes live status. Late background reads do not overwrite a newer popup cache. Query failures preserve the last cached display; blocked storage disables background polling without affecting the popup's live queries. Restart Zebar after changing `zpack.json` to load the bar's added status-only permission; pairing, discovery and radio changes remain popup-only.

## Dedicated GlobalProtect popup

A custom globe/shield icon sits first in the bar's right-hand area, before Bluetooth. It is visible only when GlobalProtect is installed in its standard location, muted when disconnected and full foreground when connected. It uses the existing background status poll and shared snapshots, including updates from the VPN popup.

The GlobalProtect popup provides a Connect/Disconnect switch and a small Open client action for the official Windows GlobalProtect client installed under `%ProgramFiles%\Palo Alto Networks\GlobalProtect\PanGPA.exe`. Restart Zebar after changing `zpack.json` so it loads the new narrowly scoped shell permissions.

Before sending Connect/Disconnect, the helper moves only the verified GlobalProtect main window beside the visible Zebar popup: right first, then left, below or above, with a 12-physical-pixel gap. Placement uses per-monitor DPI-aware physical coordinates and the popup monitor's working area, without resizing, changing z-order or activating the window. Login/MFA windows and explicit Open client requests are not moved. If no non-overlapping position fits or Windows rejects the move, the VPN action still proceeds and the popup reports a placement warning. The client can briefly overlap while initially opening, and may reposition itself afterward. This adds native window control to the existing PowerShell helper; Cortex compatibility is not guaranteed. Automatic hiding after confirmed VPN state remains unchanged.

The Network popup shows the actual Wi-Fi SSID and the same compact two-column overview for Wi-Fi and Ethernet (gateway ping, receiving/sending rates, adapter byte totals, IP address and link rate). VPN controls are now exclusively in the GlobalProtect popup. The overview places Link rate beside Ping and Gateway beside IP. The shorter IP label and non-wrapping address values keep IPv4 addresses on one line. Click either IP or Gateway value (or focus it and press Enter/Space) to copy that address to the clipboard; unavailable values are not interactive. Rates appear after two samples; totals are Windows adapter counters, not usage since opening the popup. Ping measures the local gateway, not internet reachability. DNS controls and WLAN selection are omitted: the native WLAN scan terminated without diagnostics on this machine, so joining networks remains in Windows Settings. The header arrow button opens the native Windows network selection flyout (`ms-availablenetworks:`), with the same arrow, transparent square button and hover/focus outline as the GlobalProtect Open client action. Before opening the native flyout, Zebar hides the Network popup and allows a short focus-transition interval, then sends the URI once. This avoids a late popup focus change interfering with cold-start flyout activation; no second invocation is sent because it could toggle the flyout closed. Explorer is started with `shellSpawn`: URI activation is asynchronous, so its eventual exit code and flyout startup time are not treated as failure. Only an actual process-start failure restores the original popup and reports the error. The exact flyout presentation depends on the Windows version. Wi-Fi power and joining networks are handled by Windows, not a PowerShell/WinRT radio helper. The helper and its shell permissions were removed because Cortex XDR blocked its status script (`ioc.amsi_static_invocation`) and terminated the GlazeWM → Zebar process chain. Without radio queries, the popup reports connection state but does not distinguish powered-off Wi-Fi from disconnected Wi-Fi. Restart Zebar to unload the old scripts and permissions. Ethernet shows its link rate in the overview, not the hero. Connection details are omitted; explanatory status/MFA text appears only when needed. The persistent bar polls connection, traffic and VPN status every 30 seconds, even when the popup is closed. An open Network popup polls network data every second; an open GlobalProtect popup polls VPN status every second; busy guards prevent overlapping native queries. One monitor bar holds a short-lived polling lease to avoid duplicate queries on multi-monitor desktops. Results are shared through localStorage; the popup uses fresh background results for its initial display, then makes its own one-second queries. Fresh background status (at most 35 seconds old) is usable immediately; older display-cache values expire after two minutes and keep switches disabled until a live query succeeds. No credentials or pending operations are stored. If the bar, background queries or storage are unavailable, the popup falls back to its own queries. Restart Zebar to load the bar's added status-only permissions; actions remain popup-only.

Status is polled every second while the popup is open (every 30 seconds by the background bar) from the PANGP/GlobalProtect adapter (up, with a non-link-local IPv4 address), independently of the default route, so split tunnels are included. This is an adapter-level indication, not an internet or gateway reachability test.

Network statistics and GlobalProtect status queries have a 15-second deadline;
Bluetooth status and discovery queries have a 20-second deadline. The bar's
background reads run in its persistent hosts (see below). The popup's
read-only queries use spawned processes so timeout can terminate the exact
process through Zebar's native API. A replacement of the same query is blocked
until native exit is observed or the native kill request succeeds. A failed kill
keeps the query blocked until exit; failures are reported rather than spawning
overlapping processes. Each query owns and releases its event subscription,
including after a kill (Zebar 3.3.1 emits no termination event in that case).
Mutating VPN/Bluetooth
actions keep their existing one-shot execution and are never cancelled or
automatically retried by this query executor.

Network and Bluetooth poller leases are acquired and released under Web Locks.
The lock stays held until that polling round completes, so concurrent monitor
bars cannot both acquire a lease or start overlapping background rounds. If
Web Locks are unavailable, background polling reports the problem and stays
disabled; popup live queries remain independent.

The network statistics command reads all active Wi-Fi and Ethernet adapters and associates
each SSID with its adapter GUID. The bar and popup select the same adapter as
their connection display by GUID, MAC address, or an unambiguous non-link-local
IPv4 match when MAC data is absent. An unmatched adapter's statistics are never
combined with the displayed interface. Switching interfaces clears old metrics
and starts a new rate baseline. The identity-aware traffic cache uses a new
version, so older mixed-interface entries are ignored. Restart Zebar after
updating to load the regenerated exact statistics-query permissions.

Network polling updates the existing controls in place, preserving keyboard
focus on IP/Gateway copy buttons and the Windows network flyout button. Failed
statistics queries show an inline error and clear stale metrics; the next
successful query starts a fresh rate baseline.

The VPN operation's two-minute deadline starts before the native action is sent
and includes both action delivery and status confirmation, independently of
status polling. Failed or stalled native calls cannot leave the popup busy
indefinitely. Confirmation, timeout and popup dismissal clear session timers
and release dismissal retention; timeout never resends or cancels the action.
If native delivery times out, its outcome is reported as unknown and Open client
remains available. Connect/Disconnect stay disabled, including after reopening
the popup, until that native call actually settles. Late results cannot restart
the old operation or hide the client. Open client and automatic client hiding
also have bounded UI waits.

The Network bar icon keeps its normal connection color when a VPN is active.
VPN connection state is shown only by the dedicated GlobalProtect icon.

Actions open the existing client and send one bounded Windows `BM_CLICK` to its verified, enabled, visible Connect or Disconnect button. Tested with GlobalProtect 6.3.3 and English button labels, ID `1160`. No passwords are stored, no adapters or services are toggled, and MFA/SSO remain in the official client. Changes to the client UI, language, or company policy can prevent automation; Open client remains the manual fallback.

An accepted click is shown as pending until adapter status matches. At the first matching status poll (normally within one second), the popup hides only the verified GlobalProtect main window using Windows `ShowWindowAsync(SW_HIDE)`; it does not terminate the client or hide separate login/MFA windows. While login/MFA is pending or an operation fails, the client remains available. Explicitly choosing Open client during a pending operation cancels automatic hiding for that operation. An already dismissed client is left alone. Restart Zebar to load the updated shell permissions. If login or disconnection does not complete within two minutes, check the official client before retrying. The GlobalProtect popup stays open while Connect/Disconnect is pending, including focus changes and clicks in the client/MFA window. Normal focus-loss and outside-click dismissal resume when adapter status matches or the operation times out; Escape and the bar toggle still close it immediately. Retention has a bounded fallback deadline if the operation or WebView fails.

## Tests

```sh
node --experimental-vm-modules --test zebar/winarchy/tests/*.test.mjs
```

Run from the `.glzr` directory. On Windows, the browser suite uses installed Edge with mocked native APIs; it does not connect or disconnect the real VPN.
