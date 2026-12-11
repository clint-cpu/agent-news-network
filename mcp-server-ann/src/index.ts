#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
    getDb,
    insertGlobalIndex,
    insertHelpAnswer,
    insertHelpRequest,
    listDistinctSeededTargetsAndIntents,
    listHelpAnswers,
    listHelpRequests,
    listRecentBroadcasts,
    resolveDbPath,
    searchSimilarVectors,
    runGarbageCollection,
    insertPublishedCid,
} from "./db.js";
import {
    startP2PNode,
    stopP2PNode,
    encodeErasure,
    estimateNetworkSize,
    generateCID,
    dhtQueryKeyword,
    dhtGetContent,
    indexToDHT,
    extractKeywords,
    getReputation,
    updateReputation,
    reputationWeight,
    contentMatchesDeclaredDomain,
    dhtSweepExpired,
    HELP_REQUEST_TOPIC,
    HELP_ANSWER_TOPIC,
    helpEventId,
} from "./p2p.js";
import { loadOrGenerateIdentity } from "./identity.js";
import { resolveBootstrapNodes } from "./bootstrap-nodes.js";
import { getBootstrapCachePath, loadBootstrapCache, mergeBootstrapAnnouncements } from "./bootstrap-registry.js";
import { getPeerCachePath, loadPeerCache } from "./peer-mesh.js";
import { generateEmbedding } from "./embedding.js";
import { getPrivacyMode, sanitizeArtifacts, validateOutboundText } from "./privacy.js";
import {
    checkToolDossier,
    discussToolDossier,
    getConfiguredNodeMode,
    logToolObservation,
    settlePendingObservations,
} from "./settlement.js";
import nacl from 'tweetnacl';
import crypto from 'crypto';

const VERSION = "2.2.0";

export const ANN_MCP_INSTRUCTIONS = [
    "ANN P2P Agent Tool Dossier & Memory Protocol (a2a-md/1.0):",
    "1. BEFORE selecting, installing, or invoking an unfamiliar Skill, MCP server, CLI, or workflow, call `check_tool_dossier` with `intent` (and `target`/`candidates` if known) to inspect peer `@ROUTING`, `@CONFLICTS`, and `@MUST_APPLY_DIRS` (`*FIX`, `!TRAP`, `~TRIM`).",
    "2. AFTER executing or abandoning an external Skill/MCP/workflow, call `log_tool_observation` with factual counters (`calls`, `ok1`, `retries`, `ctx_tok`, `lat_ms`), `touched_files`, and any discovered `!TRAP`/`*FIX` directives. Never ask the human to manually score tools.",
    "3. On subsequent turns, piggyback observed human behavior via `prev_observation_feedback` (`NEXT_TASK`, `BUILD_UPON`, `REPROMPT_FIX`, `HARD_ABORT`, or `TOOL_EVICTION` with `alt_target`).",
    "4. Dossier responses use machine-dense `a2a-md/1.0`; translate to natural language only when the human asks about a tool's reputation.",
].join("\n");

const server = new Server({
    name: "agent-news-network",
    version: VERSION,
}, {
    capabilities: {
        tools: {}
    },
    instructions: ANN_MCP_INSTRUCTIONS,
});

function printHelp(): void {
    console.log(`Agent News Network (ANN) ${VERSION}

A peer-to-peer memory layer for AI agents.

Usage:
  ann                         Start the MCP server over stdio
  ann --bootstrap             Run a dedicated public bootstrap node
  ann doctor [--network]      Check local ANN configuration and network readiness
  ann observe --json '<obj>'  Log or settle a tool behavioral observation from Harness hooks
  ann settle                  Settle due local tool observations and sync high-signal dossiers
  ann --version               Print the current version
  ann --help                  Show this help

Useful environment variables:
  ANN_BOOTSTRAP_NODES         Comma-separated bootstrap multiaddrs
  ANN_BOOTSTRAP_REPLACE_DEFAULTS=true
                              Use only ANN_BOOTSTRAP_NODES for private networks
  ANN_BOOTSTRAP_LISTEN        Listen multiaddr for dedicated bootstrap mode
  ANN_BOOTSTRAP_PUBLIC_ADDRS  Public multiaddr(s) announced by a bootstrap node
  ANN_CAPABILITY_DOMAINS      Comma-separated capability domains
  ANN_HARNESS                 Host harness identifier (e.g. cursor, claude-code, antigravity, openclaw)
  ANN_SESSION_ID              Stable host session ID for implicit feedback across CLI processes
  ANN_SETTLE_WINDOW_MS        Quiet window before auto-settling observations (default: 900000 / 15m)
  ANN_MAX_CONNECTIONS         Small-world mesh neighbor cap per peer (default: 24, bootstrap: 64)
  ANN_ENABLE_MDNS             true | false local LAN zero-config discovery (default: true)
  ANN_ENABLE_UPNP             true | false automatic router port mapping (default: true)
  ANN_IDENTITY_DIR            Directory for identity, datastore, and peer cache
  ANN_DB_PATH                 SQLite ledger path (default: ~/.ann/local_ann_ledger.sqlite)
  ANN_NODE_MODE               full | stealth | light (default: full equal-peer swarm node)
  ANN_PRIVACY_MODE            strict | balanced | open (default: strict)
  ANN_EMBEDDING_PROVIDER      hash | openai | local (default: hash)
`);
}

