/**
 * Pure adaptive binary-tree topology planner (Host-only).
 *
 * Guarantees by construction:
 * - Single Host-rooted DAG with zero cycles.
 * - Max depth <= 2 (Host -> Tier-1 relays -> Tier-2 leaves).
 * - Strict fan-out <= 2 on EVERY node (Host <= 2, Tier-1 <= 2, Tier-2 === 0).
 * - Any peer that cannot connect to any Tier-1 once Host's 2 direct slots are
 *   full is returned in `unplaceable` so the Host rejects it instead of
 *   overloading Host upload bandwidth.
 * - Hysteresis + monotonic-clock cooldown prevent flapping under noisy stats.
 */

export const MAX_DEPTH = 2;
export const MAX_FANOUT = 2;
export const REPARENT_COOLDOWN_MS = 15_000;
export const HYSTERESIS_GAIN = 0.25;
export const HYSTERESIS_SUSTAIN_MS = 15_000;
export const STALL_FROZEN_MS = 3_000;
export const STALL_LOSS_PCT = 5;
export const NAT_BLOCK_TTL_MS = 60_000;

export interface PeerMetrics {
  peerId: string;
  canRelay: boolean;
  /** Initial upload estimate from join probe (kbps). */
  probeUpKbps: number;
  /** Runtime upload from getStats() once relaying, or null if not yet measured. */
  upKbps: number | null;
  rxKbps: number;
  rttMs: number;
  lossPct: number;
  frozenMs: number;
  joinedAt: number;
  stalled: boolean;
}

export interface TopologyPlannerState {
  readonly hostId: string;
  readonly epoch: number;
  /** Up to 2 chosen Tier-1 relay peer IDs. */
  readonly tier1Ids: readonly string[];
  /** Current childPeerId -> parentPeerId map. */
  readonly parents: Readonly<Record<string, string>>;
  /** Host monotonic timestamp of each peer's last voluntary or forced move. */
  readonly lastMovedAt: Readonly<Record<string, number>>;
  /** Host monotonic timestamp when a challenger first beat the weakest Tier-1 by >= 25%. */
  readonly challengerSince: Readonly<Record<string, number>>;
  /** Pair key `${parentId}->${childId}` -> monotonic expiry timestamp. */
  readonly blockedPairs: Readonly<Record<string, number>>;
}

export interface TopologyPlanResult {
  readonly changed: boolean;
  readonly nextState: TopologyPlannerState;
  readonly parents: Readonly<Record<string, string>>;
  readonly childrenByNode: Readonly<Record<string, readonly string[]>>;
  readonly movedPeers: readonly string[];
  /** Peers that could not be placed without violating strict fan-out <= 2. */
  readonly unplaceable: readonly string[];
}

function nullDict<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function getOwn<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(rec, key) ? rec[key] : undefined;
}

export function blockKey(parentId: string, childId: string): string {
  return `${parentId}->${childId}`;
}

export function createPlannerState(hostId: string): TopologyPlannerState {
  return {
    hostId,
    epoch: 0,
    tier1Ids: [],
    parents: nullDict<string>(),
    lastMovedAt: nullDict<number>(),
    challengerSince: nullDict<number>(),
    blockedPairs: nullDict<number>(),
  };
}

export function markPairBlocked(
  state: TopologyPlannerState,
  parentId: string,
  childId: string,
  now: number,
  ttlMs = NAT_BLOCK_TTL_MS,
): TopologyPlannerState {
  const blockedPairs = Object.assign(nullDict<number>(), state.blockedPairs);
  blockedPairs[blockKey(parentId, childId)] = now + ttlMs;
  return {
    ...state,
    blockedPairs,
  };
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

/** Higher score = better Tier-1 relay candidate. */
export function scorePeer(p: PeerMetrics): number {
  const effectiveUp = p.upKbps !== null && p.upKbps > 0 ? p.upKbps : p.probeUpKbps;
  const loss = clamp(p.lossPct, 0, 100);
  const rtt = clamp(p.rttMs, 0, 5000);
  return clamp(effectiveUp, 0, 1_000_000) * (1 - loss / 100) - rtt * 10;
}

export function isEligibleRelay(p: PeerMetrics): boolean {
  return p.canRelay && !p.stalled && p.frozenMs < STALL_FROZEN_MS && p.lossPct < STALL_LOSS_PCT;
}

function beatsWithHysteresis(challengerScore: number, incumbentScore: number): boolean {
  if (incumbentScore <= 0) return challengerScore >= incumbentScore + 500;
  return challengerScore >= incumbentScore * (1 + HYSTERESIS_GAIN);
}

function compareCandidates(a: PeerMetrics, b: PeerMetrics): number {
  const diff = scorePeer(b) - scorePeer(a);
  if (diff !== 0) return diff;
  if (a.joinedAt !== b.joinedAt) return a.joinedAt - b.joinedAt;
  return a.peerId < b.peerId ? -1 : a.peerId > b.peerId ? 1 : 0;
}

function sameParents(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (getOwn(a, k) !== getOwn(b, k)) return false;
  }
  return true;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((v) => setA.has(v));
}

