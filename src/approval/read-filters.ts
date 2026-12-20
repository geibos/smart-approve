function bounded(value: string): boolean {
  return /^[1-9]\d{0,2}$/.test(value) && Number(value) <= 200;
}

function range(first: string, last?: string): boolean {
  return bounded(first) && (last === undefined || (bounded(last) && Number(first) <= Number(last)));
}

// Only literal indices, positive bounded slices and suffixes of known size.
function index(token: string): boolean {
  const slice = /^\[(\d{0,3}):(\d{1,3})\]$/.exec(token);
  if (slice) return range(slice[1] || "1", slice[2]) || (slice[1] === "0" && bounded(slice[2]));
  const offset = /^\[(\d{1,3})\]$/.exec(token) ?? /^\[-(\d{1,3}):?\]$/.exec(token);
  return token === "[0]" || (!!offset && bounded(offset[1]));
}

const field = /^\.[A-Za-z_]\w*$/;
const identifier = /^[A-Za-z_]\w*$/;

function jq(source: string): boolean {
  if (!source || source.length > 500) return false;
  // The final alternative retains *every* other non-space character. Unknown
  // syntax (including unmatched quotes and interpolation) must not disappear.
  const tokens = source.match(/"(?:[\p{L}\p{N}_ .,:/@!?=+|-]|\\[tn])*"|\.\.|\.[A-Za-z_]\w*|\[-?\d*(?::\d*)?\]|\w+|@\w+|[!<>=]=|\/\/|[^ ]/gu) ?? [];
  let pos = 0;
  let width = 1;
  let formatted = false;

  function peek(): string {
    return tokens[pos] ?? "";
  }

  function take(value: string): boolean {
    if (peek() !== value) return false;
    pos++;
    return true;
  }

  function text(): boolean {
    const token = peek();
    return token.length >= 2 && token.startsWith('"') && take(token);
  }

  function path(stream: boolean): boolean {
    const root = tokens[pos++] === ".";
    if (root && field.test(peek())) return false;
    take("?");
    while (true) {
      // Iterating in a predicate or object member could produce a Cartesian product.
      if (take("[]")) {
        if (!stream) return false;
      } else if (take("[")) {
        if (!text() || !take("]")) return false;
      } else if (field.test(peek()) || index(peek())) pos++;
      else return true;
      take("?");
    }
  }

  function projection(object: boolean, depth: number): boolean {
    let members = 0;
    do {
      members++;
      if (object) {
        if (identifier.test(peek())) pos++;
        else if (!text()) return false;
        if (!take(":")) continue;
      }
      if (!pipeline(!object, depth + 1)) return false;
    } while (take(","));
    // Bound repeated duplication such as [.,.] | [.,.] | ... even without
    // recursive functions or explicit generators.
    width *= members;
    return width <= 32 && take(object ? "}" : "]");
  }

  function atom(stream: boolean, depth: number): boolean {
    if (depth > 16) return false;
    const token = peek();
    if (token === "." || field.test(token)) return path(stream);
    if (take("[")) return projection(false, depth);
    if (take("{")) return projection(true, depth);
    if (take("(")) return pipeline(stream, depth + 1) && take(")");
    if (take("select") || take("map")) {
      return take("(") && pipeline(token === "map", depth + 1) && take(")");
    }
    if (stream && take("limit")) {
      if (!take("(") || !bounded(peek())) return false;
      pos++;
      return take(";") && pipeline(true, depth + 1) && take(")");
    }
    if (take("test")) {
      // No regex operators except a finite alternation of literal phrases.
      if (!take("(") || !/^"[\p{L}\p{N}_ -]{1,48}(?:\|[\p{L}\p{N}_ -]{1,48}){0,7}"$/u.test(peek())) return false;
      pos++;
      return (!take(";") || take('"i"')) && take(")");
    }
    if (take("split")) {
      if (!take("(") || peek() === '""' || !text() || !take(")")) return false;
      return !take("[]") || stream;
    }
    if (take("join") || take("contains") || take("startswith") || take("endswith")) {
      return take("(") && text() && take(")");
    }
    if (take("@tsv")) {
      if (formatted) return false;
      formatted = true;
      return true;
    }
    return text() || (/^(?:keys|length|not|true|false|null|0|[1-9]\d{0,9})$/.test(token) && take(token));
  }

  function pipeline(stream: boolean, depth: number): boolean {
    do {
      if (!atom(stream, depth)) return false;
      do {
        if (/^(?:==|!=|<=|>=|<|>)$/.test(peek())) {
          pos++;
          if (!atom(false, depth)) return false;
        }
        if (!take("and") && !take("or") && !take("//")) break;
        if (!atom(false, depth)) return false;
      } while (true);
    } while (take("|"));
    return true;
  }

  if (!pipeline(true, 0)) return false;
  let outputs = 1;
  while (take(",")) {
    if (++outputs > 8 || outputs * width > 32 || !field.test(peek()) || !path(false)) return false;
  }
  return pos === tokens.length;
}

