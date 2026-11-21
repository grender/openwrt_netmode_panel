import { useEffect, useMemo, useState } from 'preact/hooks';
import type { HopsResponse, Mode, NikkiExitsResponse, ProxiesResponse, RulesetsResponse, WatchState } from '../api/types';
import { fmtTime, type Key, type Lang, type T } from '../i18n';
import type { Lock } from '../state/lock';
import { type PathLedger, type PathScope, touchesISP } from '../state/pathtest';
import { buildRouteMap, type GEdge, type GNode, type HopRow, type Route, type RouteMap } from '../state/routemap';
import type { Side } from '../state/side';
import { Spin } from './bits';
import { FailsGraph } from './FailsGraph';
import {
	labelOf,
	namer,
	pathEdges,
	RouteBody,
	routeProbes,
	routeTitle,
	routeVerdict,
	type Sel,
	Selection,
	sameSel,
	TestButton,
	type Tester,
} from './failsparts';

/**
 * Экран «Детектор отказов» (ADR-0051, ADR-0054): все пути по хопам и место,
 * где рвётся связь.
 *
 * Два вида одной карты: «Дорожки» — маршрут на строку, без пересечений, и
 * таблица хопов вместо сетки рёбер; «Схема» — прежний граф столбцами.
 * Экран ничего не переключает. Своё у него одно — замер звеньев по кнопке
 * (POST /api/nikki/pathtest), целиком или выборочно. Кнопкой, а не сам по
 * себе: проба выхода через ISP-прокси — новое соединение, а прокси
 * отказывает на частых соединениях; после неё — пауза ISP_REST_MS.
 */
export interface FailsProps {
	mode: Mode | 'unknown';
	rulesets: Side<RulesetsResponse>;
	exits: Side<NikkiExitsResponse>;
	hops: Side<HopsResponse>;
	proxies: Side<ProxiesResponse>;
	watch: WatchState | undefined;
	test: PathLedger | null;
	onTest(scope: PathScope | null): void;
	/** До какого времени (мс) не пробовать через ISP-прокси. */
	ispRestUntil: number;
	lock: Lock;
	locked: boolean;
	t: T;
	lang: Lang;
}

type View = 'lanes' | 'graph';
const VIEW_STORE = 'netmoded.fails.view';

function loadView(): View {
	try {
		return localStorage.getItem(VIEW_STORE) === 'graph' ? 'graph' : 'lanes';
	} catch {
		// Приватный режим и прочие места, где localStorage кидает: вид — по умолчанию.
		return 'lanes';
	}
}

function saveView(v: View) {
	try {
		localStorage.setItem(VIEW_STORE, v);
	} catch {
		// Не запомнили — откроется вид по умолчанию, только и всего.
	}
}

/** Таблица хопов длиннее — сворачивается до нужных строк. */
const TABLE_FOLD = 8;

