package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"sync"
	"time"

	"netmoded/internal/exits"
	"netmoded/internal/nikki"
	"netmoded/internal/safe"
)

// Проверка путей до своих выходов (ADR-0051): по нажатию в панели демон
// пробует каждое звено «роутер → сервер подписки → нода → выход» и отдаёт,
// какое ответило. Экран «Детектор отказов» красит по этому схему.
//
// Что именно пробуется и что из этого следует:
//
//	роутер → сервер подписки   узел пула хопов (и текущий узел туннеля)
//	роутер → нода              «<нода>-dc» — выход с IP самого VPS
//	хоп → нода                 «<нода>-dc ⇢ <хоп>»
//	нода → ISP-прокси          «<нода>-resi» — ОДНО соединение на ноду
//
// Выход dc — freedom на VPS, поэтому его проба и есть проба дороги до ноды.
// Остальные выходы (resi) идут дальше ноды, и их отказ при живом dc той же
// ноды означает отказ за нодой. Делать этот вывод — дело панели: демон
// отдаёт замеры, а не диагноз.
const (
	// slowExitTimeout — сколько ждать выход через ISP-прокси: он открывает
	// новое соединение 2–5 с (замер 2026-11-14, репо выходных нод).
	slowExitTimeout = 8 * time.Second
	// Бюджеты шагов — раздельные: общий потолок на живой VM (пул из 38
	// хопов, 17.11.2026) съедали мёртвые хопы, и до пробы выхода через
	// ISP-прокси — ради которой экран и нужен — дело не доходило. Сумма
	// (20 с) — потолок ответа; панель ждёт его 25 с.
	pathHopsBudget   = 6 * time.Second
	pathChainsBudget = 5 * time.Second
	pathExitsBudget  = slowExitTimeout + time.Second
	// pathTestParallel — больше probeParallel замера узлов: мёртвый хоп
	// занимает работника на весь таймаут, а шаг ограничен по времени.
	pathTestParallel = 10
)

// pathProbe — исход одной пробы.
//
//	ok       ответил, delay_ms заполнен
//	fail     не ответил
//	absent   такого узла у движка нет (провайдер не перечитан, пул выключен)
//	skipped  не успели: кончился бюджет. Про звено не узнали ничего
type pathProbe struct {
	State   string `json:"state"`
	DelayMS *int   `json:"delay_ms"`
}

type pathHop struct {
	Name string `json:"name"`
	// Pool — хоп пула цепочек; Tunnel — через него сейчас идёт туннель.
	Pool   bool `json:"pool"`
	Tunnel bool `json:"tunnel"`
	pathProbe
}

type pathChain struct {
	Hop string `json:"hop"`
	pathProbe
}

type pathExit struct {
	Exit string `json:"exit"`
	// Via — каким путём до ноды шла проба: «direct» или «hop» (тогда Hop —
	// хоп повторителя ноды).
	Via string `json:"via"`
	Hop string `json:"hop,omitempty"`
	pathProbe
}

type pathNode struct {
	Name string `json:"name"`
	// Direct — nil, если у ноды нет измеряемого выхода (dc).
	Direct *pathProbe  `json:"direct"`
	Chains []pathChain `json:"chains"`
	Exits  []pathExit  `json:"exits"`
}

// pathTask — одна проба: кого, через какой провайдер, с каким таймаутом и
// куда положить исход. Всё, что нужно от карты движка, вынимается ДО запуска
// горутин: карту в это время может менять сам замер.
type pathTask struct {
	name, provider string
	known          bool
	timeout        time.Duration
	out            *pathProbe
}

// pathOnly — тело выборочной проверки (ADR-0054): что именно пробовать.
// Зависимости демон добавляет сам — см. pathSelection.
type pathOnly struct {
	Hops   []string `json:"hops"`
	Direct []string `json:"direct"`
	Chains []struct {
		Node string `json:"node"`
		Hop  string `json:"hop"`
	} `json:"chains"`
	Exits []struct {
		Node string `json:"node"`
		Exit string `json:"exit"`
	} `json:"exits"`
}

// pathSelection — что пробуется в этот раз. all — полная проверка, как
// до ADR-0054; иначе — только перечисленное вместе с зависимостями.
type pathSelection struct {
	all    bool
	hops   map[string]bool
	direct map[string]bool
	chains map[[2]string]bool // {нода, хоп}
	exits  map[[2]string]bool // {нода, выход}
}

