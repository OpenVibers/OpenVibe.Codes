# What Codes counts for AI at work

Codes is one producer of the network's `ai.activity` feed (plan-ai-activity-1217: "coding tasks run"). One event is
one anonymous count: `kind: coding_task`, `site: codes`, the minute it ended, `counts.actions` and, when it was
measured, `counts.minutes`. Nothing about the task leaves Codes: no prompt, output, repository, machine or person.
The envelope's actor and subject are the service (`codes`), and the payload's `actor` is `null`.

## What is counted

| work | counted? | why |
|---|---|---|
| a task that ran and succeeded or failed | yes, once | work that ended |
| the same ending delivered again, a continue, the recovery read | no second count | `run_tasks.activity_counted_at` marks the task |
| a conductor, any of its turns | no | a conductor never gets a share row, so it is never public (`test/ai-activity-conductor.test.js`); if conductors become shareable, each turn needs its own count and marker, since the task's marker would stop every turn after the first |
| a task stopped by its owner (`cancelled`), even after it ran | **no** | the person called the work off; it did not end. A decision, not an accident (`test/ai-activity-count.test.js`) |
| a task that expired before a machine took it | no | no work ran |
| an ending with no start time | no | no proof that work ran |
| work that is not public (private, link, named people, revoked, unknown) | no, not even as a number | the plan's rule: never private work |

## The minute and the minutes

The minute is the finish time Run reported: the event's own timings, else the job's. When Run reported no finish
time at all, the count is placed in the minute Codes learned of the ending, and no `minutes` are counted, because a
duration up to that moment would count the delivery's delay as work.

## Getting it to the network

OpenVibe.Events accepts a type outside `codes.*` from codes only when the codes manifest in its pinned
OpenVibe.Contracts lists it in `eventsProduced` (OpenVibe.Contracts#560 adds `ai.activity`). Until the Contracts
release Codes pins names it, the publisher **holds** `ai.activity` rows in `codes_outbox`: they are not sent and never
die, and the bump of the pin releases them. Once Codes' pin names it, a `403 events.type_not_allowed` for an activity
means Events still runs an older Contracts: the row waits at the longest backoff and is never marked dead. Every other
refusal still dies after its tries.
