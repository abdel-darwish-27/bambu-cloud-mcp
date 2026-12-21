import { isIPv4, isIPv6 } from "net";
import * as dns from "dns";

const LOCAL_SUFFIXES = [".local", ".lan", ".home.arpa", ".internal"];

function localV4(s: string): boolean {
  const [a, b] = s.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

function localV6(s: string): boolean {
  if (s.includes("%")) return false;
  // IPv4-mapped, dotted form (::ffff:a.b.c.d) or hex form (::ffff:xxxx:xxxx)
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(s);
  if (dotted) return isIPv4(dotted[1]) && localV4(dotted[1]);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(s);
  if (hex) {
    const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16);
    return localV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  const first = parseInt(s.split(":")[0] || "0", 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

const BRACKETED = /^\[(.*)\]$/;

function isLocalIp(addr: string): boolean {
  return isIPv4(addr) ? localV4(addr) : isIPv6(addr) && localV6(addr);
}

/** Strips brackets from a bracketed IPv6 literal; anything else is returned unchanged. */
export function normalizePrinterHost(host: string): string {
  const m = BRACKETED.exec(host);
  return m && isIPv6(m[1]) ? m[1] : host;
}

function hostProblem(host: string): string | null {
  if (/\s/.test(host)) return `host '${host.trim()}' must not contain whitespace`;
  if (host.startsWith("[") || host.endsWith("]")) {
    const m = BRACKETED.exec(host);
    if (!m || !isIPv6(m[1])) return `host '${host}': brackets are only allowed around an IPv6 address`;
  }
  const h = normalizePrinterHost(host);
  if (isIPv4(h)) return localV4(h) ? null : `host ${host} is not a local IPv4 address`;
  if (isIPv6(h)) return localV6(h) ? null : `host ${host} is not a local IPv6 address`;
  const lower = h.toLowerCase();
  const labels = lower.split(".");
  if (labels.every((l) => /^[a-z0-9-]{1,63}$/.test(l)) && LOCAL_SUFFIXES.some((s) => lower.endsWith(s)) &&
    labels.length >= 2) return null;
  return `host '${host}' must be a local address (private IP, or a .local/.lan/.home.arpa/.internal name). Set BAMBU_ALLOW_ANY_PRINTER_HOST=1 to allow other hosts.`;
}

type Lookup = (host: string, opts: { all: true }) => Promise<{ address: string }[]>;

/** For a hostname (not an IP literal): every resolved address must be local. A failed or empty lookup is allowed unless strict. */
export async function hostResolvesLocal(
  host: string,
  lookup: Lookup = dns.promises.lookup as Lookup,
  strict = false,
): Promise<string | null> {
  if (isIPv4(host) || isIPv6(host)) return null;
  let addrs: { address: string }[] = [];
  try {
    addrs = await lookup(host, { all: true });
  } catch {
    // fall through
  }
  // lenient (saving): offline printer is unverified, not refused; strict (connecting): refused
  if (addrs.length === 0) return strict ? `could not resolve ${host}` : null;
  const bad = addrs.find((a) => !isLocalIp(a.address));
  return bad ? `${host} resolves to ${bad.address}, which is not a local address` : null;
}

/** Returns null when the entry is acceptable, otherwise a one-line reason. */
export function printerEntryProblem(
  p: { host: string; accessCode: string; serialNumber: string; id?: string },
  env: Record<string, string | undefined> = process.env,
): string | null {
  const e = p as unknown as Record<string, unknown> | null;
  for (const f of ["id", "host", "accessCode", "serialNumber"])
    if (typeof e?.[f] !== "string") return `missing or invalid ${f}`;
  if (env.BAMBU_ALLOW_ANY_PRINTER_HOST !== "1") {
    const hp = hostProblem(p.host);
    if (hp) return hp;
  }
  if (!/^[A-Za-z0-9]{1,64}$/.test(p.accessCode)) return "access code must be 1-64 letters or digits";
  if (!/^[A-Za-z0-9]{8,32}$/.test(p.serialNumber)) return "serial number must be 8-32 letters or digits";
  return null;
}

/** add_printer pre-flight: returns a refusal message, or null to go ahead. */
export async function addPrinterProblem(
  p: { id: string; host: string; accessCode: string; serialNumber: string; replace?: boolean },
  existingIds: string[],
  env: Record<string, string | undefined> = process.env,
  lookup?: Lookup,
): Promise<string | null> {
  const problem = printerEntryProblem(p, env);
  if (problem) return problem;
  if (env.BAMBU_ALLOW_ANY_PRINTER_HOST !== "1") {
    const dnsProblem = await hostResolvesLocal(normalizePrinterHost(p.host), lookup);
    if (dnsProblem) return dnsProblem;
  }
  if (p.replace !== true && existingIds.includes(p.id))
    return `Printer id '${p.id}' already exists. Pass replace: true to change it.`;
  return null;
}

/** Startup filter: drops invalid saved entries (logging why) without touching the file. */
export function validPrinters<T extends { id: string; host: string; accessCode: string; serialNumber: string } | null>(
  printers: T[],
  log: (msg: string) => void = console.error,
): T[] {
  return printers.filter((p) => {
    const problem = printerEntryProblem(p as any);
    if (problem) log(`Skipping printer ${p?.id}: ${problem}`);
    return !problem;
  });
}

/** reconnect_printer guard: null when a saved entry may be connected. */
export function reconnectProblem(p: { id: string; host: string; accessCode: string; serialNumber: string }): string | null {
  const problem = printerEntryProblem(p);
  return problem ? `Printer ${p?.id} has an invalid saved entry: ${problem}` : null;
}

/** Run right before every connect: a name must resolve, and only to local addresses. Null when OK. */
export async function connectProblem(
  host: string,
  env: Record<string, string | undefined> = process.env,
  lookup?: Lookup,
): Promise<string | null> {
  if (env.BAMBU_ALLOW_ANY_PRINTER_HOST === "1") return null;
  return hostResolvesLocal(normalizePrinterHost(host), lookup, true);
}
