import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { api, ApiError, T as BUDGET } from '../api/client';
import { describe, errCode, failText, jobText, STALE_CODES, BRIDGE_STALE_CODES, WHY_CODES } from '../api/describe';
import type {
	AutopoolDraft,
	AutopoolResponse,
	HopsDraft,
	HopsResponse,
	NikkiExitsResponse,
	PathTestResponse,
	SubLinkResponse,
	BridgeState,
	Job,
	JobAccepted,
	LogsResponse,
	Mode,
	NetworksResponse,
	ProxiesResponse,
	RulesDraft,
	RulesetsCatalog,
	RulesetsResponse,
	SavedNetwork,
	ScanResponse,
	SetsResponse,
	Status,
	SubscriptionURL,
	SubscriptionsResponse,
	WatchHosts,
	WatchState,
} from '../api/types';
import { bridgeReason, upstreamReason } from '../api/reasons.gen';
import { fmtTime, loadLang, makeT, saveLang, type Lang } from '../i18n';
import { RETRY_MS } from '../state/consts';
import { jobOn, resolveJob, useSvc } from '../state/job';
import { useLock, type Lock } from '../state/lock';
import { usePoll } from '../state/poll';
import { useSide } from '../state/side';
import { useWatchPoll } from '../state/watch';
import { Section, Skel, Spin, useMedia } from './bits';
import { bridgeProblem, bridgeSummary } from './Bridge';
import { Engine, engineSummary, engineTitle } from './Engine';
import { rulesSummary } from './Rulesets';
import { poolLeft, poolSummary } from './Autopool';
import { hopsSummary } from './Hops';
import { phonesSummary } from './Phones';
import { Settings, SETTINGS_ROWS, type SettingsRow } from './Settings';
import { BridgeForm, NetworkForm, type BridgeBody, type NetBody, type NetSeed } from './Sheets';
import { Shelf } from './Shelf';
import { subSummary } from './Subscription';
import { Uplink } from './Uplink';
import { Watch, watchSummary } from './Watch';
import type { SubDraft } from './Subscription';
import { ISP_REST_MS, mergePathTest, type PathLedger, type PathScope, touchesISP } from '../state/pathtest';
import { Fails } from './Fails';

const MODES: Mode[] = ['nikki', 'b4', 'off'];

/**
 * Куда ведёт адрес: на главную или на экран настроек, и какой раздел там
 * открыт. #routes / #sub / #bridge — настройки (старый #subscription из
 * закладок — тоже подписка), #settings — настройки с первым разделом; всё
 * остальное — главная, где хеш по-прежнему раскрывает аккордеон (fromHash).
 */
type Route = { screen: 'main' } | { screen: 'settings'; row: SettingsRow | '' } | { screen: 'watch' } | { screen: 'fails' };

