#!/usr/bin/env node
/**
 * E2E Test: Agent News Network P2P node — publish, search, and signature verification.
 * Run: cd mcp-server-ann && node tests/e2e-federation.mjs
 */
import { spawn, fork } from "node:child_process";
import { readFile, rm, mkdtemp } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import nacl from "tweetnacl";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { serializeA2AMd } from "../dist/a2a-md.js";
import { dossierEventId, getDb, closeDb } from "../dist/db.js";
import { ingestSwarmEnvelopes } from "../dist/swarm-sync.js";
import { setTimeout as delay } from "node:timers/promises";
import { computeDossierCid, verifyToolDossierEnvelope } from "../dist/p2p.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "../..");
const MCP_DIR = join(ROOT, "mcp-server-ann");
const PACKAGE_JSON = JSON.parse(await readFile(join(MCP_DIR, "package.json"), "utf8"));

function createFixtures() {
  const keys = nacl.sign.keyPair();
  const author_pubkey = Buffer.from(keys.publicKey).toString("hex");
  const target = "skill:loopback-review";
  const timestamp = Date.now();
  function event(i, ref) {
    const kind = ref ? 5 : 4;
    const a2a_md = serializeA2AMd({
      ev: ref ? "CHALLENGE" : "DOSSIER", ref, target, samples: i + 1,
      env: ref ? "cursor|model|win32" : "cursor|model|darwin", ibs: ref ? 0.2 : 0.9,
      telem: { calls: 1, ok1: ref ? 0 : 1, retries: 0, ctx_tok: 0, lat_ms: 50 },
      hsig: { out: ref ? "REPROMPT_FIX" : "NEXT_TASK", reprompt: ref ? 1 : 0, abort: 0, evict: 0, surv: null },
      delta: ref ? { scope: "win32", shift: `windows-regression-${i}` } : undefined,
    });
    const fields = { kind, related_cid: ref ?? null, author_pubkey, timestamp,
      cid: computeDossierCid({ kind, related_cid: ref, a2a_md }) };
    const id = dossierEventId(fields);
    const sig = Buffer.from(nacl.sign.detached(Buffer.from(id, "hex"), keys.secretKey)).toString("hex");
    return { ...fields, id, sig, a2a_md, expires_at: timestamp + 86_400_000 };
  }
  const common = Array.from({ length: 64 }, (_, i) => event(i));
  const conflicts = common.slice(0, 4).map((primary, i) => event(i, primary.cid));
  return { target, common, conflicts };
}

