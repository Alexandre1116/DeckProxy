# DeckProxy

**CLIProxyAPI on your Stream Deck.** Keep an eye on remaining usage and request counts without leaving your desk.

DeckProxy is a Stream Deck plugin for CLIProxyAPI. Add an action to a key, choose your account or request period, and refresh it with a press.

## Download and install

1. Download the `.streamDeckPlugin` installer from the [latest release](https://github.com/Alexandre1116/DeckProxy/releases/latest).
2. Open the downloaded file on a Windows or macOS computer with Stream Deck **7.6 or later**.
3. In the Stream Deck app, drag an action from **DeckProxy** onto a key.
4. Enter your CLIProxyAPI address and management key, then select **Test connection**. Settings save automatically.

Use an address reachable from the computer running Stream Deck. For a proxy on another machine, `localhost` refers to the Stream Deck computer. Remote management must be enabled on the proxy when connecting remotely.

## Actions

### Usage remaining

Select an account to show its available usage windows. The key can display a short window, such as five hours or one day, alongside a weekly window when the provider supplies them.

- Set the normal, medium and low colors, background, and percentage thresholds.
- Enable blinking at the low threshold.
- Press the key to refresh. A green check confirms success, and an alert indicates a failed refresh.
- Quota refreshes automatically every two minutes. A `STALE` indicator marks the last known values after a temporary failure.

When a provider reports the reset time for a quota window, the key shows a countdown to the right of the remaining percentage. It rounds to the nearest day for at least 24 hours, hour for at least one hour, or minute below one hour (at least `1m` until reset). For example, 1 hour 2 minutes shows as `1h`, and 5 days 20 hours shows as `6d`. The countdown updates locally without contacting the provider. When the reset is missing, invalid or elapsed, the key keeps the window label instead of guessing.

The countdown works with the reported windows from Codex, Claude, Kimi (both domains), xAI and Antigravity. Other providers need a compatible CLIProxyAPI quota provider; its `quota/fetch` buckets must include a reset timestamp to show a countdown. Availability depends on the account, provider, proxy version and installed quota providers. A missing quota value is shown as unavailable.

For Antigravity, select the account under **Usage remaining**. Existing quota keys also work without replacing the key. CLIProxyAPI must return a project ID for the account in its management account list; if the key says `Missing project`, check the account and proxy version. The key shows up to two windows, using the lowest remaining percentage across model groups for each window.

### Requests

Choose the current hour, day, week or month. Customize the text, accent and background colors, and choose whether to show the period on the key.

Enable **Collect requests from the queue** to count requests. The plugin reads the proxy's usage queue every 15 seconds and stores counts locally on the Stream Deck computer. Enable usage statistics in CLIProxyAPI as well. Counts cover records collected by the plugin while it is running. Reading the queue removes records, so other consumers of the same queue may miss them.

## Connection and storage

DeckProxy uses the CLIProxyAPI management API and its management key. The Stream Deck app stores the shared connection settings, including the management key. Request counts are stored in `~/.cliproxy-streamdeck/counts.sqlite` on the computer running the plugin.

## Build from source

The source is in [`pt.cli-proxy.monitor.sdPlugin`](pt.cli-proxy.monitor.sdPlugin). With Node.js and the [Stream Deck CLI](https://docs.elgato.com/streamdeck/cli/overview/) installed, run:

```sh
streamdeck pack pt.cli-proxy.monitor.sdPlugin
```

The manifest targets the Stream Deck Node.js 24 runtime.

Run the quota regression tests with `node --test`.

## Version history

The original v1.0 source is preserved in the `v1.0` Git tag, and its original installer is in [`versions`](versions/). v3.6.1 added Antigravity quota support. The v3.6.3.0 test build adds rounded reset countdowns across quota providers. The original v1.0 interface is in Portuguese.

## License

DeckProxy is licensed under [Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International](LICENSE) (CC BY-NC-SA 4.0).