function routeOf(hash: string): Route {
	const h = hash.replace(/^#/, '');
	// Наблюдатель — третий экран, и хеш у него свой (ADR-0043). Стоит РАНЬШЕ
	// разбора настроек: иначе #watch уехал бы в ветку «всё остальное», то
	// есть на главную, где раскрыл бы несуществующий раздел аккордеона.
	if (h === 'watch') return { screen: 'watch' };
	// Детектор отказов — четвёртый экран (ADR-0051), по той же причине раньше настроек.
	if (h === 'fails') return { screen: 'fails' };
	if (h === 'settings') return { screen: 'settings', row: 'routes' };
	if (h === 'subscription') return { screen: 'settings', row: 'sub' };
	if ((SETTINGS_ROWS as string[]).includes(h)) return { screen: 'settings', row: h as SettingsRow };
	return { screen: 'main' };
}

export function App() {
	const [lang, setLang] = useState<Lang>(loadLang);
	const t = useMemo(() => makeT(lang), [lang]);
	useEffect(() => saveLang(lang), [lang]);

	const wide = useMedia('(min-width: 900px)');

	const poll = usePoll();
	const lock = useLock(t('err.busy'), (e) => describe(e, t));
	const svc = useSvc();

	const nets = useSide<NetworksResponse>('wifiNetworks');
	const scan = useSide<ScanResponse>('wifiScan');
	const nikki = useSide<ProxiesResponse>('nikkiProxies');
	const sets = useSide<SetsResponse>('b4Sets');
	const logs = useSide<LogsResponse>('logs');
	const bridge = useSide<BridgeState>('bridge');
	const sub = useSide<SubscriptionsResponse>('subscriptions');
	const rulesets = useSide<RulesetsResponse>('nikkiRulesets');
	const catalog = useSide<RulesetsCatalog>('nikkiRulesetsCatalog');
	const autopool = useSide<AutopoolResponse>('nikkiAutopool');
	// Свои выходы (ADR-0050): пул хопов и ноды — из файлов демона, группы
	// EXIT-* — у живого движка, ссылка на подписку телефонов — по запросу.
	const hops = useSide<HopsResponse>('nikkiHops');
	const exitGroups = useSide<NikkiExitsResponse>('nikkiExits');
	const subLink = useSide<SubLinkResponse>('subLink');

	const [netForm, setNetForm] = useState<NetSeed | null>(null);
	// Экран — из адреса, и только из него: кнопка «назад» браузера обязана
	// возвращать с настроек на главную без нашего участия.
	const [route, setRoute] = useState<Route>(() => routeOf(location.hash));
	// Колокольчик: список проблем свёрнут, красная точка — пока не открыли.
	// Открытие гасит точку: список увиден, а не решён.
	const [bellOpen, setBellOpen] = useState(false);
	const [seen, setSeen] = useState<string[]>([]);
	// Черновик наборов живёт в памяти вкладки и теряется при F5 — осознанно:
	// сохранённый черновик пережил бы и смену режима, и правку по ssh, то
	// есть однажды применил бы выбор поверх файла, которого владелец уже
	// не помнит.
	const [rulesDraft, setRulesDraft] = useState<RulesDraft | null>(null);
	const [poolDraft, setPoolDraft] = useState<AutopoolDraft | null>(null);
	const [hopsDraft, setHopsDraft] = useState<HopsDraft | null>(null);
	// Какой черновик ушёл каким джобом: снимается он только успехом этого
	// джоба (эффект конца операции ниже).
	const rulesApplied = useRef<{ id: string; draft: RulesDraft } | null>(null);
	const poolApplied = useRef<{ id: string; draft: AutopoolDraft } | null>(null);
	const hopsApplied = useRef<{ id: string; draft: HopsDraft } | null>(null);
	const [bridgeForm, setBridgeForm] = useState(false);
	// Наблюдатель опрашивается СВОИМ циклом и только пока его экран открыт:
	// состояние сессии велико, а нужно оно ровно здесь. И только этот опрос
	// продлевает TTL сессии — иначе «закрыл вкладку, через минуту погасло»
	// перестало бы работать у всякого, кто просто ушёл на главную.
	// Детектор отказов читает ту же сессию: запросы устройства ложатся на
	// его схему. Открытый детектор продлевает сессию так же, как сам наблюдатель.
	const watch = useWatchPoll(route.screen === 'watch' || route.screen === 'fails');
	// Замер звеньев живёт в памяти вкладки: он про «сейчас», и устаревший
	// после F5 был бы хуже пустого.
	const [pathTest, setPathTest] = useState<PathLedger | null>(null);
	// Пауза ISP-прокси после пробы выхода за нодой (ADR-0054): только эта
	// вкладка, демон её не знает.
	const [ispRestUntil, setIspRestUntil] = useState(0);
	const watchHosts = useSide<WatchHosts>('watchHosts');
	// Скрытые провалы помнятся ПО СОБЫТИЮ, а не флагом «больше не показывать»:
	// крестик значит «я прочитал это», а не «отключить сообщения».
	const [failHidden, setFailHidden] = useState('');
	const [bridgeFailHidden, setBridgeFailHidden] = useState('');
	const [open, setOpen] = useState<Record<string, boolean>>(() => fromHash());

	// Единственный слушатель хеша. Настройки пишут свой раздел через
	// replaceState — оно события не порождает, и состояние React остаётся
	// источником правды; сюда приходят только переходы по ссылкам и «назад».
	useEffect(() => {
		const on = () => {
			const r = routeOf(location.hash);
			setRoute(r);
			if (r.screen === 'main') setOpen(fromHash());
		};
		addEventListener('hashchange', on);
		return () => removeEventListener('hashchange', on);
	}, []);

	const status = poll.status;
	const { running, failed, locked } = resolveJob(status, poll.seed, lock.busy, poll.skewMs);

	// ─── побочные списки ───

	const retryAt = useRef<Record<string, number>>({});
	const seenFp = useRef('');
	const wfp = status?.wireless_fingerprint;

	useEffect(() => {
		if (!wfp) return;
		if (nets.value && nets.value.fingerprint === wfp) {
			seenFp.current = wfp;
			return;
		}
		if (seenFp.current === wfp) return;
		// Отметка ставится по факту ЗАПИСИ ответа, а не перед отправкой:
		// иначе разовый отказ запирал бы карточку насмерть — конфигурация
		// больше не менялась, отпечаток тот же, повтора нет ни одного.
		const now = Date.now();
		if (now < (retryAt.current['nets'] ?? 0)) return;
		retryAt.current['nets'] = now + RETRY_MS;
		// load не бросает: отказ приходит как false. Отметить отпечаток
		// после отказа значило бы запереть карточку на «не отвечает» —
		// ровно то, от чего предостерегает комментарий выше.
		void nets.load().then((ok) => {
			if (ok) seenFp.current = wfp;
		});
	}, [wfp, nets]);

	const mode: Mode | 'unknown' = MODES.includes(status?.mode as Mode)
		? (status?.mode as Mode)
		: 'unknown';

	const svcNikki = svc('nikki', !!status?.nikki.available, running ?? failed, poll.stale);
	const svcB4 = svc('b4', !!status?.b4.available, running ?? failed, poll.stale);

	// Списки движков грузятся, только когда движок отвечает: запрос к
	// лежащему движку — это гарантированный отказ, который панель тут же
	// покажет как «не отвечает», хотя и так знает это из статуса.
	//
	// Первая загрузка идёт через ensure, а не load: эти эффекты срабатывают
	// на каждом тике опроса, и load отправлял бы новый запрос каждую секунду,
	// выбрасывая ответ предыдущего (state/side.ts).
	const hasStatus = !!status;
	useEffect(() => {
		if (svcNikki === 'up') nikki.ensure();
	}, [svcNikki, nikki]);
	useEffect(() => {
		if (svcB4 === 'up') sets.ensure();
	}, [svcB4, sets]);
	useEffect(() => {
		if (hasStatus) logs.ensure({ query: { n: '5' } });
	}, [hasStatus, logs]);
	useEffect(() => {
		if (hasStatus) sub.ensure();
	}, [hasStatus, sub]);
	useEffect(() => {
		if (hasStatus) bridge.ensure();
	}, [hasStatus, bridge]);

	// Наборы — исключение из правила «список движка ждёт живого движка»:
	// выбор лежит в файле, и демон отдаёт его с live:false, когда Nikki
	// молчит. Грузятся при любом режиме: полка на главной сводит их всегда,
	// а ждать svcNikki значило бы прятать раздел ровно в том случае, ради
	// которого его и открывают.
	useEffect(() => {
		if (hasStatus) rulesets.ensure();
	}, [hasStatus, rulesets]);

	// Авто-пул грузится по тому же правилу и по той же причине: состав узлов
	// он берёт из манифеста подписки, а не у mihomo, и живой размер группы
	// трёхзначен. Ждать svcNikki значило бы гасить раздел ровно тогда, когда
	// в него и лезут — разбираться, почему обход ушёл не через тот узел.
	useEffect(() => {
		if (hasStatus) autopool.ensure();
	}, [hasStatus, autopool]);

	// Пул хопов — по тому же правилу: он из файлов демона, движок не нужен.
	// Ссылка на подписку — только на экране настроек: в ней секрет, и
	// держать её в памяти вкладки без нужды незачем.
	useEffect(() => {
		if (hasStatus) hops.ensure();
	}, [hasStatus, hops]);
	useEffect(() => {
		if (hasStatus && route.screen === 'settings') void subLink.load();
	}, [hasStatus, route.screen, subLink]);

	// Подписка обновилась — журнал, узлы и пул перечитываются ПО ФАКТУ, а не
	// по нажатию. last_update — метка последней строки журнала (status.go):
	// она сдвигается и на удачном обновлении, и на провале, и на обновлении
	// по расписанию. Перечитывание сразу после 202 читало СТАРОЕ: джоб к тому
	// моменту едва начался, и журнал не менялся до F5.
	const subAt = status ? (status.subscription?.last_update ?? '') : undefined;
	const seenSubAt = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (subAt === undefined) return;
		const prev = seenSubAt.current;
		seenSubAt.current = subAt;
		// Первый статус — не событие: списки и так грузятся сами.
		if (prev === undefined || prev === subAt) return;
		void logs.load({ query: { n: '5' } });
		if (svcNikki === 'up') void nikki.load();
		void autopool.load();
		// Пул хопов демон пересобирает после обновления подписки.
		void hops.load();
	}, [subAt, svcNikki, logs, nikki, autopool, hops]);

	// Список устройств грузится при КАЖДОМ заходе на экран и после остановки
	// наблюдения: между этими моментами он не меняется настолько, чтобы
	// платить за него запросом каждую секунду. Раньше он грузился один раз
	// за жизнь вкладки, и «говорит сейчас» при втором заходе было вчерашним.
	const loadWatchHosts = watchHosts.load;
	useEffect(() => {
		if (route.screen === 'watch') void loadWatchHosts();
	}, [route.screen, loadWatchHosts]);

	// Группы выходов для схемы детектора: на главной их грузит карточка
	// Nikki, а сюда можно прийти и по прямой ссылке.
	const loadExitGroups = exitGroups.load;
	useEffect(() => {
		if (route.screen === 'fails') void loadExitGroups();
	}, [route.screen, loadExitGroups]);

	// Уход из режима nikki уносит черновик: раздел принадлежит режиму, и
	// вернувшийся владелец не должен обнаружить непринятые правки для
	// движка, который всё это время был выключен.
	useEffect(() => {
		if (mode === 'nikki') return;
		setRulesDraft(null);
	}, [mode]);

	// Список движка перечитывается, когда движок только что поднялся: до
	// этого момента его ответом был отказ, и без перечитывания панель
	// осталась бы с «не отвечает» до F5.
	const wasUp = useRef({ nikki: false, b4: false });
	useEffect(() => {
		if (svcNikki === 'up' && !wasUp.current.nikki) {
			void nikki.load();
			// Наборы перечитываются вместе с узлами: до подъёма движка ответ
			// нёс live:false и null вместо загрузки, и без перечитывания
			// панель до F5 утверждала бы «неизвестно» про уже загруженное.
			void rulesets.load();
			// И пул — по тому же счёту: pool_size у молчащего движка приезжал
			// null, и без перечитывания раздел до F5 утверждал бы «движок не
			// ответил» про уже собранную группу.
			void autopool.load();
			void exitGroups.load();
		}
		wasUp.current.nikki = svcNikki === 'up';
	}, [svcNikki, nikki, rulesets, autopool, exitGroups]);
	useEffect(() => {
		if (svcB4 === 'up' && !wasUp.current.b4) void sets.load();
		wasUp.current.b4 = svcB4 === 'up';
	}, [svcB4, sets]);

	// Результат операции вместо тишины.
	//
	// Джоб доводит демон, а не панель: act снимает свой замок сразу после 202,
	// и без этого наблюдателя нажатие «Nikki» заканчивалось молчанием —
	// баннер просто когда-нибудь менялся. Отслеживается ПЕРЕХОД в done, а не
	// само состояние: демон держит завершённый джоб пять секунд, и без
	// запоминания id тост показывался бы все пять.
	//
	// Отслеживается конец ЛЮБОЙ операции — done и failed: черновик и проброс
	// зависят от исхода, а не только от успеха. Тосты — только на done:
	// провал и так показывает слот.
	const seenEnd = useRef<string | null>(null);
	useEffect(() => {
		if (!status) return;
		const j = status.job;
		// Первый статус — не событие: джоб, закончившийся до открытия
		// вкладки (в другой вкладке, по расписанию), не должен встречать
		// владельца тостом «готово» про то, чего он не нажимал.
		if (seenEnd.current === null) {
			seenEnd.current = j && j.state !== 'running' ? j.id : '';
			return;
		}
		if (!j || j.state === 'running') return;
		if (seenEnd.current === j.id) return;
		seenEnd.current = j.id;

		// Черновик снимается только УСПЕХОМ своего джоба: снятый на 202, он
		// прятал «Применить» с кольцом на всё время джоба, раздел показывал
		// старое, а провал уносил правки владельца.
		const ra = rulesApplied.current;
		const rulesMine = !!ra && ra.id === j.id;
		if (rulesMine) rulesApplied.current = null;
		const pa = poolApplied.current;
		const poolMine = !!pa && pa.id === j.id;
		if (poolMine) poolApplied.current = null;
		const dropRules = () => {
			if (ra && rulesMine) setRulesDraft((cur) => (cur === ra.draft ? null : cur));
		};
		const dropPool = () => {
			if (pa && poolMine) setPoolDraft((cur) => (cur === pa.draft ? null : cur));
		};
		const ha = hopsApplied.current;
		const hopsMine = !!ha && ha.id === j.id;
		if (hopsMine) hopsApplied.current = null;

		// Проброс перечитывается по концу джоба, а не на 202: тогда джоб
		// едва начинался, и раздел до F5 показывал состояние «до».
		if (j.kind === 'bridge') void bridge.load();

		if (j.state !== 'done') return;
		// У наборов свой тост: после применения важно не «готово», а какие
		// наборы не загрузились. Общее «готово» это скрыло бы, и владелец
		// узнал бы о неработающем правиле только по неработающему сайту.
		// У пула свой тост: важно не «готово», а сколько узлов в нём
		// осталось — иначе владелец узнает о слишком жадном фильтре только
		// по неработающему обходу.
		// Пул хопов и перечитка нод: после них движок перезапущен или
		// перечитал провайдер — группы выходов и экран пула надо обновить.
		if (j.kind === 'hops' || j.kind === 'exits') {
			void (async () => {
				const dropHops = () => {
					if (ha && hopsMine) setHopsDraft((cur) => (cur === ha.draft ? null : cur));
				};
				void exitGroups.load();
				try {
					const r = await api<HopsResponse>('nikkiHops', { timeoutMs: BUDGET.SIDE });
					hops.put(r);
					dropHops();
					lock.flash(
						j.kind === 'hops' ? t('hops.done', { n: r.pool.length }) : t('job.done', { what: jobText(j, t) }),
						'ok',
					);
				} catch {
					await hops.load();
					dropHops();
					lock.flash(t('job.done', { what: jobText(j, t) }), 'ok');
				}
			})();
			return;
		}
		if (j.kind === 'autopool') {
			void (async () => {
				try {
					const r = await api<AutopoolResponse>('nikkiAutopool', { timeoutMs: BUDGET.SIDE });
					autopool.put(r);
					dropPool();
					lock.flash(t('pool.done', { n: r.pool_size ?? poolLeft({ mode: r.mode, nodes: r.nodes }, r.available) }), 'ok');
				} catch {
					await autopool.load();
					dropPool();
				}
			})();
			return;
		}
		// У подписки тоже свой тост: важно не «готово», а сколько узлов
		// приехало. Строка журнала пишется ВНУТРИ джоба, поэтому статус,
		// сообщивший done, уже несёт её итог.
		// Провал подписки приходит джобом failed, а не done со строкой fail
		// (RunOnce возвращает ошибку), — его показывает слот.
		if (j.kind === 'subscription') {
			// Итоги по каждой подписке лежат в их списке — перечитать после
			// любого исхода, а не только удачного.
			void sub.load();
			if (status.subscription?.status === 'ok') {
				if (status.subscription.partial) lock.flash(t('sub.partial'), 'warn');
				else lock.flash(t('sub.done', { n: status.subscription.nodes }), 'ok');
				return;
			}
		}
		if (j.kind === 'rulesets') {
			void (async () => {
				try {
					const r = await api<RulesetsResponse>('nikkiRulesets', { timeoutMs: BUDGET.SIDE });
					rulesets.put(r);
					dropRules();
					const bad = r.sets.filter((x) => x.loaded === false);
					if (bad.length === 0) {
						lock.flash(t('rules.done', { n: r.sets.length }), 'ok');
						return;
					}
					lock.flash(
						t('rules.done.partial', {
							bad: bad.length,
							n: r.sets.length,
							names: bad.map((x) => x.name).join(', '),
						}),
						'warn',
					);
				} catch {
					// Перечитать не вышло — сказать про завершение всё равно
					// надо: молчание после нажатия читается как зависание.
					await rulesets.load();
					dropRules();
					lock.flash(t('job.done', { what: jobText(j, t) }), 'ok');
				}
			})();
			return;
		}
		const secs =
			j.finished_at && j.started_at
				? (new Date(j.finished_at).getTime() - new Date(j.started_at).getTime()) / 1000
				: null;
		lock.flash(
			secs != null && secs >= 0
				? t('job.done.timed', { what: jobText(j, t), sec: secs.toFixed(1) })
				: t('job.done', { what: jobText(j, t) }),
			'ok',
		);
	}, [status, lock, t, rulesets, autopool, bridge, hops, exitGroups]);

	// ─── действия ───

	const loadNets = nets.load;

	const post = useCallback(
		<R,>(route: Parameters<typeof api>[0], body: unknown, timeoutMs?: number, ifMatch?: string) =>
			api<R>(route, {
				method: 'POST',
				body: JSON.stringify(body ?? {}),
				...(ifMatch ? { headers: { 'If-Match': ifMatch } } : {}),
				...(timeoutMs ? { timeoutMs } : {}),
			}),
		[],
	);

	const onMode = (m: Mode) =>
		void lock.act(`mode:${m}`, async () => {
			poll.sow(await post<JobAccepted>('mode', { mode: m }, BUDGET.MODE));
		});

	const onPickProxy = (name: string) =>
		void lock.act(
			`proxy:${name}`,
			() => post<ProxiesResponse>('nikkiProxy', { name }),
			() => nikki.load(),
		);

	const onToggleSet = (id: string, enabled: boolean) =>
		void lock.act(
			`set:${id}`,
			async () => sets.put(await post<SetsResponse>('b4Set', { id, enabled })),
			async () => {},
		);

	const onTest = () =>
		void lock.act(
			'test',
			async () => {
				const r = await post<ProxiesResponse>('nikkiTest', {}, BUDGET.TEST);
				nikki.put(r);
				const s = r.test;
				if (!s || typeof s.total !== 'number') return;
				if (s.total === 0) lock.flash(t('srv.test.empty'), 'warn');
				else if (s.measured === 0) lock.flash(t('srv.test.none', { n: s.total }), 'err');
				else if (s.skipped) lock.flash(t('srv.test.cut', { ok: s.measured, n: s.total }), 'warn');
				else if (s.failed)
					lock.flash(t('srv.test.part', { ok: s.measured, n: s.total, bad: s.failed }), 'warn');
				else lock.flash(t('srv.test.ok', { n: s.total }), 'ok');
			},
			async () => {},
		);

	const onScan = () =>
		void lock.act('scan', async () => {
			scan.put(await api<ScanResponse>('wifiScan', { timeoutMs: BUDGET.SCAN }));
		});

	const onConnect = (n: SavedNetwork) =>
		void lock.act(`switch:${n.id}`, async () => {
			try {
				poll.sow(await post<JobAccepted>('upstream', { id: n.id }, BUDGET.MODE, nets.value?.fingerprint));
			} catch (e) {
				// Устаревший список лечится перечитыванием, а не повтором.
				if (STALE_CODES.has(errCode(e))) await loadNets();
				throw e;
			}
		});

	const onDeleteNet = (n: SavedNetwork) =>
		void lock.act(
			`del:${n.id}`,
			() =>
				api('wifiNetworksById', {
					method: 'DELETE',
					params: { id: n.id },
					headers: { 'If-Match': nets.value?.fingerprint ?? '' },
				}),
			loadNets,
		);

	const saveNetwork = async (body: NetBody, setErr: (s: string) => void) => {
		try {
			return await api<NetworksResponse>('wifiNetworks', {
				method: 'POST',
				body: JSON.stringify(body),
				headers: { 'If-Match': nets.value?.fingerprint ?? '' },
			});
		} catch (e) {
			// Ошибка показывается РОВНО ОДИН раз — здесь, в форме. Пробросить
			// её выше значило бы получить второй тост другими словами, и общий
			// текст перебил бы точный.
			if (STALE_CODES.has(errCode(e))) await loadNets();
			setErr(describe(e, t));
			return null;
		}
	};

	const onSaveNet = (body: NetBody, setErr: (s: string) => void) =>
		void lock.act(
			'save',
			async () => {
				const r = await saveNetwork(body, setErr);
				if (r) {
					nets.put(r);
					setNetForm(null);
				}
			},
			async () => {},
		);

	const onSaveConnect = (body: NetBody, setErr: (s: string) => void) =>
		void lock.act(
			'save:connect',
			async () => {
				// Снимок id ДО записи: свою запись мы находим диффом по id, а
				// не поиском по ssid — одинаковые ssid штатны (ADR-0005), и
				// поиск по имени на втором профиле находил бы две записи.
				const before = new Set((nets.value?.networks ?? []).map((n) => n.id));
				const r = await saveNetwork(body, setErr);
				if (!r) return;
				setNetForm(null);
				nets.put(r);
				const fresh = r.networks.filter((n) => n.id && !before.has(n.id));
				if (fresh.length !== 1) {
					lock.flash(t('wifi.saved.pick', { ssid: body.ssid }), 'warn');
					return;
				}
				// Ключ занятости переезжает на строку сети ПЕРЕД вторым
				// вызовом: пока он был 'save:connect', форма уже закрыта, а признака
				// работы нет — до восьми секунд молчания после нажатия.
				const target = fresh[0];
				if (!target) return;
				lock.rekey(`switch:${target.id}`);
				try {
					poll.sow(await post<JobAccepted>('upstream', { id: target.id }, BUDGET.MODE, r.fingerprint));
				} catch (e) {
					// Своя ветка: сеть СОХРАНЕНА, и общее «не удалось» после
					// закрытой формы читается как «ничего не сохранилось» —
					// владелец заводит сеть второй раз, и у него два профиля
					// одной сети с разными паролями.
					lock.flash(t('wifi.saved.nolink', { ssid: body.ssid, why: describe(e, t) }), 'warn');
				}
			},
			async () => {},
		);

	const postBridge = async (route: 'bridgeEnable' | 'bridgeDisable' | 'bridgeAccess', body: unknown) => {
		try {
			const r = await post<JobAccepted>(route, body, BUDGET.MODE, bridge.value?.fingerprint);
			poll.sow(r);
			return r;
		} catch (e) {
			if (BRIDGE_STALE_CODES.has(errCode(e))) await bridge.load();
			throw e;
		}
	};

	// Проба — прямой запрос, а не bridge.load: load глотает отказ и пишет
	// null, то есть медленная проба молча гасила раздел до «не отвечает»,
	// уносила колокольчик и закрывала открытую форму — без единого тоста.
	const onBridgeProbe = () =>
		void lock.act('bridge:probe', async () => {
			bridge.put(await api<BridgeState>('bridge', { query: { probe: '1' }, timeoutMs: BUDGET.SIDE }));
		});

	const onBridgeAccess = (on: boolean) =>
		void lock.act(
			`bridge:access-${on ? 'on' : 'off'}`,
			() => postBridge('bridgeAccess', { enabled: on }),
		);

	const onBridgeDisable = () =>
		void lock.act('bridge:disable', () => postBridge('bridgeDisable', null));

	const onBridgeEnable = (body: BridgeBody, setErr: (s: string) => void) =>
		void lock.act(
			'bridge:enable',
			async () => {
				try {
					await postBridge('bridgeEnable', body);
					setBridgeForm(false);
				} catch (e) {
					// Единственный отказ, который лечится согласием, а не
					// правкой формы.
					if (errCode(e) !== 'relayd_missing') {
						setErr(describe(e, t));
						return;
					}
					if (!confirm(t('bridge.confirm.install'))) return;
					try {
						await postBridge('bridgeEnable', { ...body, install: true });
						setBridgeForm(false);
					} catch (e2) {
						setErr(describe(e2, t));
					}
				}
			},
		);

	// Журнал, узлы и пул здесь НЕ перечитываются: 202 приходит, когда джоб
	// едва начался, и перечитывание читало бы старое. Их перечитывает
	// наблюдатель за last_update выше — когда строка журнала уже записана.
	// Пул обязан перечитаться: демон после обновления пересобирает
	// провайдерский пул, и без свежего отпечатка следующее «Применить»
	// уходило бы в stale_autopool.
	const onUpdateSub = () =>
		void lock.act('sub', async () => {
			poll.sow(await post<JobAccepted>('subscriptionUpdate', {}));
		});

	const onWatchStart = (ip: string) =>
		void lock.act(
			`watch:${ip}`,
			async () => {
				watch.put(
					await api<WatchState>('watch', {
						method: 'POST',
						body: JSON.stringify({ ip }),
						timeoutMs: BUDGET.SIDE,
					}),
				);
			},
			async () => {},
		);

	// Без scope — полная проверка; со scope — выборочная (ADR-0054).
	const onPathTest = (scope: PathScope | null) =>
		void lock.act('pathtest', async () => {
			const res = await post<PathTestResponse>('nikkiPathtest', scope ? { only: scope } : {}, BUDGET.PATHTEST);
			if (touchesISP(scope)) setIspRestUntil(Date.now() + ISP_REST_MS);
			setPathTest((prev) => mergePathTest(prev, res, new Date().toISOString()));
			if (scope) {
				const n = res.hops.length + res.nodes.reduce((a, x) => a + (x.direct ? 1 : 0) + x.chains.length + x.exits.length, 0);
				lock.flash(t('fails.done', { n }), 'ok');
			}
		});

	const onWatchStop = () =>
		void lock.act(
			'watch',
			async () => {
				await api<void>('watch', { method: 'DELETE', timeoutMs: BUDGET.SIDE });
				watch.put({ active: false, unparsed: 0, dropped: 0 });
			},
			// Список устройств перечитывается ПОСЛЕ остановки: «говорит
			// сейчас» за время сессии успевает измениться, а выбирать
			// владелец будет по нему же.
			async () => {
				await watchHosts.load();
			},
		);

	const onApplyHops = (d: HopsDraft) =>
		void lock.act(
			'hops',
			async () => {
				try {
					const r = await api<JobAccepted>('nikkiHops', {
						method: 'PUT',
						body: JSON.stringify(d),
						headers: { 'If-Match': hops.value?.fingerprint ?? '' },
						timeoutMs: BUDGET.MODE,
					});
					poll.sow(r);
					if (r?.job) hopsApplied.current = { id: r.job.id, draft: d };
					else setHopsDraft(null);
				} catch (e) {
					if (errCode(e) === 'stale_hops') await hops.load();
					throw e;
				}
			},
			async () => {},
		);

	const onReloadExits = () =>
		void lock.act('exits', async () => {
			poll.sow(await post<JobAccepted>('exitsReload', {}, BUDGET.MODE));
		});

	const onRotateSub = (first: boolean) =>
		void lock.act(
			'subrotate',
			async () => {
				await post<{ url: string }>('subRotate', {}, BUDGET.SIDE);
				lock.flash(t(first ? 'phones.issued' : 'phones.rotated'), 'ok');
			},
			() => subLink.load(),
		);

	// Выбор в группе выхода — Select в движке, без джоба: ответ уже несёт
	// новое состояние групп.
	const onPickExit = (group: string, member: string) =>
		void lock.act(`exit:${group}|${member}`, async () =>
			exitGroups.put(await post<NikkiExitsResponse>('nikkiExitsSelect', { group, member })),
		);

	const onApplyPool = (d: AutopoolDraft) =>
		void lock.act(
			'autopool',
			async () => {
				try {
					const r = await api<JobAccepted>('nikkiAutopool', {
						method: 'PUT',
						body: JSON.stringify(d),
						headers: { 'If-Match': autopool.value?.fingerprint ?? '' },
						timeoutMs: BUDGET.MODE,
					});
					poll.sow(r);
					if (r?.job) poolApplied.current = { id: r.job.id, draft: d };
					else setPoolDraft(null);
				} catch (e) {
					// Устаревший отпечаток лечится перечитыванием, а не
					// повтором: пул изменился, и повтор затёр бы чужую
					// правку тем же черновиком.
					if (errCode(e) === 'stale_autopool') await autopool.load();
					throw e;
				}
			},
			async () => {},
		);

	const onApplyRules = (d: RulesDraft, then?: () => void) =>
		void lock.act(
			'rulesets',
			async () => {
				try {
					const r = await api<JobAccepted>('nikkiRulesets', {
						method: 'PUT',
						body: JSON.stringify(d),
						headers: { 'If-Match': rulesets.value?.fingerprint ?? '' },
						timeoutMs: BUDGET.MODE,
					});
					poll.sow(r);
					if (r?.job) rulesApplied.current = { id: r.job.id, draft: d };
					else setRulesDraft(null);
				} catch (e) {
					// Устаревший отпечаток лечится перечитыванием, а не
					// повтором: файл наборов изменился, и повтор затёр бы
					// чужую правку тем же черновиком.
					if (errCode(e) === 'stale_rulesets') await rulesets.load();
					throw e;
				}
			},
			// then идёт после снятия замка: наблюдатель так останавливает
			// сессию следом за применением, и остановка не отбивается «занято».
			async () => then?.(),
		);

	// Каталог тянется лениво и ровно один раз: 60 КБ имён ради вкладки, куда
	// заходят редко. «Повторить» проходит сюда же — после отказа значение
	// null, а не объект, и запрет на повтор его бы и заблокировал.
	//
	// Зависимости — значение и load, а не сам catalog: useSide отдаёт новый
	// объект на каждой отрисовке, и колбэк от него менялся с каждым тиком
	// опроса. Эффект шага «Наборы» перезапускался вместе с ним, и отказавший
	// каталог молча перезапрашивался раз в секунду.
	const [catalogLoading, setCatalogLoading] = useState(false);
	const catalogValue = catalog.value;
	const loadCatalog = catalog.load;
	// Ref-страж: второй вызов, пока первый в пути, снимал бы флаг раньше
	// времени своим finally.
	const catalogBusy = useRef(false);
	const onLoadCatalog = useCallback(() => {
		if (catalogValue || catalogBusy.current) return;
		catalogBusy.current = true;
		setCatalogLoading(true);
		void loadCatalog().finally(() => {
			catalogBusy.current = false;
			setCatalogLoading(false);
		});
	}, [catalogValue, loadCatalog]);

	// Форма закрывается только успехом (done), а отказ показывается в ней
	// самой (setErr) и ровно один раз: закрытая до ответа, она при 400
	// «адрес не разбирается» уносила вставленный адрес с токеном, и его
	// приходилось искать и вставлять заново.
	const onSaveSub = (id: string | null, d: SubDraft, setErr: (s: string) => void, done: () => void) =>
		void lock.act(
			'suburl',
			async () => {
				// Основная подписка правится прежним путём и отвечает прежней
				// формой; остальные — списком. После любой записи список
				// перечитывается: источник правды — демон.
				let fetchable = true;
				try {
					if (id === 'main') {
						const r = await api<SubscriptionURL>('subscriptionsById', {
							method: 'PUT',
							params: { id },
							body: JSON.stringify({ url: d.url }),
						});
						fetchable = r.configured;
					} else if (id === null) {
						await api<SubscriptionsResponse>('subscriptions', { method: 'POST', body: JSON.stringify(d) });
					} else {
						await api<SubscriptionsResponse>('subscriptionsById', {
							method: 'PUT',
							params: { id },
							body: JSON.stringify(d),
						});
					}
				} catch (e) {
					setErr(describe(e, t));
					return;
				}
				done();
				await sub.load();
				// Кнопка обещает «Сохранить и скачать», а запись только пишет
				// настройку. Скачивание запускается здесь же, под тем же замком:
				// иначе владелец видел «сохранено» и ждал узлов, которых
				// никто не качал до расписания.
				if (!fetchable) {
					lock.flash(t('sub.url.saved'), 'ok');
					return;
				}
				lock.rekey('sub');
				try {
					poll.sow(await post<JobAccepted>('subscriptionUpdate', {}));
				} catch (e) {
					// Настройка СОХРАНЕНА — общее «не удалось» читалось бы как
					// «ничего не записалось».
					lock.flash(t('sub.url.saved.nofetch', { why: describe(e, t) }), 'warn');
				}
			},
			async () => {},
		);

	// Удаление — джоб: секция, кэш и пересборка пула из остальных подписок.
	const onDeleteSub = (id: string) =>
		void lock.act(
			`subdel:${id}`,
			async () => {
				poll.sow(await api<JobAccepted>('subscriptionsById', { method: 'DELETE', params: { id } }));
			},
			async () => {
				await sub.load();
			},
		);

	// Ссылка на морду Nikki ходит за адресом с секретом (до восьми секунд),
	// и без кольца на самой ссылке ожидание видно только в тосте.
	const [nikkiOpening, setNikkiOpening] = useState(false);
	const onNikkiPanel = useCallback(
		async (e: MouseEvent) => {
			if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
			e.preventDefault();
			setNikkiOpening(true);
			// Окно открывается ДО await: после него браузер уже не считает
			// это жестом владельца и блокирует вкладку.
			const w = window.open('', '_blank');
			if (w) w.opener = null;
			lock.flash(t('links.opening'), 'info');
			try {
				const r = await api<{ url: string }>('nikkiPanel', { timeoutMs: BUDGET.SIDE });
				if (w) w.location.replace(r.url);
				else lock.flash(t('links.blocked'), 'warn', { href: r.url, cta: t('links.blocked.cta') });
				if (w) lock.dropToast();
			} catch (err) {
				if (w) w.close();
				lock.flash(describe(err, t, 'links.err'), WHY_CODES.has(errCode(err)) ? 'warn' : 'err');
			} finally {
				setNikkiOpening(false);
			}
		},
		[lock, t],
	);

	// ─── экран ───

	if (!status) {
		return (
			<div class="page">
				<div class="shell">
					<div class="grid">
						<div class="card full">
							<Skel n={3} />
							{/* Строка под скелетом: без неё экран до первого ответа
							    и экран «демон молчит» были одинаковой пустотой. */}
							<p class={`hint${poll.stale ? ' bad' : ''}`} role="status">
								{poll.stale ? t('foot.stale') : t('boot')}
							</p>
						</div>
					</div>
				</div>
			</div>
		);
	}

	const toggle = (id: string) => setOpen((o) => ({ ...o, [id]: !o[id] }));
	const isOpen = (id: string) => wide || !!open[id];

	const problem = bridgeProblem(bridge.value);
	// Факты, о которых владелец должен узнать, даже когда смотрит на другое.
	// Не полоса над карточками, а список за колокольчиком: количество видно
	// всегда, точка говорит только о новизне (ADR-0042).
	const unsupported = nikki.value?.members.filter((m) => m.kind === 'unsupported') ?? [];
	const alerts: { id: string; title: string; text: string; act?: () => void; actLabel?: string; busy?: boolean }[] = [];
	if (problem) {
		alerts.push({
			id: `bridge:${problem}`,
			title: t(`problem.${problem}.title`),
			text: t(`problem.${problem}.text`, {
				pc: bridge.value?.pc_ip ?? '—',
				gw: bridge.value?.uplink?.gateway ?? '—',
			}),
			act: onBridgeProbe,
			actLabel: lock.on('bridge', 'probe') ? t('bridge.probing') : t('bridge.probe'),
			busy: lock.on('bridge', 'probe'),
		});
	}
	if (unsupported.length > 0) {
		alerts.push({
			id: `unsupported:${unsupported.length}`,
			title: t('sub.unsupported.title', { n: unsupported.length, names: unsupported.map((m) => m.name).join(', ') }),
			text: unsupported[0]?.reason ?? t('sub.unsupported.text'),
		});
	}
	const unseen = alerts.filter((a) => !seen.includes(a.id)).length;
	const openRow = (id: SettingsRow) => {
		// На широком экране раскрыты все — переключать нечего.
		const next = !wide && route.screen === 'settings' && route.row === id ? '' : id;
		// Пустой раздел — законное «всё свёрнуто». Подстановка 'routes' на
		// его место делала закрытие любого раздела открытием «Что в
		// туннель», а сам тот раздел не закрывался вовсе.
		setRoute({ screen: 'settings', row: next as SettingsRow | '' });
		history.replaceState(null, '', `#${next || 'settings'}`);
	};
	const w = watchSummary(status.watch, t);
	const watchRow = { id: 'watch' as const, title: t('shelf.watch'), summary: w.text, warn: w.warn };
	const failsRow = { id: 'fails' as const, title: t('shelf.fails'), summary: t('shelf.fails.sum') };
	const upFail = status.last_fail;
	const upFailKey = upFail ? `${upFail.reason}:${upFail.at}` : '';
	const brFail = bridge.value?.last_fail ?? status.bridge_last_fail ?? null;
	const brFailKey = brFail ? `${brFail.reason}:${brFail.at}` : '';

	const ap = status.ap ?? {};
	const apMeta = [
		ap.ssid ? t('ap.broadcasts', { ssid: ap.ssid }) : '',
		ap.band ? ap.band.toUpperCase() : '',
		ap.clients != null ? t('ap.clients', { n: ap.clients }) : '',
	]
		.filter(Boolean)
		.join(' · ');

	const links = status.links ?? { nikki: null, b4: null, luci: null };
	const dotColor = running ? 'var(--warn)' : mode === 'off' ? 'var(--muted-2)' : 'var(--ok)';
	const online = status.online?.ok;
	const ssid = status.configured_ssid || status.associated_ssid || '';

	const foot = (
		<footer class="foot">
			<span class={poll.stale ? 'stale' : running ? 'busy' : ''}>
				{poll.stale
					? t('foot.stale')
					: running
						? t('foot.busy', { what: jobText(running, t) })
						: t('foot.free')}
			</span>
			<span>{t('foot.updated', { when: fmtTime(status.generated_at, lang) })}</span>
		</footer>
	);

	// Живая область висит ПОСТОЯННО, на каждом экране и вне слота: область,
	// вставленная вместе со своим содержимым, не озвучивается.
	const live = (
		// sr-only, а не display:none: скрытый так узел выпадает из дерева
		// доступности, и область не озвучивала ничего.
		<div class="sr-only" role="status" aria-live="polite">
			{lock.toast ? lock.toast.msg : ''}
		</div>
	);

	// На настройках и в наблюдателе баннера нет, и без этой полосы операция,
	// запущенная ОТТУДА, шла молча: ни хода, ни итога, ни отказа «занято» —
	// только строка в подвале. Полоса плавает над страницей и появляется
	// лишь на время операции или тоста: сдвигать раздел под пальцем нельзя.
	const floatSlot = (
		<StatusSlot running={running} failed={failed} lock={lock} locked={locked} skewMs={poll.skewMs} t={t} float />
	);

	const langSwitch = (
		<div class="lang">
			{(['ru', 'en'] as const).map((l) => (
				<button key={l} type="button" aria-pressed={lang === l} onClick={() => setLang(l)}>
					{l.toUpperCase()}
				</button>
			))}
		</div>
	);

	const brFailNote =
		brFail && brFailKey !== bridgeFailHidden ? (
			<div class="note err full dismissable">
				<button type="button" class="x" onClick={() => setBridgeFailHidden(brFailKey)} title={t('ui.dismiss')} aria-label={t('ui.dismiss')}>
					✕
				</button>
				<h3>{t(`bridge.fail.${reasonKey(brFail.reason, 'bridge')}.title` as never)}</h3>
				<p>{t(`bridge.fail.${reasonKey(brFail.reason, 'bridge')}.text` as never)}</p>
				{brFail.detail ? <p class="detail">{brFail.detail}</p> : null}
			</div>
		) : null;

	// ─── экран наблюдателя ───
	//
	// Шапка своя, как у настроек: ссылка назад и имя экрана. Кнопка «назад»
	// браузера работает сама — экран берётся из хеша и только из него.
	if (route.screen === 'watch') {
		return (
			<div class="page">
				<div class="shell">
					<header class="top settings-top" data-part="top">
						<div class="top-id">
							<a class="toplink" href="#">
								‹ {t('watch.back')}
							</a>
							<span class="host">{t('watch.title')}</span>
							<span class="ap-meta">{t('watch.sub')}</span>
						</div>
						<div class="top-links">{langSwitch}</div>
					</header>
					<Watch
						state={watch.value}
						stale={watch.stale}
						hosts={watchHosts.value}
						mode={mode}
						applied={rulesets.value}
						draft={rulesDraft}
						setDraft={setRulesDraft}
						onStart={onWatchStart}
						onStop={onWatchStop}
						onApplyRules={onApplyRules}
						lock={lock}
						locked={locked}
						running={running}
						t={t}
						lang={lang}
					/>
					{foot}
				</div>
				{floatSlot}
				{live}
			</div>
		);
	}

	// ─── экран детектора отказов (ADR-0051) ───
	if (route.screen === 'fails') {
		return (
			<div class="page">
				<div class="shell">
					<header class="top settings-top" data-part="top">
						<div class="top-id">
							<a class="toplink" href="#">
								‹ {t('watch.back')}
							</a>
							<span class="host">{t('fails.title')}</span>
							<span class="ap-meta">{t('fails.sub')}</span>
						</div>
						<div class="top-links">{langSwitch}</div>
					</header>
					<Fails
						mode={mode}
						rulesets={rulesets.value}
						exits={exitGroups.value}
						hops={hops.value}
						proxies={nikki.value}
						watch={watch.value}
						test={pathTest}
						onTest={onPathTest}
						ispRestUntil={ispRestUntil}
						lock={lock}
						locked={locked}
						t={t}
						lang={lang}
					/>
					{foot}
				</div>
				{floatSlot}
				{live}
			</div>
		);
	}

	// ─── экран настроек ───
	if (route.screen === 'settings') {
		return (
			<div class="page">
				<div class="shell">
					<header class="top settings-top" data-part="top">
						<div class="top-id">
							<a class="toplink" href="#">
								‹ {t('settings.back')}
							</a>
							<span class="host">{t('settings.title')}</span>
							<span class="ap-meta">{t('settings.sub')}</span>
						</div>
						<div class="top-links">{langSwitch}</div>
					</header>
					<Settings
						row={route.row}
						onRow={openRow}
						wide={wide}
						t={t}
						lang={lang}
						lock={lock}
						locked={locked}
						running={running}
						status={status}
						rulesets={rulesets.value}
						autopool={autopool.value}
						poolDraft={poolDraft}
						setPoolDraft={setPoolDraft}
						onApplyPool={onApplyPool}
						hops={hops.value}
						hopsDraft={hopsDraft}
						setHopsDraft={setHopsDraft}
						onApplyHops={onApplyHops}
						onReloadExits={onReloadExits}
						subLink={subLink.value}
						onRotateSub={onRotateSub}
						catalog={catalog.value}
						catalogLoading={catalogLoading}
						draft={rulesDraft}
						setDraft={setRulesDraft}
						onApplyRules={onApplyRules}
						onLoadCatalog={onLoadCatalog}
						subs={sub.value}
						logs={logs.value}
						nikki={nikki.value}
						onUpdateSub={onUpdateSub}
						onSaveSub={onSaveSub}
						onDeleteSub={onDeleteSub}
						bridge={bridge.value}
						onBridgeProbe={onBridgeProbe}
						onBridgeAccess={onBridgeAccess}
						onBridgeDisable={onBridgeDisable}
						onOpenBridgeForm={() => setBridgeForm(true)}
						bridgeFail={brFailNote}
					/>
					{foot}
				</div>
				{floatSlot}
				{live}
				{bridgeForm && bridge.value ? (
					<BridgeForm
						state={bridge.value}
						lock={lock}
						locked={locked}
						t={t}
						onSubmit={onBridgeEnable}
						onClose={() => setBridgeForm(false)}
					/>
				) : null}
			</div>
		);
	}

	return (
		<div class="page">
			<div class="shell">
				{/* ─── шапка ─── */}
				<header class="top" data-part="top">
					<div class="top-id">
						<span class="dot" style={{ background: dotColor }} aria-hidden="true" />
						<span class="host">{status.hostname || 'netmoded'}</span>
						{apMeta ? <span class="ap-meta">{apMeta}</span> : null}
					</div>
					<div class="top-links">
						{/* Кнопка морды движка рисуется, ТОЛЬКО когда движок
						    отвечает (ADR-0024): серая заглушка отвечала бы на
						    вопрос «где панель Nikki» тем же молчанием, но при
						    этом ловила бы палец. */}
						{links.nikki && status.nikki.available ? (
							<a
								class="toplink"
								href={links.nikki}
								target="_blank"
								rel="noreferrer"
								title={t('links.nikki')}
								aria-label={t('links.nikki')}
								aria-busy={nikkiOpening}
								onClick={(e) => void onNikkiPanel(e as unknown as MouseEvent)}
							>
								{nikkiOpening ? <Spin /> : null} {t('links.nikki.short')} <span aria-hidden="true">↗</span>
							</a>
						) : null}
						{links.b4 && status.b4.available ? (
							<a class="toplink" href={links.b4} target="_blank" rel="noreferrer" title={t('links.b4')} aria-label={t('links.b4')}>
								b4 <span aria-hidden="true">↗</span>
							</a>
						) : null}
						{mode === 'off' ? <span class="toplink dead">{t('links.engines.off')}</span> : null}
						{/* LuCI виден ВСЕГДА, когда адрес роутера выводится:
						    uhttpd мы не гасим, и его живость не считаем — это
						    стоило бы пробы к чужой службе на каждом тике. */}
						{links.luci ? (
							<a class="toplink" href={links.luci} target="_blank" rel="noreferrer" title={t('links.luci')} aria-label={t('links.luci')}>
								LuCI <span aria-hidden="true">↗</span>
							</a>
						) : null}
						<button
							type="button"
							class={`toplink bell${alerts.length ? ' has' : ''}${bellOpen ? ' open' : ''}`}
							aria-expanded={bellOpen}
							aria-controls="alerts"
							aria-label={
								alerts.length
									? unseen
										? t('bell.label.new', { n: alerts.length, m: unseen })
										: t('bell.label', { n: alerts.length })
									: t('bell.label.none')
							}
							onClick={() => {
								setBellOpen(!bellOpen);
								if (!bellOpen) setSeen(alerts.map((a) => a.id));
							}}
						>
							<svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round">
								<path d="M4 6.5a4 4 0 0 1 8 0c0 2.2.5 3.4 1.2 4.2.3.3.1.8-.3.8H3.1c-.4 0-.6-.5-.3-.8C3.5 9.9 4 8.7 4 6.5Z" />
								<path d="M6.4 13.2a1.8 1.8 0 0 0 3.2 0" />
							</svg>
							{alerts.length}
							{unseen ? <span class="bell-dot" aria-hidden="true" /> : null}
						</button>
						<a class="toplink" href="#routes" title={t('settings.title')}>
							<span aria-hidden="true">⚙</span> {t('settings.link')}
						</a>
						{langSwitch}
					</div>
				</header>

				<div class="grid" data-part="grid">
					{/* ─── баннер режима ─── */}
					<section class={`hero m-${mode}`} data-part="hero">
						<div class="hero-head">
							<div class="kicker">{t('hero.kicker')}</div>
							<h1>{running ? t('hero.switching') : t(`title.${mode}`)}</h1>
							<div class="facts">
								<div class="fact">
									<span>{t('hero.uplink')}</span>
									<span>{ssid || t('net.nossid')}</span>
								</div>
								<div class="fact">
									<span>{t('hero.route')}</span>
									<span>{routeText(status, mode, nikki.value, sets.value, t)}</span>
								</div>
								<div class="fact">
									<span>{t('hero.internet')}</span>
									<span
										class={`pill ${running ? 'neutral' : online ? 'ok' : 'bad'}`}
										title={
											ssid
												? online
													? t('net.tip.online', { ssid })
													: t('net.tip.offline', { ssid })
												: t('net.nossid')
										}
									>
										{running ? t('net.checking') : online ? t('net.yes') : t('net.no')}
									</span>
								</div>
							</div>
						</div>

						<div class="hero-side">
							<div class="modes">
								{MODES.map((m) => (
									<button
										key={m}
										type="button"
										data-anchor={`mode-${m}`}
										aria-pressed={status.mode === m}
										disabled={locked || status.mode === m}
										aria-busy={lock.on('mode', m) || jobOn(running, 'mode', m)}
										onClick={() => onMode(m)}
									>
										{lock.on('mode', m) || jobOn(running, 'mode', m) ? <Spin /> : null} {t(`mode.${m}`)}
									</button>
								))}
							</div>

							<StatusSlot running={running} failed={failed} lock={lock} locked={locked} skewMs={poll.skewMs} t={t} />
						</div>
					</section>

					{/* ─── проблемы за колокольчиком ─── */}
					{bellOpen ? (
						<div id="alerts" class="alerts full" data-part="alerts">
							{alerts.map((a) => (
								<div key={a.id} class="alert">
									<span class="dot" aria-hidden="true" />
									<div class="alert-text">
										<b>{a.title}</b> <span>{a.text}</span>
									</div>
									{a.act ? (
										<button type="button" disabled={locked} aria-busy={a.busy} onClick={a.act}>
											{a.busy ? <Spin /> : null} {a.actLabel}
										</button>
									) : null}
								</div>
							))}
							{alerts.length === 0 ? <div class="alert-none">{t('bell.none')}</div> : null}
						</div>
					) : null}

					{/* ─── исполнители ─── */}
					{status.missing_executors && status.missing_executors.length > 0 ? (
						<div class="note err full">
							<h3>{t('exec.missing.title')}</h3>
							<p>{t('exec.missing.text')}</p>
							{status.missing_executors.map((p) => (
								<code key={p}>{p}</code>
							))}
							<p>{t('exec.missing.fix')}</p>
						</div>
					) : null}

					{/* ─── неоднозначный выбор ─── */}
					{status.selection_state === 'ambiguous' ? (
						<div class="note err full">
							<h3>{t('sel.ambiguous.title')}</h3>
							<p>{t('sel.ambiguous.text')}</p>
							<p>{t('sel.ambiguous.switch')}</p>
							<code>{t('sel.ambiguous.cmd', { host: status.hostname || 'router' })}</code>
						</div>
					) : status.selection_state === 'all_disabled' || status.selection_state === 'empty' ? (
						<div class="note warn full">
							<h3>{t(status.selection_state === 'empty' ? 'sel.empty.title' : 'sel.alldisabled.title')}</h3>
							<p>{t(status.selection_state === 'empty' ? 'sel.empty.text' : 'sel.alldisabled.text')}</p>
						</div>
					) : null}

					{/* ─── разделы ─── */}
					<Section id="uplink" title={t('wifi.title')} summary={ssid || t('net.nossid')} wide={wide} open={isOpen('uplink')} onToggle={() => toggle('uplink')} t={t}>
						<Uplink
							nets={nets.value}
							scan={scan.value}
							status={status}
							lock={lock}
							locked={locked}
							running={running}
							t={t}
							onScan={onScan}
							onConnect={onConnect}
							onDelete={onDeleteNet}
							onOpenForm={setNetForm}
						/>
					</Section>

					{upFail && upFailKey !== failHidden ? (
						<div class="note err full dismissable">
							<button type="button" class="x" onClick={() => setFailHidden(upFailKey)} title={t('ui.dismiss')} aria-label={t('ui.dismiss')}>
								✕
							</button>
							<h3>{t(`wifi.fail.${reasonKey(upFail.reason, 'wifi')}.title` as never, { ssid: upFail.ssid })}</h3>
							<p>{t(`wifi.fail.${reasonKey(upFail.reason, 'wifi')}.text` as never, { ssid: upFail.ssid })}</p>
							{upFail.detail || failed?.error ? <p class="detail">{failed?.error || upFail.detail}</p> : null}
						</div>
					) : null}

					<Section id="engine" title={engineTitle(mode, t)} summary={engineSummary(mode, status, nikki.value, sets.value, t)} wide={wide} open={isOpen('engine')} onToggle={() => toggle('engine')} t={t}>
						<Engine
							mode={mode}
							nikki={nikki.value}
							exits={exitGroups.value}
							sets={sets.value}
							svcNikki={svcNikki}
							svcB4={svcB4}
							status={status}
							lock={lock}
							locked={locked}
							running={running}
							t={t}
							onPickProxy={onPickProxy}
							onPickExit={onPickExit}
							onToggleSet={onToggleSet}
							onTest={onTest}
							onMode={onMode}
						/>
					</Section>

					{/* Полка сводок вместо трёх карточек: то, что настраивают раз и
					    надолго, живёт на экране настроек, а здесь — ответ на
					    вопрос, надо ли туда идти. */}
					<Shelf
						t={t}
						rows={[
							{ id: 'routes', title: t('shelf.rules'), summary: rulesSummary(rulesets.value, rulesDraft, t) },
							{ id: 'pool', title: t('shelf.pool'), summary: poolSummary(autopool.value, poolDraft, t) },
							{ id: 'hops', title: t('shelf.hops'), summary: hopsSummary(hops.value, hopsDraft, t) },
							{ id: 'phones', title: t('shelf.phones'), summary: phonesSummary(subLink.value, t) },
							{ id: 'sub', title: t('shelf.sub'), summary: subSummary(status, lang, t) },
							{ id: 'bridge', title: t('shelf.bridge'), summary: bridgeSummary(bridge.value, t), warn: !!problem },
							// Сводка наблюдателя называет СОСТОЯНИЕ: «выключен» — это
							// тоже состояние, и оно честнее, чем «перейти к
							// наблюдателю». Строки нет в режимах, где наблюдать
							// нечего, — но она остаётся, пока жива сессия: режим
							// могли сменить прямо при открытом наблюдателе, и
							// накопленное ещё можно дочитать.
							...(mode === 'nikki' || status.watch ? [watchRow] : []),
							...(mode === 'nikki' ? [failsRow] : []),
						]}
					/>

				</div>

				{foot}
			</div>
			{live}

			{netForm ? (
				<NetworkForm
					seed={netForm}
					savedSsids={new Set((nets.value?.networks ?? []).map((n) => n.ssid))}
					lock={lock}
					locked={locked}
					t={t}
					onSave={onSaveNet}
					onSaveConnect={onSaveConnect}
					onClose={() => setNetForm(null)}
				/>
			) : null}

			{bridgeForm && bridge.value ? (
				<BridgeForm
					state={bridge.value}
					lock={lock}
					locked={locked}
					t={t}
					onSubmit={onBridgeEnable}
					onClose={() => setBridgeForm(false)}
				/>
			) : null}
		</div>
	);
}

