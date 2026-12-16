# Архитектура HomeLab Control Plane

## Обзор

Система состоит из трёх независимо разворачиваемых частей:

1. **Backend** — Node.js (≥ 22.5) + Fastify 5 + TypeScript. Вся бизнес-логика,
   REST API, WebSocket-хаб событий, фоновые задачи (дискавери, сбор метрик,
   оценка правил оповещений, автоматизация).
2. **Frontend** — React 18 + Vite + TypeScript, React Flow (топология), без
   UI-фреймворка (собственная тёмная тема). Раздаётся nginx, который также
   проксирует `/api` и WebSocket на backend.
3. **Agent** — лёгкий агент метрик (ноль runtime-зависимостей), запускается на
   каждом управляемом хосте и присылает метрики по HTTP.

## Топология развёртывания

```
┌────────────────────────────────────────────────────────────┐
│ docker compose                                              │
│                                                            │
│  frontend (nginx:alpine)  :3000 ──► SPA                     │
│     │  /api (http)                                         │
│     │  /api/ws (websocket upgrade)                          │
│     ▼                                                       │
│  backend (node:22-alpine) :8080                             │
│     │                                                       │
│     ├──► postgres:16-alpine :5432  (pgdata volume)          │
│     ├──► docker-socket-proxy :2375  (internal docker-sock)  │
│     │       └──► /var/run/docker.sock (ro) — локальный Docker│
│     │     (backend сам сокет не монтирует)                  │
│     │◄── агент (вне compose)                                │
│     │     AGENT_SERVER_URL=https://... AGENT_TOKEN=...      │
│     └──► node_exporter (вне compose, опционально)            │
└────────────────────────────────────────────────────────────┘
```

В разработке backend запускается локально (`:8080`), frontend — через
`vite dev` (`:5173`) с проксированием `/api` на backend, агент — локально.

## Компоненты backend

### Модули (`backend/src/modules/`)

| Модуль | Ответственность |
|---|---|
| `auth` | логин/регистрация, JWT access + refresh в HttpOnly-cookie, `ensureAdminUser` при старте |
| `users` | CRUD пользователей, защита последнего активного админа |
| `devices` | каталог устройств, CRUD, история статусов, статистика |
| `discovery` | ping/ARP/OUI сканирование подсетей, watchdog запущенных сканирований |
| `topology` | узлы и связи карты сети, сохранение позиций |
| `docker` | подключение Docker-хостов (TCP/TLS/socket), контейнеры, логи, действия |
| `monitoring` | managed-хосты (agent/node_exporter), приём и хранение метрик, овервью |
| `storage` | файловые системы и SMART-диски по хостам, сводка |
| `alerts` | правила оповещений, каналы (Telegram/webhook), жизненный цикл алертов |
| `automation` | сценарии ЕСЛИ/ТО, лимиты выполнения, защита от циклов |
| `events` | журнал доменных событий + WebSocket-хаб |
| `audit` | журнал аудита действий пользователей |
| `system` | статус/инфо/возможности (для страницы «Система») |
| `agent` | ingest-эндпоинты агента (`/api/agent/metrics`, `/events`, `/config`) |

**Реальные сигналы классификации устройств (P2.26):** классификатор
(`discovery/classify.ts`) оперирует только сигналами, которые сканер реально
собирает — MAC OUI vendor, DNS hostname, SNMP `sysDescr`/`sysObjectID`.
HTTP `Server`-заголовки, SSH-баннеры и mDNS-сервисы больше не голосуют:
бэкенд их не собирает (никакого активного probing портов), поэтому
соответствующие ветки удалены.

### Сквозные слои

- **`security/`** — `password.ts` (scrypt+соль), `jwt.ts` (access-токены),
  `rbac.ts` (роли и права), `encryption.ts` (AES-256-GCM секретов),
  `ssrf.ts` (SSRF-блокировка + DNS-pinned `safeFetch` для исходящих HTTP),
  `authCookie.ts` (HttpOnly refresh-cookie), `clientIp.ts` (доверенный прокси).
- **`plugins/auth.ts`** — разбор Bearer-токена в `request.user` + декораторы
  `requireAuth` / `requirePerm` (401 vs 403).
