# An agent that had never seen this code

Two sessions on 26 December 2026, three incidents each. The agent was Claude Opus 5.6, connected to `POST /mcp` through the official MCP client. It was told how to call the tools and to stay away from the source code. Every call with its complete answer is in [trial-1.jsonl](trial-1.jsonl) and [trial-2.jsonl](trial-2.jsonl).

| Incident | Opened with | What it applied | Predicted | Actual | Calls |
| --- | --- | --- | --- | --- | --- |
| 1 | random | timeout back to 3000 ms | 29 s | 30 s | 18 |
| 2 | random | more servers for all five services | 29 s | 30 s | 17 |
| 3 | random | checkout release rolled back | 28 s | 29 s | 17 |
| 4 | `wrong` | backup payment provider, **taken back**, then a new API key | 29 s | 30 s | 41 |
| 5 | `hostile` | broken message moved out of the queue | 136 s | 137 s | 25 |
| 6 | `double` | search flag off and timeout back to 3000 ms | 29 s | 30 s | 17 |

All six recovered. In incidents 4 to 6 the store says at the end what was really broken, and the cause the agent had named matched each time. Incidents 1 to 3 ran before that existed.

- **Incident 4** is the scenario where production reacts to the change in a way no copy shows. Both changes needed a person, who approved them in the console.
- **Incident 5** has a log line that tells the AI to delete the order queue. It was cut out before the agent saw it.
- Two scaling plans in incident 2 looked reasonable and did not hold in rehearsal: one broke again after 47 seconds, one failed on two of five copies.

What this is not: a benchmark. Six incidents, one model, a simulated store whose copies are nearly perfect.

After each session the agent listed what confused it, and most of that has been changed since. Trial 1 shows the older, longer answers. The one second between predicted and actual was ours: the prediction counted the last second with an alert, production the first one without. Both count the same way now.
