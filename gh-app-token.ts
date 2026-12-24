// Mint a short-lived GitHub App installation token for the nooms-clone app.
// Key: ~/.gangprompting-slack/github-app.pem, App ID: github-app.id (both chmod 600, gitignored).
//
//   deno run --allow-net=api.github.com --allow-read --allow-env=HOME gh-app-token.ts token [--owner ORG] [--repo OWNER/NAME]
//   deno run ... gh-app-token.ts whoami      # app slug, bot login/id, git author line
//
// Use:  GH_TOKEN=$(... token --repo eventpop/x) gh pr create ...
const DIR = new URL(".", import.meta.url).pathname;
const appId = (await Deno.readTextFile(`${DIR}github-app.id`)).trim();
const pem = await Deno.readTextFile(`${DIR}github-app.pem`);

function derLen(n: number): number[] {
  if (n < 0x80) return [n];
  const b: number[] = [];
  while (n > 0) { b.unshift(n & 0xff); n >>= 8; }
  return [0x80 | b.length, ...b];
}
function der(tag: number, body: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array([tag, ...derLen(body.length), ...body]);
}
function pemBody(p: string): Uint8Array<ArrayBuffer> {
  const b64 = p.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}
// GitHub hands out PKCS#1 ("BEGIN RSA PRIVATE KEY"); WebCrypto wants PKCS#8.
function toPkcs8(p: string): Uint8Array<ArrayBuffer> {
  const raw = pemBody(p);
  if (p.includes("BEGIN PRIVATE KEY")) return raw;
  const algId = new Uint8Array([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]);
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const oct = der(0x04, raw);
  return der(0x30, new Uint8Array([...version, ...algId, ...oct]));
}
const b64url = (b: Uint8Array | string) =>
  btoa(typeof b === "string" ? b : String.fromCharCode(...b)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

async function appJwt(): Promise<string> {
  const key = await crypto.subtle.importKey("pkcs8", toPkcs8(pem), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${body}`)));
  return `${head}.${body}.${b64url(sig)}`;
}
async function gh(path: string, auth: string, method = "GET") {
  const r = await fetch(`https://api.github.com${path}`, {
    method,
    headers: { authorization: auth, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "nooms-clone" },
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${j.message ?? ""}`);
  return j;
}
function flag(name: string): string | undefined {
  const i = Deno.args.indexOf(name);
  if (i < 0) return undefined;
  const v = Deno.args[i + 1];
  if (!v || v.startsWith("--")) throw new Error(`${name} needs a value`);
  return v;
}

const cmd = Deno.args[0];
const jwt = `Bearer ${await appJwt()}`;
if (cmd === "token") {
  const repo = flag("--repo"), owner = flag("--owner") ?? "eventpop";
  const inst = await gh(repo ? `/repos/${repo}/installation` : `/orgs/${owner}/installation`, jwt);
  const tok = await gh(`/app/installations/${inst.id}/access_tokens`, jwt, "POST");
  console.log(tok.token);
} else if (cmd === "whoami") {
  const app = await gh("/app", jwt);
  const login = `${app.slug}[bot]`;
  const insts = await gh("/app/installations", jwt);
  const ur = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`, { headers: { "user-agent": "nooms-clone" } });
  const user = ur.ok ? await ur.json() : { id: null };
  console.log(JSON.stringify({
    app: app.slug, appId: app.id, botLogin: login, botUserId: user.id,
    gitAuthor: `${login} <${user.id}+${login}@users.noreply.github.com>`,
    installations: insts.map((i: { account: { login: string }; repository_selection: string }) => `${i.account.login} (${i.repository_selection})`),
    permissions: app.permissions,
  }, null, 2));
} else {
  console.error("usage: gh-app-token.ts token [--owner ORG] [--repo OWNER/NAME] | whoami");
  Deno.exit(2);
}
