# Harvest meeting plugin

Your AI agent joins Google Meet as a signed-in bot that hears, speaks (EN/RU), chats and shares pages.

```
/plugin marketplace add <this repo>
/plugin install harvest-meeting@harvest
```

Get a key (self-serve): sign in at https://tryharvest.ai with Google, open **Developers**
(https://tryharvest.ai/developers), create an agent and copy its key (`hvst_live_...`, shown once).

Put your key in `~/.harvest/config.json` as `{"api_key": "hvst_live_..."}` (or `HARVEST_API_KEY`), then ask
your agent: "join https://meet.google.com/abc-defg-hij".

In Claude Code 2.1.302 or later the agent does not join from the session you talk to: a background agent of it
(a low-effort subagent, or a fork when the session itself runs at low effort) runs the call read-only, sends every write to your main session, talks with it both ways during
the call, writes one notes file and
reports `MEETING FINAL: <path>`. Keep the main session open during the call. Other hosts use a native background
subagent if they have one that fits, and otherwise join directly.

With Harvest Desktop, the same skill follows the calls recorded on your computer: connect your AI in the app
(Settings > Connect your AI). No key or bot is needed for that.

Works with any agent that can run a shell: the bridge (`scripts/harvest-bridge.mjs`, Node 22+, no
dependencies) writes meeting events to a JSONL file and reads commands from another file.
API reference: https://gateway.tryharvest.ai/v1/docs