/**
 * Слот состояния операции: занята / провал / результат / покой — четыре
 * состояния ОДНОГО места.
 *
 * В баннере высоту держит призрак, и держит только под «занята»: тост
 * перекрывает. На прочих экранах (float) слот плавает над страницей и
 * рисуется, только когда есть что сказать: постоянная полоса «покоя» там
 * отнимала бы место у разделов ради того, что видно изредка.
 */
function StatusSlot({
	running,
	failed,
	lock,
	locked,
	skewMs,
	t,
	float,
}: {
	running: Job | null;
	failed: Job | null;
	lock: Lock;
	locked: boolean;
	skewMs: number;
	t: ReturnType<typeof makeT>;
	float?: boolean;
}) {
	const toast = lock.toast;
	if (float && !running && !failed && !toast) return null;
	return (
		<div
			class={`slot${float ? ' slot-float' : ''}`}
			data-part="hero-status"
			data-status={running ? 'busy' : toast ? 'result' : 'calm'}
		>
			{/* Призрак собран из ТОЙ ЖЕ разметки и с ТЕМ ЖЕ текстом, что
			    «занята». Пробел вместо подписи давал одну строку там, где
			    настоящая на 320px переносится на две: четырнадцать пикселей
			    прыжка ровно в тот момент, когда владелец смотрит, сработало ли
			    нажатие. Число сюда вписать нельзя: оно сложилось бы из пяти
			    констант и разошлось бы МОЛЧА с первой же правкой шрифта. */}
			{float ? null : (
				<div class="job ghost" aria-hidden="true">
					<div class="job-row">
						<span>{' '}</span>
						<span>{' '}</span>
					</div>
					<div class="bar" />
					<div class="job-note">{t('job.locked.note')}</div>
				</div>
			)}

			{running ? (
				<JobBar job={running} skewMs={skewMs} t={t} />
			) : failed ? (
				<div class="result err">
					<span aria-hidden="true">✕</span>
					<span>{failText(failed, t)}</span>
				</div>
			) : toast ? (
				<div class={`result ${toast.kind === 'ok' ? '' : toast.kind}`}>
					<span aria-hidden="true">{toast.kind === 'ok' ? '✓' : '·'}</span>
					<span>{toast.msg}</span>
					{toast.href ? (
						<a class="cta" href={toast.href} target="_blank" rel="noreferrer" onClick={() => setTimeout(lock.dropToast, 0)}>
							{toast.cta}
						</a>
					) : null}
					<button type="button" class="x" onClick={lock.dropToast} title={t('ui.dismiss')} aria-label={t('ui.dismiss')}>
						✕
					</button>
				</div>
			) : (
				<div class="calm">{locked ? t('mode.hint.busy') : t('mode.hint')}</div>
			)}
		</div>
	);
}