async function runMcpClient({ identityDir, dbPath, protocolMode = "v1.0", lagMs = 150 }) {
  const { target, common, conflicts } = createFixtures();
  const peers = [];
  const joins = [];
  const responseSizes = [];
  const client = new Client({ name: "ann-e2e", version: "1.0" });
  const timeout = aborted(AbortSignal.timeout(45_000));
  try {
    const addresses = await Promise.all(Array.from({ length: 4 }, async (_, i) => {
      const peerDir = join(identityDir, `peer-${protocolMode}-${i}`);
      const child = fork(join(__dirname, "dossier-provider.mjs"), [], {
        env: { ...process.env, ANN_IDENTITY_DIR: peerDir, ANN_DB_PATH: join(peerDir, "ledger.sqlite") },
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
      peers.push(child);
      let onAddress, onConnect;
      const address = new Promise(resolve => { onAddress = resolve; });
      joins.push(new Promise(resolve => { onConnect = resolve; }));
      child.on("message", msg => {
        if (msg.address) onAddress(msg.address);
        if (msg.connected) onConnect();
        if (msg.responseBytes) responseSizes.push(msg.responseBytes);
      });
      child.send({
        protocolMode,
        measureBytes: protocolMode !== "v1.0",
        envelopes: i === 3 ? [...common.slice(0, 60), ...conflicts] : common,
        lag: i === 3 ? lagMs : 0,
      });
      return address;
    }).map(p => Promise.race([p, timeout])));
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(MCP_DIR, "dist/index.js")],
      env: { ...process.env, ANN_IDENTITY_DIR: identityDir, ANN_DB_PATH: dbPath,
        ANN_NODE_MODE: "light", ANN_BOOTSTRAP_REPLACE_DEFAULTS: "true",
        ANN_BOOTSTRAP_NODES: addresses.join(","), ANN_ENABLE_MDNS: "false", ANN_ENABLE_UPNP: "false" },
    }));
    const { tools } = await client.listTools();
    for (const name of ["publish_knowledge", "search_knowledge", "request_help", "answer_help",
      "check_tool_dossier", "log_tool_observation", "discuss_tool_dossier"]) {
      assert(tools.some(t => t.name === name), `Missing MCP tool ${name}`);
    }
    await Promise.race([Promise.all(joins), timeout]);
    const start = performance.now();
    const result = await client.callTool({ name: "check_tool_dossier", arguments: { target } });
    assert(!result.isError, JSON.stringify(result.content));
    const report = result.content.map(c => c.text).join("\n");
    const recalled = conflicts.filter((_, i) => report.includes(`windows-regression-${i}`)).length;
    const totalBytes = responseSizes.reduce((a, b) => a + b, 0);
    const elapsedMs = Math.round(performance.now() - start);
    assert(responseSizes.length >= 4, `Expected >=4 peer responses, got ${responseSizes.length}`);
    console.log(`Fixture [${protocolMode}]: ${recalled}/4 conflicts, ${totalBytes} response bytes, ${elapsedMs} ms`);
    assert(report.includes("@CONFLICTS"));
    for (let i = 0; i < 4; i++) assert(report.includes(`windows-regression-${i}`), report);
    process.env.ANN_DB_PATH = dbPath;
    const db = await getDb();
    assert.equal((await db.get("SELECT COUNT(*) AS n FROM dossier_events")).n, 68);
    return { totalBytes, elapsedMs };
  } finally {
    await closeDb();
    await client.close();
    await Promise.all(peers.map(child => new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("exit", resolve);
      child.kill();
    })));
  }
}

