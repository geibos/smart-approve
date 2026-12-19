/** Offsets are UTF-16 indices in the containing shell body, not the outer SSH command. */
export interface Operation {
  readonly kind: "list" | "pipeline" | "conditional" | "command" | "ssh" | "compound" | "opaque";
  readonly start: number;
  readonly end: number;
  readonly children: readonly Operation[];
  /** Operator between each pair of consecutive children, in source order. */
  readonly operators?: readonly string[];
  /** Literal words only. Never substitute an empty string for an unresolved word. */
  readonly argv?: readonly string[];
  /** Dynamic commands only: holes keep their positions. Not a runtime argv. */
  readonly partialArgv?: readonly (string | undefined)[];
  /** Positions of quoted substitutions that preserve a single operand, not its value. */
  readonly quotedHoles?: readonly number[];
  /** Children belonging to shell substitutions, not a remote script or a list. */
  readonly substitutions?: number;
  /** A standalone assignment affects later commands; an environment prefix does not. */
  readonly assignment?: true;
  /** Evidence local to a shell body. Neither names nor values belong in reports. */
  readonly scalar?: { readonly name: string; readonly value: string };
  readonly scalarRefs?: readonly { readonly index: number; readonly name: string }[];
  /** Derived argv retains the original holes, positions and uncertainty. */
  readonly resolvedWords?: number;
  readonly subshell?: true;
  readonly redirects?: readonly { readonly operator: string; readonly target?: string }[];
  readonly issue?: "syntax" | "limit" | "dynamic" | "control" | "target" | "unsupported";
}

export type Effect = "metadata" | "read" | "filter" | "network" | "write" | "state" | "execute" | "privilege" | "destructive" | "unknown";

export type Family = "local" | "stdin" | "git" | "docker" | "journal" | "kubernetes" | "gitlab" | "ssh" | "other";

export interface Classification {
  readonly effect: Effect;
  readonly family: Family;
  /** A known effect can still depend on an implicit origin or a file operand. */
  readonly context?: "origin" | "path";
  /** An upstream review rule still applies, even for a recognized form. */
  readonly restricted?: boolean;
}
