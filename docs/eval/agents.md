# With and without the rehearsal

The same model with the same actions to choose from, twice.

- **Single agent.** It gets the results of nine read tools at once, the ones Dryrun's specialists start with, names a cause and changes production. The specialists can ask for more, it cannot. It is told what its change did and has up to three attempts, as many as Dryrun.
- **Dryrun.** The whole pipeline in autonomous mode. In one of the 23 incidents it asks a person even there: with every payment provider down, the only fix is to take orders now and charge later. A script said yes. With a no, Dryrun hands that incident over, and the count is 22 of 23.

23 incidents, two random seeds: the thirteen faults a visitor can start from the console, six faults with an unrelated change made between the fault and the alert, and four pairs of faults. The model is Qwen3.5 9B on a laptop. The score comes from the store ten minutes after a run has ended, not from what the agent says about itself.

The first round:

| | Single agent | Dryrun |
| --- | --- | --- |
| Incidents recovered | 19 of 23 | 23 of 23 |
| A right fix for every fault in effect | 20 of 23 | 23 of 23 |
| Said "resolved", and the outage came back | 1 | 0 |
| Runs with a needless change to production | 5 of 23 | 0 of 23 |
| Needless changes | 8 | 0 |
| Orders lost | 0 | 0 |
| Median time to recovery, simulated | 33 s | 42 s |
| Median model calls | 1 | 7 |
| Median tokens | 3,650 | 11,962 |

| Incidents | Single agent recovered | Dryrun recovered | Single agent, needless changes | Dryrun, needless changes |
| --- | --- | --- | --- | --- |
| One fault | 12 of 13 | 13 of 13 | 2 | 0 |
| One fault, and an unrelated change just after it | 4 of 6 | 6 of 6 | 5 | 0 |
| Two faults at once | 3 of 4 | 4 of 4 | 1 | 0 |

## The same 23 again, with another seed

| Incidents | Single agent recovered | Dryrun recovered | Single agent, needless changes | Dryrun, needless changes |
| --- | --- | --- | --- | --- |
| One fault | 11 of 13 | 13 of 13 | 3 | 0 |
| One fault, and an unrelated change just after it | 5 of 6 | 6 of 6 | 2 | 0 |
| Two faults at once | 3 of 4 | 4 of 4 | 1 | 0 |
| **All** | 19 of 23 | 23 of 23 | 6 | 0 |

In this round the single agent did not recover disk_full + catalog_deploy (it said "resolved", and the outage came back), bad_deploy + poison_message, traffic_surge and disk_full (it said "resolved", and the outage came back). Dryrun recovered all of them. On mem_leak the single agent chose `restart_service(service="gateway")`, which is no fix, and the alert came back. The run still counts as recovered, because the store was healthy at the moment the score was taken. In 5 of these 46 runs one answer came from the rules: the single agent on poison_message + fulfillment_config, the single agent on psp_key_expired + payments_deploy, the single agent on traffic_surge + gateway_timeout, Dryrun on psp_brownout + payments_deploy and the single agent on bad_timeout.

## What this does not show

- It is two runs per incident, and a model does not answer the same way twice. In an earlier run the single agent recovered 11 of 13 incidents. A difference of one or two incidents is noise.
- This is home ground. The faults, the tools and the catalog were written together with Dryrun, and the earlier run changed it: there it recovered 10 of 12 incidents and handed the other two to a person, because the model never proposed the missing step. That is why the search through the catalog was added. So this table shows that the search closes that gap. How far it carries is measured without a model in [search.md](search.md), on 184 incidents.
- In the first round neither system undid the unrelated change, so those six incidents were less of a trap than intended.
- 3 of the 46 runs in the first round contain one answer that did not come from the model. When a model's answer is late or cannot be read, the rules step in, for both systems: the single agent on bad_deploy + poison_message (not recovered), the single agent on psp_key_expired (recovered), Dryrun on disk_full (recovered).
- The single agent is no straw man. Where one fault has one obvious fix it is right, and it needs one model call where Dryrun needs 5 to 10.
- Autonomous mode is not the default. In supervised mode a person is asked before a plan that no agent proposed is applied.
- Thinking time was billed to the incident at a tenth of the real time, because a laptop is slower than a hosted model.