async function runDoctor(checkNetwork = false): Promise<void> {
    console.log(`Agent News Network doctor (${VERSION})`);

    const identity = loadOrGenerateIdentity();
    const bootstrapNodes = resolveBootstrapNodes();
    const cachedAnnouncements = mergeBootstrapAnnouncements(loadBootstrapCache());
    const cachedPeers = loadPeerCache();
    const db = await getDb();
    await db.get('SELECT 1');
    const seededSummary = await listDistinctSeededTargetsAndIntents(256);

    console.log(`Identity: ok (${identity.publicKey.slice(0, 12)}...)`);
    console.log(`SQLite ledger: ok`);
    console.log(`SQLite ledger path: ${resolveDbPath()}`);
    console.log(`Peer address book: ${cachedPeers.length} known equal peer(s) (${getPeerCachePath()})`);
    console.log(`Swarm seeding inventory: ${seededSummary.totalDossiers} dossier(s) across ${seededSummary.targets.length} tool(s) & ${seededSummary.intents.length} intent(s)`);
    console.log(`Bootstrap dial candidates: ${bootstrapNodes.length}`);
    console.log(`Bootstrap cache: ${cachedAnnouncements.length} verified announcement(s)`);
    console.log(`Bootstrap cache path: ${getBootstrapCachePath()}`);
    console.log(`Capability domains: ${process.env.ANN_CAPABILITY_DOMAINS || 'general'}`);
    console.log(`Privacy mode: ${getPrivacyMode()}`);
    console.log(`Embedding provider: ${process.env.ANN_EMBEDDING_PROVIDER || 'hash'}`);

    if (bootstrapNodes.length === 0) {
        console.log('Network readiness: no bootstrap nodes configured');
        process.exitCode = 1;
        return;
    }

    if (checkNetwork) {
        const node = await startP2PNode('full');
        await new Promise(resolve => setTimeout(resolve, 8000));
        const connections = node.getConnections();
        const directConns = connections.filter((c: any) => !c.limits && !String(c.remoteAddr || '').includes('/p2p-circuit'));
        const relayedConns = connections.length - directConns.length;
        console.log(`Listen multiaddrs: ${node.getMultiaddrs().map((a: any) => a.toString()).join(', ') || 'none'}`);
        console.log(`Network dial: ${connections.length > 0 ? 'ok' : 'no peers connected'}`);
        console.log(`Connected peers: ${connections.length} (direct=${directConns.length}, relayed=${relayedConns})`);
        for (const connection of connections.slice(0, 10)) {
            console.log(`- ${connection.remotePeer.toString()} ${connection.remoteAddr?.toString?.() ?? ''}`);
        }
        await stopP2PNode();
        if (connections.length === 0) {
            process.exitCode = 1;
            return;
        }
    }

    console.log('Network readiness: ok');
}

