# API HomeLab Control Plane

Базовый URL: `/api` (в compose проксируется nginx; напрямую — `:8080`).
Формат: JSON. Авторизация: `Authorization: Bearer <accessToken>`.

Ответы об ошибках:

```json
{ "error": "validation_error", "message": ["ip: Invalid ip"], "statusCode": 400 }
```

| Код | Смысл |
|---|---|
| 400 | Валидация (zod или Ajv) |
| 401 | Не авторизован / истёкший или невалидный токен |
| 403 | Авторизован, но нет права (`requirePerm`) |
| 404 | Ресурс не найден |
| 409 | Конфликт (например, имя занято, последний админ) |
| 429 | Rate-limit (логин/регистрация: 5/мин на IP) |

## Авторизация

| Метод | Путь | Описание |
|---|---|---|
| POST | `/api/auth/login` | `{username, password}` → `{accessToken, user}` + `Set-Cookie: hlp_refresh=…` |
| POST | `/api/auth/register` | `{username, password, email?}` → 201 `{accessToken, user}` + cookie, если `ALLOW_REGISTRATION=true` |
| POST | `/api/auth/refresh` | без тела, refresh-токен берётся из HttpOnly-cookie → `{accessToken, user}` + новая cookie (ротация) |
| POST | `/api/auth/logout` | без тела, refresh-токен из cookie → ревокация + очистка cookie (`Max-Age=0`) |
| GET | `/api/auth/me` | текущий пользователь `{user}` |
| GET | `/api/auth/capabilities` | `{registration, providers}` (без авторизации) |

Refresh-токен **никогда не возвращается в JSON**: он выдаётся только в
HttpOnly-cookie `hlp_refresh` с `Path=/api/auth`, `SameSite=Strict` и `Secure`
(при HTTPS / `COOKIE_SECURE=true`). Ротация отзывает предыдущий токен; повтор
отозванного токена отзывает всё его семейство (`family_id`), не затрагивая
другие сессии пользователя.

## Пользователи и аудит (`users:manage`)

| Метод | Путь | Описание |
|---|---|---|
| GET | `/api/users` | список пользователей |
| POST | `/api/users` | `{username, email?, password, role, isActive?}` → `{id}` |
| PUT | `/api/users/:id` | частичное обновление (email/role/isActive/password); защита последнего админа |
| DELETE | `/api/users/:id` | удаление (нельзя удалить себя) |
| GET | `/api/audit?limit=100&userId=` | журнал аудита `{entries}` |

## Устройства (`devices:read` / `devices:write` / `devices:delete`)

| Метод | Путь | Описание |
|---|---|---|
| GET | `/api/devices?status=&deviceType=&source=&search=&limit=&offset=` | список `{devices, total}` |
| GET | `/api/devices/:id` | одно устройство `{device}` |
| POST | `/api/devices` | создать (имя/ip/mac/deviceType/os/notes/isManaged/isMonitored; модель/тип классифицируются автоматически) → 201 `{device}`; IP должен быть уникальным — дубликат → 409 `{error, message}` (P2.18) |
| PUT | `/api/devices/:id` | обновить `{device}`; смена IP на уже занятый → 409 `{error, message}` (P2.18) |

Поля классификации в ответе: `model`, `typeSource` (oui/hostname/snmp_sysdescr/snmp_sysobjectid/manual/unknown — http/ssh/mdns удалены в P2.26, т.к. сигналы не собираются), `typeConfidence` (0..1), `subnet`.
Категории: `router | switch | firewall | server | nas | workstation | laptop | smartphone | printer | ap | iot | camera | vm | unknown`.
| DELETE | `/api/devices/:id` | удалить `{ok}` |
| POST | `/api/devices/:id/refresh` | перепроверить статус `{device}` |
| GET | `/api/devices/:id/history?limit=` | история статусов `{history}` |
| GET | `/api/devices/stats` | `{online, offline, unknown, total}` |

## Сетевое обнаружение

| Метод | Путь | Право | Описание |
|---|---|---|---|
| GET | `/api/discovery/capabilities` | devices:read | `{ping, arp, reverseDns, snmp, lldp, oui}` |
| POST | `/api/discovery/scan` | discovery:run | `{subnets?, snmp?}` → 202 `{runId, status, subnets}`; сканирует `DISCOVERY_SUBNETS` по умолчанию |
| GET | `/api/discovery/runs?limit=` | devices:read | `{runs}` — статусы сканирований |
| POST | `/api/discovery/watchdog` | discovery:run | запустить watchdog немедленно |

## Топология

Права: чтение — `topology:read` (все роли), запись — `topology:write` (admin, operator).

