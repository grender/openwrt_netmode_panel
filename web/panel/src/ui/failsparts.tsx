import type { WatchTarget } from '../api/types';
import { fmtTime, type Key, type Lang, type T } from '../i18n';
import { type PathLedger, type PathScope, type ProbeRef, scopeOf, stampOf, touchesISP } from '../state/pathtest';
import type { GEdge, GNode, Route, RouteMap } from '../state/routemap';

/**
 * Общее у двух видов детектора отказов (ADR-0054): «Дорожки» и «Схема»
 * читают одну карту, одни подписи и одну полосу выбора.
 */

export type Sel =
	| { kind: 'edge'; id: string }
	| { kind: 'node'; id: string }
	| { kind: 'route'; id: string }
	| { kind: 'row'; id: string }
	| null;

export const sameSel = (a: Sel, b: Sel) => !!a && !!b && a.kind === b.kind && a.id === b.id;

/** Кнопки проверки: одна на экран, с паузой ISP-прокси. */
export interface Tester {
	run(scope: PathScope | null): void;
	/** Почему нельзя сейчас: null — можно. */
	blocked(scope: PathScope | null): string | null;
	busy: boolean;
}

export function labelOf(n: GNode, t: T): { main: string; sub: string } {
	switch (n.role) {
		case 'router':
			return { main: t('fails.node.router'), sub: '' };
		case 'net':
			return { main: t('fails.node.net'), sub: '' };
		case 'client':
			return { main: n.label, sub: t('fails.node.client') };
		case 'home':
			return { main: t('fails.node.home'), sub: t('fails.node.home.sub') };
		case 'isp':
			return { main: t('fails.node.isp'), sub: n.label };
		case 'vps':
			return { main: t('fails.node.vps'), sub: n.label };
		case 'subip':
			return { main: t('fails.node.subip'), sub: n.label };
		case 'node':
			return { main: n.label, sub: t('fails.node.own') };
		case 'hop+tunnel':
			return { main: n.label, sub: t('fails.node.hoptunnel') };
		case 'tunnel':
			return { main: n.label, sub: t('fails.node.tunnel') };
		default:
			return { main: n.label, sub: t('fails.node.hop') };
	}
}

export function namer(map: RouteMap, t: T) {
	return (id: string): string => {
		const n = map.nodes.find((x) => x.id === id);
		if (!n) return id;
		const l = labelOf(n, t);
		return n.role === 'isp' || n.role === 'vps' || n.role === 'subip' ? `${l.main} (${l.sub})` : l.main;
	};
}

export const pathEdges = (r: Route, map: RouteMap): GEdge[] =>
	r.path.map((id) => map.edges.find((e) => e.id === id)).filter((e): e is GEdge => !!e);

export const routeProbes = (r: Route, map: RouteMap): ProbeRef[] =>
	pathEdges(r, map).flatMap((e) => (e.probe ? [e.probe] : []));

export function routeTitle(r: Route, t: T): string {
	return r.kind === 'exit'
		? r.group
		: r.kind === 'tunnel'
			? t('fails.route.tunnel', { group: r.group })
			: r.kind === 'direct'
				? t('fails.route.direct')
				: t('fails.route.other');
}

export function routeVerdict(r: Route, map: RouteMap, nameOf: (id: string) => string, t: T): { text: string; cls: string } {
	const edges = pathEdges(r, map);
	if (r.closed) return { text: t('fails.route.closed'), cls: 'warn' };
	if (r.broken) {
		const e = edges.find((x) => x.id === r.broken);
		return { text: t('fails.route.broken', { from: e ? nameOf(e.from) : '', to: e ? nameOf(e.to) : '' }), cls: 'bad' };
	}
	if (edges.length === 0) return { text: t('fails.route.nopath'), cls: '' };
	if (r.kind === 'direct') return { text: t('fails.route.home'), cls: '' };
	if (edges.every((e) => e.state === 'ok')) return { text: t('fails.route.fine'), cls: 'ok' };
	return { text: t('fails.route.unknown'), cls: '' };
}

/** Что направлено в маршрут и какие запросы устройства на нём отказали. */
export function RouteBody({ r, map, session, t }: { r: Route; map: RouteMap; session: boolean; t: T }) {
	const edges = pathEdges(r, map);
	const rules = [...r.rules.slice(0, 8), ...(r.rules.length > 8 ? [`+${r.rules.length - 8}`] : [])];
	// Отказы есть, а красного звена нет: что это значит, зависит от того,
	// проверялся ли путь вообще.
	let why: Key | null = null;
	if (r.failed.length > 0 && !r.broken && !r.closed) {
		if (r.kind === 'direct') why = 'fails.req.direct';
		else if (edges.length > 0 && edges.every((e) => e.state === 'ok')) why = 'fails.req.site';
		else why = 'fails.req.nolink';
	}
	return (
		<>
			{rules.length > 0 || r.tail ? (
				<div class="f-rules">
					{rules.map((x) => (
						<code key={x}>{x}</code>
					))}
					{r.tail ? <code class="tail">{t('fails.route.tail')}</code> : null}
				</div>
			) : null}
			{session ? (
				<div class="f-req">
					{t('fails.req', { ok: r.ok.length, bad: r.failed.length })}
					{why ? <span class="f-why"> · {t(why)}</span> : null}
				</div>
			) : null}
			{r.failed.length > 0 ? (
				<ul class="f-fails">
					{r.failed.slice(0, 12).map((x) => (
						<FailRow key={x.key} x={x} t={t} />
					))}
					{r.failed.length > 12 ? <li class="more">{t('fails.req.more', { n: r.failed.length - 12 })}</li> : null}
				</ul>
			) : null}
		</>
	);
}

