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
| POST | `/api/auth/login` | `{username, password}` → `{accessToken, refreshToken, user}` |
| POST | `/api/auth/register` | `{username, password, email?}` → 201, если `ALLOW_REGISTRATION=true` |
| POST | `/api/auth/refresh` | `{refreshToken}` → новая пара токенов (ротация: старый инвалидируется) |
| POST | `/api/auth/logout` | `{refreshToken}` → ревокация |
| GET | `/api/auth/me` | текущий пользователь `{user}` |
| GET | `/api/auth/capabilities` | `{registration, providers}` (без авторизации) |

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
| POST | `/api/devices` | создать (имя/ip/mac/deviceType/os/notes/isManaged/isMonitored) → 201 `{device}` |
| PUT | `/api/devices/:id` | обновить `{device}` |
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

| Метод | Путь | Право | Описание |
|---|---|---|---|
| GET | `/api/topology` | topology:read | `{nodes, edges}` |
| POST | `/api/topology/nodes` | topology:manage | `{deviceId?, label, nodeType?, x?, y?, color?}` |
| DELETE | `/api/topology/nodes/:id` | topology:manage | `{ok}` |
| POST | `/api/topology/edges` | topology:manage | `{sourceNodeId, targetNodeId, label?}` |
| DELETE | `/api/topology/edges/:id` | topology:manage | `{ok}` |
| PUT | `/api/topology/layout` | topology:manage | `{positions: [{id, x, y}]}` |

## Docker

Управление хостами — `docker:hosts:manage`; чтение — `docker:read`; управление
контейнерами — `docker:control`.

| Метод | Путь | Описание |
|---|---|---|
| GET | `/api/docker/hosts` | `{hosts}` |
| POST | `/api/docker/hosts` | `{name, description?, host, port?, protocol?, tlsCa?, tlsCert?, tlsKey?, enabled?}` → 201 |
| PUT | `/api/docker/hosts/:id` | обновление (секреты шифруются AES-256-GCM) |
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
| GET | `/api/automations/runs?automationId=&limit=` | automation:read | `{runs}` |
| POST | `/api/automations/:id/test` | automation:manage | проверка структуры (dry-run) |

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

`GET /api/ws?token=<accessToken>` — хаб событий. Сообщение — `DomainEvent`:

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

Подключение обрывается при невалидном токене; клиент переподключается с
экспоненциальной задержкой.

## Endpoint'ы агента

Аутентификация агента — `Authorization: Bearer <agentToken>` (хранится как
sha256). Не путать с JWT пользователей.

| Метод | Путь | Описание |
|---|---|---|
| POST | `/api/agent/metrics` | `{hostname, platform, arch, agentVersion, metrics[], storage?}` → `{ok, intervalMs?}` |
| POST | `/api/agent/events` | `{type, severity, message, data?}` — событие от агента |
| GET | `/api/agent/config` | конфигурация для агента (интервал и т.п.) |