Снапшот `GET /api/topology` дополнительно содержит обогащённые данные:

```json
{
  "nodes": [{ "id": 1, "deviceId": 5, "label": "core-sw", "nodeType": "switch",
              "x": 120, "y": 80, "color": "#d29922",
              "device": { "id": 5, "name": "core-sw", "ip": "10.0.0.1", "mac": "",
                          "hostname": "", "vendor": "Cisco", "model": "C2960X",
                          "os": "Cisco IOS", "deviceType": "switch", "status": "online",
                          "typeSource": "snmp_sysdescr", "typeConfidence": 0.85,
                          "subnet": "10.0.0.0/24" } }],
  "edges": [{ "id": 1, "sourceNodeId": 1, "targetNodeId": 2, "label": "uplink",
              "kind": "manual", "sourceInterface": "Gi0/1", "targetInterface": "eth0",
              "speedMbps": 1000, "linkType": "physical", "confidence": 0.9 }],
  "groups": [{ "id": 1, "name": "Серверная", "description": "", "color": "#3fb950",
               "nodeIds": [3, 4] }],
  "subnets": [{ "subnet": "10.0.0.0/24", "deviceCount": 5 }],
  "updatedAt": "2026-11-15T10:00:00.000Z"
}
```

| Метод | Путь | Описание |
|---|---|---|
| GET | `/api/topology` | снапшот `{nodes, edges, groups, subnets, updatedAt}` — только чтение, без записи (P3.2); устройство→узел синхронизируются фоном и явным `POST /api/topology/sync` |
| GET | `/api/topology/nodes/:id` | детали узла: `{node, interfaces, connections, history, metrics}` (метрики — только для узлов с устройством) |
| POST | `/api/topology/sync` | синхронизация устройство→узел по требованию (после discovery-скана) → `{synced, created}` (P3.2) |
| POST | `/api/topology/nodes` | создать узел `{deviceId?, label, nodeType?, x?, y?, color?}` → 201 `{node}`; `nodeType` — enum: 16 категорий устройств (`router`…`unknown`) + `device` (дефолт ручных узлов), иначе 400 (P2.31) |
| PUT | `/api/topology/nodes/:id` | обновить `{label?, nodeType?, x?, y?, color?}` → `{node}`; `nodeType` — тот же enum |
| DELETE | `/api/topology/nodes/:id` | удалить узел и связанные рёбра → `{ok}` |
| POST | `/api/topology/edges` | создать ребро `{sourceNodeId, targetNodeId, label?, sourceInterface?, targetInterface?, speedMbps?, linkType? ('physical'|'logical'), confidence?}` → 201 `{edge}` |
| PUT | `/api/topology/edges/:id` | обновить ребро (те же поля, что в POST) → `{edge}` |
| DELETE | `/api/topology/edges/:id` | удалить ребро → `{ok}` |
| PUT | `/api/topology/layout` | массовое сохранение позиций `{positions: [{id, x, y}]}` → `{ok, saved}` |
| GET | `/api/topology/interfaces?nodeId=` | список интерфейсов `{interfaces}` |
| POST | `/api/topology/interfaces` | создать `{nodeId, name, mac?, ip?, speedMbps?, status? ('up'|'down'|'unknown'), vlanId?, ifType?}` → 201 `{interface}` |
| PUT | `/api/topology/interfaces/:id` | обновить интерфейс → `{interface}` |
| DELETE | `/api/topology/interfaces/:id` | удалить → `{ok}` |
| GET | `/api/topology/groups` | список групп `{groups}` (каждая — с `nodeIds`) |
| POST | `/api/topology/groups` | создать `{name, description?, color?}` → 201 `{group}` |
| PUT | `/api/topology/groups/:id` | обновить → `{group}` |
| DELETE | `/api/topology/groups/:id` | удалить (связи с узлами очищаются) → `{ok}` |
| POST | `/api/topology/nodes/:nodeId/groups/:groupId` | добавить узел в группу → `{ok}` |
| DELETE | `/api/topology/nodes/:nodeId/groups/:groupId` | исключить узел из группы → `{ok}` |
| POST | `/api/topology/discover-links` | асинхронное обнаружение связей (LLDP-MIB + BRIDGE-MIB, требует `SNMP_COMMUNITY`) → 202 `{status, message}`; без SNMP — 400 `snmp_disabled` |

Категории устройств (`deviceType`): `router | switch | firewall | server | nas | workstation |
laptop | smartphone | printer | ap | iot | camera | vm | unknown`. Тип ребра `kind`:
`manual | lldp | snmp` (источник создания).

## Docker