export function Fails(p: FailsProps) {
	const { t, lang } = p;
	const session = p.watch?.active ? p.watch : null;
	const [view, setView] = useState<View>(loadView);
	const [sel, setSel] = useState<Sel>(null);
	const [now, setNow] = useState(() => Date.now());

	// Отсчёт паузы ISP-прокси: тикает, только пока она идёт.
	useEffect(() => {
		if (p.ispRestUntil <= now) return;
		const id = setTimeout(() => setNow(Date.now()), Math.min(1000, p.ispRestUntil - now));
		return () => clearTimeout(id);
	}, [p.ispRestUntil, now]);
	useEffect(() => setNow(Date.now()), [p.ispRestUntil]);

	const map = useMemo(
		() =>
			buildRouteMap({
				rulesets: p.rulesets,
				exits: p.exits,
				hops: p.hops,
				proxies: p.proxies,
				test: p.test?.res ?? null,
				client: session ? { label: session.ip ?? '', targets: session.targets ?? [] } : null,
			}),
		[p.rulesets, p.exits, p.hops, p.proxies, p.test, session],
	);

	if (p.mode !== 'nikki') {
		return (
			<div class="card full" data-part="fails">
				<div class="note warn">
					<h3>{t('fails.off.title')}</h3>
					<p>{t('fails.off.text')}</p>
				</div>
			</div>
		);
	}

	const busy = p.lock.on('pathtest');
	const rest = Math.max(0, Math.ceil((p.ispRestUntil - now) / 1000));
	const tester: Tester = {
		busy,
		run: p.onTest,
		blocked: (scope) => (rest > 0 && touchesISP(scope) ? t('fails.rest', { sec: rest }) : null),
	};
	const pick = (s: Sel) => setSel((cur) => (sameSel(cur, s) ? null : s));
	const switchView = (v: View) => {
		setView(v);
		saveView(v);
	};

	const failsTotal = map.routes.reduce((a, r) => a + r.failed.length, 0);
	const lastPart = p.test ? Object.values(p.test.stamps).reduce((a, s) => (s > a ? s : a), '') : '';
	const allBlocked = tester.blocked(null);

	return (
		<div class="card full fails" data-part="fails">
			<div class="f-bar">
				<button type="button" class="mini" disabled={p.locked || busy || !!allBlocked} aria-busy={busy} onClick={() => p.onTest(null)}>
					{busy ? <Spin /> : null}
					{t('fails.test')}
				</button>
				<span class="f-when">
					{busy
						? t('fails.testing')
						: allBlocked
							? allBlocked
							: p.test?.fullAt
								? t('fails.tested', { when: fmtTime(p.test.fullAt, lang), sec: (p.test.fullSec ?? 0).toFixed(1) })
								: lastPart
									? t('fails.tested.part', { when: fmtTime(lastPart, lang) })
									: t('fails.untested')}
				</span>
				<div class="seg f-view">
					{(['lanes', 'graph'] as View[]).map((v) => (
						<button key={v} type="button" aria-pressed={view === v} onClick={() => switchView(v)}>
							{t(`fails.view.${v}` as Key)}
						</button>
					))}
				</div>
			</div>

			{view === 'lanes' ? (
				<Lanes map={map} sel={sel} onSelect={pick} tester={tester} locked={p.locked} session={!!session} client={session?.ip ?? ''} t={t} />
			) : (
				<FailsGraph map={map} sel={sel} onSelect={pick} session={!!session} t={t} />
			)}

			<Selection sel={sel} map={map} ledger={p.test} tester={tester} locked={p.locked} onClose={() => setSel(null)} t={t} lang={lang} />

			{view === 'lanes' ? <HopTable map={map} sel={sel} onSelect={pick} tester={tester} locked={p.locked} t={t} /> : null}

			<p class="hint">
				{session ? t('fails.dev.on', { ip: session.ip ?? '', n: failsTotal }) : t('fails.dev.off')}{' '}
				<a href="#watch">{t(session ? 'fails.dev.open' : 'fails.dev.pick')} ›</a>
			</p>

			<p class="hint">{t('fails.limits')}</p>
		</div>
	);
}

// ── «Дорожки» ──
//
// Сетка одна на все дорожки: подпись | шина роутера | звено | хоп | звено |
// нода | звено | выход | звено | шина интернета | ▶. Станция стоит в столбце
// своей роли, звено занимает столбцы между станциями — у маршрута без хопа
// оно просто проходит пустую клетку. Строки идут без зазора, и шины роутера
// и интернета складываются в сплошные вертикали.
const STATION: Record<string, number> = { router: 2, sub: 4, node: 6, exit: 8, net: 10 };

function Lanes({
	map,
	sel,
	onSelect,
	tester,
	locked,
	session,
	client,
	t,
}: {
	map: RouteMap;
	sel: Sel;
	onSelect(s: Sel): void;
	tester: Tester;
	locked: boolean;
	session: boolean;
	client: string;
	t: T;
}) {
	// Раскрытая дорожка: явный выбор владельца, иначе — та, где отказ.
	const [open, setOpen] = useState<Record<string, boolean>>({});
	return (
		<div class="l-board" role="list">
			<div class="l-lane l-head" aria-hidden="true">
				<span class="l-hrouter">{client ? `${client} → ` : ''}{t('fails.lanes.router')}</span>
				<span class="l-hcol" style={{ gridColumn: '4 / 5' }}>{t('fails.lanes.col.hop')}</span>
				<span class="l-hcol" style={{ gridColumn: '6 / 7' }}>{t('fails.lanes.col.node')}</span>
				<span class="l-hcol" style={{ gridColumn: '8 / 9' }}>{t('fails.lanes.col.exit')}</span>
				<span class="l-hnet">{t('fails.lanes.net')}</span>
			</div>
			{map.routes.map((r) => {
				const auto = r.failed.length > 0 || !!r.broken;
				const isOpen = open[r.id] ?? auto;
				return (
					<Lane
						key={r.id}
						r={r}
						map={map}
						sel={sel}
						onSelect={onSelect}
						open={isOpen}
						onToggle={() => {
							setOpen({ ...open, [r.id]: !isOpen });
							onSelect({ kind: 'route', id: r.id });
						}}
						tester={tester}
						locked={locked}
						session={session}
						t={t}
					/>
				);
			})}
		</div>
	);
}