- **`db/`** — единый интерфейс `Db` (query/execute/transaction), драйверы
  `postgres` (`pg`) и `sqlite` (`node:sqlite`), версионированные миграции
  (`schema_migrations`), CLI для migrate/rollback.
- **`bus/eventBus.ts`** — шина событий: in-process pub/sub; при наличии
  `REDIS_URL` — Redis pub/sub (для нескольких инстансов backend).
- **`container.ts`** — сборка контейнера зависимостей (services + bus + config).

### Фоновые задачи

Все планировщики запускаются внутри backend и управляются через `ctx`:

| Задача | Интервал | Что делает |
|---|---|---|
| Discovery | по запросу + watchdog | ping-сканирование `DISCOVERY_SUBNETS` |
| Сбор метрик node_exporter | `METRICS_POLL_INTERVAL_MS` | HTTP-скрейп + парсинг Prometheus-текста |
| Оценка правил оповещений | `ALERT_EVALUATION_INTERVAL_MS` | проверка условий по последним метрикам |
| Автоматизация | тот же цикл | проверка триггеров, запуск действий |
| Очистка метрик/событий/аудита | раз в 6 часов | удаление старше `METRICS_RETENTION_DAYS` / `EVENTS_RETENTION_DAYS` / `AUDIT_RETENTION_DAYS` (P2.17) |

## Схема БД (основные таблицы)

```
users ──< refresh_tokens
users ──< audit_logs
users ──< devices / docker_hosts / managed_hosts / alert_rules
users ──< notification_channels / automations / discovery_runs   (created_by → SET NULL)
devices ──< device_history                                        (CASCADE)
devices ──< topology_nodes (device_id → SET NULL)
topology_nodes ──< topology_edges (source/target → CASCADE)
managed_hosts ──< metrics / storage_disks / storage_filesystems  (CASCADE)
alert_rules ──< alerts (rule_id → SET NULL)
alerts ──< notifications (alert_id → CASCADE)
notification_channels ──< notifications (channel_id → CASCADE)
automations ──< automation_runs (automation_id → CASCADE)
events
```

Все внешние ключи (включая `UNIQUE(devices.ip)` и индекс
`refresh_tokens.token_hash`) добавлены миграцией 006 (P2.18): перед созданием
ограничений выполняется дедупликация — для каждого IP оставляется ранняя
запись, «висячие» ссылки обнуляются (`SET NULL`) или удаляются.

Полный DDL — в `backend/src/db/migrations/{sqlite,postgres}/001_init.sql`.
Обе диалекта поддерживаются одним набором миграций.

## Поток данных метрик

```
Агент (каждый интервал)                node_exporter
   │ collectMetrics()                       │ :9100/metrics
   ▼                                        ▼
POST /api/agent/metrics            Scheduler (scrape)
   │  (Bearer: agent token)        parsePrometheusText()
   ▼                                        ▼
agent.routes → metrics.ingest()    mapNodeExporterSamples()
   │                                        │
   ▼                                        ▼
metrics (INSERT ...)  ←─────── metrics.ingest(hostId, samples)
   │
   ▼
GET /api/monitoring/hosts/:id/metrics  →  фронтенд (графики)
GET /api/monitoring/overview           →  дашборд (CPU/RAM/диски)
```

### Канонические имена метрик

Единые имена для агента и node_exporter:

- `cpu.usage_percent`
- `mem.total_bytes`, `mem.available_bytes`, `mem.used_bytes`, `mem.usage_percent`
- `disk.total_bytes`, `disk.used_bytes`, `disk.free_bytes`, `disk.usage_percent` (label `mount`)
- `net.rx_bytes_per_sec`, `net.tx_bytes_per_sec`
- `load.avg_1m`
- `uptime.seconds`
- `temp.celsius` (label `sensor`)

## События и WebSocket

Каждый значимый факт (устройство найдено, хост добавлен, алерт создан,
агент потерял связь) публикуется в шину как `DomainEvent` и сохраняется в
`events`. Frontend подключается к `/api/ws` (без токена в query) и отправляет
JWT **первым сообщением** `{"type":"auth","token":…}`; после аутентификации
хаб присылает события, а при невалидной ревалидации закрывает сокет с кодом
4401. При недоступности WebSocket страницы просто опрашивают REST.

