# HomeLab Control Plane — common developer commands.
# Requires: Node >= 22.5, npm, Docker with compose plugin.

.PHONY: setup build typecheck test dev docker-up docker-down logs clean

setup: ## Install all workspace dependencies
	npm install --workspaces --no-audit --no-fund

build: ## Type-check and build backend, frontend and agent
	npm run build

typecheck: ## Run typecheck for all workspaces
	npm run typecheck

test: ## Run backend test suite (unit + integration + compose)
	npm run test

dev: ## Run backend (tsx watch) — frontend separately via `make dev-frontend`
	npm run dev:backend

dev-frontend:
	npm run dev:frontend

docker-up: ## Build images and start the full stack (postgres + backend + frontend)
	docker compose up -d --build

docker-down: ## Stop and remove containers
	docker compose down

docker-logs: ## Follow all service logs
	docker compose logs -f

clean: ## Remove build artifacts
	rm -rf backend/dist frontend/dist agent/dist
