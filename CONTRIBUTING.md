# Контрибьюция в HomeLab Control Plane

Спасибо за интерес к проекту! Этот документ описывает правила и рабочий
процесс.

## Начало работы

Требования: Node.js ≥ 22.5, npm, Docker (для compose-тестов и E2E).

```bash
# Форк и клон
git clone https://github.com/<you>/homelab-control-plane.git
cd homelab-control-plane

# Зависимости всех workspace'ов
npm run setup

# Быстрая проверка, что всё собирается
npm run typecheck
npm run test
```

## Структура

```
backend/   — API (Fastify 5 + TS). Модули в src/modules/, безопасность в src/security/
frontend/  — UI (React + Vite + TS). Страницы в src/pages/, API-клиент в src/api/
agent/     — агент метрик (нулевые runtime-зависимости)
```

## Ветки и коммиты

- Ветка от `main`: `git checkout -b feat/my-feature`.
- Сообщения коммитов — conventional:
  - `feat: ...`, `fix: ...`, `docs: ...`, `test: ...`, `refactor: ...`, `chore: ...`
  - Пример: `fix(devices): correct INSERT column count on manual create`
- PR в `main`, заголовок по-английски (код и комментарии — английские,
  UI-тексты и пользовательская документация — русские).

## Код

- TypeScript, strict-режим, `noUncheckedIndexedAccess`.
- ESM (`"type": "module"`), импорты с расширением `.js` (NodeNext).
- На backend: бизнес-логика в сервисах, маршруты тонкие, права через
  `app.requirePerm(...)`.
- Все входные данные валидируются zod-схемой в маршруте.
- Секреты — только через `security/encryption.ts` (AES-256-GCM).
- Исходящие HTTP — только через `security/ssrf.ts`-проверку.

## Тесты

```bash
# Весь бэкенд: unit + integration + миграции + compose
cd backend && npm test

# Только интеграционные
npx vitest run test/integration

# Один файл
npx vitest run test/integration/devices.test.ts
```

Правила:

- Новая фича сопровождается тестами (минимум один интеграционный на маршрут).
- Фиксы багов — регрессионный тест, который падал до фикса.
- Тесты изолированы: каждая интеграционная серия создаёт свой in-memory SQLite
  (`createTestApp`), не зависит от порядка.
- Учитывайте rate-limit логина (5/мин на IP) — хелпер `registerUser`
  повышает роль напрямую через БД, чтобы не тратить логины.

## Проверки перед PR

```bash
npm run typecheck   # чисто во всех workspace'ах
npm run test        # все 90 тестов зелёные
```

## Документация

- Пользовательские страницы UI — на русском.
- Код, комментарии, сообщения коммитов — на английском.
- Документы в корне (README/ARCHITECTURE/API/INSTALLATION/SECURITY) — на
  русском; держите их в аккуратном соответствии с кодом:
  - новый маршрут → обновить `API.md`;
  - новый модуль/таблица → `ARCHITECTURE.md`;
  - изменение конфигурации → `.env.example` + `INSTALLATION.md`.

## CI (рекомендуемый минимум)

```yaml
# .github/workflows/ci.yml
name: CI
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - run: npm run setup
      - run: npm run typecheck
      - run: npm run test
```

## Этикет

- Не включайте в PR несвязанные изменения.
- Уважайте существующий стиль форматирования (Prettier-подобный,
  одинарные кавычки, 2 пробела).
- Перед большими рефакторингами — issue/обсуждение.