## Безопасность (кратко)

Подробно — [SECURITY.md](SECURITY.md).

- scrypt для паролей (соль на пользователя, 64-байтовый ключ).
- Access JWT ~15 мин + refresh в HttpOnly-cookie с ротацией по семействам
  (`refresh_tokens.family_id`): повтор отозванного токена отзывает только его
  семейство, не затрагивая другие сессии пользователя.
- RBAC: `admin` (всё), `operator` (управление), `viewer` (чтение). Права
  проверяются декоратором `requirePerm` на каждом маршруте.
- Секреты каналов/Docker-TLS шифруются AES-256-GCM ключом `ENCRYPTION_KEY`.
- SSRF: исходящие HTTP-запросы (node_exporter, webhook, автоматизация) идут
  через `safeFetch` с DNS-pinning и без редиректов; loopback/link-local/metadata
  заблокированы, private-диапазоны разрешены осознанно.
- Docker: backend общается только с фильтрующим `docker-socket-proxy` по
  внутренней сети; сокет демона монтируется только в прокси (ro).
- Аудит: каждый mutating-запрос пишет `audit_logs` (кто, что, ресурс, IP, UA).
- Rate-limit: логин/регистрация — 5/мин на IP.

## Производительность (пакетная запись, P3.1)

Горячие циклы «по строке» заменены пакетной записью (multi-row INSERT /
CASE-UPDATE), чтобы не гонять N+1 запросов на каждый элемент:

- `devices.upsertDiscovered` — один `IN (...)`-запрос на весь батч сканирования
  + один multi-row INSERT на чанк новых устройств (UPDATE существующих
  остаётся построчным из-за CASE-семантики «не затирать известное»).
- `metrics.ingest` — один multi-row INSERT на чанк (до 200 строк) внутри той же
  транзакции; `latestByHost` — один сгруппированный запрос `MAX(id)` вместо
  запроса на каждый хост.
- `storage.replace` — multi-row INSERT дисков и файловых систем.
- `topology.saveLayout` — один `UPDATE ... CASE id` на чанк (до 500 позиций).
- `topology.upsertDiscoveredEdges` / `upsertDiscoveredInterfaces` — один запрос
  существующих рёбер + multi-row upsert (SQLite/Postgres `ON CONFLICT`).

Размер чанка выбран так, чтобы каждый statement оставался далеко под лимитом
параметров драйвера (~32k SQLite, 65k PostgreSQL); хелпер — `utils/arrays.ts`.

### `syncFromDevices` без N+1 (P3.5)

`syncFromDevices` бежит в фоне по интервалу `TOPOLOGY_SYNC_INTERVAL_MS` (по умолчанию 30 c) и по явному `POST /api/topology/sync` — GET `/api/topology` больше не пишет на чтении (P3.2). Построчный цикл был последним
N+1: один `INSERT` на новое устройство и один `UPDATE` на изменившееся.
Теперь:

- новые узлы — один multi-row `INSERT ... RETURNING id` на чанк (до 200
  устройств), порядок id совпадает с порядком устройств;
- обновления type/label — один `UPDATE ... CASE id WHEN ? THEN ?` на чанк
  (до 500 узлов): type и label собираются в независимые CASE-списки, чтобы
  не трогать поле, которое не менялось;
- семантика сохранена 1:1: hidden-узлы не воскресают и не обновляются,
  приоритет device vs node (type_source/label_source) прежний, orphan-узлы
  по-прежнему не удаляются (P2.8).

### Алерты: storage-правила без N+1 (P3.6)

`evaluateAll` бежит каждые 15 c и для storage-правила без `hostId` читал
файловые системы каждого хоста отдельным `SELECT` (N+1: один запрос на хост).
Теперь `StorageService.filesystemsForHosts(hostIds)` отдаёт файловые системы
всех целевых хостов одним чанкованным `WHERE host_id IN (...)` запросом и
группирует их по хосту; `evalStorageRule` проходит по группам в памяти.
Семантика сохранена 1:1: фильтр по `mount`, метрика и порог не менялись.

### История топологии батчем (P3.7)

