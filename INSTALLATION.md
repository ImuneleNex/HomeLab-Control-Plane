# Установка на Ubuntu 24.04

Инструкция по развёртыванию HomeLab Control Plane на свежем Ubuntu 24.04 LTS
с Docker Compose. Результат: UI и API на `http://<сервер>:3000` (nginx раздаёт
SPA и проксирует `/api`), PostgreSQL, backend и фильтрующий
`docker-socket-proxy` в том же compose-стеке. Наружу публикуется только
frontend; backend и Postgres доступны только внутри compose-сети.

## 1. Подготовка сервера

```bash
# Обновляем систему
sudo apt update && sudo apt upgrade -y

# Базовые утилиты
sudo apt install -y curl git ca-certificates gnupg lsb-release make
```

## 2. Установка Docker

Официальный репозиторий Docker:

```bash
# Ключ и репозиторий
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
  | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
sudo chmod a+r /etc/apt/keyrings/docker.gpg

echo \
  "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu \
  $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null

sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
```

Проверка:

```bash
sudo docker --version
sudo docker compose version
```

## 3. Получение исходников

```bash
git clone <ваш-репозиторий> homelab-control-plane
cd homelab-control-plane
```

## 4. Конфигурация

```bash
cp .env.example .env
```

Обязательно измените в `.env`:

```bash
# Генерация ключей
JWT_SECRET=$(openssl rand -hex 32)
ENCRYPTION_KEY=$(openssl rand -hex 32)

# Пароль Postgres (compose требует его явно; используйте URL-безопасные символы
# или percent-кодируйте его в DATABASE_URL)
POSTGRES_PASSWORD=change-me-postgres-password

# Надёжный пароль администратора (мин. 8 символов)
ADMIN_PASSWORD=my-very-strong-password
```

`POSTGRES_PASSWORD` не должен содержать неэкранированные `@ : / ? # [ ] %` —
compose подставляет его в `DATABASE_URL`.

Опционально:

| Переменная | Назначение |
|---|---|
| `DISCOVERY_SUBNETS` | подсети для сканирования, через запятую |
| `ALLOW_REGISTRATION` | разрешить самостоятельную регистрацию (`true`/`false`) |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | глобальный Telegram-канал (можно настроить и в UI) |
| `TRUSTED_PROXY` | IP/CIDR доверенного прокси перед backend; в compose по умолчанию `172.30.0.12/32` (nginx) |
| `COOKIE_SECURE` | `auto` (по умолчанию: `Secure` при HTTPS/доверенном `X-Forwarded-Proto`), `true` или `false` (только для локальной разработки по HTTP) |
| `FRONTEND_PORT` | публикуемый порт фронтенда (по умолчанию 3000) |
| `API_PORT` | внутренний порт backend (в compose 8080, наружу не публикуется) |

## 5. Запуск

```bash
sudo docker compose up -d --build
```

Проверка:

```bash
sudo docker compose ps
curl http://127.0.0.1:3000/api/health
# {"ok":true,"time":"..."}
```

В compose backend не получает `/var/run/docker.sock` и не входит в docker-группу:
сокет монтируется только read-only в сайдкар `docker-socket-proxy`, а backend
ходит к нему по внутренней сети `docker-sock` (`DOCKER_SOCKET_PATH=http://docker-socket-proxy:2375`).

Логи:

```bash
sudo docker compose logs -f backend
```

## 6. Первый вход

Откройте `http://<сервер>:3000` и войдите под `ADMIN_USERNAME` /
`ADMIN_PASSWORD` из `.env` (по умолчанию `admin`).

После входа:

1. **Устройства → Сканировать сеть** — найдёт хосты в подсети.
2. **Мониторинг → Добавить хост** — получите токен агента.
3. **Устройства → Топология** — расставьте узлы.
4. **Оповещения → Канал** — подключите Telegram.
5. **Автоматизация** — создайте первый сценарий.

## 7. Установка агента на управляемые хосты

Требования на хосте: Node.js ≥ 22.5.

```bash
# На управляемом хосте
sudo apt install -y nodejs npm smartmontools   # smartmontools — опционально

cd agent
npm install
npm run build

# Токен берём из UI: Мониторинг → Добавить хост
# API проксируется через nginx на порту 3000 (backend :8080 наружу не открыт)
sudo tee /etc/homelab-agent.env > /dev/null <<EOF
AGENT_SERVER_URL=http://<сервер>:3000
AGENT_TOKEN=<токен из UI>
SMARTCTL_ENABLED=true
EOF
```

### systemd-юнит

`/etc/systemd/system/homelab-agent.service`:

```ini
[Unit]
Description=HomeLab Control Plane agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=/etc/homelab-agent.env
WorkingDirectory=/opt/homelab-agent
ExecStart=/usr/bin/node dist/index.js
Restart=on-failure
RestartSec=10
User=nobody
Group=nogroup

[Install]
WantedBy=multi-user.target
```

```bash
sudo cp -r agent /opt/homelab-agent
sudo systemctl daemon-reload
sudo systemctl enable --now homelab-agent
```

## 8. HTTPS (рекомендуется)

Проще всего — Caddy (автоматический TLS через Let's Encrypt):

```bash
sudo apt install -y caddy
```

`/etc/caddy/Caddyfile`:

```
homelab.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

```bash
sudo systemctl restart caddy
```

После этого `AGENT_SERVER_URL=https://homelab.example.com`. Caddy передаёт
`X-Forwarded-Proto: https`, nginx пробрасывает его доверенному backend, поэтому
при `COOKIE_SECURE=auto` refresh-cookie получает `Secure`. Если TLS-terminating
прокси не передаёт этот заголовок, задайте `COOKIE_SECURE=true` в `.env`.

## 9. Обновление

```bash
git pull
sudo docker compose up -d --build
```

## 10. Резервное копирование

PostgreSQL-данные лежат в томе `pgdata`:

```bash
sudo docker exec homelab-postgres pg_dump -U homelab homelab | gzip > backup-$(date +%F).sql.gz
```

Восстановление:

```bash
gunzip -c backup-*.sql.gz | sudo docker exec -i homelab-postgres psql -U homelab homelab
```

## Устранение неполадок

| Симптом | Решение |
|---|---|
| `JWT_SECRET is required` / `POSTGRES_PASSWORD is required` при `up` | заполнить `.env` (см. шаг 4) |
| Backend не стартует после смены ENCRYPTION_KEY | ключ меняет шифрование секретов; старые секреты не расшифруются — пересоздайте каналы/хосты |
| Сканирование ничего не находит | ping требует `CAP_NET_RAW`: в compose образ backend уже получает capability через `setcap`; при локальном запуске выполните `sudo setcap cap_net_raw=+ep $(which node)` |
| Docker-контейнеры не видны | проверьте `docker compose ps` (должен быть `docker-socket-proxy`) и доступ backend к `http://docker-socket-proxy:2375` изнутри compose-сети |
| Агент пишет «HTTP 401» | неверный/просроченный токен; перевыпустите: Мониторинг → хост → ротация |
