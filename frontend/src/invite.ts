/**
 * Payroll invitations, with no backend.
 *
 * 1. The company sends an invite link. Its data travels in the URL fragment
 *    (#/unirme/…), which browsers never send to a server.
 * 2. The employee opens it, connects their wallet and signs the standard
 *    proof-of-control message (CIP-30 signData). The page gives back a code.
 * 3. The employee sends the code to the company, which pastes it into the
 *    payroll. The app checks the signature against the address before using
 *    it, so nobody can hand in an address they cannot sign for, and a typo
 *    cannot slip in.
 */
import type { Proof } from "./caudal";

export type Invite = {
  /** Company name, as shown to the employee. */
  c: string;
  /** Employee name proposed by the company (they can correct it). */
  n?: string;
  /** Payroll row the code is for; absent for a general link. */
  i?: string;
};

export type JoinCode = {
  i?: string;
  n: string;
  proof: Proof;
};

const CODE_PREFIX = "CAUDAL1.";

function b64urlEncode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(s: string): string {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

export function inviteLink(inv: Invite, demo: boolean): string {
  return `${location.origin}/${demo ? "?demo" : ""}#/unirme/${b64urlEncode(JSON.stringify(inv))}`;
}

export function readInvite(hash: string): Invite | null {
  const m = hash.match(/^#\/unirme\/([A-Za-z0-9_-]+)/);
  if (!m) return null;
  try {
    const v = JSON.parse(b64urlDecode(m[1])) as Invite;
    if (typeof v.c !== "string") return null;
    return {
      c: v.c.slice(0, 60),
      n: typeof v.n === "string" ? v.n.slice(0, 60) : undefined,
      i: typeof v.i === "string" ? v.i.slice(0, 40) : undefined,
    };
  } catch {
    return null;
  }
}

export function encodeJoinCode(code: JoinCode): string {
  return CODE_PREFIX + b64urlEncode(JSON.stringify(code));
}

/** Parse a pasted code. The signature is NOT checked here: use verifyProof. */
export function decodeJoinCode(text: string): JoinCode | null {
  const t = text.trim().replace(/\s+/g, "");
  const at = t.indexOf(CODE_PREFIX);
  if (at < 0) return null;
  try {
    const v = JSON.parse(
      b64urlDecode(t.slice(at + CODE_PREFIX.length)),
    ) as JoinCode;
    const p = v?.proof;
    if (
      !p ||
      typeof p.address !== "string" ||
      typeof p.key !== "string" ||
      typeof p.signature !== "string" ||
      typeof p.message !== "string" ||
      typeof v.n !== "string"
    )
      return null;
    return {
      i: typeof v.i === "string" ? v.i : undefined,
      n: v.n.slice(0, 60),
      proof: {
        address: p.address,
        message: p.message,
        key: p.key,
        signature: p.signature,
        at: Number(p.at) || Date.now(),
      },
    };
  } catch {
    return null;
  }
}
