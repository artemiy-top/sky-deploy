# sky-deploy

Деплой студенческих проектов: `Dockerfile` + 8-строчный workflow → приложение на `https://<имя-репозитория>.sky-public.ru`.
Сборка идёт на раннерах GitHub Actions, готовый образ приходит на сервер в шлюз `deploy.sky-public.ru`; шлюз кладёт образ в Docker и создаёт/обновляет ресурсы Coolify через API.

```mermaid
sequenceDiagram
	participant S as Репозиторий студента
	participant G as GitHub Actions
	participant W as Шлюз deploy.sky-public.ru
	participant D as Docker на сервере
	participant C as Coolify API
	S->>G: push
	G->>G: docker build → docker save | gzip
	G->>W: POST /v1/deploy (ключ, образ)
	W->>D: images/load, tag
	W->>C: приложение (+PostgreSQL и DATABASE_URL)
	W->>C: POST /deploy, опрос статуса
	W->>W: проверка https://<домен>
	W-->>G: URL или логи ошибки
```

## Студенту

1. Получите у преподавателя ключ и добавьте его в репозиторий: **Settings → Secrets and variables → Actions → New repository secret**, имя `DEPLOY_KEY`.
2. Положите в репозиторий `Dockerfile` (обязателен `EXPOSE`, например `EXPOSE 3000`) и файл `.github/workflows/deploy.yml`:

```yaml
on: push

jobs:
    deploy:
        uses: artemiy-top/sky-deploy/.github/workflows/deploy.yml@v1
        secrets:
            deploy-key: ${{ secrets.DEPLOY_KEY }}
```

3. Запушьте — приложение появится на `https://<имя-репозитория>.sky-public.ru`.

Шаблоны `Dockerfile` для популярных стеков: [`examples/bun`](examples/bun), [`examples/node`](examples/node), [`examples/csharp`](examples/csharp), [`examples/rust`](examples/rust). Каждый отвечает `hello from <стек>` на `/`.

### Входы workflow

| Вход | По умолчанию | Смысл |
|---|---|---|
| `name` | имя репозитория | имя приложения; домен — `<name>.sky-public.ru` |
| `domain` | = `name` | метка домена, если нужна другая |
| `port` | из `EXPOSE` | порт приложения; обязателен, если `EXPOSE` нет или их несколько |
| `postgres` | игнорируется | оставлен для совместимости: шлюз всегда создаёт PostgreSQL и передаёт `DATABASE_URL` |
| `dockerfile` | `Dockerfile` | путь к Dockerfile |
| `context` | `.` | контекст сборки |
| `runner` | `"ubuntu-latest"` | JSON-строка или массив для `runs-on` (self-hosted) |
| `server` | `https://deploy.sky-public.ru` | адрес шлюза |

Монорепозиторий с несколькими приложениями: отдельные workflow с разными `name` и `context` — это разные приложения и домены.

### PostgreSQL

Шлюз **всегда** создаёт PostgreSQL для каждого приложения при деплое и передаёт `DATABASE_URL` (`postgres://app:<пароль>@<uuid>:5432/app`) в приложение. Вход `postgres` в workflow не нужен и игнорируется. Пример проверки — [`examples/bun`](examples/bun): `GET /db` отвечает `db=ok`.

Уже задеплоенные приложения без базы создаются/чинятся разово (идемпотентно; каждому затронутому приложению ставится redeploy, чтобы контейнер получил `DATABASE_URL`):

```bash
curl -fsS -X POST -H "Authorization: Bearer $SKY_DEPLOY_ADMIN_TOKEN" \
  "$SKY_DEPLOY_URL/v1/admin/apps/ensure-postgres"
```

### Частые ошибки

| Симптом | Что делать |
|---|---|
| `в Dockerfile нет EXPOSE — укажите вход port` | добавьте `EXPOSE` или передайте `port` |
| `в Dockerfile несколько EXPOSE — укажите вход port` | передайте `port` |
| `domain_taken` | метка домена занята другим приложением — выберите `domain` |
| `401 unauthorized` | секрет `DEPLOY_KEY` не задан или ключ отозван — попросите новый |
| `Запрос деплоя не дошёл до шлюза` | сеть/шлюз недоступен; повторите запуск workflow |
| `Не получается имя из имени репозитория` | укажите `name` латиницей |

## Преподавателю

Установка и обновление шлюза (идемпотентно):

