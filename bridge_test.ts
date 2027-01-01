// End-to-end tests: run bridge.ts as a real process against a fake Slack API and a fake `t3`.
// Run: deno test --allow-net --allow-env --allow-read --allow-write --allow-run bridge_test.ts
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1";

const BRIDGE = new URL("./bridge.ts", import.meta.url).pathname;

// deno-lint-ignore no-explicit-any
type Msg = Record<string, any>;
const ts = (n: number) => `${1700000000 + n}.000000`;
const user = (n: number, text = `m${n}`): Msg => ({ ts: ts(n), user: "U1", text });

class FakeSlack {
  messages: Msg[] = []; // top level, any order
  replies = new Map<string, Msg[]>();
  onReplies?: () => void;
  hangNext = false;
  calls = 0;
  server = Deno.serve({ port: 0, onListen() {} }, (req) => this.handle(req));
  get url() {
    return `http://localhost:${this.server.addr.port}/api/`;
  }
  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    this.calls++;
    if (this.hangNext) {
      this.hangNext = false;
      await new Promise((r) => req.signal.addEventListener("abort", r));
      return new Response("");
    }
    const q = url.searchParams;
    const limit = Number(q.get("limit") ?? 100);
    const offset = Number(q.get("cursor") || 0);
    const page = (all: Msg[]) =>
      Response.json({
        ok: true,
        messages: all.slice(offset, offset + limit),
        has_more: all.length > offset + limit,
        response_metadata: { next_cursor: all.length > offset + limit ? String(offset + limit) : "" },
      });
    switch (url.pathname.split("/").pop()) {
      case "conversations.history":
        return page(this.messages.toSorted((a, b) => Number(b.ts) - Number(a.ts)));
      case "conversations.replies": {
        this.onReplies?.();
        const parent = this.messages.find((m) => m.ts === q.get("ts"))!;
        const after = Number(q.get("oldest") ?? 0);
        const replies = (this.replies.get(parent.ts) ?? []).filter((m) => Number(m.ts) > after);
        return page([parent, ...replies]);
      }
      case "users.info":
        return Response.json({ ok: true, user: { real_name: "Test User" } });
    }
    return Response.json({ ok: false, error: "unknown_method" });
  }
}

interface Ctx {
  slack: FakeSlack;
  dir: string;
  state: string;
  start(...args: string[]): Deno.ChildProcess;
  // Text of each message the fake t3 accepted.
  delivered(): string[];
  failT3(fail: boolean): void;
}

async function withBridge(fn: (c: Ctx) => Promise<void>) {
  const dir = Deno.makeTempDirSync();
  const slack = new FakeSlack();
  const children: Deno.ChildProcess[] = [];
  Deno.mkdirSync(`${dir}/out`);
  Deno.writeTextFileSync(
    `${dir}/t3`,
    `#!/bin/sh
echo "$*" >> "${dir}/args"
[ -e "${dir}/fail" ] && { cat > /dev/null; echo "server is down" >&2; exit 1; }
cat > "${dir}/tmp.$$"
mv "${dir}/tmp.$$" "${dir}/out/$(date +%s%N)"
`,
    { mode: 0o755 },
  );
  const state = `${dir}/state/C1.json`;
  try {
    await fn({
      slack,
      dir,
      state,
      start(...args) {
        const child = new Deno.Command(Deno.execPath(), {
          args: ["run", "--allow-net", "--allow-env", "--allow-read", "--allow-write", "--allow-run=t3", BRIDGE, ...args],
          env: {
            PATH: `${dir}:${Deno.env.get("PATH")}`,
            SLACK_API_URL: slack.url,
            SLACK_BOT_TOKEN: "test",
            SLACK_CHANNEL: "C1",
            SLACK_POLL_INTERVAL: "0.1",
            SLACK_API_TIMEOUT: "1",
            IGNORE_AUTHOR_IDS: "",
          },
          stdout: "piped",
          stderr: "piped",
        }).spawn();
        children.push(child);
        return child;
      },
      delivered: () =>
        [...Deno.readDirSync(`${dir}/out`)].map((e) => e.name).sort()
          .map((n) => Deno.readTextFileSync(`${dir}/out/${n}`)),
      failT3: (fail) => fail ? Deno.writeTextFileSync(`${dir}/fail`, "") : Deno.removeSync(`${dir}/fail`),
    });
  } finally {
    for (const c of children) await kill(c);
    await slack.server.shutdown();
    Deno.removeSync(dir, { recursive: true });
  }
}

async function kill(c: Deno.ChildProcess) {
  try {
    c.kill("SIGKILL");
  } catch { /* already exited */ }
  await c.status;
  for (const s of [c.stdout, c.stderr]) if (!s.locked) await s.cancel();
}

async function until(what: string, pred: () => boolean) {
  const end = Date.now() + 10_000;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const idsIn = (text: string) =>
  text.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l).id as string);
const savedCursor = (c: Ctx) => {
  try {
    return JSON.parse(Deno.readTextFileSync(c.state)).cursor;
  } catch {
    return undefined;
  }
};
const watch = (c: Ctx, ...extra: string[]) => c.start("watch", "--thread", "T-1", "--state", c.state, ...extra);

