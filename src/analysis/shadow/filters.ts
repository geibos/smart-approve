import type { Classification } from "./model";

type Argv = readonly string[];
const UNKNOWN: Classification = { family: "other", effect: "unknown" };
const PROGRAM: Classification = { family: "other", effect: "execute" };

// Only static file operands. In particular, a later option may still be parsed
// as an option by the tool, and awk can interpret name=value as an assignment.
function inputs(argv: Argv, start: number): Classification {
  let file = false;
  for (let i = start; i < argv.length; i++) {
    const path = argv[i];
    if (path === "-") continue;
    if (!/^[\w./][\w./-]*$/.test(path) || path.endsWith("/") || /(?:^|\/)\.\.?$/.test(path)) return UNKNOWN;
    file = true;
  }
  return file ? { family: "local", effect: "read", context: "path" } : { family: "stdin", effect: "filter" };
}

function search(argv: Argv): Classification {
  // rg -E takes an encoding, unlike grep -E. Never infer arity from a shared
  // option name. A final -e in a cluster consumes the next word, even "--".
  const options = argv[0] === "grep" ? /^-[inEvFowxcq]*e?$/ : /^-[invFowxcq]*e?$/;
  let explicit = false;
  let extended = false, fixed = false;
  let i = 1;
  while (i < argv.length && argv[i].startsWith("-") && argv[i] !== "-") {
    const arg = argv[i++];
    if (arg === "--") break;
    if (!options.test(arg)) return UNKNOWN;
    extended ||= arg.includes("E");
    fixed ||= arg.includes("F");
    if (extended && fixed) return UNKNOWN;
    if (!arg.endsWith("e")) continue;
    if (i === argv.length) return UNKNOWN;
    explicit = true;
    i++;
  }
  if (!explicit) {
    if (i === argv.length) return UNKNOWN;
    i++;
  }
  return inputs(argv, i);
}

// Only compare a field with a literal. Exclude interpolation and nested calls.
const PROJECTION = /^\.(?:[A-Za-z_]\w*|\[\d{0,6}\])(?:\.[A-Za-z_]\w*|\[\d{0,6}\])*$/;
const SELECT = /^select\( *\.[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)* *(?:==|!=) *(?:true|false|null|0|[1-9]\d{0,15}|"[\w .-]*") *\)$/;

function jq(argv: Argv): Classification {
  let i = 1;
  while (i < argv.length && /^-[rce]+$/.test(argv[i])) i++;
  if (i === argv.length) return UNKNOWN;
  for (const part of argv[i++].split("|")) {
    const path = part.trim();
    if (path !== "." && !PROJECTION.test(path) && !SELECT.test(path)) return PROGRAM;
  }
  return inputs(argv, i);
}

function sed(argv: Argv): Classification {
  const quiet = argv[1] === "-n";
  const i = quiet ? 2 : 1;
  const program = argv[i];
  if (!program) return UNKNOWN;
  const valid = quiet ? /^[1-9]\d{0,5}(?:,[1-9]\d{0,5})?p$/.test(program)
    : /^s\/[\w -]+\/[\w -]*\/g?$/.test(program);
  return valid ? inputs(argv, i + 1) : PROGRAM;
}

function awk(argv: Argv): Classification {
  let i = 1;
  if (argv[i] === "-F" && /^[,:; ]$/.test(argv[i + 1])) i += 2;
  else if (/^-F[,:; ]$/.test(argv[i])) i++;
  if (i === argv.length) return UNKNOWN;
  if (!/^\{ *print *\$\d{1,4}(?: *, *\$\d{1,4})* *\}$/.test(argv[i])) return PROGRAM;
  return inputs(argv, i + 1);
}

function classify(argv: Argv): Classification {
  // Match the shadow review budget before splitting or matching any program.
  let size = 0;
  for (const word of argv) {
    size += word.length + 1;
    if (size > 512 || /[\0\r\n]/.test(word)) return UNKNOWN;
  }
  switch (argv[0]) {
    case "grep": case "rg": return search(argv);
    case "jq": return jq(argv);
    case "sed": return sed(argv);
    case "awk": return awk(argv);
    default: return UNKNOWN;
  }
}

/** Diagnostic shape only. In particular, rg may depend on configuration and input origin. */
export function classifyFilter(argv: Argv): Classification {
  const result = classify(argv);
  return argv[0] === "grep" ? result : { ...result, restricted: true };
}