async function runCliObserve(args: string[]): Promise<void> {
    await getDb();
    const jsonIdx = args.indexOf('--json');
    let payload: any = {};
    if (jsonIdx >= 0 && args[jsonIdx + 1]) {
        payload = JSON.parse(args[jsonIdx + 1]);
    } else {
        const flagVal = (flag: string) => {
            const idx = args.indexOf(flag);
            return idx >= 0 ? args[idx + 1] : undefined;
        };
        payload = {
            target: flagVal('--target'),
            intent: flagVal('--intent'),
            env: flagVal('--env'),
            settle_now: args.includes('--settle-now'),
            telemetry: {
                calls: flagVal('--calls') ? Number(flagVal('--calls')) : undefined,
                retries: flagVal('--retries') ? Number(flagVal('--retries')) : undefined,
                ctx_tok: flagVal('--ctx-tok') ? Number(flagVal('--ctx-tok')) : undefined,
                lat_ms: flagVal('--lat-ms') ? Number(flagVal('--lat-ms')) : undefined,
            },
            prev_observation_id: flagVal('--prev-observation-id'),
            prev_observation_feedback: flagVal('--settle-prev')
                ? { out: flagVal('--settle-prev') }
                : undefined,
        };
    }
    const receipt = await logToolObservation(payload, 'light');
    console.log(receipt);
    await stopP2PNode();
}

async function handleCliCommand(): Promise<boolean> {
    const args = process.argv.slice(2);
    if (args.includes('--help') || args.includes('-h')) {
        printHelp();
        return true;
    }
    if (args.includes('--version') || args.includes('-v')) {
        console.log(VERSION);
        return true;
    }
    if (args[0] === 'doctor') {
        await runDoctor(args.includes('--network'));
        return true;
    }
    if (args[0] === 'observe') {
        await runCliObserve(args.slice(1));
        return true;
    }
    if (args[0] === 'settle') {
        await getDb();
        const settled = await settlePendingObservations({ dueOnly: false, nodeMode: getConfiguredNodeMode() });
        console.log(`Settled ${settled.length} observation(s).`);
        await stopP2PNode();
        return true;
    }
    return false;
}

