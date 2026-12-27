# HomeLab Control Plane

[![CI](https://github.com/ImuneleNex/HomeLab-Control-Plane/actions/workflows/ci.yml/badge.svg)](https://github.com/ImuneleNex/HomeLab-Control-Plane/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A self-hosted control plane for home servers: monitoring, network discovery, an
interactive network topology, Docker management, host metrics, storage (SMART),
alerting and automation — all in one web UI.

---

## English

Self-hosted dashboard for your home server with a focus on network visibility and
day-to-day operations: monitor hosts, discover devices, visualise the network
graph, manage Docker, keep an eye on storage health and automate routine tasks —
everything in one place.

```
┌─────────────────────────────────────────────────────────────┐
│  Frontend (React + Vite + nginx)                            │
│  Dashboard · Devices · Topology · Docker · Monitoring       │
│  Storage · Alerts · Automation · Users                       │
└──────────────┬──────────────────────────────────────────────┘
               │ /api (HTTP + WebSocket)
┌──────────────▼──────────────────────────────────────────────┐
│  Backend (Node.js + Fastify)                                │
│  Auth/RBAC · Discovery · Topology · Docker · Metrics ·      │
│  Alerts · Automation · Audit · Agent ingest                  │
└──────┬───────────────┬──────────────┬───────────────────────┘
       │               │              │
┌──────▼──────┐  ┌─────▼─────┐  ┌────▼─────┐
│ PostgreSQL  │  │  Agents   │  │ Docker   │
│ (or SQLite) │  │ (metrics) │  │ engine   │
└─────────────┘  └───────────┘  └──────────┘
```

### Features

| Module | What it does |
|---|---|
| **Dashboard** | Summary of devices, hosts and alerts; real-time events over WebSocket |
| **Network discovery** | Ping subnet scans, MAC OUI vendor lookup, ARP, reverse DNS, SNMP, LLDP |
| **Topology** | Interactive network map (React Flow): draggable nodes, links, auto-saved layout |
| **Docker** | Connect hosts (TCP / TLS / socket), manage containers: start/stop/restart/pause, logs, ports |
| **Monitoring** | CPU/RAM/disk/network/load/uptime/temperature metrics via a built-in agent or node_exporter; charts |
| **Storage** | Filesystems (df), disks and SMART status via smartctl |
| **Alerts** | “if metric > threshold” rules + channels: Telegram and webhook; acknowledge/resolve |
| **Automation** | “IF … THEN …” scenarios with actions: notify, restart container, alert, webhook. Loop protection |
| **Users** | RBAC: admin / operator / viewer, audit log, last-admin deletion guard |

> **Topology module (v1.2)** — device classification into 14 categories
> (router, switch, firewall, server, NAS, workstation, laptop, smartphone,
> printer, access point, IoT, camera, VM, unknown) with confidence scoring,
> automatic link discovery via LLDP-MIB and BRIDGE-MIB (SNMP), interfaces,
> VLANs, groups, node history, and export to PNG / SVG / JSON / GraphML with
> JSON import — all client-side.

### Security

- Passwords: scrypt with salt (`crypto.scrypt`).
- JWT access tokens (short TTL) with rotating refresh tokens in an
  HttpOnly/SameSite=Strict cookie; replay revokes only that token family and
  logout revokes outstanding access tokens (per-user token epoch).
- RBAC on every route (401 — not authenticated, 403 — insufficient permissions).
- Secrets (Telegram tokens, TLS keys) encrypted with AES-256-GCM at rest.
- Docker access is isolated behind the filtered `docker-socket-proxy` sidecar;
  the backend never mounts the host Docker socket.
- SSRF protection for outbound HTTP (node_exporter, webhooks, automation):
  DNS-pinned connections, redirects refused, loopback/link-local/metadata
  blocked; private ranges are a product feature for home networks.
- Full input validation (zod), rate limiting on login and sensitive routes.
- Complete audit log of user actions with spoof-proof client IPs.
- Details in [SECURITY.md](SECURITY.md).

### Quick start (Docker Compose)

Requirements: Docker with the compose plugin.

```bash
# 1. Copy and fill in .env (JWT_SECRET, ENCRYPTION_KEY, ADMIN_PASSWORD)
cp .env.example .env

# 2. Bring up the full stack
docker compose up -d --build

# 3. Open the UI (API is served through the same nginx proxy)
#    http://localhost:3000
#    http://localhost:3000/api/health
```

Log in with the admin account (`ADMIN_USERNAME` / `ADMIN_PASSWORD` from `.env`).

Detailed installation on Ubuntu 24.04 — [INSTALLATION.md](INSTALLATION.md).

### Local development

Requirements: Node.js ≥ 22.5 (uses the built-in `node:sqlite`).

```bash
npm run setup            # install dependencies for all workspaces

# Terminal 1 — backend (SQLite for development, migrations apply automatically)
DB_DRIVER=sqlite ALLOW_REGISTRATION=true npm run dev:backend

# Terminal 2 — frontend (Vite dev server, proxies /api to :8080)
npm run dev:frontend

# Terminal 3 — agent (optional, for real metrics)
cd agent
AGENT_SERVER_URL=http://127.0.0.1:8080 AGENT_TOKEN=<token> npm run dev
```

### Checks and tests

```bash
npm run typecheck   # tsc across all workspaces
npm run test        # тесты бэкенда (vitest): unit + integration + миграции + docker-compose
```

### Repository structure

```
homelab-control-plane/
├── backend/            # Fastify 5 + TypeScript (API, modules, DB)
│   └── src/
│       ├── modules/    # auth, users, devices, discovery, topology,
│       │               # docker, monitoring, storage, alerts, automation, events, audit, system
│       ├── security/   # password (scrypt), jwt, rbac, encryption (AES-256-GCM), ssrf
│       ├── discovery/  # ping, arp, oui, scanner, classify, links
│       └── db/         # postgres + sqlite drivers, migrations
├── frontend/           # React 18 + Vite + TypeScript, React Flow, dark theme
│   └── src/
│       ├── api/        # typed client + access token (refresh is an HttpOnly cookie)
│       ├── pages/      # 11 pages
│       ├── components/ # UI kit (no UI framework)
│       ├── topology/   # topology map components (nodes, layout, export/import)
│       └── ws/         # WebSocket event subscription
├── agent/              # metrics agent (zero external dependencies)
├── rust/               # Rust workspace: homelab-agent (single-binary agent
│                       # port, no Node.js on the target) + homelab-scan
│                       # (raw-ICMP subnet scanner, optional SCAN_BINARY)
├── docker-compose.yml  # postgres + backend + frontend + docker-socket-proxy
├── Makefile            # handy commands
├── ARCHITECTURE.md     # architecture, components, data flows, DB
├── API.md              # complete REST API and WebSocket reference
├── INSTALLATION.md     # installation on Ubuntu 24.04, Docker, systemd, HTTPS
├── SECURITY.md         # threat model and security measures
├── CONTRIBUTING.md     # how to contribute, rules, CI
└── LICENSE             # MIT license
```

### Documentation

| Document | Contents |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Architecture, components, data flows, DB |
| [API.md](API.md) | Complete REST API and WebSocket reference |
| [INSTALLATION.md](INSTALLATION.md) | Installation on Ubuntu 24.04, Docker, systemd, HTTPS |
| [SECURITY.md](SECURITY.md) | Threat model and security measures |
| [CONTRIBUTING.md](CONTRIBUTING.md) | How to contribute, rules, CI |

### License

[MIT](LICENSE)

---

## Русский

Самохостинговая панель управления для домашнего сервера: мониторинг, сетевое
обнаружение, интерактивная топология сети, управление Docker, метрики хостов,
хранилище (SMART), оповещения и автоматизация — всё в одном веб-интерфейсе на
русском языке.

```
┌─────────────────────────────────────────────────────────────┐
│  Frontend (React + Vite + nginx)                            │
│  Дашборд · Устройства · Топология · Docker · Мониторинг      │
│  Хранилище · Оповещения · Автоматизация · Пользователи       │
└──────────────┬──────────────────────────────────────────────┘
               │ /api (HTTP + WebSocket)
┌──────────────▼──────────────────────────────────────────────┐
│  Backend (Node.js + Fastify)                                │
│  Auth/RBAC · Discovery · Topology · Docker · Metrics ·      │
│  Alerts · Automation · Audit · Agent ingest                  │
└──────┬───────────────┬──────────────┬───────────────────────┘
       │               │              │
┌──────▼──────┐  ┌─────▼─────┐  ┌────▼─────┐
│ PostgreSQL  │  │  Агенты   │  │ Docker   │
│ (или SQLite)│  │ (метрики) │  │ engine   │
└─────────────┘  └───────────┘  └──────────┘
```

## Возможности

| Модуль | Что делает |
|---|---|
| **Дашборд** | Сводка по устройствам, хостам, оповещениям, события в реальном времени (WebSocket) |
| **Сетевое обнаружение** | Ping-сканирование подсетей, определение вендора по MAC OUI, ARP, reverse DNS, SNMP, LLDP |
| **Топология** | Интерактивная карта сети (React Flow): перетаскивание узлов, связи, автосохранение позиций |
| **Docker** | Подключение хостов (TCP / TLS / сокет), управление контейнерами: старт/стоп/рестарт/пауза, логи, порты |
| **Мониторинг** | Метрики CPU/RAM/диски/сеть/load/uptime/температуры через собственный агент или node_exporter; графики |
| **Хранилище** | Файловые системы (df), диски и SMART-статус через smartctl |
| **Оповещения** | Правила «если метрика > порог» + каналы: Telegram и webhook; подтверждение/решение |
| **Автоматизация** | Сценарии «ЕСЛИ … ТО …» с действиями: уведомление, перезапуск контейнера, alert, webhook. Защита от циклов |
| **Пользователи** | RBAC: admin / operator / viewer, журнал аудита, блокировка удаления последнего админа |

> **Модуль «Топология» (v1.2)** — классификация устройств по 14 категориям
> (маршрутизатор, коммутатор, межсетевой экран, сервер, NAS, рабочая станция,
> ноутбук, смартфон, принтер, точка доступа, IoT, камера, виртуальная машина,
> неизвестное) с оценкой уверенности, автоматическое обнаружение связей по
> LLDP-MIB и BRIDGE-MIB (SNMP), интерфейсы, VLAN, группы, история узлов,
> экспорт в PNG / SVG / JSON / GraphML и импорт JSON — на клиенте.

## Безопасность

- Пароли: scrypt с солью (`crypto.scrypt`).
- JWT access-токен (короткий TTL) + ротация refresh-токенов в HttpOnly-cookie
  (`SameSite=Strict`); повтор старого токена отзывает только его семейство,
  logout гасит все выданные access-токены (per-user token epoch).
- RBAC на каждом маршруте (401 — не авторизован, 403 — нет прав).
- Секреты (Telegram-токены, TLS-ключи) шифруются AES-256-GCM на хранении.
- Доступ к Docker изолирован фильтрующим сайдкаром `docker-socket-proxy`;
  backend не монтирует Docker-сокет хоста.
- SSRF-защита исходящих HTTP-запросов (node_exporter, webhook, автоматизация):
  DNS-pinning, запрет редиректов, блокировка loopback/link-local/metadata;
  private-диапазоны — функция продукта для домашней сети.
- Валидация всех входных данных (zod), rate-limit на логин и чувствительных
  маршрутах.
- Полный журнал аудита действий пользователей с защитой от подделки IP.
- Подробности — в [SECURITY.md](SECURITY.md).

## Быстрый старт (Docker Compose)

Требования: Docker с плагином compose.

```bash
# 1. Скопировать и заполнить .env (JWT_SECRET, ENCRYPTION_KEY, ADMIN_PASSWORD)
cp .env.example .env

# 2. Поднять полный стек
docker compose up -d --build

# 3. Открыть UI (API доступен через тот же nginx-прокси)
#    http://localhost:3000
#    http://localhost:3000/api/health
```

Войти под учёткой администратора (`ADMIN_USERNAME` / `ADMIN_PASSWORD` из `.env`).

Подробная установка на Ubuntu 24.04 — [INSTALLATION.md](INSTALLATION.md).

## Локальная разработка

Требования: Node.js ≥ 22.5 (используется встроенный `node:sqlite`).

```bash
npm run setup            # установка зависимостей всех workspace'ов

# Терминал 1 — backend (SQLite для разработки, миграции применяются автоматически)
DB_DRIVER=sqlite ALLOW_REGISTRATION=true npm run dev:backend

# Терминал 2 — frontend (Vite dev-сервер, проксирует /api на :8080)
npm run dev:frontend

# Терминал 3 — агент (опционально, для реальных метрик)
cd agent
AGENT_SERVER_URL=http://127.0.0.1:8080 AGENT_TOKEN=<токен> npm run dev
```

## Проверки и тесты

```bash
npm run typecheck   # tsc во всех workspace'ах
npm run test        # тесты бэкенда (vitest): unit + integration + миграции + docker-compose
```

## Структура репозитория

```
homelab-control-plane/
├── backend/            # Fastify 5 + TypeScript (API, модули, БД)
│   └── src/
│       ├── modules/    # auth, users, devices, discovery, topology,
│       │               # docker, monitoring, storage, alerts, automation, events, audit, system
│       ├── security/   # password (scrypt), jwt, rbac, encryption (AES-256-GCM), ssrf
│       ├── discovery/  # ping, arp, oui, scanner, classify, links
│       └── db/         # postgres + sqlite драйверы, миграции
├── frontend/           # React 18 + Vite + TypeScript, React Flow, тёмная тема
│   └── src/
│       ├── api/        # типизированный клиент + access-токен (refresh в HttpOnly cookie)
│       ├── pages/      # 11 страниц
│       ├── components/ # UI-кит (без UI-фреймворка)
│       ├── topology/   # компоненты карты топологии (узлы, раскладка, экспорт/импорт)
│       └── ws/         # WebSocket-подписка на события
├── agent/              # агент метрик (ноль внешних зависимостей)
├── rust/               # Rust-воркспейс: homelab-agent (порт агента одним
│                       # бинарником, без Node.js на целевом хосте) +
│                       # homelab-scan (raw-ICMP сканер подсетей, опциональный
│                       # SCAN_BINARY)
├── docker-compose.yml  # postgres + backend + frontend + docker-socket-proxy
├── Makefile            # удобные команды
├── ARCHITECTURE.md     # архитектура, компоненты, потоки данных, БД
├── API.md              # полный справочник REST API и WebSocket
├── INSTALLATION.md     # установка на Ubuntu 24.04, Docker, systemd, HTTPS
├── SECURITY.md         # модель угроз и меры защиты
├── CONTRIBUTING.md     # как контрибьютить, правила, CI
└── LICENSE             # лицензия MIT
```

## Документация

| Документ | Содержание |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Архитектура, компоненты, потоки данных, БД |
| [API.md](API.md) | Полный справочник REST API и WebSocket |
| [INSTALLATION.md](INSTALLATION.md) | Установка на Ubuntu 24.04, Docker, systemd, HTTPS |
| [SECURITY.md](SECURITY.md) | Модель угроз и меры защиты |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Как контрибьютить, правила, CI |

## Лицензия

[MIT](LICENSE)
