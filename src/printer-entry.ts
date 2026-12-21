import { isIPv4, isIPv6 } from "net";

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

function hostProblem(host: string): string | null {
  const h = host.trim().replace(/^\[(.*)\]$/, "$1");
  if (isIPv4(h)) return localV4(h) ? null : `host ${host} is not a local IPv4 address`;
  if (isIPv6(h)) return localV6(h) ? null : `host ${host} is not a local IPv6 address`;
  const lower = h.toLowerCase();
  const labels = lower.split(".");
  if (labels.every((l) => /^[a-z0-9-]{1,63}$/.test(l)) && LOCAL_SUFFIXES.some((s) => lower.endsWith(s)) &&
    labels.length >= 2) return null;
  return `host '${host}' must be a local address (private IP, or a .local/.lan/.home.arpa/.internal name). Set BAMBU_ALLOW_ANY_PRINTER_HOST=1 to allow other hosts.`;
}

/** Returns null when the entry is acceptable, otherwise a one-line reason. */
export function printerEntryProblem(
  p: { host: string; accessCode: string; serialNumber: string },
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (env.BAMBU_ALLOW_ANY_PRINTER_HOST !== "1") {
    const hp = hostProblem(p.host);
    if (hp) return hp;
  }
  if (!/^[A-Za-z0-9]{1,64}$/.test(p.accessCode)) return "access code must be 1-64 letters or digits";
  if (!/^[A-Za-z0-9]{8,32}$/.test(p.serialNumber)) return "serial number must be 8-32 letters or digits";
  return null;
}
