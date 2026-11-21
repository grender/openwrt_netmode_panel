import type { Key, T } from '../i18n';
import type { Col, GEdge, GNode, Route, RouteMap } from '../state/routemap';
import { labelOf, namer, pathEdges, RouteBody, routeTitle, routeVerdict, type Sel, sameSel } from './failsparts';

/**
 * Вид «Схема» детектора отказов — граф столбцами, как в ADR-0051. Оставлен
 * рядом с «Дорожками» по просьбе владельца (ADR-0054); раскладка прежняя,
 * добавлен только выбор звена или узла для проверки.
 */

// ── геометрия схемы ──
const COLS: Col[] = ['client', 'router', 'sub', 'node', 'exit', 'net'];
const BW = 124;
const BH = 40;
const GAP_X = 36;
const ROW = 54;
const PAD = 12;
const colX = (c: Col) => PAD + COLS.indexOf(c) * (BW + GAP_X);
const WIDTH = PAD * 2 + COLS.length * BW + (COLS.length - 1) * GAP_X;

/** Обрезка подписи под ширину блока: SVG сам текст не переносит и не режет. */
const clip = (s: string, n = 17) => ([...s].length > n ? `${[...s].slice(0, n - 1).join('')}…` : s);

export function FailsGraph({
	map,
	sel,
	onSelect,
	session,
	t,
}: {
	map: RouteMap;
	sel: Sel;
	onSelect(s: Sel): void;
	session: boolean;
	t: T;
}) {
	const nameOf = namer(map, t);
	return (
		<>
			<Graph map={map} sel={sel} onSelect={onSelect} t={t} />
			<p class="f-legend">
				<span class="f-key ok">{t('fails.legend.ok')}</span>
				<span class="f-key fail">{t('fails.legend.fail')}</span>
				<span class="f-key unknown">{t('fails.legend.unknown')}</span>
				<span class="f-key used">{t('fails.legend.used')}</span>
			</p>
			<div class="f-routes">
				{map.routes.map((r) => (
					<RouteCard
						key={r.id}
						r={r}
						map={map}
						nameOf={nameOf}
						session={session}
						selected={sameSel(sel, { kind: 'route', id: r.id })}
						onSelect={() => onSelect({ kind: 'route', id: r.id })}
						t={t}
					/>
				))}
			</div>
		</>
	);
}