Управление хостами — `docker:hosts:manage`; чтение — `docker:read`; управление
контейнерами — `docker:control`.

| Метод | Путь | Описание |
|---|---|---|
| GET | `/api/docker/hosts` | `{hosts}` |
| POST | `/api/docker/hosts` | `{name, description?, host, port?, protocol?, tlsCa?, tlsCert?, tlsKey?, tlsRejectUnauthorized?, enabled?}` → 201 |
| PUT | `/api/docker/hosts/:id` | обновление (секреты шифруются AES-256-GCM; `tlsRejectUnauthorized` по умолчанию `true`) |
| DELETE | `/api/docker/hosts/:id` | `{ok}` |
| POST | `/api/docker/hosts/:id/test` | проверка соединения |
| GET | `/api/docker/hosts/:id/containers?all=` | `{host, containers}` |
| GET | `/api/docker/hosts/:id/containers/:cid` | inspect + stats `{container}` |
| GET | `/api/docker/hosts/:id/containers/:cid/logs?tail=&since=` | `{logs}` (демультиплексор docker-кадров) |
| GET | `/api/docker/hosts/:id/containers/:cid/stats` | `{stats}` |
| POST | `.../containers/:cid/{start,stop,restart,pause,unpause}` | управление `{ok}` |
| DELETE | `.../containers/:cid?force=&v=` | удалить контейнер |
| GET | `/api/docker/hosts/:id/images` | `{images}` |
| GET | `/api/docker/hosts/:id/volumes` | `{volumes}` |
| GET | `/api/docker/hosts/:id/networks` | `{networks}` |
| GET | `/api/docker/hosts/:id/info` | `{info}` — версия, ОС, CPU, память |

`cid` — hex-идентификатор контейнера (12–64 символов) либо имя контейнера
(`[a-zA-Z0-9][a-zA-Z0-9_.-]*`); любой другой формат → 400.

`protocol: 'socket'` — `host` должен быть абсолютным путём без сегментов `..`
(например `/var/run/docker.sock`). В docker compose backend не монтирует сокет:
локальный движок доступен только через фильтрующий сайдкар `docker-socket-proxy`
(`DOCKER_SOCKET_PATH=http://docker-socket-proxy:2375`, внутренняя сеть `docker-sock`).

Проверка TLS-сертификата хоста (`tlsRejectUnauthorized`) включена по умолчанию;
передайте `tlsRejectUnauthorized: false` при самоподписанных сертификатах.

## Мониторинг

| Метод | Путь | Право | Описание |
|---|---|---|---|
| GET | `/api/monitoring/hosts` | monitoring:read | `{hosts}` |
| POST | `/api/monitoring/hosts` | monitoring:manage | `{name, address, hostType?, agentUrl?, scrapeIntervalMs?, enabled?}` → 201, токен агента только здесь |
| PUT | `/api/monitoring/hosts/:id` | monitoring:manage | обновление; `{rotateToken}` перевыпускает токен |
| DELETE | `/api/monitoring/hosts/:id` | monitoring:manage | `{ok}` |
| POST | `/api/monitoring/hosts/:id/rotate-token` | monitoring:manage | `{ok, message}` |
| POST | `/api/monitoring/collect` | monitoring:manage | разовый сбор node_exporter `{ok, scraped}` |
| GET | `/api/monitoring/hosts/:id/metrics?name=&from=&to=&limit=` | monitoring:read | `{host, metric, from, to, points}` |
| GET | `/api/monitoring/hosts/:id/metrics/latest?names=` | monitoring:read | `{metrics}` |
| GET | `/api/monitoring/hosts/:id/metrics/names` | monitoring:read | `{names}` |
| GET | `/api/monitoring/overview` | monitoring:read | `{hosts}` — сводка для дашборда (CPU/RAM/диски/load/uptime) |

### Имена метрик

`cpu.usage_percent`, `mem.total_bytes`, `mem.available_bytes`, `mem.used_bytes`,
`mem.usage_percent`, `disk.*` (label `mount`), `net.rx_bytes_per_sec`,
`net.tx_bytes_per_sec`, `load.avg_1m`, `uptime.seconds`, `temp.celsius`
(label `sensor`).

## Хранилище (`storage:read`)

| Метод | Путь | Описание |
|---|---|---|
| GET | `/api/storage/hosts/:id/disks` | `{host, disks}` (SMART) |
| GET | `/api/storage/hosts/:id/filesystems` | `{host, filesystems}` |
| GET | `/api/storage/summary` | `{hosts, totals}` — занято/всего, ошибки SMART |

## Оповещения