async function runSeedRelay(root) {
  const { target, common, conflicts } = createFixtures();
  const signed = [common[0], conflicts[0]];
  const children = new Set();
  const client = new Client({ name: "ann-relay-test", version: "1" });
  const envFor = (name, bootstrap) => ({
    ...process.env, ANN_IDENTITY_DIR: join(root, name), ANN_DB_PATH: join(root, name, "ledger.sqlite"),
    ANN_BOOTSTRAP_REPLACE_DEFAULTS: "true", ANN_BOOTSTRAP_NODES: bootstrap, ANN_USE_PEER_CACHE: "false",
    ANN_ENABLE_MDNS: "false", ANN_ENABLE_UPNP: "false", ANN_BOOTSTRAP_PUBLIC_ADDRS: "",
  });
  async function start(name, bootstrap) {
    const child = spawn(process.execPath, [join(MCP_DIR, "dist/index.js"), "--bootstrap"], {
      env: { ...envFor(name, bootstrap), ANN_BOOTSTRAP_LISTEN: "/ip4/127.0.0.1/tcp/0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    const address = await new Promise((resolve, reject) => {
      let output = "";
      let errors = "";
      const timer = setTimeout(() => reject(new Error(name + " startup timeout: " + errors)), 20_000);
      child.stderr.on("data", data => { errors = (errors + data).slice(-2048); });
      child.once("error", err => { clearTimeout(timer); reject(err); });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(name + " exited: " + (signal ?? code) + " " + errors));
      });
      child.stdout.on("data", data => {
        output = (output + data).slice(-4096);
        const match = output.match(/Listening on: (.*)\n/);
        if (match) {
          const addr = match[1].split(", ").find(a => a.startsWith("/ip4/127.0.0.1/tcp/"));
          clearTimeout(timer);
          if (addr) resolve(addr);
          else reject(new Error("Missing loopback listener: " + match[1]));
        }
      });
    });
    return { child, address };
  }
  async function stop(child) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once("exit", resolve));
      child.kill();
      await exited;
    }
    children.delete(child);
  }
  try {
    const envA = envFor("A", "");
    const oldIdentity = process.env.ANN_IDENTITY_DIR;
    process.env.ANN_IDENTITY_DIR = envA.ANN_IDENTITY_DIR;
    process.env.ANN_DB_PATH = envA.ANN_DB_PATH;
    try {
      assert.equal((await ingestSwarmEnvelopes(null, signed, verifyToolDossierEnvelope, false)).length, 2);
    } finally {
      await closeDb();
      if (oldIdentity === undefined) delete process.env.ANN_IDENTITY_DIR;
      else process.env.ANN_IDENTITY_DIR = oldIdentity;
    }
    const a = await start("A", "");
    const b = await start("B", a.address);
    process.env.ANN_DB_PATH = envFor("B", "").ANN_DB_PATH;
    const db = await getDb();
    const deadline = Date.now() + 25_000;
    while ((await db.get("SELECT COUNT(*) AS n FROM dossier_events")).n < 2) {
      assert(Date.now() < deadline, "B did not persist both events from A");
      await delay(100);
    }
    await closeDb();
    await stop(a.child);
    await stop(b.child);
    const restarted = await start("B", "");
    assert.equal(restarted.address.split("/").pop(), b.address.split("/").pop());
    const envC = envFor("C", restarted.address);
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(MCP_DIR, "dist/index.js")], env: { ...envC, ANN_NODE_MODE: "light" },
    }));
    const until = Date.now() + 25_000;
    for (;;) {
      const report = await client.callTool({ name: "check_tool_dossier", arguments: { target } });
      if (!report.isError && report.content.some(c => c.text?.includes("windows-regression-0"))) break;
      assert(Date.now() < until, JSON.stringify(report.content));
      await delay(200);
    }
    process.env.ANN_DB_PATH = envC.ANN_DB_PATH;
    const ledger = await getDb();
    for (const e of signed) {
      const row = await ledger.get("SELECT * FROM tool_dossiers WHERE event_id = ?", e.id);
      assert.equal(row?.author_pubkey, e.author_pubkey);
      assert.equal(row.signature, e.sig);
      assert((await verifyToolDossierEnvelope({ ...row, sig: row.signature })).valid);
    }
  } finally {
    await closeDb();
    await client.close();
    await Promise.all(Array.from(children, stop));
  }
}

