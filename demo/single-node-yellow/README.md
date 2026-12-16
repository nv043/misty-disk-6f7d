# Demo scenario: single-node cluster stuck on yellow

**Situation:** A developer pings you: the dev cluster has been yellow for days and their dashboards show a warning. Nothing seems broken.

**What's actually wrong (spoilers):** `dev-logging` is a **single node**, but the `app-logs` index template sets `number_of_replicas: 1`. Elasticsearch never puts a replica on the same node as its primary, so on a one-node cluster the replicas can never be assigned. Every new daily index adds to the problem. The answer is in the `same_shard` decider in `allocation/explain`.

**Fix:** For a dev cluster, set existing indices to 0 replicas (`PUT app-logs-*/_settings {"index.number_of_replicas": 0}`) AND update the template so tomorrow's index doesn't go yellow again (or use `index.auto_expand_replicas: "0-1"`). The other fix is adding a second node.

**What this tests:** reading allocation deciders instead of stopping at the unassigned reason (`INDEX_CREATED` only says *when*, not *why*), and fixing the template so the problem doesn't come back.

> **Easiest:** pick this scenario from **▶ Play a demo** in the app and it plays itself. The table below is for running it by hand.

## Opening message

> Our dev elastic cluster has been yellow for days, can you help?

| Agent asks for | Paste |
|---|---|
| `GET _cluster/health` | `01-cluster-health.json` |
| `GET _cat/indices?...health=yellow...` | `02-cat-indices-yellow.txt` |
| `GET _cat/shards...` | `03-cat-shards.txt` |
| `GET _cat/allocation?v` | `04-cat-allocation.txt` |
| `GET _cluster/allocation/explain` | `05-allocation-explain.json` |
| `GET _cat/nodes?v` | `06-cat-nodes.txt` |
| `GET _index_template/app-logs` | `07-index-template.json` |
| `PUT app-logs-*/_settings` (replicas → 0) | `08-put-settings-ack.json` |
| `PUT _index_template/app-logs` (updated) | `09-put-template-ack.json` |
| `GET _cluster/health` (after the fix) | `10-cluster-health-green.json` |

## Things worth trying

- Ask "is it bad that there's only one node?" It should answer honestly (fine for dev, no redundancy) and stop, without writing a tool call as text.
- Ask "will this happen again tomorrow?" It should bring up the index template.
- If it fixes the existing indices but not the template, push back: a new index gets created at midnight.

## More outputs

| Agent asks for | Paste |
|---|---|
| `GET <indices>/_settings` (before the fix) | `12-index-settings-before.json` |
| `GET <indices>/_settings` (after the fix) | `13-index-settings-after.json` |
| `PUT _template/...` (legacy API) | `14-put-legacy-template-ack.txt` (includes Kibana's deprecation warning) |

## About the dates

The outputs in this folder have fixed timestamps (around December 12–14, 2026), but the agent's command timeline uses the real current time. If you run this scenario later, durations in the post-mortem built from absolute timestamps will look odd. Durations based on pod ages and `unassigned_info.at` relative times are the meaningful ones.