export function FailRow({ x, t }: { x: WatchTarget; t: T }) {
	return (
		<li>
			<span class="f-host">{x.name}</span>
			<span class="f-net">{x.net}</span>
			<span class="f-cnt">{x.dial_errors > 0 ? t('fails.req.dials', { n: x.dial_errors }) : t(`fails.verdict.${x.verdict}` as Key)}</span>
			{x.last_error ? <span class="f-err">{x.last_error}</span> : null}
		</li>
	);
}

/** Кнопка проверки набора проб; при паузе ISP-прокси — с отсчётом. */
export function TestButton({
	refs,
	label,
	tester,
	locked,
	cls = 'mini',
	text,
}: {
	refs: ProbeRef[] | null;
	label: string;
	tester: Tester;
	locked: boolean;
	cls?: string;
	/** Надпись на кнопке, если не совпадает с подписью (▶). */
	text?: string;
}) {
	const scope = refs ? scopeOf(refs) : null;
	const why = tester.blocked(scope);
	return (
		<button
			type="button"
			class={cls}
			disabled={locked || tester.busy || !!why}
			title={why ?? label}
			aria-label={label}
			onClick={() => tester.run(scope)}
		>
			{why && text ? why : (text ?? (why ? `${label} · ${why}` : label))}
		</button>
	);
}

/** Почему звено не проверяется с роутера. */
function untestable(e: GEdge): Key {
	if (e.from === 'client') return 'fails.sel.why.client';
	if (e.to === 'home') return 'fails.sel.why.home';
	if (e.to === 'net') return 'fails.sel.why.net';
	return 'fails.sel.why.nothing';
}

/** Полоса под схемой: что выбрано, его состояние и кнопка проверки. */
export function Selection({
	sel,
	map,
	ledger,
	tester,
	locked,
	onClose,
	t,
	lang,
}: {
	sel: Sel;
	map: RouteMap;
	ledger: PathLedger | null;
	tester: Tester;
	locked: boolean;
	onClose(): void;
	t: T;
	lang: Lang;
}) {
	if (!sel) return <p class="hint f-selhint">{t('fails.sel.hint')}</p>;
	const nameOf = namer(map, t);
	let title = '';
	let state: GEdge['state'] | null = null;
	let ms: number | null = null;
	let refs: ProbeRef[] = [];
	let btn: Key = 'fails.sel.edge';
	let why: Key | null = null;

	if (sel.kind === 'edge') {
		const e = map.edges.find((x) => x.id === sel.id);
		if (!e) return null;
		title = `${nameOf(e.from)} → ${nameOf(e.to)}`;
		state = e.state;
		ms = e.ms;
		if (e.probe) refs = [e.probe];
		else why = untestable(e);
	} else if (sel.kind === 'node') {
		const n = map.nodes.find((x) => x.id === sel.id);
		if (!n) return null;
		title = nameOf(n.id);
		refs = n.probes;
		btn = 'fails.sel.node';
		if (refs.length === 0) why = 'fails.sel.why.nothing';
	} else if (sel.kind === 'route') {
		const r = map.routes.find((x) => x.id === sel.id);
		if (!r) return null;
		title = routeTitle(r, t);
		refs = routeProbes(r, map);
		btn = 'fails.sel.route';
		if (refs.length === 0) why = r.kind === 'direct' ? 'fails.sel.why.home' : 'fails.sel.why.nothing';
	} else {
		const row = map.hopTable.rows.find((x) => x.id === sel.id);
		if (!row) return null;
		title = row.kind === 'direct' ? t('fails.table.direct') : row.name;
		refs = row.probes;
		btn = row.kind === 'direct' ? 'fails.sel.node' : 'fails.sel.row';
		if (refs.length === 0) why = 'fails.sel.why.nothing';
	}

	const when = stampOf(ledger, refs);
	const touches = refs.length > 0 && touchesISP(scopeOf(refs));
	return (
		<div class="f-sel" role="status">
			<div class="f-selhead">
				<span class="f-seltitle">{title}</span>
				{state ? (
					<span class={`f-selstate ${state}`}>
						{t(`fails.state.${state}` as Key)}
						{ms != null ? ` · ${ms} ${t('fails.ms')}` : ''}
					</span>
				) : null}
				<button type="button" class="f-selx" aria-label={t('fails.sel.close')} onClick={onClose}>
					×
				</button>
			</div>
			<div class="f-selbody">
				{why ? (
					<span class="f-selwhy">{t(why)}</span>
				) : (
					<>
						<span class="f-selwhen">
							{when ? t('fails.sel.when', { when: fmtTime(when, lang) }) : t('fails.sel.never')}
							{touches ? ` · ${t('fails.sel.isp')}` : ''}
						</span>
						<TestButton refs={refs} label={t(btn)} tester={tester} locked={locked} />
					</>
				)}
			</div>
		</div>
	);
}
