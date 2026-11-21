import type { PathTestResponse } from '../api/types';

/**
 * Замеры детектора отказов (ADR-0054): выборочная проверка и сведение её
 * исхода с прошлыми.
 *
 * Полная проверка (POST /api/nikki/pathtest без тела) отдаёт всё сразу;
 * выборочная ({"only": …}) — только пробованное, с partial: true. Панель
 * держит одну сводку: выборочный исход заменяет только то, что в нём есть,
 * и у каждого звена — своё время замера.
 */

/** Одна проба — то, что демон умеет мерить по отдельности. */
export type ProbeRef =
	| { k: 'hop'; hop: string }
	| { k: 'direct'; node: string }
	| { k: 'chain'; node: string; hop: string }
	| { k: 'exit'; node: string; exit: string };

/** Тело выборочной проверки: поле only. */
export interface PathScope {
	hops?: string[];
	direct?: string[];
	chains?: { node: string; hop: string }[];
	exits?: { node: string; exit: string }[];
}

export interface PathLedger {
	res: PathTestResponse;
	/** Ключ пробы (probeKey) → когда мерили. */
	stamps: Record<string, string>;
	/** Последняя полная проверка; null — были только выборочные. */
	fullAt: string | null;
	fullSec: number | null;
}

/** Через ISP-прокси нельзя часто (ADR-0050): после пробы выхода — пауза. */
export const ISP_REST_MS = 30_000;

export const probeKey = (r: ProbeRef): string => {
	switch (r.k) {
		case 'hop':
			return `hop:${r.hop}`;
		case 'direct':
			return `direct:${r.node}`;
		case 'chain':
			return `chain:${r.node}|${r.hop}`;
		default:
			return `exit:${r.node}|${r.exit}`;
	}
};

/** Пробы → тело only, без повторов. */
export function scopeOf(refs: ProbeRef[]): PathScope {
	const seen = new Set<string>();
	const out: PathScope = {};
	for (const r of refs) {
		const key = probeKey(r);
		if (seen.has(key)) continue;
		seen.add(key);
		if (r.k === 'hop') (out.hops ??= []).push(r.hop);
		else if (r.k === 'direct') (out.direct ??= []).push(r.node);
		else if (r.k === 'chain') (out.chains ??= []).push({ node: r.node, hop: r.hop });
		else (out.exits ??= []).push({ node: r.node, exit: r.exit });
	}
	return out;
}

/** Пойдёт ли проверка через ISP-прокси. null — полная: пойдёт. */
export const touchesISP = (scope: PathScope | null): boolean => !scope || (scope.exits?.length ?? 0) > 0;

/** Все пробы, что есть в ответе. */
function keysOf(res: PathTestResponse): string[] {
	const out: string[] = [];
	for (const h of res.hops) out.push(probeKey({ k: 'hop', hop: h.name }));
	for (const n of res.nodes) {
		if (n.direct) out.push(probeKey({ k: 'direct', node: n.name }));
		for (const c of n.chains) out.push(probeKey({ k: 'chain', node: n.name, hop: c.hop }));
		for (const e of n.exits) out.push(probeKey({ k: 'exit', node: n.name, exit: e.exit }));
	}
	return out;
}

const upsert = <T>(list: T[], same: (x: T) => boolean, v: T): T[] => {
	const i = list.findIndex(same);
	if (i < 0) return [...list, v];
	const out = [...list];
	out[i] = v;
	return out;
};

/**
 * Свести новый исход с прошлым. Полный заменяет всё; выборочный — только
 * то, что в нём есть: чего нет в ответе, того не трогали.
 */
export function mergePathTest(prev: PathLedger | null, res: PathTestResponse, at: string): PathLedger {
	const stamp = (base: Record<string, string>) => {
		const out = { ...base };
		for (const k of keysOf(res)) out[k] = at;
		return out;
	};
	if (!res.partial) {
		return { res, stamps: stamp({}), fullAt: at, fullSec: res.elapsed_ms / 1000 };
	}
	const base: PathTestResponse = prev?.res ?? { hops: [], nodes: [], elapsed_ms: 0 };
	let hops = base.hops;
	for (const h of res.hops) hops = upsert(hops, (x) => x.name === h.name, h);
	let nodes = base.nodes;
	for (const n of res.nodes) {
		const old = nodes.find((x) => x.name === n.name) ?? { name: n.name, direct: null, chains: [], exits: [] };
		let chains = old.chains;
		for (const c of n.chains) chains = upsert(chains, (x) => x.hop === c.hop, c);
		let ex = old.exits;
		for (const e of n.exits) ex = upsert(ex, (x) => x.exit === e.exit, e);
		nodes = upsert(nodes, (x) => x.name === n.name, { name: n.name, direct: n.direct ?? old.direct, chains, exits: ex });
	}
	return {
		res: { hops, nodes, elapsed_ms: base.elapsed_ms },
		stamps: stamp(prev?.stamps ?? {}),
		fullAt: prev?.fullAt ?? null,
		fullSec: prev?.fullSec ?? null,
	};
}

/**
 * Когда мерили набор проб: самое раннее время, если мерили все; null —
 * хоть одну не мерили ни разу.
 */
export function stampOf(ledger: PathLedger | null, refs: ProbeRef[]): string | null {
	if (!ledger || refs.length === 0) return null;
	let min: string | null = null;
	for (const r of refs) {
		const s = ledger.stamps[probeKey(r)];
		if (!s) return null;
		if (!min || s < min) min = s;
	}
	return min;
}