function Graph({ map, sel, onSelect, t }: { map: RouteMap; sel: Sel; onSelect(s: Sel): void; t: T }) {
	// Раскладка: столбец на роль, внутри столбца — по порядку, столбцы
	// выровнены по середине самого высокого.
	const byCol = new Map<Col, GNode[]>();
	for (const c of COLS) byCol.set(c, []);
	for (const n of map.nodes) byCol.get(n.col)?.push(n);
	// Столбец серверов подписки прижат к верху и оставляет нижний ряд
	// свободным, столбец выходов растянут: выход туннеля — в верхнем ряду,
	// «домашний IP» — в нижнем. Так путь туннеля идёт по верхнему краю, а
	// прямой — по нижнему, и ни один не пересекает чужие блоки.
	const subs = byCol.get('sub') ?? [];
	const exits = byCol.get('exit') ?? [];
	const tallest = Math.max(3, subs.length + 1, exits.length, ...[...byCol.values()].map((a) => a.length));
	const height = PAD * 2 + tallest * ROW - (ROW - BH);
	const pos = new Map<string, { x: number; y: number }>();
	const put = (n: GNode, row: number) => pos.set(n.id, { x: colX(n.col), y: PAD + row * ROW });
	for (const [c, list] of byCol) {
		if (c === 'sub') {
			list.forEach((n, i) => put(n, i));
		} else if (c === 'exit') {
			const top = list.filter((n) => n.role === 'subip');
			const bottom = list.filter((n) => n.role === 'home');
			const mid = list.filter((n) => n.role !== 'subip' && n.role !== 'home');
			top.forEach((n) => put(n, 0));
			bottom.forEach((n) => put(n, tallest - 1));
			const free = tallest - top.length - bottom.length;
			mid.forEach((n, i) => put(n, top.length + (free - mid.length) / 2 + i));
		} else {
			list.forEach((n, i) => put(n, (tallest - list.length) / 2 + i));
		}
	}
	// Блок «красный», когда до него не дошли ни одним путём, а пробовали.
	const inbound = new Map<string, GEdge[]>();
	for (const e of map.edges) inbound.set(e.to, [...(inbound.get(e.to) ?? []), e]);
	const dead = (id: string) => {
		const es = inbound.get(id) ?? [];
		return es.length > 0 && es.some((e) => e.state === 'fail') && !es.some((e) => e.state === 'ok');
	};

	return (
		<div class="f-scroll">
			<svg
				class="f-graph"
				viewBox={`0 0 ${WIDTH} ${height}`}
				width={WIDTH}
				height={height}
				role="img"
				aria-label={t('fails.graph.aria')}
			>
				{map.edges.map((e) => {
					const a = pos.get(e.from);
					const b = pos.get(e.to);
					if (!a || !b) return null;
					const x1 = a.x + BW;
					const y1 = a.y + BH / 2;
					const x2 = b.x;
					const y2 = b.y + BH / 2;
					const dx = (x2 - x1) / 2;
					const d = `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`;
					const on = sameSel(sel, { kind: 'edge', id: e.id });
					return (
						<g
							key={e.id}
							class={`f-edge ${e.state}${e.used ? ' used' : ''}${on ? ' sel' : ''}`}
							onClick={() => onSelect({ kind: 'edge', id: e.id })}
						>
							<path d={d}>
								<title>
									{t(`fails.state.${e.state}` as Key)}
									{e.ms != null ? ` · ${e.ms} ${t('fails.ms')}` : ''}
								</title>
							</path>
							{/* Широкая прозрачная линия — чтобы в тонкое ребро можно было попасть. */}
							<path class="f-hit" d={d} />
							{e.fails > 0 ? (
								<g class="f-badge" transform={`translate(${(x1 + x2) / 2},${(y1 + y2) / 2})`}>
									<circle r="10" />
									<text text-anchor="middle" dy="3.5">
										{e.fails > 99 ? '99+' : e.fails}
									</text>
								</g>
							) : null}
						</g>
					);
				})}
				{map.nodes.map((n) => {
					const at = pos.get(n.id);
					if (!at) return null;
					const l = labelOf(n, t);
					const on = sameSel(sel, { kind: 'node', id: n.id });
					return (
						<g
							key={n.id}
							class={`f-node ${n.role.replace('+', '-')}${dead(n.id) ? ' dead' : ''}${on ? ' sel' : ''}`}
							transform={`translate(${at.x},${at.y})`}
							onClick={() => onSelect({ kind: 'node', id: n.id })}
						>
							<title>{l.sub ? `${l.main} · ${l.sub}` : l.main}</title>
							<rect width={BW} height={BH} rx="7" />
							<text class="f-main" x={BW / 2} y={l.sub ? 16 : 24} text-anchor="middle">
								{clip(l.main)}
							</text>
							{l.sub ? (
								<text class="f-sub" x={BW / 2} y={31} text-anchor="middle">
									{clip(l.sub, 21)}
								</text>
							) : null}
						</g>
					);
				})}
			</svg>
		</div>
	);
}

function RouteCard({
	r,
	map,
	nameOf,
	session,
	selected,
	onSelect,
	t,
}: {
	r: Route;
	map: RouteMap;
	nameOf: (id: string) => string;
	session: boolean;
	selected: boolean;
	onSelect(): void;
	t: T;
}) {
	const edges = pathEdges(r, map);
	const verdict = routeVerdict(r, map, nameOf, t);
	return (
		<div class={`f-route${r.failed.length > 0 || r.broken ? ' bad' : ''}${selected ? ' sel' : ''}`} data-route={r.id}>
			<button type="button" class="f-rhead" onClick={onSelect}>
				<span class="f-rname">{routeTitle(r, t)}</span>
				<span class={`f-verdict ${verdict.cls}`}>{verdict.text}</span>
			</button>
			{edges.length > 0 ? (
				<div class="f-path">
					<span>{edges[0] ? nameOf(edges[0].from) : ''}</span>
					{edges.map((e) => (
						<span key={e.id} class="f-seg">
							<i class={`f-link ${e.state}`} title={t(`fails.state.${e.state}` as Key)} aria-label={t(`fails.state.${e.state}` as Key)} />
							<span>{nameOf(e.to)}</span>
						</span>
					))}
				</div>
			) : null}
			<RouteBody r={r} map={map} session={session} t={t} />
		</div>
	);
}
