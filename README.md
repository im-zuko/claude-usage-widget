# Claude Usage Widget

A small frameless desktop widget (Windows + macOS) showing your Claude plan usage — the same session % and weekly % figures from the claude.ai usage panel, with countdowns to each reset, burn-rate analytics, and a usage-over-time chart.

> **Unofficial tool.** Not affiliated with or endorsed by Anthropic. It relies on an undocumented endpoint that may change or stop working at any time. Claude is a trademark of Anthropic.

## How it gets the data

There's no official API for plan usage limits, but Claude Code talks to an undocumented endpoint that serves exactly this data:

```
GET https://api.anthropic.com/api/oauth/usage
Authorization: Bearer <claude code oauth token>
anthropic-beta: oauth-2025-04-20
User-Agent: claude-code/2.1.0
```

It returns `five_hour` (your session), `seven_day` (weekly all models), `seven_day_sonnet` / `seven_day_opus`, and `extra_usage` — each with a `utilization` percentage and `resets_at` timestamp. Since claude.ai, Claude Code and Claude Desktop all share the same usage pool, these numbers match what the web UI shows.

The widget reuses your existing Claude Code login:
- **Windows / Linux:** reads the token from `~/.claude/.credentials.json`
- **macOS:** falls back to the Keychain entry `Claude Code-credentials`

No API key needed, nothing leaves your machine except the one call to Anthropic.

## Requirements

- Claude Code installed and logged in with your Pro/Max account (run `claude` once if you haven't)
- Node.js 20+

## Run it

```bash
cd claude-usage-widget
npm install
npm start
```

It opens as a frameless card in the top-right of your screen and adds a tray icon. Drag it by the header, resize from any edge — size and position are remembered. The `–` button minimises, `✕` hides to tray, and the app keeps running in the background either way.

## Features

- **Session ring** with live countdown to reset
- **Burn rate & projection** — %/hour pace within the current session, and whether you'll hit the limit before it resets
- **Usage graph** — three tabs: **5h** (session % climbing toward the limit), **7d %** (weekly utilization, built from samples taken every 5 min while the widget runs — Anthropic only serves a live snapshot, so this fills in over time), and **Tokens** (last week of real token usage, backfilled instantly from Claude Code's local transcripts in `~/.claude/projects` — covers Claude Code on this device only, since web/mobile chats leave no local logs)
- **Token stats** — total in/out tokens and pace for the current 5-hour window, parsed from the same local logs with streamed-duplicate dedupe
- **Weekly breakdown** — all models, plus Sonnet/Opus and extra usage rows when your plan returns them
- **Settings (⚙)** — Dark / Light / Glass (transparent) themes, and toggles for the graph, analytics, weekly breakdown, and always-on-top

## Package it as a real app (optional)

```bash
npm install --save-dev electron-builder
npx electron-builder --win   # or --mac
```

## Caveats worth knowing

- **The endpoint is undocumented.** Anthropic could change or remove it. Community tools (yasb widgets, Claude Code statuslines, menu bar apps) all use it, but treat breakage as expected eventually.
- **It rate-limits hard.** The widget polls every 5 minutes, caches to disk, and backs off exponentially on 429s. Don't lower the interval.
- **Token refresh:** the widget reads the token but doesn't refresh it. Claude Code keeps it fresh whenever you use it. If you see "token expired", just open Claude Code once.
- **What it can't show:** the "routine runs" counter from the claude.ai panel isn't in this endpoint — only the rate-limit windows.
- On the Pro plan, `seven_day_sonnet`/`seven_day_opus` may be `null` — the widget simply hides rows that aren't present.

## Auto-start

Flip **Launch at startup** in the ⚙ settings panel.

- **Windows:** works in both dev mode (`npm start` project) and the packaged .exe — dev mode registers Electron with the project folder as a launch argument.
- **macOS:** reliable for the packaged .app (build with `npx electron-builder --mac`, move it to /Applications, then enable the toggle). In dev mode macOS registers the bare Electron binary, which won't reopen the widget — package it first, or add it manually via System Settings → General → Login Items.
- **Linux:** the toggle is a no-op; create a `.desktop` file in `~/.config/autostart` pointing at the app.