function Lane({
	r,
	map,
	sel,
	onSelect,
	open,
	onToggle,
	tester,
	locked,
	session,
	t,
}: {
	r: Route;
	map: RouteMap;
	sel: Sel;
	onSelect(s: Sel): void;
	open: boolean;
	onToggle(): void;
	tester: Tester;
	locked: boolean;
	session: boolean;
	t: T;
}) {
	const nameOf = namer(map, t);
	const edges = pathEdges(r, map);
	const verdict = routeVerdict(r, map, nameOf, t);
	const refs = routeProbes(r, map);
	const nodeOf = (id: string) => map.nodes.find((n) => n.id === id);
	const colOf = (id: string): number => {
		const n = nodeOf(id);
		return n ? (STATION[n.col] ?? 2) : 2;
	};
	const showPath = !r.closed && edges.length > 0;

	return (
		<div class={`l-lane${r.failed.length > 0 || r.broken ? ' bad' : ''}${sameSel(sel, { kind: 'route', id: r.id }) ? ' sel' : ''}`} role="listitem" data-route={r.id}>
			<button type="button" class="l-label" aria-expanded={open} onClick={onToggle}>
				<span class="l-name">{routeTitle(r, t)}</span>
				{showPath ? <span class={`l-verdict f-verdict ${verdict.cls}`}>{verdict.text}</span> : null}
			</button>
			<span class="l-bar l-rbar" style={{ gridRow: open ? '1 / span 2' : undefined }} />
			<span class="l-end">{t('fails.lanes.router')}</span>
			{showPath ? (
				edges.map((e) => {
					const a = colOf(e.from);
					const b = colOf(e.to);
					const to = nodeOf(e.to);
					// Роутер → своя нода без хопа: столбец хопа пуст, и голая
					// линия через него читалась как «связи нет». Подписываем.
					const bypass = a === STATION.router && to?.col === 'node';
					return [
						<Segment key={e.id} e={e} from={a} to={b} sel={sel} onSelect={onSelect} t={t} />,
						bypass ? (
							<span key={`${e.id}:via`} class={`l-via ${e.state}`} style={{ gridColumn: '4 / 5' }}>
								{t('fails.lanes.nohop')}
							</span>
						) : null,
						to && to.col !== 'net' ? <Station key={to.id} n={to} col={b} sel={sel} onSelect={onSelect} t={t} /> : null,
					];
				})
			) : (
				<span class="l-note" style={{ gridColumn: '3 / 10' }}>
					{verdict.text}
				</span>
			)}
			<span class="l-end">{t('fails.lanes.net')}</span>
			<span class="l-bar l-nbar" style={{ gridRow: open ? '1 / span 2' : undefined }} />
			<span class="l-go">
				{refs.length > 0 ? (
					<TestButton refs={refs} label={t('fails.sel.route')} text="▶" tester={tester} locked={locked} cls="mini l-play" />
				) : null}
			</span>
			{open ? (
				<div class="l-details">
					<RouteBody r={r} map={map} session={session} t={t} />
					{r.rules.length === 0 && !r.tail && !session ? <span class="hint">{t('fails.lanes.empty')}</span> : null}
				</div>
			) : null}
		</div>
	);
}

function Segment({ e, from, to, sel, onSelect, t }: { e: GEdge; from: number; to: number; sel: Sel; onSelect(s: Sel): void; t: T }) {
	const on = sameSel(sel, { kind: 'edge', id: e.id });
	const state = t(`fails.state.${e.state}` as Key);
	return (
		<button
			type="button"
			class={`l-seg ${e.state}${on ? ' sel' : ''}`}
			style={{ gridColumn: `${from + 1} / ${to}` }}
			title={e.ms != null ? `${state} · ${e.ms} ${t('fails.ms')}` : state}
			aria-label={state}
			onClick={() => onSelect({ kind: 'edge', id: e.id })}
		>
			<span class="l-line" />
			{e.ms != null ? <span class="l-ms">{e.ms}</span> : null}
			{e.fails > 0 ? <span class="l-badge">{e.fails > 99 ? '99+' : e.fails}</span> : null}
		</button>
	);
}

