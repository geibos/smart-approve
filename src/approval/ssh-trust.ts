import * as fs from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";

const ACCOUNT = /^[a-zA-Z0-9_][\w.-]*$/;
const LABEL = /^\w(?:[\w-]{0,61}\w)?$/;
const ALGORITHMS = /^[+^-]?[\w.@-]+(?:,[\w.@-]+)*$/;

function literalHost(host: string): boolean {
  return host.length <= 253 && host.split(".").every(label => LABEL.test(label));
}

export function explicitTarget(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const at = value.indexOf("@");
  return at > 0 && ACCOUNT.test(value.slice(0, at)) && literalHost(value.slice(at + 1));
}

function validPort(value: string): boolean {
  return /^[1-9]\d{0,4}$/.test(value) && Number(value) <= 65535;
}

function safeOwner(stat: fs.Stats): boolean {
  return stat.uid === process.getuid?.() && (stat.mode & 0o022) === 0;
}

// Missing config is distinct from a config whose contents cannot be trusted.
// Read on each decision, including for explicit accounts: ssh still applies it.
function configuration(accountHome: () => string): string | undefined {
  try {
    // OpenSSH obtains its home directory from the account, not from HOME.
    const home = accountHome();
    if (!home || !isAbsolute(home) || home !== process.env.HOME) return;
    const root = fs.lstatSync(home);
    if (!root.isDirectory() || !safeOwner(root)) return;
    const dir = join(home, ".ssh");
    const directory = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!directory) return "";
    if (!directory.isDirectory() || !safeOwner(directory)) return;
    const file = join(dir, "config");
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return "";
    if (!entry.isFile() || !safeOwner(entry)) return;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || !safeOwner(stat) || stat.size > 256 * 1024) return;
      return fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Fail closed without surfacing file paths or config contents.
    return;
  }
}

interface Route {
  named: boolean;
  user?: string;
  port?: number;
  hostname?: string;
  jump?: string;
}

function authOption(key: string, value: string): boolean {
  switch (key) {
    case "identityfile": return /^[~\w./+-]+$/.test(value);
    case "identitiesonly": return /^(yes|no)$/i.test(value);
    case "addkeystoagent": return /^(yes|no|ask|confirm|\d+[smhdw]?)$/i.test(value);
    case "preferredauthentications": return /^[\w-]+(?:,[\w-]+)*$/.test(value);
    case "pubkeyacceptedalgorithms": case "hostkeyalgorithms": return ALGORITHMS.test(value);
    default: return false;
  }
}

// Only literal Host declarations grant trust. Treat any pattern block as
// potentially active, allowing harmless authentication defaults but no routing.
function routeFor(host: string, lines: readonly string[]): Route | undefined {
  const route: Route = { named: false };
  const foldedHost = host.toLowerCase();
  let scope: "ambient" | "matched" | "other" = "ambient";
  for (const raw of lines) {
    if (/[\0\r]/.test(raw)) return;
    const hash = raw.indexOf("#");
    if (hash > 0 && !/[ \t]/.test(raw[hash - 1])) return;
    const text = hash < 0 ? raw : raw.slice(0, hash);
    if (/[^\t -~]|["'\\]/.test(text)) return;
    const line = text.trim();
    if (!line) continue;
    const parts = /^([a-zA-Z][a-zA-Z0-9]*)(?:\s*=\s*|\s+)(.+)$/.exec(line);
    if (!parts) return;
    const key = parts[1].toLowerCase();
    const value = parts[2];
    if (key === "include" || key === "match") return;
    if (key === "host") {
      const names = value.split(/\s+/);
      scope = "other";
      for (const name of names) {
        if (/[!*?]/.test(name)) {
          if (!/^!?[\w.*?-]+$/.test(name)) return;
          scope = "ambient";
        } else {
          if (!literalHost(name) || (name !== host && name.toLowerCase() === foldedHost)) return;
          if (name === host && scope !== "ambient") scope = "matched";
        }
      }
      if (scope === "matched") route.named = true;
      continue;
    }
    if (scope === "other" || authOption(key, value)) continue;
    if (scope !== "matched") return;
    // OpenSSH keeps the first value obtained, even across repeated Host blocks.
    switch (key) {
      case "user":
        if (!ACCOUNT.test(value)) return;
        route.user ??= value;
        break;
      case "port":
        if (!validPort(value)) return;
        route.port ??= Number(value);
        break;
      case "hostname":
        if (!literalHost(value)) return;
        route.hostname ??= value;
        break;
      case "proxyjump":
        if (route.jump !== undefined) return;
        route.jump = value;
        break;
      default: return;
    }
  }
  return route;
}

// A jump invokes ssh with its own configuration. Inspect its active blocks too,
// bounding chains (including cycles) without making jumps trusted destinations.
function safeJumps(jump: string, lines: readonly string[]): boolean {
  const pending = [jump];
  let remaining = 8;
  while (pending.length) {
    const chain = pending.pop()!;
    for (const hop of chain.split(",")) {
      if (--remaining < 0) return false;
      const parts = /^(?:([^@]+)@)?([^@:]+)(?::(\d+))?$/.exec(hop);
      if (!parts || (parts[1] && !ACCOUNT.test(parts[1])) || !literalHost(parts[2]) ||
          (parts[3] && !validPort(parts[3]))) return false;
      const route = routeFor(parts[2], lines);
      if (!route) return false;
      if (route.jump) pending.push(route.jump);
    }
  }
  return true;
}

/** Revalidate the same routing snapshot before consuming a deferred decision. */
export function bindSsh(
  destination: string, port: number | undefined, explicit: readonly string[], useConfig: boolean,
  accountHome: () => string = () => userInfo().homedir,
): (() => boolean) | undefined {
  const at = destination.indexOf("@");
  const user = at < 0 ? undefined : destination.slice(0, at);
  const host = destination.slice(at + 1);
  if (user === undefined ? !literalHost(host) : !explicitTarget(destination)) return;
  const exact = user !== undefined && explicit.includes(destination);
  if (!exact && !useConfig) return;
  const source = configuration(accountHome);
  if (source === undefined) return;
  const lines = source.split(/\r?\n/);
  const route = routeFor(host, lines);
  if (!route || (port !== undefined && port !== (route.port ?? 22))) return;
  if (route.jump && !safeJumps(route.jump, lines)) return;
  const named = useConfig && route.named && (user === undefined || user === route.user);
  const direct = exact && (route.port ?? 22) === 22 && !route.jump && (!route.hostname || route.hostname === host);
  if (named || direct) return () => configuration(accountHome) === source;
}
