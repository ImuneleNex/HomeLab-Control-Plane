# HomeLab Control Plane

[![CI](https://github.com/ImuneleNex/HomeLab-Control-Plane/actions/workflows/ci.yml/badge.svg)](https://github.com/ImuneleNex/HomeLab-Control-Plane/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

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

## Безопасность

- Пароли: scrypt с солью (`crypto.scrypt`).
- JWT access-токен (короткий TTL) + ротация refresh-токенов.
- RBAC на каждом маршруте (401 — не авторизован, 403 — нет прав).
- Секреты (Telegram-токены, TLS-ключи) шифруются AES-256-GCM на хранении.
- SSRF-защита исходящих запросов (localhost/private-адреса блокируются).
- Валидация всех входных данных (zod), rate-limit на логин.
- Полный журнал аудита действий пользователей.
- Подробности — в [SECURITY.md](SECURITY.md).

## Быстрый старт (Docker Compose)

Требования: Docker с плагином compose.

```bash
# 1. Скопировать и заполнить .env (JWT_SECRET, ENCRYPTION_KEY, ADMIN_PASSWORD)
cp .env.example .env

# 2. Поднять полный стек
docker compose up -d --build

# 3. Открыть UI
#    http://localhost:3000   (frontend)
#    http://localhost:8080/api/health  (API)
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
npm run test        # 90 тестов: unit + integration + миграции + docker-compose
```

## Структура репозитория

```
homelab-control-plane/
├── backend/            # Fastify 5 + TypeScript (API, модули, БД)
│   └── src/
│       ├── modules/    # auth, users, devices, discovery, topology,
│       │               # docker, monitoring, storage, alerts, automation, events, audit, system
│       ├── security/   # password (scrypt), jwt, rbac, encryption (AES-256-GCM), ssrf
│       ├── discovery/  # ping, arp, oui, scanner
│       └── db/         # postgres + sqlite драйверы, миграции
├── frontend/           # React 18 + Vite + TypeScript, React Flow, тёмная тема
│   └── src/
│       ├── api/        # типизированный клиент + refresh-токены
│       ├── pages/      # 11 страниц
│       ├── components/ # UI-кит (без UI-фреймворка)
│       └── ws/         # WebSocket-подписка на события
├── agent/              # агент метрик (ноль внешних зависимостей)
├── docker-compose.yml  # postgres + backend + frontend
├── Makefile            # удобные команды
└── docs/               # архитектура, API, установка, безопасность, контрибьюция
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

MIT
