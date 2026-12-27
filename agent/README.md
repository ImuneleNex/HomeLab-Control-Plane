# HomeLab Control Plane — Agent

Лёгкий агент метрик (без внешних зависимостей). Собирает CPU, память, диски,
файловые системы, сетевой трафик, load average, uptime, температуры и (опционально)
SMART-информацию через `smartctl`, и отправляет их в Control Plane.

> **Rust-порт:** [`../rust/`](../rust/README.md) — тот же протокол и те же
> переменные окружения, но одним бинарником: Node.js на целевом хосте не нужен
> (NAS, Raspberry Pi, старые VM). Версия в UI отличается: `1.0.0-rust`.

## Установка и запуск

```bash
npm install
npm run build

AGENT_SERVER_URL=https://homelab.example.com \
AGENT_TOKEN=<токен хоста из интерфейса> \
node dist/index.js
```

## Переменные окружения

| Переменная             | По умолчанию                 | Описание                                  |
|------------------------|------------------------------|-------------------------------------------|
| `AGENT_SERVER_URL`     | `http://127.0.0.1:8080`      | Базовый URL Control Plane                 |
| `AGENT_TOKEN`          | — (обязательна)              | Токен агента, выданный при добавлении хоста |
| `AGENT_INTERVAL_MS`    | `15000`                      | Интервал сбора метрик                     |
| `AGENT_HOSTNAME`       | `os.hostname()`              | Имя хоста для отчётов                     |
| `AGENT_TIMEOUT_MS`     | `10000`                      | Таймаут HTTP-запроса                      |
| `AGENT_RETRIES`        | `3`                          | Повторные попытки отправки                |
| `SMARTCTL_ENABLED`     | `false`                      | Включить сбор SMART (`true`/`1`)          |
| `SMARTCTL_PATH`        | `smartctl`                   | Путь к бинарю `smartctl`                  |

## Отправляемые метрики

Имена совпадают с каноническими именами Control Plane (node_exporter):

- `cpu.usage_percent` (%)
- `mem.total_bytes`, `mem.available_bytes`, `mem.used_bytes`, `mem.usage_percent`
- `disk.total_bytes`, `disk.used_bytes`, `disk.free_bytes`, `disk.usage_percent` (с label `mount`)
- `net.rx_bytes_per_sec`, `net.tx_bytes_per_sec` (B/s, Linux)
- `load.avg_1m`
- `uptime.seconds`
- `temp.celsius` (с label `sensor`, Linux)

## SMART

SMART собирается только если включён `SMARTCTL_ENABLED`. На хосте должен быть
установлен `smartmontools`:

```bash
sudo apt install smartmontools
```