| Метод | Путь | Право | Описание |
|---|---|---|---|
| GET | `/api/alerts/rules` | alerts:read | `{rules}` |
| POST | `/api/alerts/rules` | alerts:manage | `{name, description?, severity, condition, enabled?, cooldownSeconds?, throttleSeconds?}` |
| PUT | `/api/alerts/rules/:id` | alerts:manage | обновление |
| DELETE | `/api/alerts/rules/:id` | alerts:manage | `{ok}` |
| GET | `/api/alerts/channels` | alerts:read | `{channels}` |
| POST | `/api/alerts/channels` | alerts:manage | `{name, type: telegram/webhook, config, enabled?}` |
| PUT | `/api/alerts/channels/:id` | alerts:manage | обновление |
| DELETE | `/api/alerts/channels/:id` | alerts:manage | `{ok}` |
| POST | `/api/alerts/channels/:id/test` | alerts:manage | тестовое уведомление |
| GET | `/api/alerts?status=&severity=&limit=` | alerts:read | `{alerts}` |
| GET | `/api/alerts/notifications?limit=&offset=` | alerts:read | `{notifications}` — журнал доставки (канал, статус sent/failed, ошибка) (P2.19) |
| GET | `/api/alerts/:id` | alerts:read | `{alert}` |
| PATCH | `/api/alerts/:id/acknowledge` | alerts:ack | подтвердить |
| PATCH | `/api/alerts/:id/resolve` | alerts:ack | решить |

Формат `condition` (JSON): `{type: 'metric', metric, op: '>'|'<'|'>='|'<='|'=='|'!=' (или слова gt/lt/gte/lte/eq/neq), threshold, hostId?}`,
а также типы `device`, `storage`, `docker`.

## Автоматизация

| Метод | Путь | Право | Описание |
|---|---|---|---|
| GET | `/api/automations` | automation:read | `{automations}` |
| POST | `/api/automations` | automation:manage | `{name, description?, trigger, condition?, actions[], enabled?, maxExecutionsPerHour?, cooldownSeconds?}` |
| PUT | `/api/automations/:id` | automation:manage | обновление |
| DELETE | `/api/automations/:id` | automation:manage | `{ok}` |
| GET | `/api/automations/runs?automationId=&limit=` | automation:read | `{runs}`; каждый run — `{id, automationId, automationName, triggeredAt, conditionMet, status ('completed'\|'failed'\|'skipped'), result, error}` (P4.3: имя сценария подтягивается JOIN'ом) |
| POST | `/api/automations/:id/test` | automation:manage | dry-run: валидация структуры + оценка условия по живым данным без выполнения действий (`{ok, conditionMet, message}`) |

Типы действий: `notify`, `create_alert`, `docker_restart`, `docker_start`,
`docker_stop`, `webhook`.

## События и система

| Метод | Путь | Право | Описание |
|---|---|---|---|
| GET | `/api/events?limit=&sinceId=` | events:read | `{events}` |
| GET | `/api/events/latest-id` | events:read | `{latestId}` (для WS-подписки) |
| GET | `/api/system/status` | system:read | `{status, counts, time}` |
| GET | `/api/system/info` | system:read | версия, node, платформа, БД, аптайм |
| GET | `/api/system/capabilities` | system:read | возможности модулей |
| GET | `/api/health` | — | `{ok, time}` (без авторизации) |

## WebSocket

`GET /api/ws` — хаб событий. Токен **не передаётся в URL/query** (он попадал бы
в логи прокси); сразу после upgrade клиент отправляет первым сообщением:

```json
{ "type": "auth", "token": "<accessToken>" }
```

После успешной аутентификации сервер присылает события (`DomainEvent`):

```json
{
  "id": "evt_...",
  "type": "device.added",
  "severity": "info",
  "sourceType": "device",
  "sourceId": 12,
  "message": "Найдено новое устройство",
  "data": {},
  "createdAt": "2026-11-13T12:00:00.000Z"
}
```

Соединение без валидного auth-сообщения (или с невалидным токеном) закрывается
с кодом 4401. Сессия периодически ревалидируется с БД (деактивация/logout
закрывают сокет); клиент переподключается с экспоненциальной задержкой.

## Endpoint'ы агента

Аутентификация агента — `Authorization: Bearer <agentToken>` (хранится как
sha256). Не путать с JWT пользователей.

| Метод | Путь | Описание |
|---|---|---|
| POST | `/api/agent/metrics` | `{hostname, platform, arch, agentVersion, metrics[], storage?}` → `{ok, intervalMs?}` |
| POST | `/api/agent/events` | `{type, severity, message, data?}` — событие от агента |
| GET | `/api/agent/config` | конфигурация для агента (интервал и т.п.) |
