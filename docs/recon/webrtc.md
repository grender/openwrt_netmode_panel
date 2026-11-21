# Разведка: WebRTC и UDP с LAN (21.11.2026)

Только чтение по ssh, на роутере ничего не менялось. Нужна для
[ADR-0053](../adr/0053-device-udp-rule.md).

## UDP с LAN доходит до mihomo

`uci show nikki`:

- `nikki.proxy.tcp_mode='tproxy'`, `nikki.proxy.udp_mode='tun'`
- `nikki.mixin.tun_enabled='1'`, `tun_device='nikki'`, `tun_stack='mixed'`
- `nikki.@lan_access_control[0]`: `enabled='1'`, `proxy='1'`, `dns='1'` — без
  фильтра по устройствам, весь LAN
- `nikki.proxy.lan_inbound_interface='lan'`

Таблицы маршрутизации: правила `1024: fwmark 0x80/0xff lookup 80` и
`1025: fwmark 0x81/0xff lookup 81` (v4 и v6), плюс `oif nikki lookup 2022` в v6.

Живой `/connections`: соединения `network: udp` с `192.168.9.237` идут с
`type: Tun` и `inboundName: DEFAULT-TUN`. Например, QUIC 443 к `claude.ai`
уходит через `kz-nqz-exit-01` по набору. Это первое живое наблюдение UDP на
роутере; в [`nikki-watch.md`](nikki-watch.md) его ещё не было.

## DNS — до правил

`tun_dns_hijacks='tcp://any:53' 'udp://any:53'`, `dns_mode='fake-ip'`,
`fake_ip_range='198.18.0.1/16'`. Порт 53 перехватывается до правил, так что
правило `udp` DNS не трогает.

## IPv6 наружу нет

- маршрута по умолчанию v6 нет;
- на `br-lan` только ULA `fd36:b875:de66::1/60` и link-local;
- `nikki.mixin.ipv6='1'`, `dns_ipv6='0'`, `nikki.proxy.ipv6_proxy='1'`.

Кандидаты WebRTC по v6 сейчас только локальные, утечки по v6 нет.

## Что ещё ловит «весь UDP устройства»

С `192.168.9.237` замечен UDP 9993 к голым адресам (JP, US) — это ZeroTier.
Правило `udp` на это устройство заберёт и его. Исключение — правило
`cidr`→`direct` выше правила `udp`.

## Утечка видна и сейчас (Mac → роутер, 21.11.2026)

Свой STUN-клиент шлёт Binding Request (RFC 5389) и печатает
XOR-MAPPED-ADDRESS, то есть того самого srflx-кандидата, которого показывает
WebRTC. С Mac через роутер:

- twilio, sipgate, blackberry, miwifi: **домашний IP** (правило `Match`,
  `DIRECT`). Это и есть утечка.
- `stun.l.google.com:19302`: ответа нет. Соединение уходит `DIRECT`, но UDP к
  Google режется выше роутера: download 0.
- `stun.cloudflare.com:3478`: ответа нет. Набор `cloudflare` уводит его в
  `EXIT-KZ-RESI`, а `resi` режет UDP.

## Проверка на VM (21.11.2026)

**Стенд.** На VM скопировано с роутера:
- профиль `main.yaml` и `mixin.yaml` (28 своих правил, наборы с
  `@EXIT-KZ-RESI`);
- `/etc/netmoded/{exits,subs,outbounds.json,subscription.json,sub-token}`;
- `providers/{sub,exits}.yaml`;
- UCI подписок: `main.subscription_url`, `main.hwid`, секция `poletvpn`.

Прежние файлы VM сохранены в `/root/bak-before-router-copy-20261121.tgz`.
Демон — ветка `claude/device-udp-rule`.

**Устройство LAN.** Пространство имён `dev1` с адресом 192.168.1.50 на
`br-lan` через veth: на VM поставлен `kmod-veth`. Его UDP входит в mihomo
как `DEFAULT-TUN`, ровно как у устройства роутера. Правило ставилось через
`PUT /api/nikki/rulesets`, как это делает панель.

| Правило для 192.168.1.50/32 | Что вернул STUN | Цепочка в `/connections` |
|---|---|---|
| нет | домашний IP | `DIRECT`, `Match` |
| `udp → @EXIT-KZ-DC` | IP выхода dc, у всех четырёх серверов, включая Google | `kz-nqz-exit-01-dc ⇢ узел подписки` → `EXIT-KZ-DC-HOP` → `EXIT-KZ-DC`, правило `AND ((Network,udp) && (SrcIPCIDR,…))` |
| `udp → reject` | ответа нет ни от одного | — |
| `udp → tunnel` | IP узла подписки | `узел` → `AUTO` → `PROXY` → `BYPASS` |

Что ещё подтвердилось:
- **UDP через цепочку** (vless + `dialer-proxy` через хоп) работает. Раньше
  это не проверялось ([`exit-chains.md`](exit-chains.md) — только TCP).
- **Исключение.** Правило `cidr: 15.197.250.192/32 → direct` над правилом
  `udp` возвращает этому адресу домашний IP (`IPCIDR`), а остальной UDP
  устройства по-прежнему идёт в цель правила. Оговорка: `cidr` стоит с
  `no-resolve` и сравнивается с адресом назначения, поэтому исключение
  работает для голых адресов (ZeroTier, медиа). Соединение по имени через
  fake-ip оно не поймает (ADR-0040).
- **TCP устройства** правило не трогает: `https://www.example.com` уходит по
  `Match`, `DIRECT`.
- **Публичный источник** (`udp: 8.8.8.8/32`) демон отбивает: `400` с текстом
  «это не адрес устройства в локальной сети».

После проверки тестовые правила убраны: строка состояния VM байт в байт
совпадает с роутером. `dev1` и veth удалены.

## Проверить после деплоя

1. Правило `udp: <ноутбук>/32 → @EXIT-KZ-DC`. В `/etc/nikki/run/config.yaml`
   строка `AND,((NETWORK,UDP),(SRC-IP-CIDR,…)),EXIT-KZ-DC` стоит раньше
   `RULE-SET`.
2. Тест утечки WebRTC на ноутбуке: публичные кандидаты — только IP VPS.
3. В наблюдателе потоки 19302/3478 идут с правилом `AND` и цепочкой
   `EXIT-KZ-DC`.
4. Цель `reject`: кандидатов srflx нет, в логе ничего не уходит `DIRECT`.
5. Звонок в Meet или Telegram работает или деградирует без утечки домашнего IP.

## На роутере (21.11.2026)

Владелец добавил правило `udp: 192.168.9.237/32 → reject` для Mac через
панель и проверил тест утечки: работает, домашний IP не виден.

- `/etc/nikki/mixin.yaml` содержит
  `'AND,((NETWORK,UDP),(SRC-IP-CIDR,192.168.9.237/32)),REJECT'`.
- В `/etc/nikki/run/config.yaml` эта строка стоит раньше первого `RULE-SET`
  (строка 178, `RULE-SET,nm-geosite-anthropic` — 179).
- Статической аренды DHCP для 192.168.9.237 в `uci show dhcp` нет. Пока
  адрес держится сам, но после смены аренды правило перестанет ловить Mac.
