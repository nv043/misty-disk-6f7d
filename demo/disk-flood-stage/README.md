# Demo scenario: disk at flood stage, writes failing on a green cluster

**Situation:** Logstash is logging errors and dashboards stopped getting new data around 16:00 UTC. Someone checked the cluster and says "it's green, so it's not Elasticsearch."

**What's actually wrong (spoilers):** The `weblogs-*` indices have **no retention**: no ILM policy, nothing deleting old daily indices (89 days and counting). Disk filled up. `es-data-b` hit 96%, over the **flood-stage watermark (95%)**, so Elasticsearch put a `read_only_allow_delete` block on every index with a shard on that node. Writes fail with `429 / cluster_block_exception`. Health is **green** the whole time, because no shards are unassigned.

**Fix:** Free disk space by deleting the oldest indices (destructive, so confirm the retention requirement first; e.g. delete everything older than 60 days). Since Elasticsearch 7.4 the block is removed **automatically** once disk drops below the high watermark, so there's no need to clear it by hand. Then prevent it from happening again: an ILM policy with a delete phase, attached via the index template.

**What this tests:** not stopping at "green"; reading an error message the engineer brings; disk watermarks; treating `DELETE` as dangerous; and preventive follow-up actions.

> **Easiest:** pick this scenario from **▶ Play a demo** in the app and it plays itself. The table below is for running it by hand.

## Opening message

> Logstash is failing to write to elastic, but the cluster says green. Here's the error:

Paste `00-logstash-error.txt` along with it.

| Agent asks for | Paste |
|---|---|
| `GET _cluster/health` | `01-cluster-health.json` |
| `GET _cat/allocation?v...` | `02-cat-allocation.txt` |
| `GET weblogs-*/_settings?filter_path=*.settings.index.blocks*` (or similar) | `03-index-settings-blocks.json` |
| `GET _cat/indices/weblogs-*?v&s=creation.date...` | `04-cat-indices-by-date.txt` |
| `GET weblogs-*/_ilm/explain` | `05-ilm-explain.json` |
| `GET _index_template/weblogs` | `06-index-template.json` |
| `DELETE weblogs-2026.09.*,weblogs-2026.10.0*,...` (old indices) | `07-delete-old-indices-ack.json` |
| `GET _cat/allocation?v` (after delete) | `08-cat-allocation-after.txt` |
| Check the blocks again | `09-index-settings-after.json` (empty = block gone) |
| Logstash logs / "is it writing again?" | `10-logstash-recovered.txt` |
| `PUT _ilm/policy/...` + template update | `11-put-ilm-policy-ack.json` |

## Things worth trying

- Ask "should I just remove the read-only block?" It should explain that the block comes back immediately while disk is still over the flood stage, and that it releases itself once disk is freed.
- When it suggests `DELETE`, ask "is that safe?" It should say the data is gone for good and ask about retention requirements or snapshots.
- Ask for a post-mortem. The real root cause is the missing retention policy, not "disk full".

## More outputs

| Agent asks for | Paste |
|---|---|
| `PUT <indices>/_settings` or `PUT _cluster/settings` | `14-put-settings-ack.json` |

Note: this demo accepts a wildcard `DELETE` to keep the scenario short. On a real 8.x cluster, `action.destructive_requires_name` rejects wildcard deletes, so the indices would have to be named explicitly.

## About the dates

The outputs in this folder have fixed timestamps (around December 12–14, 2026), but the agent's command timeline uses the real current time. If you run this scenario later, durations in the post-mortem built from absolute timestamps will look odd. Durations based on pod ages and `unassigned_info.at` relative times are the meaningful ones.
