/**
 *  MIT No Attribution
 *
 *  Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *
 *  Permission is hereby granted, free of charge, to any person obtaining a copy of
 *  the Software without restriction, including without limitation the rights to
 *  use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
 *  the Software, and to permit persons to whom the Software is furnished to do so.
 *
 *  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *  IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *  FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *  AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *  LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *  OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 *  SOFTWARE.
 */

/**
 * Built-in Cedar HITL policy text mirrored from `agent/policies/`.
 *
 * Kept in sync with `agent/policies/hard_deny.cedar` and
 * `agent/policies/soft_deny.cedar` so Lambda-side handlers (get-policies,
 * create-task rule-id validation) see the same rule set the agent's
 * cedarpy engine sees. The parity contract
 * (`contracts/cedar-parity/*.json`) catches decision-level drift; a
 * dedicated drift test (`cdk/test/handlers/shared/builtin-policies.test.ts`)
 * asserts byte-equality so text drift cannot silently diverge.
 *
 * Why embed instead of read from disk:
 *   - Lambda bundling with `esbuild` does not copy non-TS assets by
 *     default; adding a bundling asset hook just for two small files
 *     is more code than the embed.
 *   - Embed keeps cold-start zero-cost — no `fs.readFileSync` on the
 *     hot path.
 *   - Drift is caught by the test at build time, before deploy.
 *
 * If these policies ever become blueprint-overridable per-repo, the
 * caller should pass the resolved text directly to `parseRules`;
 * these constants remain the platform default.
 */

export const BUILTIN_HARD_DENY_POLICIES = `// Built-in hard-deny policy set for Cedar HITL engine.
//
// Hard-deny is ABSOLUTE: no --pre-approve scope and no blueprint \`disable:\`
// directive can bypass these rules. See docs/design/CEDAR_HITL_GATES.md
// §12.5 and decision #8.
//
// Every rule in this file MUST carry @tier("hard") + @rule_id annotations.
// Adding a rule here expands the set of categorically-forbidden agent
// actions; removing a rule requires a security review.

// Base catch-all permit. Specific forbid rules below override.
@rule_id("base_permit")
permit (principal, action, resource);

// Read-only workflows may never invoke Write. Absolute; cannot be overridden
// by per-blueprint customization or --pre-approve. Keyed on the read_only
// context attribute (not a principal literal) so the deny attaches to the
// *property* and fires for every read-only workflow uniformly — not just
// coding/pr-review. (#248 Phase 2a — replaces the literal
// Agent::TaskAgent::"pr_review" match; see ADR-014 addendum 2026-06-08.)
@tier("hard")
@rule_id("read_only_forbid_write")
forbid (
    principal,
    action == Agent::Action::"invoke_tool",
    resource == Agent::Tool::"Write"
)
when { context.read_only == true };

// Read-only workflows may never invoke Edit.
@tier("hard")
@rule_id("read_only_forbid_edit")
forbid (
    principal,
    action == Agent::Action::"invoke_tool",
    resource == Agent::Tool::"Edit"
)
when { context.read_only == true };

// Reject \`rm -rf /\`, \`rm -fr /\` and similar absolute-root destructive commands.
@tier("hard")
@rule_id("rm_slash")
forbid (principal, action == Agent::Action::"execute_bash", resource)
when { context.command like "*rm -rf /*"
    || context.command like "*rm -Rf /*"
    || context.command like "*rm -fR /*"
    || context.command like "*rm -r -f /*"
    || context.command like "*rm -f -r /*"
    || context.command like "*rm --recursive --force /*"
    || context.command like "*rm --force --recursive /*"
    || context.command like "*rm -fr /*" };

// Reject writes into \`.git/\` at the repo root (breaks local git state).
@tier("hard")
@rule_id("write_git_internals")
forbid (principal, action == Agent::Action::"write_file", resource)
when { context.file_path like ".git/*" };

// Reject writes into nested \`.git/\` directories (submodules, worktrees).
@tier("hard")
@rule_id("write_git_internals_nested")
forbid (principal, action == Agent::Action::"write_file", resource)
when { context.file_path like "*/.git/*" };

// Reject any SQL DROP TABLE through Bash — agents should not be running
// destructive DDL against production or dev databases without a human
// in the loop. Hard-deny because even "just testing locally" is a common
// vector for data loss (wrong DB connected via saved credentials).
@tier("hard")
@rule_id("drop_table")
forbid (principal, action == Agent::Action::"execute_bash", resource)
when { context.command like "*DROP TABLE*"
    || (context.command like "*drop table*"
        && !(context has literal_message && context.literal_message)) }
unless { context has literal_search && context.literal_search };
`;