function Station({ n, col, sel, onSelect, t }: { n: GNode; col: number; sel: Sel; onSelect(s: Sel): void; t: T }) {
	const l = labelOf(n, t);
	const on = sameSel(sel, { kind: 'node', id: n.id });
	return (
		<button
			type="button"
			class={`l-st ${n.role.replace('+', '-')}${on ? ' sel' : ''}`}
			style={{ gridColumn: `${col} / ${col + 1}` }}
			title={l.sub ? `${l.main} · ${l.sub}` : l.main}
			onClick={() => onSelect({ kind: 'node', id: n.id })}
		>
			<span class="l-main">{l.main}</span>
			{l.sub ? <span class="l-sub">{l.sub}</span> : null}
		</button>
	);
}

// ── таблица хопов ──

function HopTable({
	map,
	sel,
	onSelect,
	tester,
	locked,
	t,
}: {
	map: RouteMap;
	sel: Sel;
	onSelect(s: Sel): void;
	tester: Tester;
	locked: boolean;
	t: T;
}) {
	const [all, setAll] = useState(false);
	const { nodes, rows } = map.hopTable;
	if (rows.length === 0) return null;
	const picked = (r: HopRow) =>
		sameSel(sel, { kind: 'row', id: r.id }) || [r.up, ...r.cells].some((e) => e && sameSel(sel, { kind: 'edge', id: e.id }));
	const fold = rows.length > TABLE_FOLD && !all;
	const shown = fold ? rows.filter((r) => r.kind === 'direct' || r.used || r.failed || picked(r)) : rows;
	const hidden = rows.length - shown.length;

	const cell = (e: GEdge | null, key: string) =>
		e ? (
			<td key={key}>
				<button
					type="button"
					class={`f-cell ${e.state}${sameSel(sel, { kind: 'edge', id: e.id }) ? ' sel' : ''}`}
					title={t(`fails.state.${e.state}` as Key)}
					onClick={() => onSelect({ kind: 'edge', id: e.id })}
				>
					<i class="f-dot" />
					{e.ms != null ? `${e.ms} ${t('fails.ms')}` : '—'}
				</button>
			</td>
		) : (
			<td key={key} class="na">
				·
			</td>
		);

	return (
		<div class="f-hops">
			<h3 class="f-htitle">{t('fails.table.title', { n: rows.filter((r) => r.kind === 'hop').length })}</h3>
			<div class="f-tscroll">
				<table class="f-table">
					<thead>
						<tr>
							<th />
							<th>{t('fails.table.up')}</th>
							{nodes.map((n) => (
								<th key={n}>
									{t('fails.table.to')} {n}
								</th>
							))}
							<th />
						</tr>
					</thead>
					<tbody>
						{shown.map((r) => (
							<tr key={r.id} class={`${r.used ? 'used' : ''}${r.failed ? ' bad' : ''}${sameSel(sel, { kind: 'row', id: r.id }) ? ' sel' : ''}`}>
								<th scope="row">
									<button type="button" class="f-rowname" onClick={() => onSelect({ kind: 'row', id: r.id })}>
										{r.kind === 'direct' ? t('fails.table.direct') : r.name}
										{r.kind === 'tunnel' ? <span class="f-rowtag">{t('fails.node.tunnel')}</span> : null}
									</button>
								</th>
								{r.up ? cell(r.up, 'up') : <td class="na">·</td>}
								{r.cells.map((e, i) => cell(e, `c${i}`))}
								<td>
									{r.probes.length > 0 ? (
										<TestButton
											refs={r.probes}
											label={t(r.kind === 'direct' ? 'fails.sel.node' : 'fails.sel.row')}
											text="▶"
											tester={tester}
											locked={locked}
											cls="mini l-play"
										/>
									) : null}
								</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
			{rows.length > TABLE_FOLD ? (
				<button type="button" class="linkbtn f-fold" onClick={() => setAll(!all)}>
					{fold ? t('fails.table.all', { n: rows.length, hidden }) : t('fails.table.less')}
				</button>
			) : null}
		</div>
	);
}
