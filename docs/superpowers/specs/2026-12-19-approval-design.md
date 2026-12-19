# Smart Approve: target architecture for compound commands

**Design for review. No runtime changes.** Start with the [requirements, scenarios and release gates](2026-12-19-approval-requirements.md). The [current architecture](../../../ARCHITECTURE.md) describes what runs today. This proposal concerns shell approval; Eval, direct file tools and service routing retain their existing protections.

## Approaches

| Approach | Benefit | Cost and decision |
| --- | --- | --- |
| Wait for the OMP syntax interface before building a TypeScript policy engine | Reuse the host grammar without committing the fork to an unstable interface. | Not required for local analysis. Keep upstream API work separate. |
| Build an operation tree around unbash now, then adapt OMP later | Measure coverage without depending on a host release. | Chosen for shadow analysis on the [maintainer's baseline](https://github.com/mentalfl0w/smart-approve/issues/21#issuecomment-7865681966). Parser disagreements must remain explicit before changing decisions. |
| Publish an AST on every approval result or move policy into Rust | One native entry point. | Rejected. Unrequested serialization adds work and couples host syntax to plugin-specific trust decisions. |

The extension stays in TypeScript and supports OMP and Pi. Do not build a second native parser, require a helper process, change host approval semantics or treat syntax as a sandbox. Faster parsing is a hypothesis. Measure the cost of conversion, matching and reviewer calls as well as the parser.

## Host contract to discuss

OMP already has [syntax parsing and serialization](https://github.com/can1357/oh-my-pi/blob/8894f6f8e14a056e48b35d0c8d3dd7067f8b2cb2/crates/shell/src/bash/syntax/mod.rs) and a [structured syntax schema](https://github.com/can1357/oh-my-pi/blob/8894f6f8e14a056e48b35d0c8d3dd7067f8b2cb2/crates/shell/src/bash/syntax/json.rs#L113-L168). The [approval binding](https://github.com/can1357/oh-my-pi/blob/8894f6f8e14a056e48b35d0c8d3dd7067f8b2cb2/crates/natives/src/shell.rs#L283-L320) exposes a narrower classification. Flat restriction segments cannot establish that an entire pipeline is covered. [OMP #21488](https://github.com/can1357/oh-my-pi/issues/21488) overlaps with this need.

Discuss an opt-in public, parse-only interface backed by the existing shell parser. Ask for a versioned tree or equivalent structured operations, dialect, UTF-16 source ranges for JavaScript, literal and dynamic word parts, lists, operators, nesting, redirects and explicit unsupported or opaque regions. Parsing must not execute, expand shell input or contact a remote system. Preserve the existing approval API and its default cost. A new parse function alone does not eliminate parsing across the host and plugin. Sharing the host result requires a lazy handle bound to the exact effective input and dialect, invalidated after rewrites.

Do not rely on private package paths. Detect host capabilities and schema versions. Pi and older OMP installations keep the supported TypeScript parser for syntax it can establish. Unsupported dialects and opaque regions have no speculative conversion to Bash. If the host offers only command segments, use them as additional restriction evidence, not as a complete tree.

## One operation tree per effective call

```mermaid
flowchart TD
    Input[Host adapter: effective call and task context] --> Syntax[Syntax adapter]
    Syntax --> Tree[Operation tree with data and control edges]
    Tree --> Facts[Node effects and unresolved facts]
    Catalog[One versioned catalogue] --> Facts
    Facts --> Coverage[Whole-call coverage]
    Grants[Personal settings and confirmed grants] --> Coverage
    Coverage --> Decision[Decision policy]
    Decision --> Local[Local approval or block]
    Decision --> Review[Bounded intent review or explanation]
    Decision --> Split[Request new submission]
    Review --> UI[Decision or human prompt]
    Decision --> UI
```

The host alone executes a call. The extension never evaluates a shell fragment to discover its meaning. Reuse one immutable analysis object for risk detection, grant matching, explanations and diagnostics. Parse each distinct shell body once per selected backend per call. A literal SSH command is a new body with its own execution context and dialect, not local arguments to the inner command. Preserve the connection between remote stdout and local consumers. Unknown remote grammar, startup behavior that affects a decision, or an unresolved target prevents automatic coverage of that action.

| Layer | Contract and ownership |
| --- | --- |
| Host adapter | Snapshot effective input, tool, cwd, execution options, dialect and trusted task evidence. Discard the decision if any relevant input changes. Keep the original call for the host. |
| Syntax adapter | Produce a root, ordered children, stable within-call node IDs, source ranges, word parts, assignments, redirects, substitutions and opaque spans. Preserve `;`, pipes, `&&`, `\|\|`, background execution, groups and nested control flow. Keep byte offsets distinct from UTF-16. |
| Operation tree | Link syntax to execution context, target, command identity, literal argv or unresolved arguments, stdin, stdout, stderr and control dependencies. Model changing cwd, shell state, wrappers and local versus remote execution. Record unknowns explicitly. |
| Classifier | Attach zero or more effects: metadata read, content read, stream transform, file write, state change, network transfer, code execution, privilege change or destructive action. Include resource, destination, evidence and uncertainty. A read can also disclose data. |
| Coverage | Match grants and trusted categories to effects, then prove that edges, order, data exposure and bounds are covered. Report uncovered nodes and the first decisive reason without losing secondary reasons. |
| Decision | Return an outcome, evidence, optional explanation and any human-visible scope. No classifier, model, diagnostic collector or suggestion may persist a grant. |

### Trust and task identity

Use only authenticated user instructions and personal settings as sources of authority. Bind temporary target additions and requested changes to the originating task. Prefer host-provided task identity; if unavailable, confine inferred additions to the current direct user request and its tool turns. Expire them on the next user request, session change or loss of provenance. Ask if a quoted address cannot be distinguished from a target. An extension cannot establish provenance merely by reading agent-generated text.

Match the effective endpoint and authority, including user, destination, port, relevant routing and execution options. Reject implicit changes of identity, command interpretation or forwarding from category reuse. Never let a project alter the trusted executable search path or add a destination. If a backend cannot prove these facts, retain the uncertainty rather than asserting a resolved identity. Global rules apply across projects only when the selected target and operation scopes match. A fixed-host grant never becomes a fleet grant through composition.

### Permission versus intent

[Claude Code Auto](https://code.claude.com/docs/en/permission-modes#approvals-you-state-in-conversation) distinguishes one-time approval from standing permission. Its [conversation boundaries](https://code.claude.com/docs/en/permission-modes#boundaries-you-state-in-conversation) depend on the transcript available to the classifier. Here, a standing grant cannot supply a missing task objective. Check task compatibility before every fast path. Necessary supporting steps need not be named word for word, but new side effects require the corresponding requested outcome. An old rollout grant does not turn a log inspection into a rollout. If user evidence is lost, never reconstruct authority from the agent's summary. A task restriction remains binding until the user lifts it or its stated scope expires.

## One catalogue, multiple sources

The first catalogue review covers all of the sources below together. These are candidate rules and counterexamples, not independent permission lists. No upstream source can enable an operation on its own.

| Source | Import or evaluate | Boundary to test |
| --- | --- | --- |
| [OpenClaw](https://github.com/openclaw/openclaw/blob/a05f2cf174d3cfd347633f213d8ec741e6e74ce0/src/infra/exec-safe-bin-policy.ts) | Executable identity, argument arity and stdin forms of `cut`, `uniq`, `head`, `tail`, `tr`, `wc`. | A file operand, output file, follow mode, extra input or substituted binary changes the effect. |
| [VS Code defaults](https://github.com/microsoft/vscode/blob/efda38e70c05a91a89e6d8261990aa2463b935bd/src/vs/platform/terminal/common/autoApprove/defaultAutoApproveRules.ts) and [Git rules](https://github.com/microsoft/vscode/blob/efda38e70c05a91a89e6d8261990aa2463b935bd/src/vs/platform/terminal/common/autoApprove/gitAutoApproveRules.ts) | Review positive subcommands alongside the [negative rules already ported](../../../THIRD_PARTY_NOTICES.md). | External helpers, pagers, config injection, write flags, redirection and interpreter options must not inherit a read grant. |
| [OMP policy](https://github.com/can1357/oh-my-pi/blob/8894f6f8e14a056e48b35d0c8d3dd7067f8b2cb2/packages/coding-agent/src/tools/bash-approval-policy.ts) | Shell state changes, nested execution and restrictions. | An allow for one segment cannot absorb its neighbor. Host restrictions remain authoritative. |
| [Smart Approve 3.1](https://github.com/mentalfl0w/smart-approve/blob/8be849cb9cb2734f3ec40a8312833ea95e4ab52e/src/approval/semantic-scope.ts) | Local parameter checks and fixed command shapes. | Compare mode behavior separately. Sharing confirmed scopes across modes is a proposed change, not a 3.1 guarantee. |
| [Compound Bash](https://github.com/gwatts/claude-compound-bash/blob/b7fa27860b55c577d544d2555e641f13a25285b9/internal/parser/parser.go#L68-L178) and [pre-tool hook](https://github.com/mikebrits/claude-code-pretool-use-hook) | Nested-command, redirect and subcommand counterexamples. | Keep the host parser; compare semantics rather than importing another grammar. |
| [Readonly classifier](https://github.com/sumit-nathany/claude-code-readonly-classifier) | Independently derive cases for loops and substitutions. | No source copying without verified licensing. |

Each catalogue entry records its source revision, license, category, executable and subcommand, argument grammar, effect constraints, exclusions, and positive and negative examples. Pin and review sources before porting code; retain notices. Start with constrained stdin forms, local metadata and Git reads, SSH diagnostics, Docker, journal queries, Kubernetes reads and fixed-origin GitLab queries. Treat `jq` as an interpreter. A literal reviewed projection in an approved workflow is distinct from trusting arbitrary programs, modules or file inputs. An upstream exclusion from a positive list does not erase an explicit deny.

Resolve conflicts conservatively. A host prohibition or personal deny wins. A forced prompt cannot become a local allow. A rejected catalogue match only removes that candidate; it is not necessarily a prohibition. Unknown effects never become harmless because another source recognizes the executable. Personal settings enable categories and can narrow them. A reviewed grant may cover a specific otherwise uncatalogued form only when the engine can still establish its effect and honor hard restrictions.

## Decision procedure

1. Apply host constraints, prohibitions, personal limits and task restrictions before any grant. A personal limit restricts all matching grants; an additional saved permission is additive. Reject an unrelated action without inviting approval. Honor forced prompts. Establish syntax and effect completeness. On material uncertainty, explain and ask; block when consent is unavailable. Do not fall through to a positive intent verdict.
2. Match exact human grants in context, including critical grants. Require the original effective action, identity and context. No wildcard, composition or learned broadening for a critical grant. A new critical operation needs a person. Mark routine maintenance as requiring current intent review even when exact or workflow coverage exists. No local return in steps 2–4 may skip that requirement.
3. Check deterministic whole-workflow grants, then category coverage. For a bounded slot, match the entire shape except the explicitly typed parameter. For count bounds accept only canonical decimal integers within the inclusive range. Check every step, edge, sink and context. Shorter commands can disclose more data.
4. Allow opt-in composition only for independently covered reads in one context with no shared mutable state or data dependency. A pipe needs whole-flow evidence. A verified stdin filter may be covered by the catalogue. Independent read plus uncovered write returns a request for separate submissions, not authorization. Dependent mixed operations stay whole and require a prompt unless fully covered.
5. For a locally bounded action requiring intent, use one reviewer request for the whole call in `auto`. The reviewer can confirm or decline intent, never add targets, waive a limit or override a prohibition. A response with `depends` can request one simpler submission. A second ambiguous decision goes to the user. A negative model verdict on an otherwise eligible action follows `autoAskOnDeny`: ask once if enabled and interactive UI is available, otherwise block. Never retry a refusal. In `interactive`, maintenance and uncovered actions require human consent.
6. Bind the resubmission allowance to the original task and action, not the command string. Share one allowance across split and simplification requests for the same action. If the host cannot correlate them, ask rather than loop. Independently verify every newly submitted call. Surface a local explanation if the reviewer fails. Record decision reasons and grant provenance, not raw transcripts.

## Six delivery stages

Start with TypeScript on `294845e` and compare against the separate 3.2 draft. Stage 2 runs independently when the host contract is available; it does not block stages 3–5. Discuss the native API in [Discord](https://discord.com/channels/1465833614603325562/1465867712000692459/1583807646161571841) before an OMP implementation. No installation, public OMP submission or policy switch follows automatically from approval of shadow analysis.

1. **One operation representation.** Implement adapters and the immutable tree. Preserve the live decision path. Verify source ranges with Unicode, nested SSH, loops, pipelines, redirects, conditionals and opaque regions. Count parser invocations per body and backend.
2. **Shadow the native analysis.** Run both adapters on the same effective input without acting on the candidate result. Compare supported structures, targets, operators and uncertainty. Label missing native fields as unavailable rather than comparing flat segment counts as if they were nodes. Include missing/old bindings, Pi and dialect differences. Measure conversion and allocation cost separately.
3. **Build the reviewed catalogue.** Record adoption, narrowing or exclusion for each candidate family above. Include counterexamples and provenance. Keep categories disabled for live decisions during this work. No network-based rule updates.
4. **Classify nodes in shadow.** Derive effects, coverage and expected decisions for A1–A14. Shadow results cannot prompt, resubmit, write grants, authorize, contact a model or change execution. Reuse recorded reviewer evidence only when applicable; otherwise label the outcome as requiring review.
5. **Replay and measure.** Use synthetic fixtures plus locally retained, authorized task traces. Replay as data, never execute commands. Freeze task labels before comparing results. Retain task boundaries, actual prompt events, outcomes and grant state; redact identifiers consistently. A call-only corpus measures eligibility, not saved prompts. Report unknown outcomes separately. Do not declare the release gates met if missing evidence could change the result.
6. **Decide whether to enable.** Present the [release gates](2026-12-19-approval-requirements.md#release-gates), regressions and remaining uncertainties to the operator. Require a separate explicit opt-in. Keep the previous decision path available for rollback; no destructive grant migration or silent reinterpretation of older grants.

Implementation choices left to the builder: internal TypeScript types, visitor layout, comparison storage and test runner. The public binding name, schema, lifecycle and version negotiation belong to the OMP discussion. Do not assume a particular shape until that discussion concludes.