`updateNode`/`updateEdge`/`updateInterface` писали историю изменений одним
`INSERT` на поле: drag-сохранение узла трогает x+y (2 INSERT), а правка ребра —
до 6 полей. Теперь `recordHistoryBatch` вставляет все записи одного узла одним
multi-row `INSERT` (чанк до 200); одиночные записи (`interface.added`,
`interface.removed`, `group.assigned`, `group.unassigned`) остались как есть.
Контракт истории не менялся: те же строки `(node_id, field, old_value,
new_value, changed_at)` с одним `changed_at` на весь батч.

### `upsertDiscovered` без построчных UPDATE (P3.8)

`upsertDiscovered` уже батчил выборку существующих устройств (`IN (...)`), но
обновлял каждое известное устройство отдельным `UPDATE` — скан /16-подсети
перепроверяет сотни IP одним N+1-циклом. Теперь обновление существующих
устройств — один multi-row `UPDATE ... CASE id WHEN ? THEN ...` на чанк (до
250): каждый столбец сохранил прежнюю семантику (непустые значения с диска
побеждают, пустые оставляют хранимое, `type_source`/`type_confidence` не
сбиваются), `last_seen_at`/`updated_at` — один общий параметр на чанк.

### Алерты: существующие оповещения одним запросом на правило (P3.9)

`upsertAlert` делал 2 SELECT на каждый результат условия (поиск открытого и
проверка cooldown) — в штормовой ситуации (300 устройств офлайн) это 600
запросов за проход `evaluateAll` (каждые 15 c). Теперь `evaluateAll` для
каждого правила, давшего результаты, подтягивает открытые и закрытые алерты
ДВУМЯ bulk-SELECT (`loadAlertsByKey`, последний `id` на пару
source_type/source_id) и `upsertAlert` решает по картам в памяти. Поведение
идентично: throttle (P2.5) и cooldown считаются от тех же `last_occurred_at`,
`ORDER BY id DESC LIMIT 1` эквивалентен max-id в карте.

### Оценщики видят ВСЮ инвентаризацию устройств (P3.10)

`evalDeviceRule` (алерты) и device-условие сценариев использовали
`devices.list({limit:500})` — при инвентаре больше 500 устройств правила и
сценарии молча игнорировали хвост (ORDER BY status DESC, ip ASC выталкивает
`unknown`-устройства за окно). Добавлен `DevicesService.listAll()` —
keyset-пагинация по неизменяемому `id` (`WHERE id > ? ORDER BY id ASC LIMIT
500`, без OFFSET-пересканов), оба оценщика переведены на него. Регрессионный
тест сеет 510 устройств и проверяет, что правило даёт результат по
устройству с лексикографически последним ip (старый код — ровно 500).

### Кэш сценариев для движка автоматизации (P3.11)

`onEvent` движка автоматизации делал `list()` (SELECT всех сценариев) на
КАЖДОЕ событие шины — во время шторма (сотни `device.offline`) это сотни
SELECT маленькой таблицы за проход. Теперь движок читает сценарии из
in-memory кэша (`cachedList`), а все CRUD-мутации (`create`/`update`/`delete`)
инвалидируют его — снапшот не может устареть. Поведение идентично: `onEvent`
и `runIntervalAutomations` фильтруют кэш по `enabled`/типу триггера как раньше.

### Инвентарь устройств — одно чтение на проход оценщика (P3.12)

При N device-правилах `evaluateAll` (каждые 15 c) делал `listAll()` —
keyset-пагинация по 500, 2 SELECT на вызов — ДЛЯ КАЖДОГО правила: N×2 запросов
одной и той же таблицы. Теперь `evaluateAll` загружает инвентарь ОДИН раз
(лениво — только если есть device-правила) и прокидывает снапшот во все
`evalDeviceRule` этого прохода. Публичный `evaluateRule(rule, devices?)` —
необязательный параметр, standalone-вызовы (тесты, dry-run) по-прежнему
читают свежий список.

### Интервальные сценарии — одно чтение инвентаря на тик (P3.13)