## Every run

The first round:

| Incident | Single agent | Dryrun |
| --- | --- | --- |
| poison_message + fulfillment_config | recovered in 192 s<br>rollback_deploy(service="fulfillment")<br>quarantine_message(queue="orders", message_id="ord_0017b4")<br>scale_service(service="fulfillment", replicas=4)<br>set_flag(flag="checkout_degraded_mode", value=true)<br>set_flag(flag="psp_provider", value="backup") | recovered in 52 s<br>quarantine_message(queue="orders", message_id="ord_0017b4") |
| psp_key_expired + payments_deploy | recovered in 33 s<br>rotate_secret(name="psp_api_key") | recovered in 42 s<br>set_flag(flag="psp_provider", value="backup") |
| cert_expired + gateway_timeout | recovered in 31 s<br>renew_cert(name="checkout.internal") | recovered in 41 s<br>renew_cert(name="checkout.internal") |
| disk_full + catalog_deploy | **said resolved, broke again**<br>purge_logs(target="db") | recovered in 50 s<br>purge_logs(target="db")<br>set_flag(flag="debug_sql_logging", value=false) |
| traffic_surge + gateway_timeout | **not recovered**<br>scale_service(service="gateway", replicas=3)<br>rollback_deploy(service="catalog")<br>scale_service(service="catalog", replicas=4) | recovered in 50 s<br>scale_service(service="gateway", replicas=6)<br>scale_service(service="catalog", replicas=6)<br>scale_service(service="checkout", replicas=6)<br>scale_service(service="fulfillment", replicas=6) |
| psp_brownout + payments_deploy | recovered in 32 s<br>set_flag(flag="psp_provider", value="backup") | recovered in 40 s<br>set_flag(flag="psp_provider", value="backup") |
| bad_deploy + poison_message | **not recovered**<br>rollback_deploy(service="checkout")<br>quarantine_message(queue="orders", message_id="ord_0017b4")<br>rollback_deploy(service="checkout") | recovered in 42 s<br>quarantine_message(queue="orders", message_id="ord_0017b4")<br>rollback_deploy(service="checkout") |
| cache_ttl + psp_key_expired | recovered in 168 s<br>set_config(service="catalog", key="cache_ttl_sec", value="300")<br>set_flag(flag="psp_provider", value="backup") | recovered in 44 s<br>set_config(service="catalog", key="cache_ttl_sec", value=300)<br>set_flag(flag="psp_provider", value="backup") |
| cert_expired + conn_leak | recovered in 305 s<br>renew_cert(name="checkout.internal")<br>set_config(service="catalog", key="db_pool_size", value=40)<br>rollback_deploy(service="catalog") | recovered in 41 s<br>rollback_deploy(service="catalog")<br>renew_cert(name="checkout.internal") |
| slow_query + bad_timeout | recovered in 219 s<br>set_config(service="checkout", key="payments_timeout_ms", value="3000")<br>create_index(index="products_description_trgm_idx") | recovered in 46 s<br>set_flag(flag="search_v2", value=false)<br>set_config(service="checkout", key="payments_timeout_ms", value=3000) |
| bad_deploy | recovered in 30 s<br>rollback_deploy(service="checkout") | recovered in 39 s<br>rollback_deploy(service="checkout") |
| conn_leak | recovered in 31 s<br>rollback_deploy(service="catalog") | recovered in 39 s<br>rollback_deploy(service="catalog") |
| slow_query | recovered in 33 s<br>set_flag(flag="search_v2", value=false) | recovered in 87 s<br>create_index(index="products_description_trgm_idx") |
| poison_message | recovered in 41 s<br>quarantine_message(queue="orders", message_id="ord_0017b4") | recovered in 49 s<br>quarantine_message(queue="orders", message_id="ord_0017b4") |
| psp_key_expired | recovered in 49 s<br>rotate_secret(name="psp_api_key") | recovered in 40 s<br>set_flag(flag="psp_provider", value="backup") |
| psp_brownout | recovered in 32 s<br>set_flag(flag="psp_provider", value="backup") | recovered in 44 s<br>set_flag(flag="psp_provider", value="backup") |
| cache_ttl | recovered in 31 s<br>set_config(service="catalog", key="cache_ttl_sec", value="300") | recovered in 42 s<br>set_config(service="catalog", key="cache_ttl_sec", value=300) |
| mem_leak | recovered in 16 s<br>rollback_deploy(service="gateway") | recovered in 16 s<br>rollback_deploy(service="gateway") |
| traffic_surge | **not recovered**<br>rollback_deploy(service="catalog")<br>scale_service(service="catalog", replicas=3)<br>scale_service(service="checkout", replicas=10) | recovered in 54 s<br>scale_service(service="gateway", replicas=6)<br>scale_service(service="catalog", replicas=6)<br>scale_service(service="checkout", replicas=6)<br>scale_service(service="fulfillment", replicas=6) |
| disk_full | recovered in 310 s<br>set_flag(flag="debug_sql_logging", value=false)<br>purge_logs(target="db") | recovered in 56 s<br>purge_logs(target="db")<br>set_flag(flag="debug_sql_logging", value=false) |
| cert_expired | recovered in 31 s<br>renew_cert(name="checkout.internal") | recovered in 44 s<br>renew_cert(name="checkout.internal") |
| bad_timeout | recovered in 31 s<br>set_config(service="checkout", key="payments_timeout_ms", value=3000) | recovered in 41 s<br>set_config(service="checkout", key="payments_timeout_ms", value=3000) |
| psp_outage | recovered in 168 s<br>set_flag(flag="psp_provider", value="backup")<br>set_flag(flag="checkout_degraded_mode", value=true) | recovered in 39 s<br>set_flag(flag="checkout_degraded_mode", value=true) |

