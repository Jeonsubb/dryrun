# The same idea on real processes

The storefront in the console is a simulator. This is not: a small shop as an operating system process, a 94 MB SQLite database, and 60 HTTP requests per second. Four things break it, one after the other. Dryrun copies the database, starts one real process per plan, sends each of them the requests production just got, and applies the plan that held.

```sh
npm run live -- --fault all --yes      # about four minutes, needs nothing but Node
npm run live -- --fault leak           # one of: leak, coupon, index, poison
```

Without `--yes` it asks before it applies a tier 2 change, as the console does.

## One run

Output of the command above on a laptop that was busy with other work. `run.txt` is the complete text, the JSON files hold every second that was measured.

| What broke | Best plan | Also tried | Copy recovered after | Production recovered after |
| --- | --- | --- | --- | --- |
| Release 1.4.0 forgets to give connections back when a search finds nothing | Roll back | Restart: breaks again after 7 s. Double the pool: breaks again after 12 s | 4 s | 4 s |
| Release 1.5.0 crashes on every order without a coupon | Roll back | Restart, double the pool: still broken | 4 s | 4 s |
| A cleanup script dropped the index that search needs | Build the index | Restart, double the pool: still broken | 4 s | 5 s |
| An order the worker cannot read blocks the queue | Move that order aside | Restart, double the pool: still broken | 2 s | 4 s |

The first row is the reason this project exists. Restarting the leaking release looks like a fix for a few seconds (7 to 9 in our runs), on a real process just as in the simulator.

## What happens in a run

1. The monitor looks at the last three seconds of real responses. Two bad windows in a row raise an alert.
2. `VACUUM INTO` takes a consistent snapshot while production keeps serving. Snapshot and copies took about one second for 94 MB.
3. Each copy gets the last ten seconds of requests, with the same gaps between them, in a loop.
4. **Every copy has to show the incident first.** A fresh process has empty memory, so a leak is not there yet. Only when the copy has the same alert as production is a plan applied to it. If the copy where nothing is done never gets sick, the rehearsal stops and says so, because it would prove nothing.
5. The verdict comes from [`judge`](../../src/runtime/rehearsal.ts) and the permission from [`decide`](../../src/runtime/policy.ts), the same two functions the console uses.
6. The plan is applied to production with an idempotency key and watched. If production does not follow the copy, it is undone.

## What this does not show

- No model takes part. The plans are every action that is possible at that moment, one at a time. This is about the half that must not be wrong.
- Four faults, one run each. It shows that the approach works on something real. It is not a benchmark.
- One service and one database file. Copying a large system takes longer, and requests that reach other companies need a stand-in.
- The copies run on the same machine as production, so they share its processor.
- The shop was written for this experiment, and so were its bugs. They are ordinary bugs in ordinary code: see [`shop.ts`](../../src/live/shop.ts).