/**
 * Compute the next binary relay tree given current planner state, live peer metrics,
 * and Host monotonic time `now` (never uses client wall-clocks).
 */
export function planTopology(
  state: TopologyPlannerState,
  peers: readonly PeerMetrics[],
  now: number,
): TopologyPlanResult {
  const activeBlocked = nullDict<number>();
  for (const [k, exp] of Object.entries(state.blockedPairs)) {
    if (exp > now) activeBlocked[k] = exp;
  }

  const peerMap = new Map<string, PeerMetrics>();
  for (const p of peers) {
    if (p.peerId !== state.hostId) peerMap.set(p.peerId, p);
  }

  if (peerMap.size === 0) {
    const hadPeers = Object.keys(state.parents).length > 0;
    const emptyChildren = nullDict<string[]>();
    emptyChildren[state.hostId] = [];
    const nextState: TopologyPlannerState = {
      ...state,
      epoch: hadPeers ? state.epoch + 1 : state.epoch,
      tier1Ids: [],
      parents: nullDict<string>(),
      challengerSince: nullDict<number>(),
      blockedPairs: activeBlocked,
    };
    return {
      changed: hadPeers,
      nextState,
      parents: nullDict<string>(),
      childrenByNode: emptyChildren,
      movedPeers: [],
      unplaceable: [],
    };
  }

  const allPeers = [...peerMap.values()];
  const eligibleRelays = allPeers.filter(isEligibleRelay).sort(compareCandidates);
  const eligibleSet = new Set(eligibleRelays.map((p) => p.peerId));

  // 1. Keep sticky eligible Tier-1 relays (at most MAX_FANOUT).
  const tier1: string[] = [];
  for (const id of state.tier1Ids) {
    if (tier1.length < MAX_FANOUT && eligibleSet.has(id)) {
      tier1.push(id);
    }
  }

  // 2. Fill open Tier-1 slots from best remaining eligible relays, preferring peers not
  // already served by a surviving healthy Tier-1 (minimizes blast radius on sibling failure).
  const survivingTier1 = new Set(tier1);
  const fillOrder = [...eligibleRelays].sort((a, b) => {
    const aParent = getOwn(state.parents, a.peerId);
    const bParent = getOwn(state.parents, b.peerId);
    const aServedHealthy = aParent !== undefined && survivingTier1.has(aParent);
    const bServedHealthy = bParent !== undefined && survivingTier1.has(bParent);
    if (aServedHealthy !== bServedHealthy) return aServedHealthy ? 1 : -1;
    return compareCandidates(a, b);
  });
  for (const p of fillOrder) {
    if (tier1.length >= MAX_FANOUT) break;
    if (!tier1.includes(p.peerId)) tier1.push(p.peerId);
  }

  // 2b. If a pause or Host-side hiccup temporarily stalls all relays in a 3+ guest room,
  // retain canRelay peers (sticky Tier-1 first) so transient freezes never kick guests.
  if (allPeers.length > MAX_FANOUT && tier1.length < MAX_FANOUT) {
    const relayCapable = allPeers
      .filter((p) => p.canRelay && !tier1.includes(p.peerId))
      .sort((a, b) => {
        const aWasT1 = state.tier1Ids.includes(a.peerId);
        const bWasT1 = state.tier1Ids.includes(b.peerId);
        if (aWasT1 !== bWasT1) return aWasT1 ? -1 : 1;
        return compareCandidates(a, b);
      });
    for (const p of relayCapable) {
      if (tier1.length >= MAX_FANOUT) break;
      tier1.push(p.peerId);
    }
  }

  // 3. Hysteresis-gated voluntary promotion if a non-Tier-1 challenger sustains >=25% higher score.
  const nextChallengerSince = nullDict<number>();
  if (tier1.length === MAX_FANOUT && eligibleRelays.length > MAX_FANOUT) {
    let weakestIdx = 0;
    let weakestScore = scorePeer(peerMap.get(tier1[0])!);
    for (let i = 1; i < tier1.length; i++) {
      const s = scorePeer(peerMap.get(tier1[i])!);
      if (s < weakestScore) {
        weakestScore = s;
        weakestIdx = i;
      }
    }
    const weakestId = tier1[weakestIdx];
    const weakestMoved = getOwn(state.lastMovedAt, weakestId);
    const weakestCooldownOk = weakestMoved === undefined || now - weakestMoved >= REPARENT_COOLDOWN_MS;

    const bestChallenger = eligibleRelays.find((p) => !tier1.includes(p.peerId));
    if (bestChallenger && beatsWithHysteresis(scorePeer(bestChallenger), weakestScore)) {
      const since = getOwn(state.challengerSince, bestChallenger.peerId) ?? now;
      nextChallengerSince[bestChallenger.peerId] = since;
      const challengerMoved = getOwn(state.lastMovedAt, bestChallenger.peerId);
      const challengerCooldownOk =
        challengerMoved === undefined || now - challengerMoved >= REPARENT_COOLDOWN_MS;
      if (
        weakestCooldownOk &&
        challengerCooldownOk &&
        now - since >= HYSTERESIS_SUSTAIN_MS
      ) {
        tier1[weakestIdx] = bestChallenger.peerId;
        delete nextChallengerSince[bestChallenger.peerId];
      }
    }
  }

  // Sort tier1 deterministically by score desc so child allocation is stable.
  tier1.sort((a, b) => compareCandidates(peerMap.get(a)!, peerMap.get(b)!));
  const tier1Set = new Set(tier1);

  // 4. Build parent assignments using null-prototype dictionaries (prototype-key safe).
  const parents = nullDict<string>();
  const childrenByNode = nullDict<string[]>();
  childrenByNode[state.hostId] = [];
  for (const id of peerMap.keys()) childrenByNode[id] = [];

  for (const id of tier1) {
    parents[id] = state.hostId;
    childrenByNode[state.hostId].push(id);
  }

  const remaining = allPeers
    .filter((p) => !tier1Set.has(p.peerId))
    .sort((a, b) => (a.joinedAt !== b.joinedAt ? a.joinedAt - b.joinedAt : a.peerId < b.peerId ? -1 : 1));

  const unplaceable: string[] = [];

  // If total peers <= MAX_FANOUT, keep pure Star (no unnecessary relaying).
  if (allPeers.length <= MAX_FANOUT) {
    for (const p of remaining) {
      parents[p.peerId] = state.hostId;
      childrenByNode[state.hostId].push(p.peerId);
    }
  } else {
    // Pass A: keep existing Tier-2 leaves attached to their sticky parent when valid & within fan-out.
    const unassigned: PeerMetrics[] = [];
    for (const leaf of remaining) {
      const prevParent = getOwn(state.parents, leaf.peerId);
      if (
        prevParent !== undefined &&
        tier1Set.has(prevParent) &&
        getOwn(activeBlocked, blockKey(prevParent, leaf.peerId)) === undefined &&
        childrenByNode[prevParent].length < MAX_FANOUT
      ) {
        parents[leaf.peerId] = prevParent;
        childrenByNode[prevParent].push(leaf.peerId);
      } else {
        unassigned.push(leaf);
      }
    }

    // Pass B: place remaining leaves under least-loaded (tie-break: highest-scoring) non-blocked Tier-1.
    for (const leaf of unassigned) {
      const candidates = tier1
        .filter(
          (t1) =>
            getOwn(activeBlocked, blockKey(t1, leaf.peerId)) === undefined &&
            childrenByNode[t1].length < MAX_FANOUT,
        )
        .sort((a, b) => {
          const loadDiff = childrenByNode[a].length - childrenByNode[b].length;
          if (loadDiff !== 0) return loadDiff;
          return compareCandidates(peerMap.get(a)!, peerMap.get(b)!);
        });

      if (candidates.length > 0) {
        const chosen = candidates[0];
        parents[leaf.peerId] = chosen;
        childrenByNode[chosen].push(leaf.peerId);
      } else if (childrenByNode[state.hostId].length < MAX_FANOUT) {
        // Host still has a free direct slot (within strict fan-out <= 2).
        parents[leaf.peerId] = state.hostId;
        childrenByNode[state.hostId].push(leaf.peerId);
      } else {
        // Strict cap: Host's 2 slots are full and no Tier-1 relay can reach this peer.
        unplaceable.push(leaf.peerId);
      }
    }
  }

  const movedPeers: string[] = [];
  const nextLastMovedAt = nullDict<number>();
  for (const id of Object.keys(parents)) {
    const prevParent = getOwn(state.parents, id);
    if (prevParent !== undefined && prevParent !== parents[id]) {
      movedPeers.push(id);
      nextLastMovedAt[id] = now;
    } else {
      const prevMoved = getOwn(state.lastMovedAt, id);
      if (prevMoved !== undefined) nextLastMovedAt[id] = prevMoved;
    }
  }

  const changed = !sameParents(state.parents, parents) || !sameSet(state.tier1Ids, tier1);
  const nextState: TopologyPlannerState = {
    hostId: state.hostId,
    epoch: changed ? state.epoch + 1 : state.epoch,
    tier1Ids: tier1,
    parents,
    lastMovedAt: nextLastMovedAt,
    challengerSince: nextChallengerSince,
    blockedPairs: activeBlocked,
  };

  return {
    changed,
    nextState,
    parents,
    childrenByNode,
    movedPeers,
    unplaceable,
  };
}
