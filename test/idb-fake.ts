// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
// An in-memory IndexedDB with the parts IdbStore (web/disk.ts) uses, for
// tests on Node, which has none: databases with object stores, readonly and
// readwrite transactions whose requests run in order and that commit once
// none is left (a request issued from a request's promise continuation
// still belongs to its transaction, as in browsers), an abort that undoes
// the writes, getAllKeys/getAll/delete over key ranges, and databases().
// Overlapping transactions are neither serialized nor isolated from each
// other, unlike in browsers; the tests await each step, so none relies on it.
//
//   const idb = new FakeIdbFactory();
//   await inProfile(idb, async () => { ... });   // globalThis.indexedDB and IDBKeyRange meanwhile

type Key = number | string;

/** IndexedDB's key order: numbers before strings. */
const cmp = (a: Key, b: Key): number =>
	typeof a === typeof b ? (a < b ? -1 : a > b ? 1 : 0) : typeof a === "number" ? -1 : 1;

class FakeKeyRange {
	readonly lower: Key | undefined;
	readonly upper: Key | undefined;
	constructor(lower: Key | undefined, upper: Key | undefined) {
		this.lower = lower;
		this.upper = upper;
	}
	static bound(lower: Key, upper: Key): FakeKeyRange { return new FakeKeyRange(lower, upper); }
	static lowerBound(lower: Key): FakeKeyRange { return new FakeKeyRange(lower, undefined); }
	includes(k: Key): boolean {
		return (this.lower === undefined || cmp(k, this.lower) >= 0) && (this.upper === undefined || cmp(k, this.upper) <= 0);
	}
}

class FakeRequest<T = unknown> {
	result: T | undefined;
	error: Error | null = null;
	onsuccess: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onupgradeneeded: (() => void) | null = null;
	onblocked: (() => void) | null = null;
}

class FakeTransaction {
	oncomplete: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onabort: (() => void) | null = null;
	error: Error | null = null;
	#pending = 0;
	#state: "active" | "done" = "active";
	#undo: Array<() => void> = [];

	readonly db: FakeDatabase;
	readonly names: string[];
	readonly mode: IDBTransactionMode;

	constructor(db: FakeDatabase, names: string[], mode: IDBTransactionMode) {
		this.db = db;
		this.names = names;
		this.mode = mode;
		this.#settle();
	}

	objectStore(name: string): FakeObjectStore {
		if (!this.names.includes(name)) throw new DOMException(`${name} is not in this transaction`, "NotFoundError");
		return new FakeObjectStore(this, this.db.stores.get(name)!);
	}

