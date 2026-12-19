import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import http2 from "node:http2";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdmin } from "../src/admin.ts";
import { createApi } from "../src/api.ts";
import { loadConfig } from "../src/config.ts";
import { Context } from "../src/context.ts";
import { Jobs } from "../src/jobs.ts";
import { setSilent } from "../src/log.ts";
import { ALICE, BOB, edit, GROUP, groupText, image, reaction, readSync, receipt, remoteDelete, SELF, sentSync, text, typing, voice } from "./fixtures/envelopes.ts";
import { MockSignalCli } from "./mock-signal.ts";

setSilent(true);

const TOKEN = "t".repeat(40);
const dir = mkdtempSync(join(tmpdir(), "semaphore-test-"));

// ---- mock APNs (HTTP/2 + TLS, self-signed) ----
type PushReq = { headers: Record<string, any>; body: any };
const pushes: PushReq[] = [];
let badTokenFor: string | null = null;
let apnsServer: http2.Http2SecureServer;

// Throwaway self-signed RSA cert for the mock APNs server. Generated here so the repo does not ship a
// private key. RSA, not EC: macOS LibreSSL EC keys don't load in Bun's BoringSSL. Requires openssl on PATH.
function makeCert() {
  const keyPath = join(dir, "tls-key.pem");
  const certPath = join(dir, "tls-cert.pem");
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-keyout", keyPath, "-out", certPath, "-days", "3650", "-nodes", "-subj", "/CN=localhost"],
    { stdio: "ignore" },
  );
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

const mock = new MockSignalCli();
let ctx: Context;
let api: ReturnType<typeof createApi>;
let admin: ReturnType<typeof createAdmin>;

async function waitFor(fn: () => boolean | Promise<boolean>, ms = 3000, label = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function expectClear(p: PushReq, convId: string, readThroughTs: number) {
  expect(p.headers["apns-push-type"]).toBe("background");
  expect(p.headers["apns-priority"]).toBe("5");
  expect(p.headers["apns-topic"]).toBe("com.example.semaphore.watchkitapp");
  expect(String(p.headers.authorization)).toStartWith("bearer ");
  expect(p.headers["apns-collapse-id"]).toBe(crypto.createHash("sha1").update(`clear:${convId}`).digest("hex"));
  expect(p.body.aps.alert).toBeUndefined();
  expect(p.body.aps.sound).toBeUndefined();
  expect(p.body.aps["content-available"]).toBe(1);
  expect(p.body.aps["thread-id"]).toBe(convId);
  expect(p.body.intent).toBe("clear-notifications");
  expect(p.body.convId).toBe(convId);
  expect(p.body.readThroughTs).toBe(readThroughTs);
}

function req(path: string, init: RequestInit & { json?: unknown } = {}, token: string | null = TOKEN) {
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(init.json);
  }
  return api.request(path, { ...init, headers, body });
}

async function j(path: string, init: RequestInit & { json?: unknown } = {}) {
  const r = await req(path, init);
  return { status: r.status, body: (await r.json()) as any };
}

let tsCounter = 1_790_000_000_000;
const nextTs = () => (tsCounter += 1000);

beforeAll(async () => {
  const tls = makeCert();
  apnsServer = http2.createSecureServer({ key: tls.key, cert: tls.cert });
  apnsServer.on("stream", (stream: http2.ServerHttp2Stream, headers) => {
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (d) => (body += d));
    stream.on("end", () => {
      const token = String(headers[":path"]).split("/").pop();
      if (badTokenFor && token === badTokenFor && headers["x-env"] === undefined) {
        // first attempt fails as if sent to the wrong gateway; mark so the retry succeeds
        badTokenFor = null;
        stream.respond({ ":status": 400, "content-type": "application/json" });
        stream.end(JSON.stringify({ reason: "BadDeviceToken" }));
        return;
      }
      pushes.push({ headers: { ...headers }, body: JSON.parse(body) });
      stream.respond({ ":status": 200, "apns-id": crypto.randomUUID() });
      stream.end();
    });
  });
  await new Promise<void>((r) => apnsServer.listen(0, "127.0.0.1", () => r()));
  const apnsPort = (apnsServer.address() as any).port;
  process.env.APNS_HOST_OVERRIDE = `https://127.0.0.1:${apnsPort}`;

  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const keyPath = join(dir, "AuthKey_TEST.p8");
  writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }));

  mock.start();
  mock.accounts = [{ number: SELF.number, aci: SELF.aci }];
  mock.contacts = [
    { number: ALICE.number, uuid: ALICE.uuid, username: null, name: ALICE.name, givenName: "Alice", familyName: "Smith", nickName: null, isBlocked: false, isHidden: false, profile: { givenName: "Ali", familyName: null } },
    { number: BOB.number, uuid: BOB.uuid, username: null, name: "", givenName: null, familyName: null, nickName: null, isBlocked: false, isHidden: false, profile: { givenName: "Bob", familyName: "Jones" } },
  ];
  mock.groups = [{ id: GROUP.id, name: GROUP.name, isMember: true, isBlocked: false, members: [{}, {}, {}] }];

  const cfg = loadConfig({
    bearerToken: TOKEN,
    dataDir: dir,
    signalUrl: mock.url,
    signalAccount: null,
    apns: { keyId: "KEYID12345", teamId: "TEAMID1234", keyPath, topic: "com.example.semaphore.watchkitapp" },
    pushPreview: true,
  });
  ctx = new Context(cfg, { dbFile: ":memory:" });
  api = createApi(ctx);
  admin = createAdmin(ctx);
  await ctx.resolveAccount();
  await ctx.directory.refresh();
  ctx.signal.startEvents((ev) => ctx.ingestor.handle(ev));
  await waitFor(() => mock.streamCount > 0, 3000, "event stream");
  ctx.store.upsertDevice("ab".repeat(32), "sandbox");
});