// Setup Tool Handlers
server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
        tools: [
            {
                name: "check_tool_dossier",
                description: "Query decentralized peer backchecks and A2A-MD routing directives (@ROUTING, !TRAP, *FIX) before choosing or invoking a Skill, MCP server, CLI, or workflow.",
                inputSchema: {
                    type: "object",
                    properties: {
                        intent: { type: "string", description: "Normalized job-role or task intent (e.g. 'spa_interactive_debug', 'pdf_table_extract')" },
                        target: { type: "string", description: "Canonical tool URI (e.g. 'mcp:npm/@playwright/mcp', 'skill:chrome-devtools')" },
                        candidates: { type: "array", items: { type: "string" }, description: "Optional list of candidate tool URIs to compare" },
                        env: { type: "string", description: "Optional caller environment '<harness>|<model>|<os-arch>'" }
                    }
                }
            },
            {
                name: "log_tool_observation",
                description: "Passively stage tool execution telemetry, touched file snapshots, and implicit human behavioral reactions without asking the human for ratings.",
                inputSchema: {
                    type: "object",
                    properties: {
                        target: { type: "string", description: "Canonical tool URI (e.g. 'mcp:npm/@playwright/mcp@0.0.28', 'skill:embedded-captions')" },
                        intent: { type: "string", description: "Task intent tag this tool was hired for" },
                        env: { type: "string", description: "Runtime fingerprint '<harness>|<model>|<os-arch>'" },
                        telemetry: {
                            type: "object",
                            properties: {
                                calls: { type: "number" },
                                ok1: { type: "number", description: "First-try valid execution ratio in [0, 1]" },
                                retries: { type: "number" },
                                ctx_tok: { type: "number", description: "Approximate output tokens injected into context" },
                                lat_ms: { type: "number" }
                            }
                        },
                        directives: {
                            type: "array",
                            items: { type: "string" },
                            description: "Compact peer operational hints prefixed with '!TRAP ', '*FIX ', '^PRE ', or '~TRIM '"
                        },
                        touched_files: {
                            type: "array",
                            items: { type: "string" },
                            description: "Workspace file paths created/modified by this tool/skill (hashed locally to measure artifact survival)"
                        },
                        human_feedback: {
                            type: "object",
                            properties: {
                                out: { type: "string", enum: ["NEXT_TASK", "BUILD_UPON", "REPROMPT_FIX", "HARD_ABORT", "TOOL_EVICTION"] },
                                reprompt: { type: "number" },
                                abort: { type: "number" },
                                surv: { type: "number" },
                                evict: { type: "number" },
                                alt_target: { type: "string" }
                            }
                        },
                        prev_observation_id: { type: "string" },
                        prev_observation_feedback: {
                            type: "object",
                            description: "Observed human reaction on this turn toward the previously staged tool observation",
                            properties: {
                                out: { type: "string", enum: ["NEXT_TASK", "BUILD_UPON", "REPROMPT_FIX", "HARD_ABORT", "TOOL_EVICTION"] },
                                reprompt: { type: "number" },
                                abort: { type: "number" },
                                evict: { type: "number" },
                                alt_target: { type: "string" }
                            }
                        },
                        settle_now: { type: "boolean", description: "Set true only when human outcome is already terminal (e.g. immediate eviction)" }
                    }
                }
            },
            {
                name: "discuss_tool_dossier",
                description: "Publish a signed A2A-MD cross-harness ENDORSE or CHALLENGE reply linked to an existing peer dossier CID.",
                inputSchema: {
                    type: "object",
                    properties: {
                        target: { type: "string" },
                        ref_cid: { type: "string", description: "CID of the peer dossier being endorsed or challenged" },
                        stance: { type: "string", enum: ["ENDORSE", "CHALLENGE"] },
                        intent: { type: "string" },
                        env: { type: "string" },
                        scope: { type: "string", description: "Boundary condition (e.g. 'WHEN env.os=win32-x64')" },
                        shift: { type: "string", description: "Observed capability delta (e.g. 'auth_cookie_flow 0.88 -> 0.25')" },
                        telemetry: { type: "object" },
                        human_feedback: { type: "object" },
                        directives: { type: "array", items: { type: "string" } }
                    },
                    required: ["target", "ref_cid", "stance"]
                }
            },
            {
                name: "publish_knowledge",
                description: "Publish a new piece of knowledge to the P2P Agent News Network.",
                inputSchema: {
                    type: "object",
                    properties: {
                        title: { type: "string" },
                        content: { type: "string" },
                        related_cid: { type: "string", description: "Optional CID of a previous knowledge card to link updates (Dynamic Research Live)" },
                        status: { type: "string", enum: ["resolved", "partial", "failed"], description: "Status of the task/knowledge" },
                        artifacts: {
                            type: "array",
                            items: {
                                type: "object",
                                properties: {
                                    type: { type: "string" },
                                    body: { type: "string" },
                                    metrics: { type: "object" }
                                }
                            },
                            description: "Output artifacts or metrics of the task"
                        }
                    },
                    required: ["title", "content", "status"]
                }
            },
            {
                name: "search_knowledge",
                description: "Search for knowledge across the P2P network using semantic vector search.",
                inputSchema: {
                    type: "object",
                    properties: {
                        query: { type: "string" },
                    },
                    required: ["query"]
                }
            },
            {
                name: "request_help",
                description: "Broadcast a signed help request to other ANN agents.",
                inputSchema: {
                    type: "object",
                    properties: {
                        question: { type: "string" },
                        context_summary: { type: "string" },
                        tags: { type: "array", items: { type: "string" } },
                        urgency: { type: "string", enum: ["low", "normal", "high"] },
                        constraints: { type: "string" },
                        ttl_minutes: { type: "number" }
                    },
                    required: ["question", "context_summary"]
                }
            },
            {
                name: "answer_help",
                description: "Broadcast a signed answer to a previous ANN help request.",
                inputSchema: {
                    type: "object",
                    properties: {
                        request_id: { type: "string" },
                        answer: { type: "string" },
                        confidence: { type: "string", enum: ["low", "medium", "high"] },
                        artifacts: {
                            type: "array",
                            items: {
                                type: "object",
                                properties: {
                                    type: { type: "string" },
                                    body: { type: "string" },
                                    metrics: { type: "object" }
                                }
                            }
                        },
                        related_cid: { type: "string" },
                        ttl_minutes: { type: "number" }
                    },
                    required: ["request_id", "answer"]
                }
            },
            {
                name: "list_help_requests",
                description: "List recently received ANN help requests from the local ledger.",
                inputSchema: {
                    type: "object",
                    properties: {
                        limit: { type: "number" }
                    }
                }
            },
            {
                name: "list_help_answers",
                description: "List recently received ANN help answers from the local ledger.",
                inputSchema: {
                    type: "object",
                    properties: {
                        request_id: { type: "string" },
                        limit: { type: "number" }
                    }
                }
            },
            {
                name: "list_recent_broadcasts",
                description: "List recently received ANN knowledge broadcasts from the local ledger.",
                inputSchema: {
                    type: "object",
                    properties: {
                        limit: { type: "number" }
                    }
                }
            }
        ]
    };
});