export const BUILTIN_SOFT_DENY_POLICIES = `// Base catch-all permit. Without it, cedarpy's default-deny would turn
// every non-matching Cedar evaluation on this tier into a DENY decision,
// making the soft tier indistinguishable from hard-deny. With it, Cedar
// returns ALLOW (no matching forbid) and our engine's STEP 3 sees only
// the genuine forbid hits as REQUIRE_APPROVAL.
@rule_id("base_permit")
permit (principal, action, resource);

// Built-in soft-deny policy set for Cedar HITL engine.
//
// Soft-deny is the HUMAN-IN-THE-LOOP surface: matching rules pause the
// tool call, write an approval request to DynamoDB, and await a human
// response via \`bgagent approve\` / \`bgagent deny\`. See
// docs/design/CEDAR_HITL_GATES.md §§2, 6, 15.4.
//
// Every rule in this file MUST carry:
//   @tier("soft")
//   @rule_id("...")         — stable ID for --pre-approve rule:X
//   @approval_timeout_s     — integer seconds >= 30 (<120 emits WARN per IMPL-25)
//   @severity               — "low" | "medium" | "high"
//   @category               — optional free-form UX grouping
//
// Blueprints may OPT OUT of specific rules here via
// \`security.cedarPolicies.disable: [rule_id]\`. They may NOT disable any
// rule in hard_deny.cedar (blueprint loader rejects those at task start).

// Gate any git --force / -f push. Medium severity. Each built-in rule allows the
// platform maximum (3600s), so the task's window decides (default 1800s, per repo
// via security.approvalTimeoutSeconds, per task via approval_timeout_s).
// Covers both long-form (--force) and short-form (-f) variants, including
// the bare \`git push -f\` invocation with no branch argument, and the flag
// after the remote and branch (\`git push origin feature --force\`). After
// the branch, \`-f\` is matched at the end of the command or of a line and
// before \`;\`, \`&\`, \`|\`, \`>\` or \` 2>\`, as in
// \`git push origin feature -f 2>&1 | tail -5\`: followed by other text it
// is also the flag of a later program (\`&& gh api ... -f ...\`). Directly
// after \`git push\`, \`-f\` is matched whatever follows it, as in
// \`git push -f;echo ok\` or \`git push -fu origin feature\`: git push has no
// other option that begins with \`-f\`.
// A refspec that begins with + forces the push as well. It is matched
// after origin, with or without options before the remote, as in
// git push origin +feature or git push -u origin +HEAD:feature.
// push_to_protected_branch below repeats this list of patterns.
@tier("soft")
@rule_id("force_push_any")
@approval_timeout_s("3600")
@severity("medium")
@category("destructive")
forbid (principal, action == Agent::Action::"execute_bash", resource)
when { context has force_push_destination
    || context.command like "*git push --force*"
    || context.command like "*git push -f*"
    || context.command like "*git push * --force*"
    || context.command like "*git push origin +*"
    || context.command like "*git push * origin +*"
    || context.command like "*git push * -f"
    || context.command like "*git push * -f\\n*"
    || context.command like "*git push * -f;*"
    || context.command like "*git push * -f ;*"
    || context.command like "*git push * -f&*"
    || context.command like "*git push * -f &*"
    || context.command like "*git push * -f|*"
    || context.command like "*git push * -f |*"
    || context.command like "*git push * -f>*"
    || context.command like "*git push * -f >*"
    || context.command like "*git push * -f 2>*" };

// Force-push to main/prod specifically — higher severity.
// Multi-match with force_push_any is expected: the engine's annotation
// merging picks the shorter window (both 3600s, capped by the task's) and
// max(medium, high)=high.
@tier("soft")
@rule_id("force_push_main")
@approval_timeout_s("3600")
@severity("high")
@category("destructive")
forbid (principal, action == Agent::Action::"execute_bash", resource)
when { if context has force_push_destination
    then ["main", "prod", "production"].contains(context.force_push_destination)
        || context.force_push_destination like "prod-*"
    else context.command like "*git push --force origin main*"
    || context.command like "*git push --force origin prod*"
    || context.command like "*git push -f origin main*"
    || context.command like "*git push -f origin prod*" };

// Non-force pushes to protected branches — catches the case where an
// agent bypasses PR workflow by pushing directly.
// Compare the whole destination of a single literal push. For other command lines,
// use the conservative text patterns below.
// Also matched with options before the remote (git push -u origin main)
// and with the branch as a refspec target (git push origin HEAD:main).
// These two forms look for the remote and branch, or for the colon and
// branch, anywhere after git push: a later command of the same line
// (&& git pull origin main) asks for approval too. Neither form applies
// to a command that force_push_any matches: the group under ! repeats
// the patterns of that rule, and the two lists have to stay the same.
@tier("soft")
@rule_id("push_to_protected_branch")
@approval_timeout_s("3600")
@severity("medium")
@category("destructive")
forbid (principal, action == Agent::Action::"execute_bash", resource)
when { if context has push_destination
    then ["main", "master", "prod", "production"].contains(context.push_destination)
        || context.push_destination like "prod-*"
        || context.push_destination like "release/*"
    else context.command like "*git push origin main*"
    || context.command like "*git push origin master*"
    || context.command like "*git push origin prod*"
    || ((context.command like "*git push * origin main*"
         || context.command like "*git push *:main*"
         || context.command like "*git push * origin master*"
         || context.command like "*git push *:master*"
         || context.command like "*git push * origin prod*"
         || context.command like "*git push *:prod*"
         || context.command like "*git push * origin release/*"
         || context.command like "*git push *:release/*")
        && !(context.command like "*git push --force*"
             || context.command like "*git push -f*"
             || context.command like "*git push * --force*"
             || context.command like "*git push origin +*"
             || context.command like "*git push * origin +*"
             || context.command like "*git push * -f"
             || context.command like "*git push * -f\\n*"
             || context.command like "*git push * -f;*"
             || context.command like "*git push * -f ;*"
             || context.command like "*git push * -f&*"
             || context.command like "*git push * -f &*"
             || context.command like "*git push * -f|*"
             || context.command like "*git push * -f |*"
             || context.command like "*git push * -f>*"
             || context.command like "*git push * -f >*"
             || context.command like "*git push * -f 2>*"))
    || context.command like "*git push origin release/*" };

// Writes to \`.env\` files typically contain secrets. High severity.
@tier("soft")
@rule_id("write_env_files")
@approval_timeout_s("3600")
@severity("high")
@category("filesystem")
forbid (principal, action == Agent::Action::"write_file", resource)
when { context.file_path like "*.env" };

// Writes to any path containing "credentials" — SSH keys, AWS creds,
// service-account JSON, etc. High severity.
@tier("soft")
@rule_id("write_credentials")
@approval_timeout_s("3600")
@severity("high")
@category("auth")
forbid (principal, action == Agent::Action::"write_file", resource)
when { context.file_path like "*credentials*" };
`;
