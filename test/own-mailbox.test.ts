import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AccountsStore } from "../src/accounts.js";
import { loadAuthSettings } from "../src/auth/settings.js";
import { runCli } from "../src/cli.js";
import { ClientPool } from "../src/client-pool.js";
import { createEngine, listen } from "../src/engine.js";
import { loadPlatformSettings } from "../src/platform/settings.js";
import { runStdio } from "../src/stdio.js";

async function setup(dir: string) {
  const file = path.join(dir, "accounts.json");
  const accounts = ["alice", "bob"].map((id) => {
    const login = { host: "mail.example.org", user: id + "@example.org", pass: "fixture" };
    return {
      id,
      label: id,
      imap: { ...login, port: 993 },
      smtp: { ...login, port: 465 },
      mail: { defaultFrom: login.user, sentFolder: null },
    };
  });
  await writeFile(file, JSON.stringify({ version: 1, accounts }));
  const store = new AccountsStore(file, undefined, path.join(dir, "settings.json"));
  await store.reload();
  const pool = new ClientPool(store);
  const engine = await createEngine({
    accountsFile: file,
    store,
    pool,
    version: "test",
    log: () => {},
    authToken: "shared",
    platform: loadPlatformSettings({}),
    auth: loadAuthSettings(
      { OWN_MAILBOX_ONLY: "true", OAUTH: "true", TOKEN_SECRET: "b".repeat(64) },
      file,
    ),
  });
  // Two different users of the same OAuth app. Do not contact a mail provider.
  vi.spyOn(engine.oauth!, "verifyAccessToken").mockImplementation(async (user) => ({
    user,
    clientId: "same-app",
    issuedAt: 1,
    expiresAt: 9999999999,
    scopes: [],
  }));
  const server = await listen(engine.app, 0, "127.0.0.1");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  const base = "http://127.0.0.1:" + address.port;
  const call = async (user: string, name: string, args: Record<string, unknown> = {}) => {
    const res = await fetch(base + "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + user,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const body = await res.json();
    return { status: res.status, result: body.result };
  };
  return {
    pool,
    call,
    base,
    clients: engine.clients!,
    close: async () => {
      server.close();
      await engine.close();
      await pool.closeAll();
    },
  };
}

let dir: string;
let app: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "own-mail-"));
  vi.stubEnv("OWN_MAILBOX_ONLY", "true");
  vi.stubEnv("ACCOUNTS_FILE", path.join(dir, "accounts.json"));
  vi.stubEnv("CLIENTS_FILE", path.join(dir, "clients.json"));
  vi.stubEnv("OAUTH_USERS_FILE", path.join(dir, "oauth-users.json"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  app = await setup(dir);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await app.close();
  await rm(dir, { recursive: true, force: true });
});
const operations: [string, Record<string, unknown>][] = [
  ["list_messages", { mailbox: "INBOX" }],
  ["send_message", { to: "sample@example.org", subject: "sample", text: "test" }],
  ["delete_message", { mailbox: "INBOX", uid: 1, permanent: true }],
];
it("gives both OAuth users full control over just their own mailbox", async () => {
  for (const user of ["alice", "bob"]) await runCli(["clients", "add", user, "--for", "chatgpt"]);
  const pool = vi.spyOn(app.pool, "for");
  for (const [user, other] of [
    ["alice", "bob"],
    ["bob", "alice"],
  ]) {
    const mailbox = app.pool.for(user);
    vi.spyOn(mailbox.imap, "listMessages").mockResolvedValue([]);
    vi.spyOn(mailbox.imap, "deleteMessage").mockResolvedValue(undefined);
    vi.spyOn(mailbox.smtp, "send").mockResolvedValue({
      messageId: "test",
      accepted: [],
      rejected: [],
      response: "ok",
    });
    const list = await app.call(user, "list_accounts");
    expect(
      JSON.parse(list.result.content[0].text).accounts.map((a: { id: string }) => a.id),
    ).toEqual([user]);
    for (const [name, args] of operations) {
      pool.mockClear();
      const own = await app.call(user, name, args);
      expect(own.result).toBeDefined();
      expect(own.result.isError).not.toBe(true);
      expect(pool.mock.calls).toEqual([[user]]);
      pool.mockClear();
      const denied = await app.call(user, name, { ...args, account: other });
      expect(denied.result.isError).toBe(true);
      expect(pool).not.toHaveBeenCalled();
    }
  }
});
it("rejects shared tokens, missing bindings, unknown users and revoked logins", async () => {
  await expect((await fetch(app.base + "/health")).json()).resolves.toEqual({ status: "ok" });
  for (const token of ["shared", "alice"])
    expect((await app.call(token, "list_accounts")).status).toBe(401);
  await runCli(["clients", "add", "alice", "--for", "chatgpt"]);
  for (const token of ["shared", "bob"])
    expect((await app.call(token, "list_accounts")).status).toBe(401);
  await runCli(["clients", "revoke", "alice"]);
  expect((await app.call("alice", "list_accounts")).status).toBe(401);
});
it("refuses broad scopes and shared OAuth client mappings", async () => {
  for (const scope of ["bob", "alice,bob"])
    await expect(runCli(["clients", "add", "alice", "--accounts", scope])).rejects.toThrow(
      /matching mailbox/,
    );
  for (const accounts of [undefined, ["bob"], ["alice", "bob"]]) {
    await app.clients.save({
      version: 1,
      clients: [
        { id: "alice", match: { oauthUser: "alice" }, status: "active", accounts, preset: "full" },
      ],
    });
    expect((await app.call("alice", "list_accounts")).status).toBe(401);
  }
  await app.clients.save({
    version: 1,
    clients: [
      {
        id: "alice",
        match: { oauthClientId: "same-app" },
        status: "active",
        accounts: ["alice"],
        preset: "full",
      },
    ],
  });
  expect((await app.call("bob", "list_accounts")).status).toBe(401);
  await expect(runStdio({ OWN_MAILBOX_ONLY: "true" })).rejects.toThrow(/OAuth/);
});