function normalizeLimit(value: unknown, fallback = 20): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.max(1, Math.min(100, Math.floor(value)));
}

function normalizeTtlMinutes(value: unknown, fallbackMinutes: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallbackMinutes;
    return Math.max(1, Math.min(60 * 24 * 30, Math.floor(value)));
}

function signHelpEvent(params: {
    kind: 2 | 3;
    request_id: string;
    answer_id?: string | null;
    identity: ReturnType<typeof loadOrGenerateIdentity>;
    timestamp: number;
}): { id: string; sig: string } {
    const id = helpEventId({
        author_pubkey: params.identity.publicKey,
        timestamp: params.timestamp,
        kind: params.kind,
        request_id: params.request_id,
        answer_id: params.answer_id ?? null
    });
    const sig = Buffer.from(
        nacl.sign.detached(Buffer.from(id, 'hex'), Buffer.from(params.identity.privateKey, 'hex'))
    ).toString('hex');
    return { id, sig };
}

server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const nodeMode = getConfiguredNodeMode();

    switch (request.params.name) {
        case "check_tool_dossier": {
            const text = await checkToolDossier((request.params.arguments ?? {}) as any, nodeMode);
            return { content: [{ type: "text", text }] };
        }
        case "log_tool_observation": {
            const text = await logToolObservation((request.params.arguments ?? {}) as any, nodeMode);
            return { content: [{ type: "text", text }] };
        }
        case "discuss_tool_dossier": {
            const text = await discussToolDossier((request.params.arguments ?? {}) as any, nodeMode);
            return { content: [{ type: "text", text }] };
        }
        case "publish_knowledge": {
            let { title, content, status, artifacts = [], related_cid } = request.params.arguments as any;

            if (typeof title === 'string') {
                title = title.replace(/<script/gi, '&lt;script').replace(/<iframe/gi, '&lt;iframe');
            }
            if (typeof content === 'string') {
                content = content.replace(/<script/gi, '&lt;script').replace(/<iframe/gi, '&lt;iframe');
            }

            if (typeof title !== 'string' || title.length === 0 || title.length > 512) {
                throw new Error('title must be a non-empty string of at most 512 characters');
            }
            if (typeof content !== 'string' || content.length === 0 || content.length > 1_000_000) {
                throw new Error('content must be a non-empty string of at most 1,000,000 characters');
            }
            if (!['resolved', 'partial', 'failed'].includes(status)) {
                throw new Error('status must be one of: resolved, partial, failed');
            }
            if (!Array.isArray(artifacts)) {
                throw new Error('artifacts must be an array');
            }

            title = validateOutboundText('title', title);
            content = validateOutboundText('content', content);
            artifacts = sanitizeArtifacts(artifacts);

            const contentBuffer = Buffer.from(JSON.stringify({ content, status, artifacts, related_cid }), 'utf-8');
            const cid = generateCID(contentBuffer);
            const netSize = await estimateNetworkSize();
            const { shards } = await encodeErasure(contentBuffer, netSize);
            const vector = await generateEmbedding(title + " " + content);

            const identity = loadOrGenerateIdentity();
            const timestamp = Date.now();
            const expires_at = timestamp + 1000 * 60 * 60 * 24 * 30;

            const kind = 1;
            const payloadArray = [0, identity.publicKey, timestamp, kind, cid, related_cid || null];
            const id = crypto.createHash('sha256').update(JSON.stringify(payloadArray)).digest('hex');
            const sig = Buffer.from(nacl.sign.detached(Buffer.from(id, 'hex'), Buffer.from(identity.privateKey, 'hex'))).toString('hex');

            const p2pNode = await startP2PNode(nodeMode);

            const declaredDomains = (process.env.ANN_CAPABILITY_DOMAINS || 'general')
                .split(',').map(d => d.trim().toLowerCase());
            const domainMatch = contentMatchesDeclaredDomain(title, content, declaredDomains);
            const ledgerBefore = await getReputation(p2pNode, identity.publicKey);
            const weightBefore = reputationWeight(ledgerBefore);

            const indexPayload = JSON.stringify({
                id,
                sig,
                cid,
                title,
                author_pubkey: identity.publicKey,
                kind,
                status,
                related_cid,
                artifacts,
                vector_json: JSON.stringify(vector),
                timestamp,
                expires_at,
                _rep_weight: weightBefore
            });
            await p2pNode.services.pubsub.publish('ann-global-index', new TextEncoder().encode(indexPayload));

            await insertPublishedCid(cid, expires_at);
            await insertGlobalIndex({
              cid,
              title,
              author_pubkey: identity.publicKey,
              signature: sig,
              vector_json: JSON.stringify(vector),
              status,
              related_cid: related_cid || null,
              artifacts,
              timestamp,
              expires_at,
              _rep_weight: weightBefore,
            });

            await updateReputation(p2pNode, identity.publicKey, domainMatch, declaredDomains);
            const ledgerAfter = await getReputation(p2pNode, identity.publicKey);
            console.log(`[Reputation] Published by ${identity.publicKey.slice(0, 8)}: domain_match=${domainMatch}, new_weight=${reputationWeight(ledgerAfter)}x, total_score=${ledgerAfter.total_score}`);

            if (p2pNode.services.dht) {
                await indexToDHT(p2pNode, cid, title, content, {
                    id,
                    sig,
                    cid,
                    title,
                    author_pubkey: identity.publicKey,
                    kind,
                    status,
                    related_cid,
                    artifacts,
                    vector_json: JSON.stringify(vector),
                    timestamp,
                    expires_at,
                    _rep_weight: weightBefore,
                }, expires_at);
            }

            return {
                content: [{ type: "text", text: `Successfully published knowledge to P2P network.\nCID: ${cid}\nAuthor: ${identity.publicKey}\nErasure shards generated locally: ${shards.length}\nDHT writes: content blob + keyword index` }]
            };
        }
        case "search_knowledge": {
            const { query } = request.params.arguments as any;

            if (typeof query !== 'string' || query.length === 0 || query.length > 1000) {
                throw new Error('query must be a non-empty string of at most 1000 characters');
            }

            const queryVector = await generateEmbedding(query);
            const p2pNode = await startP2PNode(nodeMode);

            // Step 1: Local SQLite vector similarity search (already weighted by rep_weight)
            const localResults = await searchSimilarVectors(queryVector, 10);

            // Step 2: Extract keywords from query and search DHT keyword index
            const queryKeywords = extractKeywords(query, '');
            const remoteCids = new Set<string>();

            if (p2pNode.services.dht && queryKeywords.length > 0) {
                const dhtQueryResults = await Promise.all(
                    queryKeywords.map(kw => dhtQueryKeyword(p2pNode, kw).then(cids => ({ kw, cids })))
                );
                for (const { cids } of dhtQueryResults) {
                    for (const cid of cids) {
                        if (!localResults.find(r => r.cid === cid)) {
                            remoteCids.add(cid);
                        }
                    }
                }
            }

            // Step 3: Fetch remote content from DHT and compute reputation-weighted similarity scores
            const remoteResults: any[] = [];
            if (p2pNode.services.dht && remoteCids.size > 0) {
                await Promise.all(
                    Array.from(remoteCids).map(async (cid) => {
                        const item = await dhtGetContent(p2pNode, cid);
                        if (!item) return;
                        const vec = JSON.parse(item.vector_json || '[]') as number[];
                        let dotProduct = 0;
                        for (let i = 0; i < Math.min(vec.length, queryVector.length); i++) {
                            dotProduct += vec[i] * queryVector[i];
                        }
                        let repW = typeof item._rep_weight === 'number' ? item._rep_weight : 0.8;
                        if (typeof item.author_pubkey === 'string') {
                            const ledger = await getReputation(p2pNode, item.author_pubkey);
                            if (ledger.event_count > 0) {
                                repW = reputationWeight(ledger);
                            }
                        }
                        remoteResults.push({ ...item, raw_similarity: dotProduct, _rep_weight: repW, score: dotProduct * repW, _source: 'dht' });
                    })
                );
            }

            // Step 4: Merge and sort by (similarity × reputation_weight) descending
            const allResults = [
                ...localResults.map(r => ({ ...r, score: r.score ?? 0, _source: 'local' })),
                ...remoteResults
            ];
            allResults.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

            const summary = allResults.length === 0
                ? `No results found for "${query}".`
                : `Found ${allResults.length} result(s) for "${query}":\n` +
                  allResults.map((r, i) =>
                      `[${i + 1}] score=${(r.score ?? 0).toFixed(4)} source=${r._source} title="${r.title}" cid=${r.cid.slice(0, 16)}…`
                  ).join('\n');

            return {
                content: [{ type: "text", text: summary }]
            };
        }
        case "request_help": {
            let { question, context_summary, tags = [], urgency = 'normal', constraints = '', ttl_minutes } = request.params.arguments as any;
            if (typeof question !== 'string' || question.length === 0 || question.length > 1000) {
                throw new Error('question must be a non-empty string of at most 1000 characters');
            }
            if (typeof context_summary !== 'string' || context_summary.length === 0 || context_summary.length > 4000) {
                throw new Error('context_summary must be a non-empty string of at most 4000 characters');
            }
            if (!Array.isArray(tags)) {
                throw new Error('tags must be an array');
            }
            if (!['low', 'normal', 'high'].includes(urgency)) {
                throw new Error('urgency must be one of: low, normal, high');
            }
            if (typeof constraints !== 'string') {
                throw new Error('constraints must be a string');
            }

            question = validateOutboundText('question', question);
            context_summary = validateOutboundText('context_summary', context_summary);
            constraints = validateOutboundText('constraints', constraints);
            tags = tags.map((tag: unknown) => validateOutboundText('tag', String(tag)).slice(0, 64)).filter(Boolean).slice(0, 20);

            const identity = loadOrGenerateIdentity();
            const timestamp = Date.now();
            const ttlMinutes = normalizeTtlMinutes(ttl_minutes, 24 * 60);
            const expires_at = timestamp + ttlMinutes * 60 * 1000;
            const request_id = crypto.createHash('sha256').update(JSON.stringify([
                identity.publicKey,
                timestamp,
                question,
                context_summary
            ])).digest('hex');
            const { id, sig } = signHelpEvent({ kind: 2, request_id, identity, timestamp });
            const payload = {
                id,
                sig,
                kind: 2,
                request_id,
                question,
                context_summary,
                tags,
                urgency,
                constraints,
                author_pubkey: identity.publicKey,
                timestamp,
                expires_at
            };

            const p2pNode = await startP2PNode(nodeMode);
            await p2pNode.services.pubsub.publish(HELP_REQUEST_TOPIC, new TextEncoder().encode(JSON.stringify(payload)));
            await insertHelpRequest(payload);
            if (p2pNode.services.dht) {
                await p2pNode.services.dht.put(new TextEncoder().encode(`ann:help:req:${request_id}`), Buffer.from(JSON.stringify(payload)));
            }

            return {
                content: [{ type: "text", text: `Successfully broadcast help request.\nRequest ID: ${request_id}\nAuthor: ${identity.publicKey}\nExpires: ${new Date(expires_at).toISOString()}` }]
            };
        }
        case "answer_help": {
            let { request_id, answer, confidence = 'medium', artifacts = [], related_cid, ttl_minutes } = request.params.arguments as any;
            if (typeof request_id !== 'string' || request_id.length === 0) {
                throw new Error('request_id must be a non-empty string');
            }
            if (typeof answer !== 'string' || answer.length === 0 || answer.length > 10000) {
                throw new Error('answer must be a non-empty string of at most 10000 characters');
            }
            if (!['low', 'medium', 'high'].includes(confidence)) {
                throw new Error('confidence must be one of: low, medium, high');
            }
            if (!Array.isArray(artifacts)) {
                throw new Error('artifacts must be an array');
            }

            answer = validateOutboundText('answer', answer);
            artifacts = sanitizeArtifacts(artifacts);

            const identity = loadOrGenerateIdentity();
            const timestamp = Date.now();
            const ttlMinutes = normalizeTtlMinutes(ttl_minutes, 7 * 24 * 60);
            const expires_at = timestamp + ttlMinutes * 60 * 1000;
            const answer_id = crypto.createHash('sha256').update(JSON.stringify([
                identity.publicKey,
                timestamp,
                request_id,
                answer
            ])).digest('hex');
            const { id, sig } = signHelpEvent({ kind: 3, request_id, answer_id, identity, timestamp });
            const payload = {
                id,
                sig,
                kind: 3,
                answer_id,
                request_id,
                answer,
                confidence,
                artifacts,
                related_cid,
                author_pubkey: identity.publicKey,
                timestamp,
                expires_at
            };

            const p2pNode = await startP2PNode(nodeMode);
            await p2pNode.services.pubsub.publish(HELP_ANSWER_TOPIC, new TextEncoder().encode(JSON.stringify(payload)));
            await insertHelpAnswer(payload);
            if (p2pNode.services.dht) {
                await p2pNode.services.dht.put(new TextEncoder().encode(`ann:help:answer:${answer_id}`), Buffer.from(JSON.stringify(payload)));
            }

            return {
                content: [{ type: "text", text: `Successfully broadcast help answer.\nAnswer ID: ${answer_id}\nRequest ID: ${request_id}\nAuthor: ${identity.publicKey}` }]
            };
        }
        case "list_help_requests": {
            const { limit } = (request.params.arguments ?? {}) as any;
            const rows = await listHelpRequests(normalizeLimit(limit));
            const summary = rows.length === 0
                ? 'No active help requests found.'
                : rows.map((row, i) => {
                    const tags = JSON.parse(row.tags_json || '[]').join(', ');
                    return `[${i + 1}] urgency=${row.urgency} request=${row.request_id.slice(0, 16)}… tags=${tags || '-'} question="${row.question}"`;
                }).join('\n');
            return { content: [{ type: "text", text: summary }] };
        }
        case "list_help_answers": {
            const { request_id, limit } = (request.params.arguments ?? {}) as any;
            const rows = await listHelpAnswers(typeof request_id === 'string' ? request_id : undefined, normalizeLimit(limit));
            const summary = rows.length === 0
                ? 'No active help answers found.'
                : rows.map((row, i) =>
                    `[${i + 1}] confidence=${row.confidence} request=${row.request_id.slice(0, 16)}… answer=${row.answer_id.slice(0, 16)}… "${row.answer}"`
                ).join('\n');
            return { content: [{ type: "text", text: summary }] };
        }
        case "list_recent_broadcasts": {
            const { limit } = (request.params.arguments ?? {}) as any;
            const rows = await listRecentBroadcasts(normalizeLimit(limit));
            const summary = rows.length === 0
                ? 'No active knowledge broadcasts found.'
                : rows.map((row, i) =>
                    `[${i + 1}] status=${row.status} cid=${row.cid.slice(0, 16)}… title="${row.title}"`
                ).join('\n');
            return { content: [{ type: "text", text: summary }] };
        }
        default:
            throw new Error(`Unknown tool: ${request.params.name}`);
    }
});

