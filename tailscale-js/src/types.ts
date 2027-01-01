// SPDX-License-Identifier: MIT
// Network tunnel abstractions the Tailscale client implements, decoupled
// from any one host (these mirror unkernel's NetTunnel / NetTunnelConfig so
// the client drops into a NetStack, but the package stands alone).

/** A DNS server reached through the tunnel (NetTunnel.exitDNS): an IPv4 address as a number, and its port. */
export interface NetTunnelResolver {
	ip: number;
	port: number;
}

/**
 * An IP packet tunnel a host's network stack can route into: the client's
 * side of a point-to-point link carrying raw IPv4 packets.
 */
export interface NetTunnel {
	/** The guest's address on the tunnel (IPv4 as a number), 0 while it has none (nothing is routed then). */
	readonly ipv4: number;
	/** Whether packets to this IPv4 destination (a number) belong to the tunnel. */
	routesIPv4(dst: number): boolean;
	/** One IPv4 packet for the tunnel; false when it has no route for it. */
	sendPacket(ip: Uint8Array): boolean;
	/** Set by the host: packets from the tunnel for `ipv4`. */
	onPacket: ((ip: Uint8Array) => void) | null;
	/**
	 * A name (lower case) the tunnel answers (MagicDNS): its addresses; []
	 * for one of its names that does not exist (NXDOMAIN); null for one it
	 * cannot answer yet (SERVFAIL); undefined to ask the backend.
	 */
	resolve?(name: string): string[] | null | undefined;
	/**
	 * The address the guest itself owns (`ipv4`, configured in the guest;
	 * 0 or absent when it does not): packets from it go to the tunnel and
	 * packets for it reach the guest unrewritten.
	 */
	readonly guestAddress?: number;
	/** The host saw the guest set its network up again: whatever configured the address must do it again. */
	guestReset?(): void;
	/** The tunnel's MTU, default 1280. */
	readonly mtu?: number;
	/** With an exit node selected, the DNS servers to ask through the tunnel; null or absent without one. */
	readonly exitDNS?: readonly NetTunnelResolver[] | null;
	close?(): void | Promise<void>;
}

/** The tunnel's configuration as the host's network stack consumes it. */
export interface NetTunnelConfig {
	/** The tunnel's IPv4 address, "" before it has one. */
	ipv4: string;
	/** Prefixes ("a.b.c.d/n") whose destinations belong to the tunnel. */
	claims: string[];
	/** Prefixes the tunnel can reach; a claimed destination outside them has no route. */
	routes: string[];
	/** Names it answers (lower case, no trailing dot) -> IPv4 addresses. */
	names: Record<string, string[]>;
	/** Domains whose names it alone answers, as it does single labels. */
	suffixes: string[];
	/** It knows its names (else names under `suffixes` and single labels cannot be answered yet). */
	known: boolean;
	/** The address the guest owns itself, "" when none. */
	guest?: string;
	mtu: number;
	/** With an exit node selected, the DNS servers to ask through the tunnel ([] while it cannot); null or absent without one. */
	exitDNS?: NetTunnelResolver[] | null;
}

/**
 * A tunnel's answer for a name (NetTunnel.resolve): its addresses; [] for a
 * single label or a name under `suffixes` it does not have; null for those
 * while it does not know its names yet; undefined for other names.
 */
export function resolveTunnelName(names: ReadonlyMap<string, string[]>, suffixes: readonly string[], known: boolean, name: string): string[] | null | undefined {
	const n = name.toLowerCase().replace(/\.$/, "");
	if (!n) return undefined;
	const a = known ? names.get(n) : undefined;
	if (a) return a;
	if (!n.includes(".") || suffixes.some((s) => n === s || n.endsWith(`.${s}`))) return known ? [] : null;
	return undefined;
}

/** Options for a Tailscale node (the client's `TailscaleSpec`). */
export interface TailscaleSpec {
	/** Coordination server, default https://controlplane.tailscale.com (headscale: its server_url). */
	controlURL?: string;
	/** Pre-auth key; without one, login is interactive (an "authurl" event). */
	authKey?: string;
	/** The node's host name, default "unkernel". */
	hostname?: string;
	/** The state of an earlier run ("state" events): the node keys and registration. Keep it secret. */
	state?: import("./control.ts").ControlState;
	/** The control server's Noise key ("mkey:<hex>"): headscale serves GET /key without CORS, so a page must pass it. */
	controlPublicKey?: string;
	/** Register as an ephemeral node. */
	ephemeral?: boolean;
	/** ACL tags to request. */
	tags?: string[];
	/** Route the peers' subnet routes too (default false, as tailscaled's --accept-routes). */
	acceptRoutes?: boolean;
	/** An exit node: a peer (MagicDNS name, host name, or 100.x address) offering 0.0.0.0/0. */
	exitNode?: string;
	/** Give the guest the node's IPv4 address (default true). */
	guestAddress?: boolean;
}
