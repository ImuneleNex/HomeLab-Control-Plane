# HomeLab Control Plane — Rust workspace

Rust-воркспейс с двумя бинарниками, дополняющими Node-реализацию:

| Crate        | Бинарник        | Назначение                                                        |
|--------------|-----------------|-------------------------------------------------------------------|
| `agent`      | `homelab-agent` | Агент метрик одним бинарником — **Node.js на целевом хосте не нужен** |
| `scan`       | `homelab-scan`  | Raw-ICMP сканер подсетей; опциональный ускоритель discovery-сканов бэкенда |

Оба wire-совместимы с существующим бэкендом/агентом: те же контракты, те же
имена метрик, те же переменные окружения.

## homelab-agent

Порт [`agent/`](../agent) (Node) с сохранением протокола: `POST /api/agent/metrics`
и `POST /api/agent/events`, Bearer-токен, тот же payload (camelCase), те же
имена/единицы метрик и semantics сбоев (warning при первой ошибке, critical
после трёх подряд, graceful shutdown по SIGINT/SIGTERM).

Переменные окружения — полностью совпадают с Node-агентом
(`AGENT_SERVER_URL`, `AGENT_TOKEN`, `AGENT_INTERVAL_MS`, `AGENT_HOSTNAME`,
`AGENT_TIMEOUT_MS`, `AGENT_RETRIES`, `SMARTCTL_ENABLED`, `SMARTCTL_PATH`);
таблица — в [agent/README.md](../agent/README.md).

Отличия от Node-версии:

- `agentVersion` отправляется как `1.0.0-rust` — две версии агента различимы в UI;
- CPU/память/load/uptime — кроссплатформенно (crate `sysinfo`, аналог `os.*`);
- сетевые счётчики и температуры — из `/proc/net/dev` и `/sys/class/thermal`
  (Linux), файловые системы — через `df -B1 -P` (POSIX): ровно как у Node-агента;
- один бинарник без рантайма — раздача на NAS/Raspberry Pi/старые VM не требует
  установки Node.js.

### Сборка и запуск

```bash
cd rust
cargo build --release -p homelab-agent
# бинарник: rust/target/release/homelab-agent

AGENT_SERVER_URL=https://homelab.example.com \
AGENT_TOKEN=<токен хоста из интерфейса> \
./target/release/homelab-agent
```

### Docker (опционально)

Сборка из корня репозитория (crate — часть воркспейса):

```bash
docker build -f rust/agent/Dockerfile -t homelab-agent-rust .
docker run -d --restart unless-stopped \
  -e AGENT_SERVER_URL=http://<control-plane>:8080 \
  -e AGENT_TOKEN=<токен> \
  homelab-agent-rust
```

SMART в образе не собирается (нет smartmontools) — как у Dockerfile Node-агента.

## homelab-scan

Raw-ICMP сканер: один процесс на всю подсеть вместо запуска системного `ping`
на каждый хост. Используется бэкендом как ускоритель, когда задан
`SCAN_BINARY` (см. `.env.example`); при любом сбое бэкенд автоматически
возвращается к системному `ping`.

Требования к ICMP-сокетам (Linux):

- **без root**: `sysctl net.ipv4.ping_group_range="0 2147483647"`
  (непривилегированные ping-сокеты; в WSL2 открыто по умолчанию);
- **либо** `CAP_NET_RAW` / root (raw-сокет — запасной путь).

На других платформах бинарник завершается с кодом 2 и понятным сообщением —
бэкенд в этом случае просто использует системный ping.

### Использование

```bash
# standalone: CIDR-ы (те же ограничения /16–/30, что и на бэкенде, P2.23)
homelab-scan --cidr 192.168.1.0/24 --timeout-ms 400 --concurrency 50

# машинный вывод (его парсит бэкенд)
homelab-scan --ips 192.168.1.1,192.168.1.14 --json

# интеграция с бэкендом:
SCAN_BINARY=/usr/local/bin/homelab-scan
```

Формат JSON-вывода:

```json
{
  "results": [{ "ip": "192.168.1.1", "reachable": true, "latencyMs": 0.42 }],
  "summary": { "scanned": 1, "reachable": 1, "durationMs": 12 }
}
```

## Разработка

```bash
cd rust
cargo fmt --all
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

CI-джоба `Rust (fmt + clippy + test + build)` гоняет то же самое на каждый push
в `main` и pull request.