/** Полоса идущей операции с обратным отсчётом. */
function JobBar({ job, skewMs, t }: { job: { started_at: string; eta_sec: number }; skewMs: number; t: ReturnType<typeof makeT> }) {
	const now = Date.now() + skewMs;
	const gone = (now - new Date(job.started_at).getTime()) / 1000;
	const pct = job.eta_sec ? Math.min(99, Math.max(0, Math.round((gone / job.eta_sec) * 100))) : 0;
	const left = job.eta_sec ? Math.max(0, job.eta_sec - Math.round(gone)) : null;
	return (
		<div class="job">
			<div class="job-row">
				<span class="blink">{jobText(job as never, t)}</span>
				<span>{left != null ? t('job.left', { sec: left }) : t('job.blocked')}</span>
			</div>
			<div class="bar">
				<i style={{ width: `${pct}%` }} />
			</div>
			<div class="job-note">{t('job.locked.note')}</div>
		</div>
	);
}

function routeText(
	status: Status,
	mode: Mode | 'unknown',
	nikki: ProxiesResponse | null | undefined,
	sets: SetsResponse | null | undefined,
	t: ReturnType<typeof makeT>,
): string {
	if (mode === 'off') return t('route.off');
	if (mode === 'unknown') return t('mode.unknown');
	if (mode === 'b4') {
		const n = sets?.enabled_count ?? status.b4.enabled_count;
		if (n === 1) return t('route.b4.one', { set: sets?.selected || status.b4.set });
		if (n === 0) return t('route.b4.none');
		return t('route.b4.many', { n });
	}
	const pinned = nikki?.pinned ?? status.nikki.pinned ?? false;
	const cur = nikki?.selected || status.nikki.set || '—';
	return pinned ? t('route.nikki.pinned', { node: cur }) : t('route.nikki.auto', { node: cur });
}

/**
 * Незнакомая причина — не ошибка панели: демон и панель обновляются порознь,
 * и новый код приедет раньше своего перевода.
 *
 * Списки берутся из ПОРОЖДЁННОГО файла, а не переписываются сюда. Копия
 * здесь была бы шестым источником той же таксономии, который гейт
 * check-fail-reasons.sh не проверяет, — то есть ровно тем местом, где она
 * разъедется молча.
 */
function reasonKey(reason: string, kind: 'wifi' | 'bridge'): string {
	return kind === 'wifi' ? upstreamReason(reason) : bridgeReason(reason);
}

/** Аккордеон открывается из адреса: #uplink разворачивает раздел, #all — все. */
function fromHash(): Record<string, boolean> {
	const h = location.hash.replace(/^#/, '');
	if (!h) return {};
	if (h === 'all') return { uplink: true, engine: true, subscription: true, bridge: true };
	return { [h]: true };
}
