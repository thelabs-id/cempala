// src/tools/delivery-depth.ts
//
// How deep in a chain of agent-starts-agent this server is running, and how
// deep a chain may go. Shared by BOTH launch routes — `create_task` delivery
// and `dispatch` — so the one-hop limit is one rule rather than two that can
// drift. It lives in its own module because create-task.ts imports
// dispatch.ts, and dispatch needs this too.
//
// The marker travels in the environment because that is the one channel that
// survives the hop: cempala spawns the agent, the agent spawns its own
// cempala as an MCP server, and a child inherits its parent's environment.
// The database cannot tell you this — its rows say who asked, not who was
// spawned by whom.

/**
 * How many hops deep a chain may go. 1 means: work you ask for is started,
 * and an agent working it may still CREATE tasks — they are recorded and
 * claimable — but nothing further is spawned, by delivery or by dispatch.
 * One hop is a handoff; unbounded hops are a fork bomb with a credit card.
 */
export const MAX_DELIVERY_DEPTH = 1;

/** The env var carrying the depth to a spawned agent's own cempala. */
export const DELIVERY_DEPTH_ENV = "CEMPALA_DELIVERY_DEPTH";

/** This server's depth: 0 unless it is running under a cempala-started agent. */
export function deliveryDepth(): number {
  const raw = process.env[DELIVERY_DEPTH_ENV];
  // Absent is the ONLY thing that counts as "not deep". An empty or
  // whitespace-only value is a marker that failed to survive its trip
  // rather than an absent one, and `Number("")` is 0 — so a loose check
  // would turn a corrupted marker into permission to keep spawning, which
  // is the one direction this must never fail.
  if (raw === undefined) return 0;
  // Plain decimal digits only: no signs, no whitespace, no `0x10`, no
  // `1e3`, all of which `Number` accepts and none of which cempala wrote.
  if (!/^\d+$/.test(raw)) return MAX_DELIVERY_DEPTH;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : MAX_DELIVERY_DEPTH;
}

/** The environment that marks a child as one hop deeper than this server. */
export function childDepthEnv(): Record<string, string> {
  return { [DELIVERY_DEPTH_ENV]: String(deliveryDepth() + 1) };
}
