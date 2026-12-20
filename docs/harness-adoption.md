# Adopted from upstream harnesses: the acceptance map

What DeepSeek's superagent work taught OpenVibe's agents (2026-11-09 source plan), and where each lesson
landed in Codes. The portal documents the routing half (`openvibe-agents` README, "DeepSeek harness
routing and stable prompt context"); the swarm half was studied on 11-15 and is credited in
[harness-runtime.md](harness-runtime.md) ("Swarm: one goal, many agents at once"). This map is the index the
audit found missing: every adoption below names the Codes mechanism and the test that accepts it, so a
mechanism that stops existing fails `test/harness-adoption-map.test.js` here first.

| Lesson | Codes mechanism | Accepting test |
|---|---|---|
| Route by declared capability, fail over with a reason — never by provider name | Runtime capability manifest (`engine/runtime.js`, offers in `server/data/harness-offers.json`) and the failover chain (`engine/chain.js`) | `test/engine-runtime.test.js`, `test/engine-chain.test.js`, `test/conductor-failover.test.js` |
| A plan is chosen by precedence: an explicit task plan, then a named task preset, then the repository's `.openvibe/codes.yml` models block, then the saved project/account choice (task plan and preset together are an error) | `selectPlan` (`harness/model-plan.js`); named presets are shipped plans (`PRESETS` in `engine/model-plan.js`) with per-install overrides in settings (`codes_model_preset_defaults`, `server/domain/model-plans.js`) | `test/model-plan-config.test.js`, `test/engine-model-plan.test.js`, `test/model-plan-api.test.js` |
| Compact an over-limit API conversation in two tiers — drop old tool output, then replace earlier turns with a model-written summary — keeping the task and the current turn, cutting at a person's message; a failed summary leaves the conversation as it was, and `compact: false` never asks. (Distinct from event formatting in `harness/job.js`, which only truncates lines for the session log, and from the chain's context restart: when a context grows too big the chain starts a fresh session with a compacted brief, before any runner switch.) | `compactPlan` (`harness/adapters/api.js`); restart decision (`engine/chain.js`) | `test/harness-compact.test.js`, `test/engine-chain.test.js` |
| Subagents work fixed-scope tickets on a shared board, each in its own worktree, merged by a resolver. An assigned worker (`ticket.agent`) does not hand off on failure — the failure stays with that agent; only Auto tickets (no agent named) hand off to the next adapter (`handoff: !ticket.agent`). | Swarm (`harness/swarm.js`: planner tickets, `board.json`, `ovswarm/<id>/<ticket>` branches; hand-off in `harness/index.js`) | `test/swarm.test.js` |
| Stable context across turns, two halves: the working tree is checkpointed per turn (authored vs imported paths told apart) and can be restored; and a run resumes its model context — the API adapter reloads the saved conversation from the session store, CLI harnesses take the harness `resume` session id, ACP harnesses `session/load` when they declare it (otherwise they say so and start new) | `createCheckpoints` (`harness/checkpoints.js`, refs `refs/codes/checkpoints/<task>/<run>/<n>`); resume in `harness/adapters/api.js` + `harness/sessions.js`, `harness/adapters/acp.js` (`session/load`) | `test/checkpoints.test.js`, `test/harness-api.test.js` |

## Not adopted, deliberately

- The upstream documents themselves are references, not vendored copies: the portal README is the routing
  source of truth, and [harness-runtime.md](harness-runtime.md) is updated when a mechanism changes. This
  map follows them; it does not freeze them.
- Context compaction lives in the API adapter, not in a shared prompt library: each harness keeps its own
  turn shapes, and `compactPlan` is the one place earlier turns become a summary. The CLI harnesses compact
  (or not) inside their own sessions; Codes only restarts them with a brief when the chain says restart.
