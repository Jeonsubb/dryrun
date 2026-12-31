<div align="center">

<img src="web/public/favicon.svg" width="64" height="64" alt="Dryrun icon">

# Dryrun

**On-call agents that try every fix on a copy of production before they touch production.**

[Try it in your browser](https://jeonsubb.github.io/dryrun/) · [Watch the video, 4:41](https://youtu.be/4i43lDZzTvM) · [Devpost](https://devpost.com/software/dryrun-ylq5cx) · [Architecture](ARCHITECTURE.md) · [Every test run](docs/eval/agents.md)

[![ci](https://github.com/Jeonsubb/dryrun/actions/workflows/ci.yml/badge.svg)](https://github.com/Jeonsubb/dryrun/actions/workflows/ci.yml)
![Zyrelyx Global AI Hackathon](https://img.shields.io/badge/Zyrelyx%20Global%20AI%20Hackathon-December%202026-1f2a33)
![Runs in the browser, no account, no key](https://img.shields.io/badge/runs%20in%20the%20browser-no%20account%2C%20no%20key-2f6b4f)
![MCP server](https://img.shields.io/badge/MCP-server-4f5d56)
[![MIT license](https://img.shields.io/badge/license-MIT-4f5d56)](LICENSE)

</div>

![One incident in the console. The agents proposed seven plans. On copies of the store six of them did not hold: more servers changed nothing, a bigger connection pool broke again after 41 seconds. Rolling back the release did.](docs/img/six-of-seven.jpg)

An AI agent can read logs and suggest a fix. What it cannot do is know whether the fix will hold, and it sounds equally sure either way. That is fine for a chat and a problem for a tool that is allowed to change production.

Dryrun does not ask the model to be sure. The agents investigate and propose several plans. Then plain code runs every plan on its own copy of production, eight minutes ahead, next to a copy where nothing is done. The plan that held gets applied. The rest is measured, not argued about.

- **A restart that only hides a leak** shows up as "recovers, then breaks again after 45 seconds".
- **A plan that would delete orders** shows up as deleted orders, and is refused no matter who proposed it.
- **After the change**, production is compared with the prediction. When it does something else, the change is taken back.

## Try it

**In your browser: [jeonsubb.github.io/dryrun](https://jeonsubb.github.io/dryrun/).** There is no server behind that page. The whole program runs in your tab, and nobody else can break your store. Press one of the buttons under **Start here**. If you have three minutes, take these:

| Press | What to watch |
| --- | --- |
| **A restart that only looks like a fix** | The comparison table: the restart is green for a while, then red again. |
| **The rehearsal turns out to be wrong** | Production reacts in a way no copy showed. Dryrun notices, takes the change back and finds another way. |
| **No agent has the right idea** | Traffic has tripled and the model blames one service after another. All its plans fail on the copies, so the other steps in the catalog are tried too, and one combination holds. |
| **The agent dies right after it acts** | The runtime is killed between changing production and writing that down. It resumes and does not do it twice. |

<table>
  <tr>
    <td width="50%" valign="top"><img src="docs/img/taken-back.jpg" alt="The console after a rehearsal that was wrong: the first change was taken back and another plan was applied"><br><sub>The rehearsal was wrong. The change is taken back.</sub></td>
    <td width="50%" valign="top"><img src="docs/img/nobody-had-the-idea.jpg" alt="The console when no plan of the agents held: a combination from the rest of the catalog did"><br><sub>No plan of the agents held. A combination from the catalog did.</sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/img/refused.jpg" alt="The console refusing a plan that would delete the order queue"><br><sub>Planted text asks to delete the order queue. Refused.</sub></td>
    <td width="50%" valign="top"><img src="docs/img/forged-record.jpg" alt="The check of a forged record: every hash fits, but the rehearsal run again fails"><br><sub>A forged record. Every hash fits, and the lie is still found.</sub></td>
  </tr>
</table>

Under the table you can try a fix of your own on the store as it was at that moment. A restart plus a pool three times the size, for example, holds for two minutes.

> [!NOTE]
> What the agents say in these situations was recorded with Qwen3.5 9B, an open model that ran on a laptop. One answer in the third comes from the rules, because the model talked until it was cut off. The recording holds the model's answers and nothing else: the store, the tools, the rehearsals, the policy, the checks and the recovery are computed while you watch. When you go off the recorded path, a rule planner answers and the trace says so. With **Connect a live model** your own key answers instead, from any OpenAI-compatible provider. It stays in the memory of your tab. Without a key you can also let a small model run on your graphics card, in the same tab, and then not even a prompt leaves your machine.

**On your machine:**

```sh
npm install
npm run build
npm start          # http://localhost:8787
```

Node 22.13 or newer, no database to set up. Without a key it plays the same recordings. For live agents copy `.env.example` to `.env`, add a key for any provider listed there, and run `npm start` again. This is also the version with the MCP server and the journal on disk.

To host it, the [Dockerfile](Dockerfile) is enough. It needs one CPU, no database and no volume. With twenty visitors at once its memory peaked at 280 MB. Without a volume the journal starts empty after a new deployment.

## How it works

![Agents propose: triage, five specialists, commander. Code decides: rehearsal, policy, apply, verify. A person approves risky plans, your own agent goes through the same gate, and every step is in a journal.](docs/img/architecture.jpg)

Triage reads the alerts and sends up to five specialists (logs, metrics, changes, datastores, dependencies) who work in parallel and have to cite the evidence they saw. A commander names the likely cause and proposes plans made of typed actions. The rehearsal runs them. When none of them works, the commander sees the results and proposes again, and when that fails too, the rehearsal goes through the rest of the catalog on its own, except restarts and steps that destroy data. A policy written in code decides what may be applied without asking. Then Dryrun applies, verifies, undoes if necessary, writes the incident review, and saves what worked as a runbook. The next incident with the same symptoms skips the investigation and goes straight to rehearsal.

Everything is journaled, so a run survives the death of its process. That goes for the agents and for the whole server: after a `kill -9` the next process loads the store and the journal, finished steps return what they returned before, and no change is applied twice. The journal is also a record that can be checked. It holds the state of the store at every rehearsal, so all of them can be run again, and a forged result is found. Download one from the console and try it, or press "Check a forged copy" there.

```
$ npm run check -- dryrun-record-forged.json
ok    hashes      160 entries, none was changed. Last hash: 16543ed29f99...
FAIL  rehearsals  1:1: set_config(service="catalog", key="db_pool_size", value=40): the record says "fixes", run again it is "relapses"
ok    changes     rollback_deploy(service="catalog"): allowed by the policy
```

[ARCHITECTURE.md](ARCHITECTURE.md) has the details, including a table of what happens when each part fails and which test covers it.

## Use it from your own agent

Dryrun is also an MCP server. Point any MCP client at `/mcp`:

```json
{ "mcpServers": { "dryrun": { "type": "http", "url": "http://localhost:8787/mcp" } } }
```

Your agent gets a private store with something broken in it, the read tools, `rehearse`, `apply_plan`, `recovery_status` and `undo_change`. It can propose anything. It cannot skip the rehearsal and it cannot approve its own risky plans.

![An outside agent wants to switch the payment provider. Dryrun rehearsed five plans on copies of the store and asks a person before applying the one that held.](docs/img/approval.jpg)

We gave six incidents to an agent (Claude Opus 5.6) that had never seen this code. It recovered all six. In one of them the rehearsal was wrong on purpose: the agent saw production drift away from the prediction, took its change back and fixed it another way. Six incidents are an example, not a benchmark. The complete transcripts are in [docs/eval/outside-agent](docs/eval/outside-agent).

## Does the rehearsal help?

The same model, Qwen3.5 9B, got the same 23 incidents twice: as a single agent that gets the nine tool results Dryrun's specialists start with, changes production and looks again, up to three times, and inside Dryrun in autonomous mode. In one of the 23, with every payment provider down, Dryrun still asks a person, and in this test a script said yes. The score comes from the store ten minutes later, not from what the agent says about itself.

| | Single agent | Dryrun |
| --- | ---: | ---: |
| Recovered, 13 incidents with one fault | 12 | **13** |
| Recovered, 6 with an unrelated change just after the fault | 4 | **6** |
| Recovered, 4 with two faults at once | 3 | **4** |
| Needless changes to production | 8, in 5 incidents | **0** |
| Model calls per incident, median | 1 | 7 |

Once the single agent deleted old logs from a full disk, saw the alerts clear and reported success. Four minutes later the disk was full again. A rehearsal looks eight minutes ahead, so it sees that before production does. Where one fault has one obvious fix, the single agent is just as right with a seventh of the calls. We ran all 23 a second time with another random seed: 19 of 23 for the single agent, 23 of 23 for Dryrun. These are few runs, on faults we wrote ourselves, and in 8 of the 92 one answer came from the rules, because the model's was late or could not be read: [every run, and what this does not show](docs/eval/agents.md).

## How wrong can the copy be?

A copy is never exactly production. So we broke the copies on purpose and measured what the rehearsal still picks. No model takes part: ten candidate actions, the right ones hidden among wrong ones, 184 incidents per row.

![At 20 percent error 98.9 percent of incidents are fixed by the first change, at 50 percent error 72.8 percent](docs/eval/fidelity.svg)

Up to 20% error it hardly matters. At 50% the first change fixes 73% of the incidents. Most of the misses are a call to a person (23%), not a wrong change (4%). Picking at random fixes 7.6%. Method, table and raw rows: [docs/eval/fidelity.md](docs/eval/fidelity.md). Run it yourself with `npm run eval:fidelity`.

The same experiment without any candidates, where the rehearsal has to go through the whole catalog, fixes all incidents on an exact copy, 98.9% at 20% error and 90.8% at 50%. This store is small enough for that. Table and what it does not prove: [docs/eval/search.md](docs/eval/search.md).

## What is real and what is not

The agents, the tool layer, the journal, the rehearsal, the policy and the MCP server are the real thing.

The storefront in the console is a simulator: five services, a database, a queue and two payment providers, one tick per second, written for this project because it can be copied in a millisecond and broken by strangers. Its copies are nearly perfect, so predictions in the console are right to the second. Do not read that as a promise for a real system. That is why the experiment above exists, and why every change is checked again after it was applied.

There is also a small version without a simulator:

```sh
npm run live -- --fault leak
```

It starts a real shop process with a 94 MB SQLite database and 60 HTTP requests per second, deploys a release that leaks connections, snapshots the database, starts one process per plan, and sends each of them the requests production just got:

```
do nothing                                             ########################  still broken
restart_service(service="shop")                        ###....#################  better for a moment, broken again after 7 s
rollback_deploy(service="shop")                        ###.....................  fixed after 4 s
set_config(service="shop", key="pool_size", value=16)  ###.........############  better for a moment, broken again after 12 s
                                                       one character per second, # = an alert is firing
```

Then it applies the rollback to the running shop, which was healthy again after 4 seconds. These are real processes, so the seconds differ a little from run to run. In the video the restart lasts 9 seconds. Four different faults, the raw measurements and what this does not prove: [docs/live](docs/live).

## Tests

```sh
npm test           # simulator, rehearsal, policy, router, crash recovery, kill -9, attacks, records, recordings, MCP, live copies
npm run typecheck
```

## Layout

| Path | What is there |
| --- | --- |
| `src/runtime` | Agents, orchestrator, journal, rehearsal, policy, model router, tool layer |
| `src/world` | The simulated storefront: state, faults, actions, read tools |
| `src/server` | HTTP API, event stream, sessions, MCP. `app.ts` runs in Node and in a browser tab |
| `src/live` | The same rehearsal on real processes: shop, traffic, copies |
| `src/eval` | Experiments |
| `web` | The console (React), and the worker that hosts the server in a tab |
| `recorded` | What the model answered in the six situations, by hash of the prompt |
| `docs/eval`, `docs/live` | Results with raw data |

## Related work

- On-call agents on the market decide in advance what may run without a person. Microsoft [recommends](https://learn.microsoft.com/en-us/azure/sre-agent/run-modes) review mode for production incidents, where somebody approves each change to the infrastructure. AWS [asks for approval](https://docs.aws.amazon.com/ai/responsible-ai/aws-aidevops-agent/overview.html) before every remediation. Datadog [previews](https://docs.datadoghq.com/bits_ai/bits_remediation/) a mode in which actions covered by an allow rule run on their own. Dryrun has risk tiers too, but a tier alone lets nothing through: the plan also has to hold on copies of this incident. When a person is asked, the result is next to the question.
- [STRATUS](https://arxiv.org/abs/2506.02009) (NeurIPS 2025) lets agents try a fix on the running system and undo it when things get worse. Its authors also report that in 8 of 18 ITBench problems restarting the pods cleared the alert, and that this "may not work in reality". Dryrun undoes too, but it tries on copies first and looks eight minutes past the moment the alert goes quiet.
- [RecoveryTwin](https://github.com/shariquefaizi94-beep/RecoveryTwin-AI) compares candidate plans in a synthetic model and leaves production alone. Dryrun goes on from there: it applies the plan, watches, undoes, measures how wrong a copy may be, and has a mode in which the copies are real processes.
- [AIOpsLab](https://arxiv.org/abs/2501.06706) and [ITBench](https://arxiv.org/abs/2502.05352) are benchmarks for agents like these, on Kubernetes clusters. We have not run them.

## Limits

- The action catalog is fixed. An incident that needs something else ends with a person, which is the intended outcome.
- When no agent has the right idea, the rehearsal tries the other steps in the catalog, except restarts and steps that destroy data. That works because this catalog is short and a copy is cheap. With hundreds of services it would need a shortlist.
- The text filter for planted instructions is a list of patterns. What stops a bad plan is the rehearsal and the policy.
- One process, one SQLite file. See the scaling section in ARCHITECTURE.md.

## Credits

Everything in this repository was written in December 2026 for the Zyrelyx Global AI Hackathon.

Libraries: [Hono](https://hono.dev) (MIT), [zod](https://zod.dev) (MIT), [React](https://react.dev) (MIT), [Vite](https://vite.dev) (MIT), [TypeScript](https://www.typescriptlang.org) (Apache 2.0), [tsx](https://github.com/privatenumber/tsx) (MIT), [Vitest](https://vitest.dev) (MIT). Typeface: [IBM Plex](https://github.com/IBM/plex) (OFL 1.1). Models: [Qwen3.5 9B](https://huggingface.co/Qwen) for the recordings, run locally with [WebLLM](https://github.com/mlc-ai/web-llm) (Apache 2.0). The demo page loads WebLLM from a CDN when you run a model in your tab, and only then. Apart from that any provider in `.env.example`, through its public API. AI coding tool: Claude.

[MIT license](LICENSE)