	/** Queue one request: it runs in a later macrotask, after the ones before it. */
	request<T>(fn: () => T): FakeRequest<T> {
		if (this.#state !== "active") throw new DOMException("the transaction has finished", "TransactionInactiveError");
		const r = new FakeRequest<T>();
		this.#pending++;
		setImmediate(() => {
			this.#pending--;
			if (this.#state !== "active") return;
			try {
				r.result = fn();
			} catch (e) {
				r.error = e as Error;
				r.onerror?.();
				this.abort(e as Error);
				return;
			}
			r.onsuccess?.();
			this.#settle();
		});
		return r;
	}

	/** A write request: refused at once in a readonly transaction. */
	writable(): void {
		if (this.mode !== "readwrite") throw new DOMException("a readonly transaction", "ReadOnlyError");
	}

	/** How to undo a write that ran (an abort undoes them all, the last first). */
	undo(fn: () => void): void {
		this.#undo.push(fn);
	}

	abort(error: Error = new DOMException("aborted", "AbortError")): void {
		if (this.#state !== "active") return;
		this.#state = "done";
		for (const u of this.#undo.reverse()) u();
		this.error = error;
		setImmediate(() => this.onabort?.());
	}

	/** Commit once no request is queued after the microtasks of the last one ran. */
	#settle(): void {
		setImmediate(() => {
			if (this.#state !== "active" || this.#pending) return;
			this.#state = "done";
			this.oncomplete?.();
		});
	}
}

class FakeObjectStore {
	readonly tx: FakeTransaction;
	readonly data: Map<Key, unknown>;
	constructor(tx: FakeTransaction, data: Map<Key, unknown>) {
		this.tx = tx;
		this.data = data;
	}

	#keys(range?: FakeKeyRange | null, count?: number): Key[] {
		const keys = [...this.data.keys()].filter((k) => !range || range.includes(k)).sort(cmp);
		return count ? keys.slice(0, count) : keys;
	}

	#set(k: Key, v: unknown): void {
		const had = this.data.has(k), old = this.data.get(k);
		this.tx.undo(() => { if (had) this.data.set(k, old); else this.data.delete(k); });
		this.data.set(k, v);
	}

	#remove(k: Key): void {
		if (!this.data.has(k)) return;
		const old = this.data.get(k);
		this.tx.undo(() => this.data.set(k, old));
		this.data.delete(k);
	}

	// Writes run in request order, like reads (the value is copied when the request is made).
	get(k: Key) { return this.tx.request(() => structuredClone(this.data.get(k))); }
	put(v: unknown, k: Key) {
		this.tx.writable();
		const copy = structuredClone(v);
		return this.tx.request(() => { this.#set(k, copy); return k; });
	}
	delete(k: Key | FakeKeyRange) {
		this.tx.writable();
		return this.tx.request(() => { for (const key of k instanceof FakeKeyRange ? this.#keys(k) : [k]) this.#remove(key); });
	}
	clear() {
		this.tx.writable();
		return this.tx.request(() => { for (const k of [...this.data.keys()]) this.#remove(k); });
	}
	getAllKeys(range?: FakeKeyRange | null, count?: number) { return this.tx.request(() => this.#keys(range, count)); }
	getAll(range?: FakeKeyRange | null, count?: number) { return this.tx.request(() => this.#keys(range, count).map((k) => structuredClone(this.data.get(k)))); }
	count() { return this.tx.request(() => this.data.size); }
}

class FakeDatabase {
	stores = new Map<string, Map<Key, unknown>>();
	version = 0;
	closed = false;
	onversionchange: (() => void) | null = null;
	onclose: (() => void) | null = null;

	readonly name: string;
	constructor(name: string) {
		this.name = name;
	}

	createObjectStore(name: string): void {
		this.stores.set(name, new Map());
	}

	transaction(names: string | string[], mode: IDBTransactionMode = "readonly"): FakeTransaction {
		if (this.closed) throw new DOMException("the connection is closed", "InvalidStateError");
		return new FakeTransaction(this, typeof names === "string" ? [names] : names, mode);
	}

	close(): void {
		this.closed = true;
	}
}

/** One browser profile's IndexedDB: its databases outlive the connections, as on disk. */
export class FakeIdbFactory {
	#dbs = new Map<string, FakeDatabase>();

	open(name: string, version = 1): FakeRequest<FakeDatabase> {
		const r = new FakeRequest<FakeDatabase>();
		setImmediate(() => {
			let db = this.#dbs.get(name);
			if (!db) this.#dbs.set(name, db = new FakeDatabase(name));
			// A new connection to the same stores (the stored data is shared).
			const conn = Object.assign(new FakeDatabase(name), { stores: db.stores, version: db.version });
			r.result = conn;
			if (version > db.version) {
				db.version = conn.version = version;
				r.onupgradeneeded?.();
			}
			r.onsuccess?.();
		});
		return r;
	}

	async databases(): Promise<Array<{ name: string; version: number }>> {
		return [...this.#dbs.values()].map((d) => ({ name: d.name, version: d.version }));
	}

	/** The records of an object store, for checks (live, not copied). */
	records(db: string, store: string): Map<Key, unknown> | undefined {
		return this.#dbs.get(db)?.stores.get(store);
	}
}

/** Make `idb` the global indexedDB (with IDBKeyRange) while `fn` runs: one browser profile. */
export async function inProfile<T>(idb: FakeIdbFactory, fn: () => Promise<T>): Promise<T> {
	const g = globalThis as unknown as Record<string, unknown>;
	const before = { indexedDB: g.indexedDB, IDBKeyRange: g.IDBKeyRange };
	g.indexedDB = idb;
	g.IDBKeyRange = FakeKeyRange;
	try {
		return await fn();
	} finally {
		g.indexedDB = before.indexedDB;
		g.IDBKeyRange = before.IDBKeyRange;
	}
}
