import { getCachedBootstrapMultiaddrs } from './bootstrap-registry.js';
import { getCachedPeerMultiaddrs, shuffleArray } from './peer-mesh.js';
export const OFFICIAL_ANN_BOOTSTRAP_NODES = [
    '/ip4/8.134.127.201/tcp/41230/ws/p2p/12D3KooWBtrKgF9kRsP6pZNzZZcofBGEjzGzDXivfs5ozKLGM126',
];
// Volunteers can add stable public bootstrap nodes here through a pull request.
// Requirements: websocket/tcp transport, persistent PeerID, and a publicly reachable
// port opened in the server firewall/security group.
export const COMMUNITY_ANN_BOOTSTRAP_NODES = [];
export const PUBLIC_LIBP2P_BOOTSTRAP_NODES = [
    '/dnsaddr/bootstrap.libp2p.io/p2p/QmNnooDuVkcruPhmqnQQxgqPtdVj2GZStN5GvSBAyQ7AWT',
    '/dnsaddr/bootstrap.libp2p.io/p2p/QmQCU2EcMqAqQPR2i9bChDtGNJchTbq5TbXJJ16u19uLTa',
];
function splitBootstrapEnv(value) {
    if (!value)
        return [];
    return value
        .split(',')
        .map((node) => node.trim())
        .filter(Boolean);
}
function uniqueNodes(nodes) {
    return Array.from(new Set(nodes));
}
export function resolveBootstrapNodes() {
    const configuredNodes = splitBootstrapEnv(process.env.ANN_BOOTSTRAP_NODES);
    const knownPeers = getCachedPeerMultiaddrs(12);
    if (process.env.ANN_BOOTSTRAP_REPLACE_DEFAULTS === 'true') {
        if (process.env.ANN_USE_PEER_CACHE === 'true') {
            return uniqueNodes([...configuredNodes, ...knownPeers]);
        }
        return uniqueNodes(configuredNodes);
    }
    // Prioritize explicit user config -> randomized known ordinary peers from peer-cache.json ->
    // randomized community & official bootstrap introducers -> libp2p DNS fallbacks.
    const bootstrapPool = shuffleArray([
        ...getCachedBootstrapMultiaddrs(),
        ...COMMUNITY_ANN_BOOTSTRAP_NODES,
        ...OFFICIAL_ANN_BOOTSTRAP_NODES,
    ]);
    return uniqueNodes([
        ...configuredNodes,
        ...knownPeers,
        ...bootstrapPool,
        ...PUBLIC_LIBP2P_BOOTSTRAP_NODES,
    ]);
}
