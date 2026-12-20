export type Diagnostic = "read" | "sudo-docker";

const target = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const status = /^\{\{\.State\.(?:Status|Running|Health\.Status)\}\}$/;
const listing = /^\{\{\.(?:ID|Names|Status|State|Image|Ports)\}\}(?: \{\{\.(?:ID|Names|Status|State|Image|Ports)\}\}){0,4}$/;

function bounded(value: string): boolean {
  return /^[1-9]\d{0,2}$/.test(value) && Number(value) <= 200;
}

function docker(words: string[], at: number, elevated: boolean): boolean {
  const length = words.length - at;
  const option = words[at + 1];
  const value = words[at + 2];
  const last = words[words.length - 1];
  switch (words[at]) {
    case "ps": {
      let i = at + 1;
      if (/^-(?:a|q|aq|qa|-all|-quiet)$/.test(words[i])) i++;
      if (words[i] === "--filter") {
        const filter = words[i + 1];
        if (!filter?.startsWith("name=") || !target.test(filter.slice(5))) return false;
        i += 2;
      }
      return i === words.length || (i + 2 === words.length && words[i] === "--format" && listing.test(last));
    }
    case "image":
      // A local image identity only: no registry lookup, manifest, labels or environment.
      return length === 5 && option === "inspect" && /^[\w][\w.-]{0,127}(?::[\w][\w.-]{0,127})?$/.test(value) &&
        words[at + 3] === "--format" && last === "{{.Id}}";
    case "inspect":
      return length === 4 && (((option === "-f" || option === "--format") && status.test(value) && target.test(last)) ||
        (target.test(option) && (value === "-f" || value === "--format") && status.test(last)));
    case "logs": {
      if (length !== 3 && length !== 4) return false;
      const firstTarget = target.test(option);
      if (!firstTarget && !target.test(last)) return false;
      const flag = firstTarget ? value : option;
      if (length === 3) return flag.startsWith("--tail=") && bounded(flag.slice(7));
      return (flag === "--tail" || flag === "-n") && bounded(firstTarget ? last : value);
    }
    case "stats":
      return !elevated && option === "--no-stream" && (length === 2 || (length === 3 && target.test(value)));
    default: return false;
  }
}

function journal(words: string[]): boolean {
  let noPager = false;
  let lines = false;
  let unit = false;
  for (let i = 1; i < words.length; i++) {
    const flag = words[i];
    if (!noPager && flag === "--no-pager") noPager = true;
    else if (!unit && (flag === "-u" || flag === "--unit")) {
      if (++i === words.length || !target.test(words[i])) return false;
      unit = true;
    } else if (!lines && (flag === "-n" || flag === "--lines")) {
      if (++i === words.length || !bounded(words[i])) return false;
      lines = true;
    } else if (!lines && flag.startsWith("--lines=") && bounded(flag.slice(8))) lines = true;
    else return false;
  }
  return noPager && lines;
}

function metadata(words: string[]): boolean {
  const [command, flag, value] = words;
  switch (command) {
    case "uptime": case "hostname": case "whoami": case "pwd": case "date": return words.length === 1;
    case "id": return words.length === 1 || (words.length === 2 && /^-(?:u|g|G|un|gn)$/.test(flag));
    case "uname": return words.length === 1 || (words.length === 2 && /^-[asnrmv]$/.test(flag));
    case "df": return words.length === 1 || (words.length === 2 && /^-(?:h|i|k|hT)$/.test(flag));
    case "free": return words.length === 1 || (words.length === 2 && /^-[hmg]$/.test(flag));
    case "journalctl": return journal(words);
    case "systemctl":
      if (flag === "status") return words.length === 4 && value === "--no-pager" && target.test(words[3]);
      return words.length === 3 && (flag === "is-active" || flag === "is-enabled") && target.test(value);
    default: return false;
  }
}

export function diagnosticSource(words: string[], sudoDocker: boolean): Diagnostic | undefined {
  if (words[0] === "sudo") {
    const at = words[1] === "-n" ? 2 : 1;
    if (sudoDocker && words[at] === "docker" && docker(words, at + 1, true)) return "sudo-docker";
  } else if (words[0] === "docker" ? docker(words, 1, false) : metadata(words)) return "read";
}