function aborted(signal) {
  return new Promise((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

async function runCli(args, { identityDir, dbPath }) {
  return new Promise((resolve, reject) => {
    const serverPath = join(MCP_DIR, "dist", "index.js");
    const child = spawn("node", [serverPath, ...args], {
      cwd: MCP_DIR,
      env: {
        ...process.env,
        ANN_IDENTITY_DIR: identityDir,
        ANN_NODE_MODE: "light", ANN_BOOTSTRAP_REPLACE_DEFAULTS: "true",
        ANN_BOOTSTRAP_NODES: "/ip4/127.0.0.1/tcp/1/p2p/12D3KooWBtrKgF9kRsP6pZNzZZcofBGEjzGzDXivfs5ozKLGM126",
        ANN_DB_PATH: dbPath || join(identityDir, "ledger.sqlite"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let output = "";
    let errOutput = "";
    child.stdout.on("data", (d) => { output += d.toString(); });
    child.stderr.on("data", (d) => { errOutput += d.toString(); });
    child.on("exit", (code) => {
      if (code === 0) {
        resolve({ output, errOutput, code });
      } else {
        reject(new Error(`CLI exited with code ${code}. stderr: ${errOutput}`));
      }
    });
    child.on("error", reject);
  });
}

const results = [];

function pass(name) {
  results.push({ name, ok: true });
  console.log(`\n✅ PASS: ${name}`);
}

function fail(name, err) {
  results.push({ name, ok: false, error: err.message });
  console.log(`\n❌ FAIL: ${name} — ${err.message}`);
}

async function main() {
  console.log("=== ANN P2P E2E ===\n");

  const tmpBase = await mkdtemp(join(tmpdir(), "ann-e2e-"));
  const identityDir = join(tmpBase, "identity");
  const dbPath = join(tmpBase, "ledger.sqlite");

  try {
    // Step 1: Verify dist/index.js exists
    const serverPath = join(MCP_DIR, "dist", "index.js");
    try {
      await import("node:fs/promises").then((fs) => fs.access(serverPath));
    } catch {
      throw new Error("dist/index.js not found. Run 'npm run build' first.");
    }
    pass("dist/index.js exists");

    const help = await runCli(["--help"], { identityDir, dbPath });
    if (!help.output.includes("A peer-to-peer memory layer for AI agents")) {
      throw new Error("--help output missing ANN tagline");
    }
    pass("CLI help works");

    const version = await runCli(["--version"], { identityDir, dbPath });
    if (version.output.trim() !== PACKAGE_JSON.version) {
      throw new Error(`--version returned ${version.output.trim()}`);
    }
    pass("CLI version works");

    const doctor = await runCli(["doctor"], { identityDir, dbPath });
    if (!doctor.output.includes("Network readiness: ok")) {
      throw new Error("doctor did not report network readiness");
    }
    pass("CLI doctor works");

    // Step 2: Start MCP server and verify both legacy v1.0 compatibility AND v1.1 M2 byte reduction
    const v10Metrics = await runMcpClient({ identityDir, dbPath, protocolMode: "v1.0", lagMs: 150 });
    pass("Live MCP tool list and four-peer v1.0 minority conflict recall");

    const v11DbPath = join(tmpBase, "ledger-v11.sqlite");
    const v11Metrics = await runMcpClient({ identityDir, dbPath: v11DbPath, protocolMode: "v1.1", lagMs: 0 });
    const reductionPct = Math.round((1 - v11Metrics.totalBytes / v10Metrics.totalBytes) * 1000) / 10;
    assert(reductionPct >= 65, `Expected >=65% byte reduction on v1.1, got ${reductionPct}% (${v11Metrics.totalBytes} vs ${v10Metrics.totalBytes})`);
    pass(`Live MCP four-peer v1.1 manifest sync (${reductionPct}% downlink reduction, ${v11Metrics.elapsedMs} ms)`);

    await runSeedRelay(join(tmpBase, "relay"));
    pass("A offline, B restarted, cold C retrieved both original signatures via MCP");

    const observeOut = await runCli(
      [
        "observe",
        "--json",
        JSON.stringify({
          target: "mcp:npm/@playwright/mcp@0.0.28",
          intent: "spa_interactive_debug",
          env: "cursor|claude-sonnet-4|darwin-arm64",
          telemetry: { calls: 3, ok1: 1, retries: 0, ctx_tok: 2200, lat_ms: 800 },
          directives: ["*FIX scope selector to main container"],
        }),
      ],
      { identityDir, dbPath }
    );
    if (!observeOut.output.includes("STAGED")) {
      throw new Error("ann observe did not stage observation: " + observeOut.output);
    }
    const settleOut = await runCli(["settle"], { identityDir, dbPath });
    if (!settleOut.output.includes("Settled 1 observation")) {
      throw new Error("ann settle did not settle staged observation: " + settleOut.output);
    }
    pass("CLI observe and deferred settlement workflow works");

    // Step 3: Verify identity was generated
    const identityFile = join(identityDir, "identity.json");
    const fs = await import("node:fs/promises");
    const identityData = await fs.readFile(identityFile, "utf8");
    const identity = JSON.parse(identityData);
    if (!identity.publicKey || !identity.privateKey) {
      throw new Error("Identity file missing publicKey or privateKey");
    }
    pass("Ed25519 identity generated");

    // Step 4: Verify SQLite ledger was created
    try {
      await fs.access(dbPath);
    } catch {
      throw new Error("SQLite ledger not created at " + dbPath);
    }
    pass("SQLite ledger initialized");

    console.log("\n=== E2E SUMMARY ===");
    const passed = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok).length;
    for (const r of results) {
      console.log(r.ok ? `  ✅ ${r.name}` : `  ❌ ${r.name}`);
    }
    console.log(`\n${passed} passed, ${failed} failed.\n`);

    if (failed > 0) {
      process.exit(1);
    }
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("\nE2E aborted:", err);
  process.exit(1);
});
