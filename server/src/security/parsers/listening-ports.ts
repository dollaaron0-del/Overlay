import type { Finding } from "@overlay/shared";

interface ListenLine {
  proto: string;
  localAddress: string;
  localPort: string;
  process?: string;
}

function parseLocalAddress(field: string): { host: string; port: string } | null {
  const bracketMatch = /^\[(.+)\]:(\d+)$/.exec(field);
  if (bracketMatch) return { host: bracketMatch[1], port: bracketMatch[2] };
  const simpleMatch = /^(.*):(\d+)$/.exec(field);
  if (simpleMatch) return { host: simpleMatch[1], port: simpleMatch[2] };
  return null;
}

function extractProcessName(line: string): string | undefined {
  const match = /users:\(\("([^"]+)"/.exec(line);
  return match?.[1];
}

function parseListenLines(ssOutput: string): ListenLine[] {
  const lines: ListenLine[] = [];
  for (const rawLine of ssOutput.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("Netid")) continue;

    const fields = line.split(/\s+/);
    const [proto, state, , , localAddrPort] = fields;
    if (!proto || !localAddrPort) continue;
    const isListening = (proto === "tcp" && state === "LISTEN") || (proto === "udp" && state === "UNCONN");
    if (!isListening) continue;

    const parsedAddr = parseLocalAddress(localAddrPort);
    if (!parsedAddr) continue;

    lines.push({
      proto,
      localAddress: parsedAddr.host,
      localPort: parsedAddr.port,
      process: extractProcessName(line),
    });
  }
  return lines;
}

function isLoopback(host: string): boolean {
  // ss prints interface-scoped binds as "127.0.0.53%lo"; the whole 127/8 block
  // is loopback (systemd-resolved listens on 127.0.0.53/.54), not just .1.
  if (host.endsWith("%lo")) return true;
  return host === "::1" || host === "localhost" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

function isAllowedHost(host: string, allowedHosts: string[]): boolean {
  if (isLoopback(host)) return true;
  return allowedHosts.includes(host);
}

/**
 * A known wildcard listener the firewall already confines to the tailnet
 * (Caddy, SSH, tailscaled, avahi, …). Entries are "tcp/443", "udp/5353" or
 * "proc:avahi-daemon" (for daemons with random ports).
 */
function isExpectedListener(proto: string, port: string, proc: string | undefined, expected: string[]): boolean {
  return expected.includes(`${proto}/${port}`) || (proc !== undefined && expected.includes(`proc:${proc}`));
}

/**
 * Parses `ss -tulpn` output and flags any listening socket that isn't bound
 * to loopback or one of the explicitly allowed hosts (the Tailscale bind
 * address, typically) — a nightly check that the "only reachable via
 * Tailscale" network model documented in SECURITY.md actually holds, instead
 * of just being assumed. Listeners on the expected list are skipped so a new,
 * unknown one doesn't drown among the same ~30 known ones every night.
 */
export function parseListeningPorts(ssOutput: string, allowedHosts: string[], expected: string[] = []): Finding[] {
  const findings: Finding[] = [];
  for (const { proto, localAddress, localPort, process: proc } of parseListenLines(ssOutput)) {
    if (isAllowedHost(localAddress, allowedHosts)) continue;
    if (isExpectedListener(proto, localPort, proc, expected)) continue;
    const processInfo = proc ? ` (${proc})` : "";
    findings.push({
      severity: "high",
      message: `Unerwarteter ${proto.toUpperCase()}-Listener auf ${localAddress}:${localPort}${processInfo}`,
      context: `${localAddress}:${localPort}`,
    });
  }
  return findings;
}