func (p *pathSelection) hop(h string) bool      { return p.all || p.hops[h] }
func (p *pathSelection) dc(n string) bool       { return p.all || p.direct[n] }
func (p *pathSelection) chain(n, h string) bool { return p.all || p.chains[[2]string{n, h}] }
func (p *pathSelection) exit(n, x string) bool  { return p.all || p.exits[[2]string{n, x}] }

// selectPaths проверяет выбор и дополняет его зависимостями:
//
//	цепочка (нода, хоп)  ⇒ хоп: через мёртвый хоп цепочку не пробуем (шаг 2);
//	выход (нода, x)      ⇒ прямой путь до ноды, а при повторителе — его хоп
//	                       и цепочка через него: путь до ноды для пробы
//	                       выхода выбирается так же, как в полной проверке.
//
// Добавленное — пробы до VPS и хопа. До ISP-прокси — ровно столько
// соединений, сколько выходов выбрано.
func selectPaths(only *pathOnly, pool []string, tunnel string, nodes []exits.Node, follow map[string]string) (*pathSelection, string) {
	if only == nil {
		return &pathSelection{all: true}, ""
	}
	sel := &pathSelection{hops: map[string]bool{}, direct: map[string]bool{},
		chains: map[[2]string]bool{}, exits: map[[2]string]bool{}}
	inPool := map[string]bool{}
	for _, h := range pool {
		inPool[h] = true
	}
	byName := map[string]exits.Node{}
	for _, n := range nodes {
		byName[n.Name] = n
	}
	withDC := func(name string) (exits.Node, string) {
		n, ok := byName[name]
		if !ok {
			return n, "Своей ноды «" + name + "» нет в экспортах."
		}
		if _, ok := n.Users[exits.MeasuredExit]; !ok {
			return n, "У ноды «" + name + "» нет выхода dc: путь до неё мерить нечем."
		}
		return n, ""
	}
	addChain := func(node, hop string) {
		sel.chains[[2]string{node, hop}] = true
		sel.hops[hop] = true
	}

	for _, h := range only.Hops {
		if !inPool[h] && h != tunnel {
			return nil, "Сервера подписки «" + h + "» нет ни в пуле хопов, ни под туннелем."
		}
		sel.hops[h] = true
	}
	for _, name := range only.Direct {
		if _, msg := withDC(name); msg != "" {
			return nil, msg
		}
		sel.direct[name] = true
	}
	for _, c := range only.Chains {
		if _, msg := withDC(c.Node); msg != "" {
			return nil, msg
		}
		if !inPool[c.Hop] {
			return nil, "Хопа «" + c.Hop + "» нет в пуле: цепочки через него нет."
		}
		addChain(c.Node, c.Hop)
	}
	for _, e := range only.Exits {
		n, ok := byName[e.Node]
		if !ok {
			return nil, "Своей ноды «" + e.Node + "» нет в экспортах."
		}
		if e.Exit == exits.MeasuredExit {
			return nil, "Выход dc — сама нода: его проверяет прямой путь (direct)."
		}
		if _, ok := n.Users[e.Exit]; !ok {
			return nil, "У ноды «" + e.Node + "» нет выхода «" + e.Exit + "»."
		}
		sel.exits[[2]string{e.Node, e.Exit}] = true
		if _, ok := n.Users[exits.MeasuredExit]; ok {
			sel.direct[e.Node] = true
			if h := follow[e.Node]; inPool[h] {
				addChain(e.Node, h)
			}
		}
	}
	return sel, ""
}

// readPathOnly — выбор из тела. Пустое тело, «{}» и тело без only — полная
// проверка: так панель звала этот вызов до ADR-0054.
func readPathOnly(r *http.Request) (*pathOnly, error) {
	var in struct {
		Only *pathOnly `json:"only"`
	}
	if r.Body == nil {
		return nil, nil
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		if errors.Is(err, io.EOF) {
			return nil, nil
		}
		return nil, err
	}
	return in.Only, nil
}

