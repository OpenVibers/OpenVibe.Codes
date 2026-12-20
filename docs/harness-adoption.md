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
| A plan is chosen by precedence, not by a settings page: explicit task, then the repository's `.openvibe/codes.yml` models block, then the saved project/account choice, then the preset | `selectPlan` / `repositoryPlan` / `runModelPlan` (`harness/model-plan.js`, schema in `engine/model-plan.js`) | `test/model-plan-config.test.js`, `test/engine-model-plan.test.js`, `test/model-plan-api.test.js` |
| Compact long contexts by summarizing earlier turns — never the current task or the current turn, always at a person's message; a failed summary leaves the conversation as it was; `compact: false` never asks | `compact()` (`harness/job.js`); a runner switch restarts fresh with a compacted brief (`engine/chain.js`) | `test/harness-compact.test.js` |
| Subagents work fixed-scope tickets on a shared board, each in its own worktree, merged by a resolver; a worker that fails falls through to the next agent | Swarm (`harness/swarm.js`: planner tickets, `board.json`, `ovswarm/<id>/<ticket>` branches) | `test/swarm.test.js` |
| Stable prompt context across turns: the working tree is checkpointed per turn (authored vs imported paths told apart) and can be restored; sessions resume instead of restarting cold | `createCheckpoints` (`harness/checkpoints.js`, refs `refs/codes/checkpoints/<task>/<run>/<n>`), session resume (`harness/sessions.js`) | `test/checkpoints.test.js`, `test/session-lines.test.js` |

## Not adopted, deliberately

- The upstream documents themselves are references, not vendored copies: the portal README is the routing
  source of truth, and [harness-runtime.md](harness-runtime.md) is updated when a mechanism changes. This
  map follows them; it does not freeze them.
- There is no named-preset catalogue UI: the precedence chain in `selectPlan` is the adoption — a preset is
  the last fallback a saved choice may carry, never a separate picker.
- Compaction lives in the job runner, not in a shared prompt library: each harness keeps its own turn
  shapes, and `compact()` is the one place earlier turns become a summary.
