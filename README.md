# gangprompting-slack

A small Slack bridge for [gangprompting](https://x.com/thdxr/status/2064732709579080021) — letting a team prompt a Claude Code agent together in a shared Slack channel.

Exposes `read` / `send` / `long-poll` / `react` / `thread` over Slack's `conversations.history`, `conversations.replies`, `chat.postMessage`, and `reactions.add` APIs, with one JSON object per line for message output. `long-poll` waits for the next message after a given ts, prints it, and exits, so an agent can run it as a background command. It also checks `conversations.replies` for recent threads, since `conversations.history` alone omits thread replies entirely.

## Setup

1. Create an internal Slack app at [api.slack.com/apps](https://api.slack.com/apps).
2. Request bot scopes: `chat:write`, `channels:history`, `channels:read`, `groups:history`, `groups:read`, `users:read`, `reactions:write`. Optional: `files:read` for `download`, `files:write` for `upload`, and `assistant:write` for `status` (Slack adds it when you declare the app an agent).
3. Install to your workspace, copy the bot token (`xoxb-…`), invite the bot to your channel.
4. Create a `.env` next to `bridge.ts`:
   ```
   SLACK_BOT_TOKEN=xoxb-...
   SLACK_CHANNEL=C0123456789
   ```

## Usage

```
mise exec -- deno run --allow-net --allow-env --allow-read bridge.ts read [--limit N] [--after TS]
mise exec -- deno run --allow-net --allow-env --allow-read bridge.ts send "<text>" [--thread-ts TS]
mise exec -- deno run --allow-net --allow-env --allow-read bridge.ts long-poll --after TS [--timeout SECONDS] [--include-bots]
mise exec -- deno run --allow-net --allow-env --allow-read bridge.ts react <ts> <emoji-name>
mise exec -- deno run --allow-net --allow-env --allow-read bridge.ts thread <parent-ts>
mise exec -- deno run --allow-net --allow-env --allow-read --allow-write bridge.ts download <url_private> [--out DIR]
mise exec -- deno run --allow-net --allow-env --allow-read bridge.ts unreact <ts> <emoji-name>
mise exec -- deno run --allow-net --allow-env --allow-read bridge.ts done <ts>
mise exec -- deno run --allow-net --allow-env --allow-read bridge.ts edit <ts> "<text>"
mise exec -- deno run --allow-net --allow-env --allow-read bridge.ts upload <file> [--thread-ts TS] [--title T] [--comment TEXT]
mise exec -- deno run --allow-net --allow-env --allow-read bridge.ts status --thread-ts TS "<text>"
mise exec -- deno run --allow-net --allow-env --allow-read bridge.ts stream-start --thread-ts TS --recipient USER [chunk flags]
mise exec -- deno run --allow-net --allow-env --allow-read bridge.ts stream-append <ts> [chunk flags]
mise exec -- deno run --allow-net --allow-env --allow-read bridge.ts stream-stop <ts> [chunk flags]
mise exec -- deno run --allow-net --allow-env --allow-read bridge.ts card (--spec-file F | --spec JSON) [--thread-ts TS] [--dry-run]
```

`watch` runs as a service, see [Watch service](#watch-service).

Every command also takes `--channel ID` to override `SLACK_CHANNEL` for one call. A flag with no value (for example `--after --timeout 5`) is an error, not a silent mix-up.

`download` saves a file that someone attached to a message (the `url_private` in the message's `files`) to `downloads/` (or `--out DIR`) and prints `{path, content_type, bytes}`. It needs `--allow-write` and the `files:read` scope; without the scope Slack returns a login page, and `download` reports the failure.

`long-poll` prints plain-text lines starting with `>>>` around the messages. The last one gives the exact `long-poll` command to run next. Bot messages (including the bridge's own replies) do not end the wait unless `--include-bots` is passed. Thread replies are found only in threads whose parent is among the 200 newest top-level messages. Set `SLACK_POLL_INTERVAL` (seconds, default 20) to change how often it polls, and `SLACK_API_TIMEOUT` (seconds, default 30) to change when it gives up on one request.

Set `IGNORE_AUTHOR_IDS` (comma-separated Slack user/bot IDs) to skip messages from those authors — useful for excluding the bot's own messages or other bots sharing the channel.

## Watch service

`long-poll` depends on the agent to start it again, so it stays stopped after a restart of the agent or the machine. `watch` runs outside the agent instead: it sends each new message to a [T3 Code](https://t3.codes) thread with `t3 thread send`, and systemd keeps it running.

It saves the ts of the last message only after `t3` accepts it. After an outage it delivers what was missed, oldest first. A crash between the two steps delivers a message twice, never zero times.

Use `watch` or `long-poll` for a channel, not both: the agent would get each message from each of them. Remove any "start long-poll" instruction from the agent's memory and `CLAUDE.md` first.

1. Clone this repo to `~/.gangprompting-slack` and add `T3_THREAD_ID=<thread id>` to its `.env` (`t3 thread list --project DIR` prints the ids).
2. Install the unit, then start one instance per channel ID:
   ```
   mkdir -p ~/.config/systemd/user
   cp systemd/gangprompting-watch@.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now gangprompting-watch@C0123456789
   sudo loginctl enable-linger "$USER"   # start at boot, without a login
   ```
3. Read the log: `journalctl --user -u gangprompting-watch@C0123456789 -f`

The position is in `~/.local/state/gangprompting-slack/<channel>.json`. The first start begins at the current time. To take over from another listener without a gap, create that file before the first start: `{"cursor":"<ts of the last handled message>"}`.

- Only one `watch` can use a state file. This does not stop a second one on another machine.
- If the thread waits on a question, `t3 thread send` uses the Slack message as the answer.
- Failures go to the journal only; nothing sends an alert.

## Tests

```
mise exec -- deno test --allow-net --allow-env --allow-read --allow-write --allow-run bridge_test.ts
```

## Status, edits and files

- `done <ts>` swaps the `:eyes:` reaction for `:white_check_mark:`, so a thread shows at a glance which requests are finished. `unreact` removes any one reaction.
- `edit <ts> "<text>"` replaces the text of a message the bot posted (`chat.update`, about 50 a minute).
- `upload <file>` posts a local file to the channel, or to a thread with `--thread-ts` (`files.getUploadURLExternal` + `files.completeUploadExternal`, needs `files:write`).
- `status --thread-ts TS "<text>"` sets the "<app> is …" line under a thread (`assistant.threads.setStatus`, needs `assistant:write`). An empty text clears it, and so does the bot's next reply.

## Cards

`card` posts a structured message (fields, a native table, up to two native charts, link buttons) from a [json-render](https://json-render.dev) spec. [`@json-render/chat`](https://www.npmjs.com/package/@json-render/chat) validates the spec and the Slack adapter of [Chat SDK](https://www.npmjs.com/package/@chat-adapter/slack) builds the Block Kit blocks and the fallback text for notifications. Both load as pinned `npm:` imports, only when `card` runs; the usual three permission flags are enough, and nothing lands in `node_modules`.

```
bridge.ts card --spec-file skills/slack-card/examples/status.json --dry-run   # print {text, blocks}, post nothing
bridge.ts card --spec-file card.json --thread-ts 1700000000.000100           # post; prints {ok, ts, channel}
```

The spec comes from `--spec-file F` (`-` for stdin) or `--spec '<json>'`. An invalid spec exits 1 with one issue per line on stderr, and so does a spec past Slack's limits (one table, two charts, 50 blocks), instead of posting a degraded message. `Button` renders but its clicks go nowhere, because the bridge has no interactivity endpoint; use `LinkButton`.

[`skills/slack-card/SKILL.md`](skills/slack-card/SKILL.md) is the agent-facing guide: when to use a card, the spec format, every component and the limits, with working examples in `skills/slack-card/examples/`. To make it available to Claude Code, link it into your skills directory: `ln -s "$PWD/skills/slack-card" ~/.claude/skills/slack-card`.

## GitHub App token

`gh-app-token.ts` mints an installation token (valid for 1 hour) for a GitHub App, so an agent can commit and push as the app's bot account. Put the private key in `github-app.pem` and the App ID in `github-app.id` next to the script (chmod 600, both gitignored).

```
mise exec -- deno run --allow-net=api.github.com --allow-read --allow-env=HOME gh-app-token.ts token [--owner ORG] [--repo OWNER/NAME]
mise exec -- deno run --allow-net=api.github.com --allow-read --allow-env=HOME gh-app-token.ts whoami
```

`token` prints only the token. Without `--repo` it uses the installation of `--owner` (default `eventpop`). `whoami` prints the app, bot account, git author line, installations and permissions, without secrets.

## Streaming replies

`stream-start`, `stream-append` and `stream-stop` wrap `chat.startStream` / `chat.appendStream` / `chat.stopStream` (only `chat:write`). The reply appears in the thread while the agent works, with a timeline of tasks, then the final answer.

```
ts=$(bridge.ts stream-start --thread-ts 1700000000.000100 --recipient U0123 --task "Read the code" | jq -r .ts)
bridge.ts stream-append "$ts" --done "Read the code" --task "Run the tests"
bridge.ts stream-stop "$ts" --done "Run the tests" --text "All 42 tests pass. PR: https://..."
```

Chunk flags, applied in the order given: `--task TITLE` (in progress), `--done TITLE` (complete; the id comes from the title, so it matches the earlier `--task`), `--text MD`, `--text-file FILE`, `--chunks JSON` (raw chunks). Every call sends chunks, because Slack refuses to mix `markdown_text` and chunks in one stream.

Limits: in a normal channel the stream must be a thread reply and needs `--recipient` (the team id comes from `--team`, `SLACK_TEAM_ID` or `auth.test`). A stream lives at most 10 minutes from `stream-start`, then Slack closes it; post the rest with `send`. 12,000 characters and 50 tasks per stream. The Stop button Slack shows next to a stream only works when the app subscribes to the `agent_session_stopped` event, which needs Events API or Socket Mode; this bridge only polls, so the button stays disabled.