// handlePathTest — POST /api/nikki/pathtest.
//
// Синхронно и без джоба, как handleNikkiTest, и по той же причине: ничего
// не меняет, повтор безвреден, цена — время. Запускается только нажатием:
// проба resi — новое соединение через ISP-прокси, который отказывает на
// частых соединениях. С телом {"only": …} — выборочно (ADR-0054).
func (s *Server) handlePathTest(w http.ResponseWriter, r *http.Request) {
	if s.nikki == nil {
		writeErr(w, http.StatusServiceUnavailable, "nikki_unavailable", "Клиент Nikki не настроен")
		return
	}
	only, err := readPathOnly(r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "Тело запроса не разбирается как JSON")
		return
	}
	cfg, _, herr := s.readMixin()
	if herr != nil {
		herr.send(w)
		return
	}
	all, err := s.nikki.Proxies(r.Context())
	if err != nil {
		if errors.Is(err, nikki.ErrUnavailable) {
			writeErr(w, http.StatusServiceUnavailable, "nikki_unavailable",
				"Clash API не отвечает. Проверять нечего.")
			return
		}
		writeErr(w, http.StatusBadGateway, "nikki_error", err.Error())
		return
	}
	// Битый каталог экспортов — не отказ: серверы подписки проверить можно
	// и без своих нод, а что с экспортами — показывает экран пула.
	nodes, _ := exits.Load(s.cfg.ExitsDir)
	follow := s.followNow(r.Context(), cfg)
	pool := cfg.Hops.Pool
	tn := tunnelNode(all)

	sel, msg := selectPaths(only, pool, tn, nodes, follow)
	if msg != "" {
		writeErr(w, http.StatusBadRequest, "bad_target", msg)
		return
	}

	start := time.Now()
	// step — шаг проверки со своим бюджетом: не успевшие пробы шага —
	// skipped, следующий шаг от них не страдает.
	step := func(budget time.Duration, tasks []pathTask) {
		ctx, cancel := context.WithTimeout(r.Context(), budget)
		defer cancel()
		s.runPathTasks(ctx, tasks)
	}

	task := func(name string, timeout time.Duration, out *pathProbe) pathTask {
		p, ok := all[name]
		return pathTask{name: name, provider: p.Provider, known: ok, timeout: timeout, out: out}
	}

	// ── Шаг 1: прямой путь до нод и серверы подписки ──
	//
	// Прямые пробы нод — первыми в очереди: их мало, и от них зависит,
	// каким путём пробовать выходы.
	hops := make([]pathHop, 0, len(pool)+1)
	inPool := map[string]bool{}
	for _, h := range pool {
		inPool[h] = true
		if sel.hop(h) {
			hops = append(hops, pathHop{Name: h, Pool: true, Tunnel: h == tn})
		}
	}
	if tn != "" && !inPool[tn] && sel.hop(tn) {
		hops = append(hops, pathHop{Name: tn, Tunnel: true})
	}

	res := make([]pathNode, len(nodes))
	var tasks []pathTask
	for i, n := range nodes {
		res[i] = pathNode{Name: n.Name, Chains: []pathChain{}, Exits: []pathExit{}}
		if _, ok := n.Users[exits.MeasuredExit]; !ok || !sel.dc(n.Name) {
			continue
		}
		res[i].Direct = &pathProbe{}
		tasks = append(tasks, task(n.Name+"-"+exits.MeasuredExit, 0, res[i].Direct))
	}
	for i := range hops {
		tasks = append(tasks, task(hops[i].Name, 0, &hops[i].pathProbe))
	}
	step(pathHopsBudget, tasks)

	// ── Шаг 2: цепочки — только через ответившие хопы ──
	//
	// Через мёртвый хоп цепочка не ответит заведомо, а проба заняла бы
	// работника на весь таймаут. Такое звено — skipped: про «хоп → нода»
	// мы ничего не узнали, виноват хоп, и он уже помечен.
	hopOK := map[string]bool{}
	for _, h := range hops {
		hopOK[h.Name] = h.State == "ok"
	}
	tasks = tasks[:0]
	for i, n := range nodes {
		if _, ok := n.Users[exits.MeasuredExit]; !ok {
			continue
		}
		base := n.Name + "-" + exits.MeasuredExit
		for _, h := range pool {
			if !sel.chain(n.Name, h) {
				continue
			}
			res[i].Chains = append(res[i].Chains, pathChain{Hop: h})
		}
		for j := range res[i].Chains {
			c := &res[i].Chains[j]
			if !hopOK[c.Hop] {
				c.State = "skipped"
				continue
			}
			tasks = append(tasks, task(base+exits.ChainSep+c.Hop, 0, &c.pathProbe))
		}
	}
	step(pathChainsBudget, tasks)

	// ── Шаг 3: выходы за нодой — по одной пробе на выход ──
	//
	// После первых двух, а не вместе с ними: путь до ноды выбирается по их исходу.
	// Прямой путь мёртв, а цепочка через хоп повторителя жива — пробуем
	// через «⇢ авто»; иначе «не дошли до ноды» читалось бы как «отказал
	// ISP-прокси».
	tasks = tasks[:0]
	for i, n := range nodes {
		for _, ex := range n.Exits() {
			if ex == exits.MeasuredExit || !sel.exit(n.Name, ex) {
				continue
			}
			res[i].Exits = append(res[i].Exits, pathExit{Exit: ex, Via: "direct"})
		}
		for j := range res[i].Exits {
			e := &res[i].Exits[j]
			name := n.Name + "-" + e.Exit
			if d := res[i].Direct; d != nil && d.State != "ok" {
				if h := follow[n.Name]; inPool[h] && chainOK(res[i].Chains, h) {
					e.Via, e.Hop = "hop", h
					name += exits.ChainSep + exits.AutoHop
				}
			}
			tasks = append(tasks, task(name, slowExitTimeout, &e.pathProbe))
		}
	}
	step(pathExitsBudget, tasks)

	// Выборочно — только ноды, у которых что-то пробовали: отсутствие ноды
	// в ответе значит «не трогали», а не «пропала».
	if !sel.all {
		kept := res[:0]
		for _, n := range res {
			if n.Direct != nil || len(n.Chains) > 0 || len(n.Exits) > 0 {
				kept = append(kept, n)
			}
		}
		res = kept
	}

	elapsed := int(time.Since(start) / time.Millisecond)
	how := ""
	if !sel.all {
		how = " (выборочно)"
	}
	s.logf("nikki: проверка путей%s — серверов подписки %d, своих нод %d, %d мс", how, len(hops), len(res), elapsed)
	body := map[string]any{
		"hops":       hops,
		"nodes":      res,
		"elapsed_ms": elapsed,
	}
	if !sel.all {
		body["partial"] = true
	}
	writeJSON(w, http.StatusOK, body)
}

