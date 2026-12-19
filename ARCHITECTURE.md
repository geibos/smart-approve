# Smart Approve architecture

Smart Approve decides whether a host tool call may proceed. The host owns execution. A grant covers the submitted operation; the extension never runs the approved parts of a rejected command.

This describes the fork with model-reviewed session, project and global rules. [Upstream 3.1](https://github.com/mentalfl0w/smart-approve/blob/8be849cb9cb2734f3ec40a8312833ea95e4ab52e/README.md#allow-similar-for-this-session) instead checks confirmed forms locally in interactive mode.

For the proposed behavior, see the [task-level requirements](docs/superpowers/specs/2026-12-19-approval-requirements.md) and [target architecture and rollout](docs/superpowers/specs/2026-12-19-approval-design.md). These proposals do not describe enabled features.

## Host integration

[The entry point](src/index.ts) registers session hooks and `/smart-approve`. It discovers tools at session start, when the host inventory is available. Both package manifests load the same JavaScript module built from TypeScript.

| Surface | Where Smart Approve intervenes | Who executes after approval |
| --- | --- | --- |
| OMP Bash and Eval | Same-name wrappers use the native schemas and check the effective arguments. | The original built-in, via `ctx.invokeTool` with the original parameters, signal and update callback. |
| Hosts without the wrapper pair, including Pi | `tool_call` checks available Bash and Eval tools before execution. | The host continues the call unless the hook blocks it. |
| Direct file changes | [FileToolGate](src/tools/file-tool.ts) resolves protected and system targets, including symlink destinations. | The host file tool. |
| Input to tracked OMP services | [Process routing](src/tools/proc-events.ts) maps writes to the appropriate shell or Eval gate. Tool results update tracking. | The original write tool. |

The host's own restrictions still matter. The extension is not a sandbox and does not see every command a human can run in a terminal. See [coverage and limitations](README.md#known-boundaries-honest-scope).

## A Bash call, from input to decision

```mermaid
flowchart TD
    input[Effective Bash arguments] --> scan[Risk analysis and working directory]
    scan -->|Unflagged| pass[Continue in host]
    scan -->|Flagged| inspect[Determine mandatory review and rule eligibility]
    inspect --> exact{Exact human grant?}
    exact -->|Yes| pass
    exact -->|No| route{Review policy}
    route -->|Human decision required| human[Ask operator or block without UI]
    route -->|Reviewable| review[Select applicable rules and request review if enabled]
    review --> policy{Check verdict and any required coverage}
    policy -->|Allowed| validate[Revalidate before accepting]
    policy -->|Needs confirmation| human
    policy -->|Blocked| stop[Stop]
    human -->|Approved| validate
    human -->|Denied or cancelled| stop
    validate -->|Valid| pass
    validate -->|Stale| stop
```

1. [BashToolGate](src/tools/bash-tool.ts) resolves the launch directory and the effective directory used for grants. [Shell analysis](src/analysis/shell/analyze.ts) checks commands, arguments, paths, redirects and nested launches. It uses [shell syntax](src/analysis/shell/syntax.ts) and conservative scanning. No behavior flagged means no reviewer call and no permission dialog.
2. For flagged non-mandatory Bash, [semantic scope analysis](src/approval/semantic-scope.ts) walks the `unbash` tree. It retains repeated operations, identifies literal SSH targets, checks nested risks and determines whether separate grants may compose. Semantic eligibility is narrower than risk detection. This pass can escalate a call to mandatory review. It currently reparses some evidence already examined by the risk scan.
3. [ApprovalFlow](src/approval/flow.ts) checks exact grants before requesting advice. A prior explicit exact grant can cover a critical call. Without one, a mandatory review requires a person; a model may advise but cannot authorize it. Headless calls cannot use semantic rules.
4. [SemanticRules](src/approval/semantic.ts) selects compatible candidates before [ModelInvoker](src/models/reviewer.ts) calls the reviewer. A chat request contains the full subject, not just executable names. Native classifiers return risk and recommendation, not rule IDs. The [policy](src/approval/policy.ts) requires both a positive recommendation and risk below the threshold for model approval. Missing evidence never creates a grant.
5. When candidates apply, an affirmative verdict alone cannot establish reuse. The extension verifies live IDs, scope and coverage. An unmatched ordinary call in `auto` with no applicable candidates follows the normal auto policy. A human can choose a one-time approval, an exact grant or an eligible semantic rule. Automatic decisions do not create grants.
6. The [dialog queue](src/approval/queue.ts) serializes prompts. The flow rechecks cancellation, session identity and relevant targets after asynchronous waits. [Session lifetimes](src/runtime/session.ts) invalidate pending reviews and isolate in-memory grants. An authorization result does not indicate that the tool subsequently succeeded.

## Why a pipeline can still prompt

For `glab api … | jq … | head -n 10`, the reviewer sees the entire command and three operation positions. A grant for the first executable can cover the workflow only if the reviewer explicitly identifies it for the whole workflow and every step. Otherwise each position must have a matching grant in its own scope. Both paths require confirmation of the combined effects. A change of directory or a local/remote transition can prohibit per-step composition.

A missing `head` candidate is a **gap in independent coverage**, not proof that the whole call must fail. Conversely, matching all three executables does not authorize a different flow of data. No helper is automatically exempt just because it looks like a filter.

## State and observability

- [Exact grants](src/approval/allowlist.ts) bind the tool, directory and exact source or file targets. Eval grants are session-only.
- [Semantic grants](src/approval/semantic.ts) live in memory for the session or in the [profile rule store](src/approval/rule-store.ts) for project/global use. The [activity history](src/approval/rule-history.ts) suggests future rules; its counters never authorize calls. Grouped alternatives keep separate identities.
- [Diagnostics](src/approval/diagnostics.ts) observe completed Bash reviews. `/smart-approve diagnostics` reports per-session totals and recent outcomes. The `bash: review` records distinguish candidate gaps, model issues, policy decisions and actual reuse. See [field definitions](README.md#why-did-i-get-another-prompt). Diagnostic command-form labels do not change permissions.

## Where OMP's native analyzer fits

OMP's [extension contract](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/docs/extensions.md#L19-L38) loads a JavaScript or TypeScript factory. The [Bash event](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/packages/coding-agent/src/extensibility/extensions/types.ts#L1885-L1892) supplies input, not a reusable shell tree.

The fork does not import `@oh-my-pi/pi-natives`. Its [Rust approval analyzer](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/crates/shell/src/approval.rs#L22-L69) exposes literal arguments, selected `&&` chains and restriction segments. Segments are candidates for deny/prompt matching, not evidence that each operation is safe. They do not encode the complete relationships among pipes, loops, redirects and remote commands. See [OMP compound command policy](https://github.com/can1357/oh-my-pi/blob/e79d8af59aee0a1b441c2d7f725d0681f1780918/docs/approval-mode.md#L112-L121).

A host-specific analyzer belongs behind the shell analysis interface. It must not replace the separate policy, rule store or native tool execution. The [test and packaging guide](CONTRIBUTING.md) lists the checks for each module.