Deno.test("long-poll returns every missed message when more than 200 arrived", () =>
  withBridge(async (c) => {
    c.slack.messages = Array.from({ length: 450 }, (_, i) => user(i + 1));
    const out = await c.start("long-poll", "--after", ts(10), "--timeout", "5").output();
    const ids = idsIn(new TextDecoder().decode(out.stdout));
    assertEquals(ids.length, 440);
    assertEquals(ids[0], ts(11));
    assertEquals(ids.at(-1), ts(450));
  }));

Deno.test("long-poll returns every missed reply when a thread got more than 200", () =>
  withBridge(async (c) => {
    c.slack.messages = [{ ...user(1), reply_count: 450, latest_reply: ts(451) }];
    c.slack.replies.set(ts(1), Array.from({ length: 450 }, (_, i) => ({ ...user(i + 2), thread_ts: ts(1) })));
    const out = await c.start("long-poll", "--after", ts(1), "--timeout", "5").output();
    assertEquals(idsIn(new TextDecoder().decode(out.stdout)).length, 450);
  }));

Deno.test("a message posted while threads are being read is not skipped", () =>
  withBridge(async (c) => {
    const parent: Msg = { ...user(1), reply_count: 1, latest_reply: ts(2) };
    c.slack.messages = [parent];
    c.slack.replies.set(ts(1), [{ ...user(2), thread_ts: ts(1) }]);
    // After the history snapshot: a top-level message, then a newer reply.
    c.slack.onReplies = () => {
      c.slack.onReplies = undefined;
      c.slack.messages.push(user(3));
      c.slack.replies.get(ts(1))!.push({ ...user(4), thread_ts: ts(1) });
      parent.latest_reply = ts(4);
    };
    watch(c, "--after", ts(1));
    await until("message 4", () => c.delivered().flatMap(idsIn).includes(ts(4)));
    assertEquals(c.delivered().flatMap(idsIn), [ts(2), ts(3), ts(4)]);
  }));

Deno.test("watch delivers messages that arrived while it was stopped, once each", () =>
  withBridge(async (c) => {
    c.slack.messages = [user(1)];
    const first = watch(c, "--after", ts(1));
    c.slack.messages.push(user(2));
    await until("cursor 2", () => savedCursor(c) === ts(2));
    await kill(first);
    c.slack.messages.push(user(3), user(4));
    // The same command again, as systemd runs it: the saved cursor wins over --after.
    watch(c, "--after", ts(1));
    await until("cursor 4", () => savedCursor(c) === ts(4));
    assertEquals(c.delivered().map(idsIn), [[ts(2)], [ts(3), ts(4)]]);
    assertEquals(Deno.readTextFileSync(`${c.dir}/args`).split("\n")[0], "thread send T-1 -");
  }));

Deno.test("watch keeps a message until t3 accepts it", () =>
  withBridge(async (c) => {
    c.failT3(true);
    c.slack.messages = [user(2)];
    watch(c, "--after", ts(1));
    await until("two attempts", () => {
      try {
        return Deno.readTextFileSync(`${c.dir}/args`).trim().split("\n").length >= 2;
      } catch {
        return false;
      }
    });
    assertEquals(savedCursor(c), ts(1));
    c.failT3(false);
    await until("cursor 2", () => savedCursor(c) === ts(2));
    assertEquals(c.delivered().map(idsIn), [[ts(2)]]);
  }));

Deno.test("watch splits a long backlog into several deliveries", () =>
  withBridge(async (c) => {
    c.slack.messages = [2, 3, 4].map((n) => user(n, "x".repeat(30_000)));
    watch(c, "--after", ts(1));
    await until("cursor 4", () => savedCursor(c) === ts(4));
    assertEquals(c.delivered().map(idsIn), [[ts(2)], [ts(3)], [ts(4)]]);
  }));

Deno.test("watch moves past bot messages without delivering them", () =>
  withBridge(async (c) => {
    c.slack.messages = [{ ...user(2), bot_id: "B1" }];
    watch(c, "--after", ts(1));
    await until("cursor 2", () => savedCursor(c) === ts(2));
    assertEquals(c.delivered(), []);
  }));

Deno.test("watch without a saved cursor starts at the current time", () =>
  withBridge(async (c) => {
    c.slack.messages = [user(2)];
    watch(c);
    await until("two polls", () => c.slack.calls >= 2);
    assertEquals(c.delivered(), []);
    assertEquals(Math.abs(Number(savedCursor(c)) - Date.now() / 1000) < 60, true);
  }));

Deno.test("watch recovers from a Slack request that never answers", () =>
  withBridge(async (c) => {
    c.slack.hangNext = true;
    c.slack.messages = [user(2)];
    watch(c, "--after", ts(1));
    await until("delivery", () => c.delivered().length === 1);
  }));

Deno.test("a second watch on the same state file refuses to start", () =>
  withBridge(async (c) => {
    watch(c, "--after", ts(1));
    await until("first watch polls", () => c.slack.calls >= 1);
    const out = await watch(c).output();
    assertEquals(out.code, 1);
    assertStringIncludes(new TextDecoder().decode(out.stderr), "another watch");
  }));

Deno.test("watch refuses a damaged state file instead of skipping messages", () =>
  withBridge(async (c) => {
    Deno.mkdirSync(`${c.dir}/state`);
    Deno.writeTextFileSync(c.state, "{");
    const out = await watch(c).output();
    assertEquals(out.code, 1);
    assertStringIncludes(new TextDecoder().decode(out.stderr), c.state);
  }));