// chainOK — ответила ли цепочка dc через этот хоп.
func chainOK(chains []pathChain, hop string) bool {
	for _, c := range chains {
		if c.Hop == hop {
			return c.State == "ok"
		}
	}
	return false
}

// tunnelNode — узел подписки, через который сейчас идёт туннель: выбранный
// в PROXY, а если там группа («Авто») — выбранный в ней. Пусто, если туннель
// стоит не на узле провайдера (REJECT, DIRECT, пустая группа).
func tunnelNode(all map[string]nikki.Proxy) string {
	g, ok := all[ProxyGroup]
	if !ok {
		return ""
	}
	now := g.Now
	if a, ok := all[now]; ok && a.IsGroup() {
		now = a.Now
	}
	p, ok := all[now]
	if !ok || p.IsGroup() || p.Provider == "" {
		return ""
	}
	return now
}

// runPathTasks выполняет пробы, не больше pathTestParallel одновременно.
// Отказ одной не прерывает остальных — как в nikki.ProbeAll.
func (s *Server) runPathTasks(ctx context.Context, tasks []pathTask) {
	sem := make(chan struct{}, pathTestParallel)
	var wg sync.WaitGroup
	for i := range tasks {
		t := tasks[i]
		if !t.known {
			t.out.State = "absent"
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			*t.out = s.pathProbeOne(ctx, t)
		}()
	}
	wg.Wait()
}

func (s *Server) pathProbeOne(ctx context.Context, t pathTask) pathProbe {
	if ctx.Err() != nil {
		return pathProbe{State: "skipped"}
	}
	var delay int
	// safe.Do (ADR-0021): паника клиента в безымянной горутине уронила бы
	// демон целиком, а не одну пробу.
	err := safe.Do(nil, "проверка звена пути", func() error {
		var derr error
		if tp, ok := s.nikki.(nikki.TimedProber); ok && t.timeout > 0 {
			delay, derr = tp.DelayTimeout(ctx, t.provider, t.name, t.timeout)
		} else {
			delay, derr = s.nikki.Delay(ctx, t.provider, t.name)
		}
		return derr
	})
	switch {
	case err == nil:
		return pathProbe{State: "ok", DelayMS: &delay}
	case ctx.Err() != nil:
		// Бюджет кончился: записать «не ответил» значило бы оболгать звено
		// собственным таймаутом.
		return pathProbe{State: "skipped"}
	case errors.Is(err, nikki.ErrNotFound):
		return pathProbe{State: "absent"}
	default:
		return pathProbe{State: "fail"}
	}
}