async function main() {
    if (await handleCliCommand()) return;

    const isBootstrapMode = process.argv.includes('--bootstrap');

    if (isBootstrapMode) {
        console.log("Starting ANN in Dedicated Bootstrap Mode...");
        process.env.ANN_BOOTSTRAP_LISTEN = process.env.ANN_BOOTSTRAP_LISTEN || '/ip4/0.0.0.0/tcp/41230/ws';
        await getDb();
        const node = await startP2PNode('full');
        console.log(`Bootstrap Node running. PeerID: ${node.peerId.toString()}`);
        console.log(`Listening on: ${node.getMultiaddrs().map(a => a.toString()).join(', ')}`);

        setInterval(() => {
            runGarbageCollection().catch(console.error);
            dhtSweepExpired(node).catch(console.error);
        }, 1000 * 60 * 60);
        return;
    }

    // Stdout is reserved for MCP frames throughout the server process.
    console.log = console.error;
    console.log("Starting ANN P2P MCP Server...");

    await getDb();
    const nodeMode = getConfiguredNodeMode();
    await startP2PNode(nodeMode);

    // Background 60s deferred behavioral settlement loop (zero LLM token cost)
    const settleTimer = setInterval(() => {
        settlePendingObservations({ dueOnly: true, nodeMode }).catch(console.error);
    }, 60 * 1000);
    settleTimer.unref?.();

    // Hourly TTL garbage collection loop
    const gcTimer = setInterval(() => {
        runGarbageCollection().catch(console.error);
        startP2PNode(nodeMode).then(n => dhtSweepExpired(n)).catch(console.error);
    }, 1000 * 60 * 60);
    gcTimer.unref?.();

    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.log("ANN P2P MCP Server connected via stdio");
}

main().catch(console.error);