function cut(argv: readonly string[]): boolean {
  let pos = 1;
  const delimiter = argv[pos]?.startsWith("-d");
  if (delimiter) {
    const option = argv[pos++];
    if (!/^[ ,:;|=]$/.test(option === "-d" ? argv[pos++] : option.slice(2))) return false;
  }
  const option = argv[pos++];
  if (!option || !(delimiter ? /^-f/ : /^-[cf]/).test(option)) return false;
  const list = option.length === 2 ? argv[pos++] : option.slice(2);
  if (!list || pos !== argv.length || list.length > 64) return false;
  for (const item of list.split(",")) {
    const fields = /^(\d{1,3})(?:-(\d{1,3}))?$/.exec(item);
    if (!fields || !range(fields[1], fields[2])) return false;
  }
  return true;
}

/** Only for literal argv downstream of a separately approved producer. */
export function readFilter(argv: readonly string[]): boolean {
  const count = argv.length;
  if (!count || count > 7) return false;
  const [command, flag, value] = argv;
  const last = argv[count - 1];
  switch (command) {
    case "jq":
      for (let i = 1; i < count - 1; i++) if (!/^-[rcesM]{1,5}$/.test(argv[i])) return false;
      return count >= 2 && jq(last);
    case "head": case "tail":
      return count === 1 || (count === 2 && /^-n?\d{1,3}$/.test(flag) && bounded(flag.slice(flag.startsWith("-n") ? 2 : 1))) ||
        (count === 3 && flag === "-n" && bounded(value));
    case "wc": return count === 1 || (count === 2 && /^-[lwc]{1,3}$/.test(flag));
    case "sort": return count === 1 || (count === 2 && /^-[nrfu]{1,4}$/.test(flag));
    case "uniq": return count === 1 || (count === 2 && /^-[icdu]{1,4}$/.test(flag));
    case "grep":
      if (count !== 2 && !(count === 3 && /^-[iFvcnE]{1,5}$/.test(flag))) return false;
      if (count === 3 && flag.includes("E")) {
        return !flag.includes("F") && last.length <= 128 && /^\w[\w .-]*(?:\|\w[\w .-]*){0,7}$/.test(last);
      }
      return /^\w[\w .-]{0,127}$/.test(last);
    case "cut": return cut(argv);
    case "sed": {
      if (count !== 3 || flag !== "-n") return false;
      const lines = /^(\d{1,3})(?:,(\d{1,3}))?p$/.exec(value);
      return !!lines && range(lines[1], lines[2]);
    }
    case "awk":
      return count === 2 && flag.length <= 128 && /^\{ *print +\$(?:\d{1,2}|NF)(?: *, *\$(?:\d{1,2}|NF)){0,9} *\}$/.test(flag);
    default: return false;
  }
}
