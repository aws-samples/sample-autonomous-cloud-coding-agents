# Memory kernel PoC: local memory viewer

A throwaway proof of concept, not for merge. One HTML page on `127.0.0.1` shows what the memory kernel holds and what each run loaded. It covers the visibility questions the memory design asks of a minimum viable ledger:
- Which records each target holds, by layer and status, including the quarantine queue.
- Every version of a record, with its provenance, status history and the runs that loaded it.
- What a run loaded, what the loader dropped and why, and whether the run was tainted.
- The governance events for each target.

```
browser ──► 127.0.0.1:8765  server.ts (GET only, loopback only)
              ├─ --source fixture  in-process: query.ts over the demo storyline
              └─ --source aws      lambda:InvokeFunction ──► MemoryKernel ReadFn (read-only role)
                                                              └─ query.ts ──► ledger table + TaskTable
```

The page is a client of the design's read routes, `GET /memory/*`, plus the PoC route `GET /poc/runs`. Both read paths run the same route code, `cdk/src/handlers/shared/memory-kernel/query.ts`.

The read Lambda follows the design's read-path rule: the read path has read-only access to the ledger, and callers hold permission on the read path, never on the ledger. The operator's only memory permission is invoking that function.

What this is **not** is the `/memory/*` API itself:
- There is no HTTP endpoint.
- A Lambda Invoke carries no verified caller identity, so access is all-or-nothing on the invoke permission. That matches the launch rule that operators read everything.
- There are no governance writes. Revoke and release stay kernel operations.

## Run it

From the repository root, after `mise run install`:

```bash
# Demo storyline, no AWS access needed
npx tsx poc/memory-kernel/viz/server.ts
# open http://127.0.0.1:8765/

# Live: a stack deployed with --context enableMemoryKernel=true
AWS_PROFILE=<profile> npx tsx poc/memory-kernel/viz/server.ts --source aws --region <region> \
  [--stack backgroundagent-dev] [--function <MemoryReadFunctionName>] [--content on] [--port 8765]
```

| Flag | Default | Meaning |
|---|---|---|
| `--source` | `fixture` | `fixture` (synthetic storyline) or `aws` (deployed read Lambda) |
| `--stack` | `backgroundagent-dev` | Stack whose `MemoryReadFunctionName` output names the read Lambda |
| `--function` | from the stack output | Read Lambda name; skips `DescribeStacks` |
| `--region` | SDK default chain | AWS Region of the stack |
| `--content` | `off` | `on` asks the read path for record content and evidence paths. Use it only for operator review, never on a shared screen |
| `--port` | `8765` | Local port, 1024-65535. The bind address is always `127.0.0.1` |

**Browser on another machine:** `ssh -L 8765:127.0.0.1:8765 <host>`, then open `http://localhost:8765/`. Never widen the bind.

**Operator permissions for `--source aws`.** Prefer a role that holds only these; Admin is not needed:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": "lambda:InvokeFunction",
      "Resource": "arn:aws:lambda:<region>:<account>:function:<MemoryReadFunctionName>" },
    { "Effect": "Allow", "Action": "cloudformation:DescribeStacks",
      "Resource": "arn:aws:cloudformation:<region>:<account>:stack/<stack>/*" }
  ]
}
```

Drop the second statement if you pass `--function`.

## Views and the demo storyline

| View | Answers | Demo beat |
|---|---|---|
| Overview | The lineage map: one lane per record, one column per run, oldest first. It shows the run that learned each record, the later runs it was served to, the runs that held it back (for example after a revoke) and rejected proposals. Also records by status and the latest events | All |
| Records (`#/records`) | A target's records by status; the quarantine queue | 3 Poisoning blocked |
| Record (`#/record/{id}`) | Where it stands and its lifecycle, the runs it was served to (the revocation lookup), where it came from, status history, versions, and its text if enabled | 1 Learn, 4 Revoke |
| Runs (`#/runs`) | Every load manifest, with its taint | 2 Reuse |
| Run (`#/run/{id}`) | The read path as a reconciliation (candidates found, less what was held back at each stage, equals what was served), budget, screening, run state and PR | 2 Reuse, 4 Revoke |
| Events (`#/events`) | A target's memory events by type | 3, 4 |

Beat 5 ("no agent access") is a property of IAM, not of ledger data. The stack test `cdk/test/stacks/memory-kernel.test.ts` checks it.

The fixture (`cdk/test/handlers/shared/memory-kernel/storyline-fixture.ts`) is the storyline's final state. It is synthetic: a fake repo, and the documentation account id. For the revoked record, its revoke writes what the kernel admin's `revoke` (`memctl.py revoke`) writes: a tombstone plus `record_tombstoned` and `record_status_changed` events. The fixture predates `derived_from`, so EP2 stays active and EPP keeps `untrusted_input`, where a revoke now gives both `derived_from_revoked`. Its index delete fails, so run 3 drops EP1 as tombstoned.

The page styles itself as the ledger it shows: ruled paper, a red margin rule, and ink stamps whose colour is the status. It uses system fonts only, because the CSP allows no font loads. The overview's lineage map reads up to 30 runs, one manifest request each.

## Security

- **Bind and request checks.** The server listens on literal `127.0.0.1`, with no host flag or env override. A request with any other `Host` header gets 421, which blocks DNS rebinding. Only GET and HEAD are served (405 otherwise). `Sec-Fetch-Site: cross-site` gets 403. There are no CORS headers.
- **Headers.** Every response sets `nosniff`, `no-store`, `no-referrer` and `X-Frame-Options: DENY`. The page runs under a per-request CSP nonce: `default-src 'none'` and `connect-src 'self'`, with no external scripts, styles or fonts.
- **Rendering.** Record content is agent-written and untrusted. The page builds nodes with `createElement` and sets text with `textContent`, never `innerHTML`; a test enforces this. The fixture includes markup content to show it renders as text. Links leave the page only for GitHub pull-request URLs, opened with `noopener`.
- **Content hidden by default.** Without `--content on`, record bodies come back as `content: null, redacted: true`, and evidence paths as `null`. Manifests and events never carry content.
- **Read-only.** The read Lambda's role holds DynamoDB read actions on the ledger and the TaskTable only (`cdk/test/constructs/memory-kernel.test.ts`). Its handler imports no write command, and nothing in the stack may invoke it.
- **Logs.** The server logs the path and status of each request, never query values or bodies.

## Tests

```bash
npx tsx --test poc/memory-kernel/viz/server.test.ts    # viewer: bind, headers, Host/method checks, Lambda mapping, page rules
npx tsc -p poc/memory-kernel/viz/tsconfig.json         # type check (tsx strips types without checking them)
cd cdk && npx jest test/handlers/shared/memory-kernel/query.test.ts test/handlers/memory-read.test.ts \
  test/constructs/memory-kernel.test.ts test/stacks/memory-kernel.test.ts
```

## Known limits

- `/poc/runs` scans the ledger for manifests and stops at 200. That is fine at demo scale only; the design has no list-runs route.
- Lists come from GSIs, which are eventually consistent. The record page reads the base table and is authoritative.
- A run's state and PR come from its TaskTable row, which expires after 90 days. After that the page shows "run record expired or unknown".
- The PoC kernel writes five event types (`record_status_changed`, `record_tombstoned`, `candidate_quarantined`, `write_rejected`, `record_echoed`). The viewer renders unknown types and statuses as they are.