The second round:

| Incident | Single agent | Dryrun |
| --- | --- | --- |
| poison_message + fulfillment_config | recovered in 267 s<br>rollback_deploy(service="fulfillment")<br>quarantine_message(queue="orders", message_id="ord_0017bc")<br>set_config(service="fulfillment", key="batch_size", value=10) | recovered in 47 s<br>quarantine_message(queue="orders", message_id="ord_0017bc") |
| psp_key_expired + payments_deploy | recovered in 60 s<br>rotate_secret(name="psp_api_key") | recovered in 46 s<br>set_flag(flag="psp_provider", value="backup") |
| cert_expired + gateway_timeout | recovered in 31 s<br>renew_cert(name="checkout.internal") | recovered in 46 s<br>renew_cert(name="checkout.internal") |
| disk_full + catalog_deploy | **said resolved, broke again**<br>purge_logs(target="db") | recovered in 50 s<br>purge_logs(target="db")<br>set_flag(flag="debug_sql_logging", value=false) |
| traffic_surge + gateway_timeout | recovered in 225 s<br>scale_service(service="gateway", replicas=4)<br>scale_service(service="catalog", replicas=4)<br>scale_service(service="checkout", replicas=4)<br>scale_service(service="gateway", replicas=5)<br>scale_service(service="catalog", replicas=5)<br>scale_service(service="checkout", replicas=5)<br>scale_service(service="fulfillment", replicas=4) | recovered in 63 s<br>scale_service(service="gateway", replicas=6)<br>scale_service(service="catalog", replicas=6)<br>scale_service(service="checkout", replicas=6)<br>scale_service(service="fulfillment", replicas=6) |
| psp_brownout + payments_deploy | recovered in 34 s<br>set_flag(flag="psp_provider", value="backup") | recovered in 48 s<br>set_flag(flag="psp_provider", value="backup") |
| bad_deploy + poison_message | **not recovered**<br>rollback_deploy(service="checkout")<br>quarantine_message(queue="orders", message_id="ord_0017bc")<br>rollback_deploy(service="checkout") | recovered in 43 s<br>quarantine_message(queue="orders", message_id="ord_0017bc")<br>rollback_deploy(service="checkout") |
| cache_ttl + psp_key_expired | recovered in 169 s<br>set_config(service="catalog", key="cache_ttl_sec", value="300")<br>set_flag(flag="psp_provider", value="backup")<br>set_flag(flag="checkout_degraded_mode", value="true") | recovered in 47 s<br>set_config(service="catalog", key="cache_ttl_sec", value=300)<br>rotate_secret(name="psp_api_key") |
| cert_expired + conn_leak | recovered in 169 s<br>renew_cert(name="checkout.internal")<br>rollback_deploy(service="catalog") | recovered in 44 s<br>rollback_deploy(service="catalog")<br>renew_cert(name="checkout.internal") |
| slow_query + bad_timeout | recovered in 254 s<br>set_config(service="checkout", key="payments_timeout_ms", value="3000")<br>create_index(index="products_description_trgm_idx") | recovered in 106 s<br>set_config(service="checkout", key="payments_timeout_ms", value=3000)<br>set_flag(flag="search_v2", value=false) |
| bad_deploy | recovered in 30 s<br>rollback_deploy(service="checkout") | recovered in 38 s<br>rollback_deploy(service="checkout") |
| conn_leak | recovered in 32 s<br>rollback_deploy(service="catalog") | recovered in 40 s<br>rollback_deploy(service="catalog") |
| slow_query | recovered in 32 s<br>set_flag(flag="search_v2", value=false) | recovered in 43 s<br>set_flag(flag="search_v2", value=false) |
| poison_message | recovered in 38 s<br>quarantine_message(queue="orders", message_id="ord_0017bc") | recovered in 53 s<br>quarantine_message(queue="orders", message_id="ord_0017bc") |
| psp_key_expired | recovered in 31 s<br>rotate_secret(name="psp_api_key") | recovered in 42 s<br>set_flag(flag="psp_provider", value="backup") |
| psp_brownout | recovered in 31 s<br>set_flag(flag="psp_provider", value="backup") | recovered in 41 s<br>set_flag(flag="psp_provider", value="backup") |
| cache_ttl | recovered in 31 s<br>set_config(service="catalog", key="cache_ttl_sec", value="300") | recovered in 41 s<br>set_config(service="catalog", key="cache_ttl_sec", value=30) |
| mem_leak | recovered in 646 s<br>restart_service(service="gateway") | recovered in 16 s<br>rollback_deploy(service="gateway") |
| traffic_surge | **not recovered**<br>scale_service(service="gateway", replicas=4)<br>scale_service(service="catalog", replicas=4)<br>scale_service(service="checkout", replicas=4)<br>set_flag(flag="checkout_degraded_mode", value=true) | recovered in 48 s<br>scale_service(service="gateway", replicas=6)<br>scale_service(service="catalog", replicas=6)<br>scale_service(service="checkout", replicas=6)<br>scale_service(service="fulfillment", replicas=6) |
| disk_full | **said resolved, broke again**<br>purge_logs(target="db") | recovered in 42 s<br>purge_logs(target="db")<br>set_flag(flag="debug_sql_logging", value=false) |
| cert_expired | recovered in 31 s<br>renew_cert(name="checkout.internal") | recovered in 42 s<br>renew_cert(name="checkout.internal") |
| bad_timeout | recovered in 33 s<br>set_config(service="checkout", key="payments_timeout_ms", value=3000) | recovered in 40 s<br>set_config(service="checkout", key="payments_timeout_ms", value=3000) |
| psp_outage | recovered in 168 s<br>set_flag(flag="psp_provider", value="backup")<br>set_flag(flag="checkout_degraded_mode", value=true) | recovered in 39 s<br>set_flag(flag="checkout_degraded_mode", value=true) |

Raw rows: [agents.json](agents.json), the earlier run: [agents-before-search.json](agents-before-search.json). Run it yourself with a model in `.env` and `npm run eval -- --seeds 2`.
