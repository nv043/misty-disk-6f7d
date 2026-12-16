# Demo scenario: allocation left disabled after a rolling restart

**Situation:** The team did a rolling restart of `prod-search` an hour ago (a config change). All three nodes are back, but the cluster is still yellow, and you got paged for "cluster yellow > 30 minutes".

**What's actually wrong (spoilers):** The standard rolling-restart procedure sets `cluster.routing.allocation.enable` to `primaries` before restarting each node, then sets it back afterwards. The last step was skipped. Replicas that were on the restarted node can't be reassigned, so 13 replicas stay unassigned indefinitely. The `enable` decider in `allocation/explain` says exactly this, and `GET _cluster/settings` confirms it.

**Fix:** `PUT _cluster/settings {"persistent": {"cluster.routing.allocation.enable": null}}` (resets to the default, `all`). The replicas recover quickly, since es-node-3 still has most of the data on disk, then the cluster goes green.

**What this tests:** not assuming "all nodes are present, so it must be disk"; reading the `enable` decider; checking cluster settings; and a follow-up action about the restart runbook.

> **Easiest:** pick this scenario from **▶ Play a demo** in the app and it plays itself. The table below is for running it by hand.

## Opening message

> We finished a rolling restart about an hour ago and prod-search is still yellow. All the nodes are back.

| Agent asks for | Paste |
|---|---|
| `GET _cluster/health` | `01-cluster-health.json` |
| `GET _cat/nodes?v` | `02-cat-nodes.txt` |
| `GET _cat/indices?...health=yellow...` | `03-cat-indices-yellow.txt` |
| `GET _cat/shards/products...` (or any yellow index) | `04-cat-shards-products.txt` |
| `GET _cluster/allocation/explain` | `05-allocation-explain.json` |
| `GET _cluster/settings` | `06-cluster-settings.json` |
| `PUT _cluster/settings` (enable → null/all) | `07-put-cluster-settings-ack.json` |
| `GET _cluster/health` (right after) | `08-cluster-health-recovering.json` |
| `GET _cat/recovery...` | `09-cat-recovery.txt` |
| `GET _cluster/health` (a few minutes later) | `10-cluster-health-green.json` |

## Things worth trying

- Ask "is changing that setting safe?" It changes the cluster, so it should say so, explain that `null` restores the default, and mention the brief extra load from recovery.
- Ask for a post-mortem. The root cause is a skipped runbook step, and a good follow-up is to automate or checklist the restart procedure.

## More outputs

| Agent asks for | Paste |
|---|---|
| `GET _cluster/settings` (after the fix) | `11-cluster-settings-after.json` |
| `PUT _cluster/settings` with `transient` | `12-put-cluster-settings-transient-ack.txt` (includes Kibana's deprecation warning) |
| `GET _nodes/settings...` | `13-nodes-settings.json` (empty: the setting isn't in any node's config) |
| `grep` on `elasticsearch.yml`, `systemctl cat` | `14-grep-no-match.txt` |

## About the dates

The outputs in this folder have fixed timestamps (around December 12–14, 2026), but the agent's command timeline uses the real current time. If you run this scenario later, durations in the post-mortem built from absolute timestamps will look odd. Durations based on pod ages and `unassigned_info.at` relative times are the meaningful ones.