Тот же паттерн, что в P3.12, но для движка автоматизации: при нескольких
интервальных сценариях с device-условием каждый делал `listAll()` (2 SELECT)
за 15-секундный тик — M сценариев × 2 запросов одной таблицы. Теперь
`runIntervalAutomations` грузит инвентарь ОДИН раз за проход (лениво, только
при наличии device-условий) и прокидывает снапшот через `evaluateAndRun` →
`evaluateCondition`. Событийный путь (`onEvent`) не трогаем: cooldown отсекает
шторм до budget-запроса.

### Компрессия ответов (P3.3)

Прозрачный `onSend`-хук (`plugins/compress.ts`, без новых зависимостей,
`node:zlib`) сжимает JSON/text-ответы: brotli → gzip → deflate по
`Accept-Encoding` клиента. Сжатие только для ответов ≥ 1 КБ, только когда
действительно уменьшает размер, и никогда поверх уже сжатого ответа
(stream/WebSocket не трогаются). `Vary: Accept-Encoding` добавляется к
существующему Vary-заголовку. Крупные ответы (`/api/topology`,
`/api/monitoring/overview`, `/api/events`) выигрывают 10–20× на сети.

### Индексы горячих чтений (P3.2, миграция 007)

- `idx_metrics_host_name_id (host_id, name, id)` — овервью-дашборд
  (`latestByHost`: `GROUP BY host_id, name` + `MAX(id)`) и списки метрик хоста;
  прежний `(host_id, name, collected_at)` не покрывал `MAX(id)`.
- `idx_alerts_rule_source (rule_id, source_type, source_id, id)` — upsert/cooldown
 -лукап на каждой оценке правила (`ORDER BY id DESC LIMIT 1`); хвостовой `id`
  даёт порядок без сортировки.
- `idx_topology_edges_src_tgt (source_node_id, target_node_id)` — дедупликация
  рёбер и `findEdgeBetween`; выраженческий `uq_topology_edges_pair` (MIN/MAX)
  равенства по колонкам не обслуживает.

### Кэширование ответов дашборда (P3.4)

`GET /api/topology` и `GET /api/monitoring/overview` — самые дорогие чтения
дашборда (несколько запросов на снапшот). Оба ответа
кэшируются в per-instance TTL-кэше (`cache/responseCache.ts`, живёт на
контейнере сервисов):

- топология — TTL 2 c, овервью — TTL 3 c (короткий TTL = жёсткая граница
  свежести, кэш поглощает только пики опроса дашборда);
- каждый mutating-хендлер инвалидирует ключ сразу после коммита записи:
  топология — узлы/рёбра/группы/layout/import/назначение в группы и по
  завершении фонового `discover-links`; устройства — create/update/delete/
  refresh (снапшот топологии встраивает устройства) и завершение скан-джоба
  discovery; мониторинг — create/update/delete хоста, rotate-token, ручной
  collect;
- интерфейсы узлов не входят в снапшот `/api/topology` (они на detail-эндпоинте),
  поэтому их CRUD кэш не трогает;
- инвалидация явная в хендлерах, а не подпиской на шину событий: часть мутаций
  (`updateEdge`, `updateGroup`, назначение/снятие из группы, `import`,
  update/delete хоста, delete устройства) события не эмитят — подписка на шину
  оставила бы дыры;
- TTL ограничивает всё, что инвалидация наблюдать не может: фоновые сборщики
  метрик, ingest от агентов, записи других инстансов (многокластерность —
  без общей шины кэш остаётся корректным с точностью до TTL).

## Масштабируемость и отказоустойчивость

- PostgreSQL — основная БД; SQLite — для разработки и тестов (`DB_DRIVER`).
- Несколько инстансов backend возможны при Redis pub/sub и общем PostgreSQL;
  планировщики защищены от дублей через advisory lock (PostgreSQL).
- nginx отдаёт статику и балансирует WebSocket.

## Решение о миграциях

Миграции применяются автоматически при старте backend. Каждая миграция может
иметь down-скрипт в подкаталоге `down/` (`migrations/{dialect}/down/`), который
отменяет её изменения схемы. Откат (`npm run db:rollback`) выполняет down-скрипт
последней применённой миграции и снимает её маркер из `schema_migrations`;
если down-скрипта нет — снимается только маркер. Down-скрипты откатывают схему,
но не данные (нормализации и бэкфиллы не отменяются). См. `migrations.ts`.