```bash
SKY_COOLIFY_URL=https://coolify.sky-server.ru SKY_COOLIFY_TOKEN=<токен> bun cli.ts init
```

`init` проверяет версию Coolify (нужна ≥ v4.7.10), создаёт проект `students`, окружение `production`, приложение `deploy-gate`, хранилища `/data` и `/var/run/docker.sock`, переменные шлюза, деплоит и ждёт `/healthz`. В конце печатает:

```bash
export SKY_DEPLOY_URL=https://deploy.sky-public.ru
export SKY_DEPLOY_ADMIN_TOKEN=<ключ администратора>
```

Дальше:

| Команда | Что делает |
|---|---|
| `bun cli.ts student add <login> "<Имя>"` | выдаёт `DEPLOY_KEY` (показывается один раз) |
| `bun cli.ts student list` | студенты и отозванные ключи |
| `bun cli.ts student revoke <login>` | отзывает ключ; приложения не трогает |
| `bun cli.ts apps` | приложения на сервере |
| `bun cli.ts redeploy` | пересборка шлюза после правок в репозитории |
| `curl -H "Authorization: Bearer $SKY_DEPLOY_ADMIN_TOKEN" "$SKY_DEPLOY_URL/v1/admin/system"` | свободное место на диске сервера и расход Docker'ом (образы, контейнеры, тома, кэш сборки) |

Где что живёт:

- Coolify → проект `students`, окружение `production`; демо-приложения — `sky-demo-*`.
- Состояние шлюза (студенты, приложения, пароли баз) — файл `/data/state.json` в томе `data` приложения `deploy-gate`.
- При потере тома: ключи студентов перевыдать (`student add`), старые приложения и базы удалить в Coolify — шлюз пересоздаст их при следующем деплое.

Обслуживание:

- **Ротация токена Coolify:** Keys & Tokens → Roll → заменить `SKY_COOLIFY_TOKEN` в Environment приложения `deploy-gate` → Redeploy.
- **Лимит Let's Encrypt:** 50 новых сертификатов в неделю на `sky-public.ru`; при превышении новые домены отдают неверный сертификат до сброса лимита.
- **Self-hosted runner:** нужны `docker`, `curl`, `jq`; сборка идёт там же, где запускается workflow.

## Разработка

```bash
bun install
bun run check   # tsc --noEmit
bun test        # unit-тесты (без сети и Docker)
bun run dev     # сервер на localhost с SKY_* из окружения
```

Точка входа сервера — `src/server/index.ts`; конвейер деплоя — `src/deploy/index.ts`; CLI — `cli.ts`. Переменные окружения шлюза перечислены в `src/config/index.ts`.
## Масштабирование шлюза

`SKY_WORKERS=N` (N ≥ 2) запускает шлюз в многопроцессном режиме: воркеры делят порт через SO_REUSEPORT, ядро балансирует запросы. Состояние — общий файл `/data/state.json`: каждый воркер перечитывает его при изменении, записи мержатся по ключам. Блокировки деплоя (`locks.sqlite` рядом с состоянием) работают между воркерами. По умолчанию — 1 воркер.

## Доступ к PostgreSQL снаружи

Каждая база, созданная шлюзом, доступна по домену приложения на порту `SKY_PG_PUBLIC_PORT` (5454):

```
Host=mudrakov.sky-public.ru; Port=5454; Database=app; Username=app; Password=<из /v1/apps>; SSL Mode=VerifyFull
```

Как устроено: шлюз пишет dynamic-конфиг Traefik (`SKY_PG_ROUTES_FILE`, по умолчанию `/data/coolify/proxy/dynamic/pg-routes.yml`) с TCP-роутером на каждую базу — `HostSNI(<slug>.<baseDomain>)` на entrypoint `postgres`, TLS терминирует Traefik (сертификат уже есть у сайта; ALPN-опция `postgresql` — для libpq/Npgsql), дальше чистый TCP в контейнер Postgres. Entrypoint `postgres` (`:5454`) добавляется в compose прокси Coolify.

Креды отдаются в `GET /v1/apps` (по ключу студента) и `GET /v1/admin/apps`: поле `database` — `host`, `port`, `user`, `password`, `database`, `sslmode`, готовый `url`. Для `psql`: `postgres://app:<pass>@mudrakov.sky-public.ru:5454/app?sslmode=verify-full&sslrootcert=system`.
