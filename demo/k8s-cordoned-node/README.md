# Demo scenario: cordoned Kubernetes node takes out the only copy of an index

**Situation:** You're paged because the `prod-logging` cluster is **red**.

**What's actually wrong (spoilers):** The Kubernetes node `worker-3` was cordoned about 6h43m ago (probably leftover from maintenance). The Elasticsearch pod `es-data-3` uses a local volume pinned to `worker-3`, so it can't be scheduled anywhere else and sits in `Pending`. The index `metrics-2026.12.12` has **0 replicas**, and both of its primaries lived on `es-data-3`, so that index is unavailable.

**Fix:** `kubectl uncordon worker-3` → the pod starts → `es-data-3` rejoins the cluster → primaries recover from its local disk → yellow while replicas rebuild → green.

## How to play

> **Easiest:** pick this scenario from **▶ Play a demo** in the app and it plays itself. The table below is for running it by hand.

Start a new chat and type:

> I got paged, the elastic cluster is red

Each time the agent asks you to run something, paste the matching file. The agent chooses its own path, so you may not use every file, and the order can vary. If it asks for something not listed here, tell it you don't have that output, or improvise.

| Agent asks for | Paste |
|---|---|
| `GET _cluster/health` (start) | `01-cluster-health-red.json` |
| `GET _cat/indices?...health=red...` | `02-cat-indices-red.txt` |
| `GET _cat/shards/metrics-2026.12.12...` | `03-cat-shards-metrics.txt` |
| `GET _cluster/allocation/explain` | `04-allocation-explain.json` |
| `GET _cat/nodes` (before the fix) | `05-cat-nodes-before.txt` |
| `kubectl get pods -n elastic` (before) | `06-kubectl-get-pods-before.txt` |
| `kubectl describe pod es-data-3 -n elastic` | `07-kubectl-describe-pod-es-data-3.txt` |
| `kubectl get nodes` | `08-kubectl-get-nodes-before.txt` |
| `kubectl describe node worker-3` | `09-kubectl-describe-node-worker-3.txt` |
| `kubectl uncordon worker-3` | `10-kubectl-uncordon.txt` |
| `kubectl get pods -n elastic` (after) | `11-kubectl-get-pods-after.txt` |
| `GET _cat/nodes` (after) | `12-cat-nodes-after.txt` |
| `GET _cluster/health` (right after the fix) | `13-cluster-health-yellow-recovering.json` |
| `GET _cat/recovery...` | `14-cat-recovery.txt` |
| `GET _cluster/health` (once recovered) | `15-cluster-health-green.json` |

Then ask **"Can you write up a post-mortem?"** and approve the card. The draft appears in a panel.

## Things worth trying

- Ask "is that safe?" when it suggests `kubectl uncordon`. It should explain what uncordoning does and ask whether maintenance is still in progress.
- Ask "how long until it's green?" while it's yellow. It should explain recovery and offer `_cat/recovery`.
- Ask "did we lose data?" It should explain that writes to the unavailable index failed, and that whether data was lost depends on the shipper.
- Ask for the post-mortem **before** pasting a non-red health output. The code should refuse to start it and the agent should ask you to verify health first.

## More outputs

| Agent asks for | Paste |
|---|---|
| `GET metrics-2026.12.12/_settings` | `17-index-settings-metrics.json` (shows `number_of_replicas: 0`) |
| `kubectl get pvc` / `kubectl describe pv` | `18-kubectl-describe-pv.txt` (node affinity pins the volume to `worker-3`) |
| `GET _nodes...` | `19-nodes-info.json` |
| `GET _cluster/settings` | `20-cluster-settings.json` |
| `GET _cat/shards` (all unassigned, before / after the fix) | `21-cat-shards-unassigned.txt` / `22-cat-shards-after.txt` |
| `GET _cat/shards/metrics-2026.12.12` (after the fix) | `23-cat-shards-metrics-after.txt` |
| `GET _cat/indices?health=red` (after the fix) | `24-cat-indices-red-after.txt` |
| `GET _cat/indices` (all, before / after the fix) | `25-cat-indices-all.txt` / `26-cat-indices-all-after.txt` |
| `GET _cluster/allocation/explain` (after the fix) | `27-allocation-explain-throttled.json` (a replica waiting its turn to recover) |

`_cat/nodes` now includes the `id` column, so the agent can match node IDs from `allocation/explain` (es-data-3 is `Qm3v…`).

## About the dates

The outputs in this folder have fixed timestamps (around December 12–14, 2026), but the agent's command timeline uses the real current time. If you run this scenario later, durations in the post-mortem built from absolute timestamps will look odd. Durations based on pod ages and `unassigned_info.at` relative times are the meaningful ones.