afterAll(async () => {
  await ctx?.close();
  try {
    mock.stop();
  } catch {}
  apnsServer?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("auth", () => {
  test("rejects missing and wrong tokens, locks out after 10 failures", async () => {
    expect((await req("/v1/health", {}, null)).status).toBe(401);
    for (let i = 0; i < 9; i++) {
      const r = await req("/v1/health", { headers: { "CF-Connecting-IP": "203.0.113.9" } }, "wrong-token-wrong-token-wrong-token-xx");
      expect(r.status).toBe(401);
    }
    const tenth = await req("/v1/health", { headers: { "CF-Connecting-IP": "203.0.113.9" } }, "wrong-token-wrong-token-wrong-token-xx");
    expect(tenth.status).toBe(401);
    const locked = await req("/v1/health", { headers: { "CF-Connecting-IP": "203.0.113.9" } });
    expect(locked.status).toBe(429);
    // other IPs unaffected
    expect((await req("/v1/health", { headers: { "CF-Connecting-IP": "198.51.100.1" } })).status).toBe(200);
  });

  test("health reports signal state", async () => {
    const { body } = await j("/v1/health");
    expect(body.signal.linked).toBe(true);
    expect(body.signal.connected).toBe(true);
    expect(body.push.configured).toBe(true);
  });
});

describe("ingest + sync", () => {
  let aliceTs = 0;
  let cursor = 0;

  test("incoming 1:1 text creates a conversation, unread count and a push", async () => {
    aliceTs = nextTs();
    const before = pushes.length;
    mock.emit(text(ALICE, aliceTs, "Climbing at 6?"));
    await waitFor(() => !!ctx.store.getMessage(`${ALICE.uuid}:${aliceTs}`), 3000, "message stored");
    const conv = ctx.store.getConv(`u_${ALICE.uuid}`)!;
    expect(conv.title).toBe("Alice Smith");
    expect(conv.unread_count).toBe(1);
    expect(conv.last_preview).toBe("Climbing at 6?");
    await waitFor(() => pushes.length > before, 3000, "push");
    const p = pushes.at(-1)!;
    expect(p.headers["apns-topic"]).toBe("com.example.semaphore.watchkitapp");
    expect(p.headers["apns-push-type"]).toBe("alert");
    expect(p.headers["apns-priority"]).toBe("10");
    expect(String(p.headers.authorization)).toStartWith("bearer ");
    expect(p.headers["apns-collapse-id"]).toHaveLength(40);
    expect(p.body.aps.alert).toEqual({ title: "Alice Smith", body: "Climbing at 6?" });
    expect(p.body.aps["thread-id"]).toBe(`u_${ALICE.uuid}`);
    expect(p.body.convId).toBe(`u_${ALICE.uuid}`);
    expect(p.body.msgTs).toBe(aliceTs);
  });

  test("full sync returns conversations + recent messages", async () => {
    const { body } = await j("/v1/sync?cursor=0");
    expect(body.reset).toBe(true);
    expect(body.conversations.map((c: any) => c.id)).toContain(`u_${ALICE.uuid}`);
    const m = body.messages.find((x: any) => x.id === `${ALICE.uuid}:${aliceTs}`);
    expect(m).toMatchObject({ body: "Climbing at 6?", outgoing: false, authorName: "Alice Smith", status: "received" });
    cursor = body.cursor;
    expect(cursor).toBeGreaterThan(0);
  });

  test("typing indicators are ignored; group messages get the group title and sender prefix", async () => {
    mock.emit(typing(BOB, nextTs()));
    const ts = nextTs();
    mock.emit(groupText(BOB, ts, "Bringing the rope"));
    await waitFor(() => !!ctx.store.getMessage(`${BOB.uuid}:${ts}`));
    const convId = "g_" + GROUP.id.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const conv = ctx.store.getConv(convId)!;
    expect(conv.type).toBe("group");
    expect(conv.title).toBe(GROUP.name);
    expect(conv.last_preview).toBe("Bob: Bringing the rope");
    await waitFor(() => pushes.some((p) => p.body.aps.alert.body === "Bob Jones: Bringing the rope"));
    expect(pushes.at(-1)!.body.aps.alert.title).toBe(GROUP.name);
  });

  test("incremental sync returns only changes since the cursor", async () => {
    const { body } = await j(`/v1/sync?cursor=${cursor}`);
    expect(body.reset).toBe(false);
    expect(body.messages.map((m: any) => m.body)).toEqual(["Bringing the rope"]);
    expect(body.conversations.some((c: any) => c.type === "group")).toBe(true);
    cursor = body.cursor;
    const again = await j(`/v1/sync?cursor=${cursor}`);
    expect(again.body.messages).toEqual([]);
  });

  test("replayed envelopes are not duplicated or re-pushed", async () => {
    const before = pushes.length;
    const count = (ctx.db.query("SELECT COUNT(*) AS n FROM messages").get() as any).n;
    mock.emit(text(ALICE, aliceTs, "Climbing at 6?"));
    await Bun.sleep(150);
    expect((ctx.db.query("SELECT COUNT(*) AS n FROM messages").get() as any).n).toBe(count);
    expect(pushes.length).toBe(before);
  });

  test("sync message from the phone is stored as outgoing and not pushed", async () => {
    const before = pushes.length;
    const ts = nextTs();
    mock.emit(sentSync(ts, ALICE, "Yes! On my way"));
    await waitFor(() => !!ctx.store.getMessage(`self:${ts}`));
    const m = ctx.store.getMessage(`self:${ts}`)!;
    expect(m.outgoing).toBe(1);
    expect(m.conv_id).toBe(`u_${ALICE.uuid}`);
    expect(ctx.store.getConv(`u_${ALICE.uuid}`)!.last_preview).toBe("You: Yes! On my way");
    await Bun.sleep(100);
    expect(pushes.length).toBe(before);

    // receipts upgrade status monotonically
    mock.emit(receipt(ALICE, nextTs(), "read", [ts]));
    mock.emit(receipt(ALICE, nextTs(), "delivery", [ts]));
    await waitFor(() => ctx.store.getMessage(`self:${ts}`)!.status === "read");
    await Bun.sleep(80);
    expect(ctx.store.getMessage(`self:${ts}`)!.status).toBe("read");
    // The other party reading our outgoing message is not a reason to clear watch notifications.
    expect(pushes.length).toBe(before);

    // reaction to your message → stored + push
    mock.emit(reaction(ALICE, nextTs(), "❤️", { uuid: SELF.aci, number: SELF.number }, ts));
    await waitFor(() => !!ctx.db.query("SELECT 1 FROM reactions WHERE msg_id = ?").get(`self:${ts}`));
    await waitFor(() => pushes.some((p) => String(p.body.aps.alert.body).startsWith("reacted ❤️")));
    const { body } = await j(`/v1/conversations/u_${ALICE.uuid}/messages`);
    const mine = body.messages.find((x: any) => x.id === `self:${ts}`);
    expect(mine.reactions).toEqual([{ emoji: "❤️", authorName: "Alice Smith", mine: false }]);
  });

  test("read sync from the phone clears unread and sends a silent clear to every device", async () => {
    expect(ctx.store.getConv(`u_${ALICE.uuid}`)!.unread_count).toBe(1);
    const before = pushes.length;
    const second = "cd".repeat(32);
    ctx.store.upsertDevice(second, "production");
    try {
      mock.emit(readSync(nextTs(), ALICE, aliceTs));
      await waitFor(() => ctx.store.getConv(`u_${ALICE.uuid}`)!.unread_count === 0);
      expect(ctx.store.getMessage(`${ALICE.uuid}:${aliceTs}`)!.status).toBe("read");
      await waitFor(() => pushes.length >= before + 2, 3000, "clear pushes");
      const clears = pushes.slice(before);
      expect(clears).toHaveLength(2);
      const tokens = clears.map((p) => String(p.headers[":path"]).split("/").pop()).sort();
      expect(tokens).toEqual(["ab".repeat(32), second].sort());
      for (const p of clears) expectClear(p, `u_${ALICE.uuid}`, aliceTs);
    } finally {
      ctx.store.removeDevice(second);
    }
  });

  test("a partial read sync clears only through that message and does not send a new alert", async () => {
    const older = nextTs();
    const newer = nextTs();
    mock.emit(text(ALICE, older, "first"));
    mock.emit(text(ALICE, newer, "second"));
    await waitFor(() => ctx.store.getConv(`u_${ALICE.uuid}`)!.unread_count === 2);
    await waitFor(() => pushes.some((p) => p.body.msgTs === newer && p.headers["apns-push-type"] === "alert"));
    const newerAlert = pushes.find((p) => p.body.msgTs === newer && p.headers["apns-push-type"] === "alert")!;
    expect(newerAlert.body.aps.alert.body).toBe("second");
    expect(newerAlert.body.aps["thread-id"]).toBe(`u_${ALICE.uuid}`);
    const before = pushes.length;
    mock.emit(readSync(nextTs(), ALICE, older));
    await waitFor(() => pushes.slice(before).some((p) => p.body.intent === "clear-notifications"), 3000, "partial clear");
    expect(ctx.store.getMessage(`${ALICE.uuid}:${older}`)!.status).toBe("read");
    expect(ctx.store.getMessage(`${ALICE.uuid}:${newer}`)!.status).toBe("received");
    expect(ctx.store.getConv(`u_${ALICE.uuid}`)!.unread_count).toBe(1);
    const added = pushes.slice(before);
    expect(added.filter((p) => p.body.intent === "clear-notifications")).toHaveLength(1);
    expectClear(added.find((p) => p.body.intent === "clear-notifications")!, `u_${ALICE.uuid}`, older);
    expect(added.some((p) => p.headers["apns-push-type"] === "alert")).toBe(false);
  });

  test("one read sync covering two messages sends a single clear through the later timestamp", async () => {
    const t1 = nextTs();
    const t2 = nextTs();
    mock.emit(text(ALICE, t1, "older note"));
    mock.emit(text(ALICE, t2, "newer note"));
    await waitFor(() => ctx.store.getMessage(`${ALICE.uuid}:${t2}`)?.status === "received");
    await waitFor(() => pushes.some((p) => p.body.msgTs === t2 && p.headers["apns-push-type"] === "alert"));
    const before = pushes.length;
    const env = readSync(nextTs(), ALICE, t1);
    env.syncMessage.readMessages.push({ sender: ALICE.number, senderNumber: ALICE.number, senderUuid: ALICE.uuid, timestamp: t2 });
    mock.emit(env);
    await waitFor(() => pushes.slice(before).some((p) => p.body.intent === "clear-notifications"), 3000, "coalesced clear");
    const added = pushes.slice(before);
    const clears = added.filter((p) => p.body.intent === "clear-notifications");
    expect(clears).toHaveLength(1);
    expectClear(clears[0]!, `u_${ALICE.uuid}`, t2);
    expect(added.some((p) => p.headers["apns-push-type"] === "alert")).toBe(false);
    expect(ctx.store.getMessage(`${ALICE.uuid}:${t1}`)!.status).toBe("read");
    expect(ctx.store.getMessage(`${ALICE.uuid}:${t2}`)!.status).toBe("read");
  });

  test("edits and remote deletes show up in sync", async () => {
    const ts = nextTs();
    mock.emit(text(BOB, ts, "meet at gym"));
    await waitFor(() => !!ctx.store.getMessage(`${BOB.uuid}:${ts}`));
    mock.emit(edit(BOB, nextTs(), ts, "meet at the crag"));
    await waitFor(() => ctx.store.getMessage(`${BOB.uuid}:${ts}`)!.body === "meet at the crag");
    expect(ctx.store.getMessage(`${BOB.uuid}:${ts}`)!.edited).toBe(1);
    mock.emit(remoteDelete(BOB, nextTs(), ts));
    await waitFor(() => ctx.store.getMessage(`${BOB.uuid}:${ts}`)!.deleted === 1);
    const { body } = await j(`/v1/sync?cursor=${cursor}`);
    const m = body.messages.find((x: any) => x.id === `${BOB.uuid}:${ts}`);
    expect(m).toMatchObject({ deleted: true, body: "" });
    cursor = body.cursor;
  });

  test("mentions render as @name", async () => {
    const ts = nextTs();
    mock.emit(groupText(ALICE, ts, "￼ can you belay?", { mentions: [{ name: BOB.number, number: BOB.number, uuid: BOB.uuid, start: 0, length: 1 }] }));
    await waitFor(() => !!ctx.store.getMessage(`${ALICE.uuid}:${ts}`));
    expect(ctx.store.getMessage(`${ALICE.uuid}:${ts}`)!.body).toBe("@Bob Jones can you belay?");
  });

  test("disappearing messages start their timer on read and vanish with a tombstone", async () => {
    const ts = nextTs();
    mock.emit(text(BOB, ts, "secret", { expiresInSeconds: 1 }));
    await waitFor(() => !!ctx.store.getMessage(`${BOB.uuid}:${ts}`));
    expect(ctx.store.getMessage(`${BOB.uuid}:${ts}`)!.expires_at).toBeNull();
    const r = await j(`/v1/conversations/u_${BOB.uuid}/read`, { method: "POST" });
    expect(r.body.marked).toBeGreaterThan(0);
    expect(ctx.store.getMessage(`${BOB.uuid}:${ts}`)!.expires_at).not.toBeNull();
    await Bun.sleep(1100);
    new Jobs(ctx).expireDisappearing();
    expect(ctx.store.getMessage(`${BOB.uuid}:${ts}`)).toBeNull();
    const { body } = await j(`/v1/sync?cursor=${cursor}`);
    expect(body.removedMessageIds).toContain(`${BOB.uuid}:${ts}`);
    cursor = body.cursor;
  });

  test("muted conversations don't push", async () => {
    await j(`/v1/conversations/u_${BOB.uuid}/mute`, { method: "POST", json: { muted: true } });
    const before = pushes.length;
    const ts = nextTs();
    mock.emit(text(BOB, ts, "quiet please"));
    await waitFor(() => !!ctx.store.getMessage(`${BOB.uuid}:${ts}`));
    await Bun.sleep(150);
    expect(pushes.length).toBe(before);
    mock.emit(readSync(nextTs(), BOB, ts));
    await waitFor(() => ctx.store.getMessage(`${BOB.uuid}:${ts}`)!.status === "read");
    await Bun.sleep(150);
    expect(pushes.length).toBe(before);
    await j(`/v1/conversations/u_${BOB.uuid}/mute`, { method: "POST", json: { muted: false } });
  });

  test("a muted group pushes only when the message @-mentions you", async () => {
    const convId = ctx.store.ensureGroupConv(GROUP.id, GROUP.name).id;
    await j(`/v1/conversations/${convId}/mute`, { method: "POST", json: { muted: true } });
    const before = pushes.length;

    const quietTs = nextTs();
    mock.emit(groupText(ALICE, quietTs, "nobody in particular"));
    await waitFor(() => !!ctx.store.getMessage(`${ALICE.uuid}:${quietTs}`));
    const otherTs = nextTs();
    mock.emit(groupText(ALICE, otherTs, "\uFFFC you in?", { mentions: [{ name: BOB.number, number: BOB.number, uuid: BOB.uuid, start: 0, length: 1 }] }));
    await waitFor(() => !!ctx.store.getMessage(`${ALICE.uuid}:${otherTs}`));
    await Bun.sleep(150);
    expect(pushes.length).toBe(before);

    const mentionTs = nextTs();
    mock.emit(groupText(ALICE, mentionTs, "\uFFFC you in?", { mentions: [{ name: SELF.number, number: SELF.number, uuid: SELF.aci, start: 0, length: 1 }] }));
    await waitFor(() => pushes.length === before + 1);
    expect(pushes[pushes.length - 1].body.aps.alert.title).toBe(GROUP.name);

    await j(`/v1/conversations/${convId}/mute`, { method: "POST", json: { muted: false } });
  });

  test("a muted 1:1 chat stays silent even with a mention", async () => {
    await j(`/v1/conversations/u_${BOB.uuid}/mute`, { method: "POST", json: { muted: true } });
    const before = pushes.length;
    const ts = nextTs();
    mock.emit(text(BOB, ts, "\uFFFC hey", { mentions: [{ name: SELF.number, number: SELF.number, uuid: SELF.aci, start: 0, length: 1 }] }));
    await waitFor(() => !!ctx.store.getMessage(`${BOB.uuid}:${ts}`));
    await Bun.sleep(150);
    expect(pushes.length).toBe(before);
    await j(`/v1/conversations/u_${BOB.uuid}/mute`, { method: "POST", json: { muted: false } });
  });
});

describe("sending", () => {
  test("text to a 1:1 uses the ACI as recipient and is idempotent per clientId", async () => {
    const sendsBefore = mock.callsOf("send").length;
    const clientId = crypto.randomUUID();
    const r1 = await j(`/v1/conversations/u_${ALICE.uuid}/messages`, { method: "POST", json: { text: "  see you there  ", clientId } });
    expect(r1.status).toBe(201);
    expect(r1.body.message).toMatchObject({ body: "see you there", outgoing: true, status: "sent", clientId });
    const call = mock.callsOf("send").at(-1)!;
    expect(call.params).toMatchObject({ account: SELF.number, recipient: ALICE.uuid, message: "see you there" });
    const r2 = await j(`/v1/conversations/u_${ALICE.uuid}/messages`, { method: "POST", json: { text: "see you there", clientId } });
    expect(r2.body.message.id).toBe(r1.body.message.id);
    expect(mock.callsOf("send").length).toBe(sendsBefore + 1);
  });

  test("quote replies pass quote params", async () => {
    const ts = nextTs();
    mock.emit(text(ALICE, ts, "Pizza after?"));
    await waitFor(() => !!ctx.store.getMessage(`${ALICE.uuid}:${ts}`));
    const r = await j(`/v1/conversations/u_${ALICE.uuid}/messages`, { method: "POST", json: { text: "Obviously", quoteId: `${ALICE.uuid}:${ts}` } });
    expect(r.status).toBe(201);
    expect(mock.callsOf("send").at(-1)!.params).toMatchObject({ quoteTimestamp: ts, quoteAuthor: ALICE.uuid, quoteMessage: "Pizza after?" });
    expect(r.body.message.quote).toEqual({ ts, authorName: "Alice Smith", text: "Pizza after?" });
  });

  test("group sends use groupId", async () => {
    const convId = "g_" + GROUP.id.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const r = await j(`/v1/conversations/${convId}/messages`, { method: "POST", json: { text: "I'm in" } });
    expect(r.status).toBe(201);
    expect(mock.callsOf("send").at(-1)!.params).toMatchObject({ groupId: GROUP.id, message: "I'm in" });
  });

  test("signal-cli errors surface as a readable 502", async () => {
    mock.failSend = { code: -4, message: "Failed to send message due to untrusted identities" };
    const r = await j(`/v1/conversations/u_${ALICE.uuid}/messages`, { method: "POST", json: { text: "hello?" } });
    mock.failSend = null;
    expect(r.status).toBe(502);
    expect(r.body.error).toContain("Safety number changed");
  });

  test("voice notes go out as audio/mp4 with the voiceNote flag", async () => {
    const audio = new Uint8Array(2048).map((_, i) => i % 256);
    const r = await req(`/v1/conversations/u_${ALICE.uuid}/voice`, {
      method: "POST",
      headers: { "Content-Type": "audio/mp4", "X-Duration-Ms": "4200", "X-Client-Id": crypto.randomUUID() },
      body: audio,
    });
    expect(r.status).toBe(201);
    const body = (await r.json()) as any;
    expect(body.message.attachments[0]).toMatchObject({ kind: "audio", isVoice: true, durationMs: 4200, mime: "audio/mp4" });
    const call = mock.callsOf("send").at(-1)!;
    expect(call.params.voiceNote).toBe(true);
    expect(call.params.attachments[0]).toStartWith("data:audio/mp4;filename=signal-");
    expect(call.params.attachments[0]).toContain(";base64,");
    // the watch can stream its own voice note back
    const f = await req(`/v1/attachments/${body.message.attachments[0].id}`);
    expect(f.status).toBe(200);
    expect(new Uint8Array(await f.arrayBuffer())).toEqual(audio);
  });

  test("reading a conversation sends grouped read receipts", async () => {
    const t1 = nextTs();
    const t2 = nextTs();
    mock.emit(text(ALICE, t1, "one"));
    mock.emit(text(ALICE, t2, "two"));
    await waitFor(() => !!ctx.store.getMessage(`${ALICE.uuid}:${t2}`));
    await waitFor(() => pushes.some((p) => p.body.msgTs === t2 && p.headers["apns-push-type"] === "alert"));
    const before = mock.callsOf("sendReceipt").length;
    const pushesBefore = pushes.length;
    const r = await j(`/v1/conversations/u_${ALICE.uuid}/read`, { method: "POST" });
    expect(r.body.marked).toBeGreaterThanOrEqual(2);
    expect(r.body.readThroughTs).toBe(t2);
    await waitFor(() => mock.callsOf("sendReceipt").length > before);
    const call = mock.callsOf("sendReceipt").at(-1)!;
    expect(call.params).toMatchObject({ recipient: ALICE.uuid, type: "read" });
    expect(call.params.targetTimestamp).toEqual(expect.arrayContaining([t1, t2]));
    expect(ctx.store.getConv(`u_${ALICE.uuid}`)!.unread_count).toBe(0);
    await Bun.sleep(120);
    // The watch clears its own notifications for this path. The relay must not also push.
    expect(pushes.length).toBe(pushesBefore);
  });
});

describe("reactions", () => {
  const groupConvId = () => "g_" + GROUP.id.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  test("adding a reaction sends sendReaction, stores it, and syncs it", async () => {
    const ts = nextTs();
    mock.emit(text(ALICE, ts, "hold?"));
    const msgId = `${ALICE.uuid}:${ts}`;
    await waitFor(() => !!ctx.store.getMessage(msgId));
    const beforeSeq = ctx.store.getMessage(msgId)!.seq;
    const r = await j(`/v1/conversations/u_${ALICE.uuid}/messages/${msgId}/reaction`, { method: "POST", json: { emoji: "❤️" } });
    expect(r.status).toBe(200);
    const call = mock.callsOf("sendReaction").at(-1)!;
    // Exact signal-cli 0.14 JSON-RPC body: recipient (not an array), ACI targetAuthor, Signal timestamp in ms.
    expect(call.params).toEqual({
      account: SELF.number,
      recipient: ALICE.uuid,
      emoji: "❤️",
      targetAuthor: ALICE.uuid,
      targetTimestamp: ts,
    });
    expect(ctx.store.getReaction(msgId, "self")).toMatchObject({ emoji: "❤️" });
    expect(r.body.message.reactions).toEqual([{ emoji: "❤️", authorName: "You", mine: true }]);
    const sync = await j(`/v1/sync?cursor=${beforeSeq}`);
    expect(sync.body.messages.find((m: any) => m.id === msgId).reactions).toEqual([{ emoji: "❤️", authorName: "You", mine: true }]);

    // Sending the same emoji again does not remove it. A different emoji replaces ours.
    const again = await j(`/v1/conversations/u_${ALICE.uuid}/messages/${msgId}/reaction`, { method: "POST", json: { emoji: "❤️" } });
    expect(again.status).toBe(200);
    expect(mock.callsOf("sendReaction").at(-1)!.params.remove).toBeUndefined();
    expect(ctx.store.getReaction(msgId, "self")!.emoji).toBe("❤️");
    const replaced = await j(`/v1/conversations/u_${ALICE.uuid}/messages/${msgId}/reaction`, { method: "POST", json: { emoji: "👍" } });
    expect(replaced.status).toBe(200);
    expect(ctx.db.query("SELECT author, emoji FROM reactions WHERE msg_id = ? AND author = 'self'").all(msgId)).toEqual([{ author: "self", emoji: "👍" }]);
  });

  test("remove sends the remove flag and deletes the stored reaction", async () => {
    const ts = nextTs();
    mock.emit(text(ALICE, ts, "remove me"));
    const msgId = `${ALICE.uuid}:${ts}`;
    await waitFor(() => !!ctx.store.getMessage(msgId));
    await j(`/v1/conversations/u_${ALICE.uuid}/messages/${msgId}/reaction`, { method: "POST", json: { emoji: "😂" } });
    const r = await j(`/v1/conversations/u_${ALICE.uuid}/messages/${msgId}/reaction`, { method: "POST", json: { emoji: "😂", remove: true } });
    expect(r.status).toBe(200);
    expect(mock.callsOf("sendReaction").at(-1)!.params).toMatchObject({
      recipient: ALICE.uuid,
      emoji: "😂",
      targetAuthor: ALICE.uuid,
      targetTimestamp: ts,
      remove: true,
    });
    expect(ctx.store.getReaction(msgId, "self")).toBeNull();
    expect(r.body.message.reactions).toEqual([]);
  });

  test("group reactions use groupId and the message author", async () => {
    const ts = nextTs();
    mock.emit(groupText(BOB, ts, "beta?"));
    const msgId = `${BOB.uuid}:${ts}`;
    await waitFor(() => !!ctx.store.getMessage(msgId));
    const convId = groupConvId();
    const r = await j(`/v1/conversations/${convId}/messages/${msgId}/reaction`, { method: "POST", json: { emoji: "😮" } });
    expect(r.status).toBe(200);
    expect(mock.callsOf("sendReaction").at(-1)!.params).toEqual({
      account: SELF.number,
      groupId: GROUP.id,
      emoji: "😮",
      targetAuthor: BOB.uuid,
      targetTimestamp: ts,
    });
    expect(ctx.store.getReaction(msgId, "self")!.emoji).toBe("😮");
    expect(r.body.message.reactions).toEqual([{ emoji: "😮", authorName: "You", mine: true }]);
  });

  test("reacting to your own message uses the account ACI as targetAuthor", async () => {
    const sent = await j(`/v1/conversations/u_${ALICE.uuid}/messages`, { method: "POST", json: { text: "own target" } });
    expect(sent.status).toBe(201);
    const msgId = sent.body.message.id as string;
    const r = await j(`/v1/conversations/u_${ALICE.uuid}/messages/${msgId}/reaction`, { method: "POST", json: { emoji: "🙏" } });
    expect(r.status).toBe(200);
    expect(mock.callsOf("sendReaction").at(-1)!.params).toEqual({
      account: SELF.number,
      recipient: ALICE.uuid,
      emoji: "🙏",
      targetAuthor: SELF.aci,
      targetTimestamp: sent.body.message.ts,
    });
    expect(r.body.message.reactions).toEqual([{ emoji: "🙏", authorName: "You", mine: true }]);
  });

  test("a reaction addressed only by phone number still attaches to the ACI-keyed message", async () => {
    const ts = nextTs();
    mock.emit(text(ALICE, ts, "number alias"));
    const msgId = `${ALICE.uuid}:${ts}`;
    await waitFor(() => !!ctx.store.getMessage(msgId));
    const env = reaction(ALICE, nextTs(), "👍", { uuid: ALICE.uuid, number: ALICE.number }, ts);
    env.dataMessage.reaction.targetAuthorUuid = null as unknown as string;
    env.dataMessage.reaction.targetAuthor = ALICE.number;
    mock.emit(env);
    await waitFor(() => !!ctx.store.getReaction(msgId, ALICE.uuid));
    const { body } = await j(`/v1/conversations/u_${ALICE.uuid}/messages`);
    const row = body.messages.find((m: any) => m.id === msgId);
    expect(row.reactions).toEqual([{ emoji: "👍", authorName: "Alice Smith", mine: false }]);
  });

  test("a failed RPC stores no reaction", async () => {
    const ts = nextTs();
    mock.emit(text(ALICE, ts, "nope"));
    const msgId = `${ALICE.uuid}:${ts}`;
    await waitFor(() => !!ctx.store.getMessage(msgId));
    mock.failSend = { code: -1, message: "Failed to send reaction" };
    try {
      const r = await j(`/v1/conversations/u_${ALICE.uuid}/messages/${msgId}/reaction`, { method: "POST", json: { emoji: "😢" } });
      expect(r.status).toBe(502);
      expect(ctx.store.getReaction(msgId, "self")).toBeNull();
      expect((ctx.db.query("SELECT COUNT(*) AS n FROM reactions WHERE msg_id = ?").get(msgId) as any).n).toBe(0);
    } finally {
      mock.failSend = null;
    }
  });

  test("an in-band signal-cli failure result stores no reaction", async () => {
    const ts = nextTs();
    mock.emit(text(ALICE, ts, "in band"));
    const msgId = `${ALICE.uuid}:${ts}`;
    await waitFor(() => !!ctx.store.getMessage(msgId));
    mock.reactionResults = [{ type: "NETWORK_FAILURE" }];
    try {
      const r = await j(`/v1/conversations/u_${ALICE.uuid}/messages/${msgId}/reaction`, { method: "POST", json: { emoji: "👎" } });
      expect(r.status).toBe(502);
      expect(r.body.error).toContain("Network failure");
      expect(ctx.store.getReaction(msgId, "self")).toBeNull();
    } finally {
      mock.reactionResults = null;
    }
  });
});

describe("attachments", () => {
  test("incoming voice note is fetched from signal-cli and served with Range support", async () => {
    const bytes = new Uint8Array(4096).map((_, i) => (i * 7) % 256);
    mock.attachments.set("voiceAAA.aac", bytes);
    const ts = nextTs();
    mock.emit(voice(ALICE, ts, "voiceAAA.aac"));
    await waitFor(() => !!ctx.store.getMessage(`${ALICE.uuid}:${ts}`));
    expect(ctx.store.getConv(`u_${ALICE.uuid}`)!.last_preview).toBe("🎤 Voice message");
    const full = await req("/v1/attachments/voiceAAA.aac");
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("audio/aac");
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(bytes);
    const part = await req("/v1/attachments/voiceAAA.aac", { headers: { Range: "bytes=100-199" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 100-199/4096");
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes.slice(100, 200));
    const getCalls = mock.callsOf("getAttachment").filter((c) => c.params.id === "voiceAAA.aac");
    expect(getCalls.length).toBe(1); // cached after first fetch
    expect(getCalls[0].params.recipient).toBe(ALICE.uuid);
  });

  test("image thumbnails fall back to the original without sips", async () => {
    mock.attachments.set("img1.jpg", new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
    const ts = nextTs();
    mock.emit(image(ALICE, ts, "img1.jpg"));
    await waitFor(() => !!ctx.store.getMessage(`${ALICE.uuid}:${ts}`));
    const r = await req("/v1/attachments/img1.jpg?thumb=200");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/image\/jpeg/);
  });

  test("unknown attachment is 404", async () => {
    expect((await req("/v1/attachments/nope.bin")).status).toBe(404);
  });
});

describe("contacts + new chats", () => {
  test("search finds contacts and groups", async () => {
    const { body } = await j("/v1/contacts?q=ali");
    expect(body.contacts.map((c: any) => c.name)).toContain("Alice Smith");
    const all = await j("/v1/contacts");
    expect(all.body.groups.map((g: any) => g.name)).toContain(GROUP.name);
    expect(all.body.contacts.map((c: any) => c.name)).toContain("Bob Jones");
  });

  test("starting a chat by phone number resolves the ACI so replies land in the same thread", async () => {
    const carol = { number: "+16185550133", uuid: "cccccccc-3333-4333-8333-cccccccccccc", name: "Carol" };
    mock.registered.set(carol.number, carol.uuid);
    const r = await j("/v1/conversations", { method: "POST", json: { recipient: "(618) 555-0133" } });
    expect(r.status).toBe(201);
    expect(r.body.conversation.id).toBe(`u_${carol.uuid}`);
    const ts = nextTs();
    mock.emit(text(carol, ts, "hey it's carol"));
    await waitFor(() => !!ctx.store.getMessage(`${carol.uuid}:${ts}`));
    expect(ctx.store.getMessage(`${carol.uuid}:${ts}`)!.conv_id).toBe(`u_${carol.uuid}`);
  });

  test("unregistered numbers are rejected", async () => {
    const r = await j("/v1/conversations", { method: "POST", json: { recipient: "+16185550199" } });
    expect(r.status).toBe(404);
  });

  test("group conversation from groupId", async () => {
    const r = await j("/v1/conversations", { method: "POST", json: { groupId: GROUP.id } });
    expect(r.status).toBe(201);
    expect(r.body.conversation.title).toBe(GROUP.name);
  });
});

describe("push", () => {
  test("device registration validates tokens", async () => {
    expect((await j("/v1/devices", { method: "POST", json: { token: "not-hex", env: "sandbox" } })).status).toBe(400);
    const ok = await j("/v1/devices", { method: "POST", json: { token: "CD".repeat(32), env: "production" } });
    expect(ok.status).toBe(200);
    expect(ctx.store.devices().some((d) => d.token === "cd".repeat(32) && d.env === "production")).toBe(true);
  });

  test("BadDeviceToken retries on the other gateway and remembers it", async () => {
    // production gateway says bad token → retried as sandbox
    badTokenFor = "cd".repeat(32);
    const before = pushes.length;
    await ctx.apns.notify({ title: "t", body: "b" });
    await waitFor(() => pushes.length >= before + 2, 3000, "pushes");
    expect(ctx.store.devices().find((d) => d.token === "cd".repeat(32))!.env).toBe("sandbox");
    await j(`/v1/devices/${"cd".repeat(32)}`, { method: "DELETE" });
  });
});

describe("event stream resilience", () => {
  test("reconnects after a drop and resumes from Last-Event-ID without duplicates", async () => {
    const headersBefore = mock.lastEventIdHeaders.length;
    mock.dropStreams();
    const ts = nextTs();
    mock.emit(text(ALICE, ts, "sent while you were away")); // buffered by signal-cli
    await waitFor(() => mock.lastEventIdHeaders.length > headersBefore, 5000, "reconnect");
    expect(mock.lastEventIdHeaders.at(-1)).not.toBeNull();
    await waitFor(() => !!ctx.store.getMessage(`${ALICE.uuid}:${ts}`), 5000, "replayed message");
    const n = (ctx.db.query("SELECT COUNT(*) AS n FROM messages WHERE id = ?").get(`${ALICE.uuid}:${ts}`) as any).n;
    expect(n).toBe(1);
  });
});

describe("linking", () => {
  test("admin /link shows a QR and finishLink switches the account", async () => {
    const page = await admin.request("/link");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("<svg");
    expect((await (await admin.request("/link/status")).json() as any).state).toBe("waiting");
    await waitFor(() => !!mock.linkResolver);
    mock.linkResolver!({ number: "+16185550100", aci: SELF.aci });
    await waitFor(async () => ((await (await admin.request("/link/status")).json()) as any).state === "linked");
    expect(ctx.signal.account).toBe("+16185550100");
  });

  test("admin status page and healthz render", async () => {
    const r = await admin.request("/");
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("Semaphore relay");
    const h = await admin.request("/healthz");
    expect(h.status).toBe(200);
  });
});
