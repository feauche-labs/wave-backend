# Wave — панель

Wave — наша сборка панели [Remnawave](https://github.com/remnawave/backend) (лицензия AGPL-3.0) со своими
разделами: мониторинг и события, проверки блокировок, интеграции, сценарии, ассистент, резервные копии и
другое. Основа Remnawave обновляется отдельно и вливается в Wave.

Wave состоит из четырёх репозиториев:

| Репозиторий              | Что это                                      | Образ                                             |
| ------------------------ | -------------------------------------------- | ------------------------------------------------- |
| `wave-backend` (этот)    | Сервер панели. Внешний вид вшит в его образ  | `ghcr.io/feauche-labs/wave-backend:stable`        |
| `wave-frontend`          | Внешний вид панели                           | отдельного образа нет                             |
| `wave-node`              | Нода                                         | `ghcr.io/feauche-labs/wave-node:stable`           |
| `wave-subscription-page` | Страница подписки                            | `ghcr.io/feauche-labs/wave-subscription-page:stable` |

Ниже — как поставить панель. Ноду и страницу подписки ставят по инструкциям в их репозиториях.

- [Что понадобится](#что-понадобится)
- [Ключи GitHub](#ключи-github)
- [Установка с нуля](#установка-с-нуля)
- [Переход с Remnawave](#переход-с-remnawave)
- [Обновление](#обновление)
- [Если что-то не так](#если-что-то-не-так)
- [Для разработчика: выпуск новой версии](#для-разработчика-выпуск-новой-версии)

## Что понадобится

- Сервер с Ubuntu 22.04/24.04 или Debian 12, процессор **x86_64 (amd64)** — образы собираются только под него.
  Не меньше 2 ГБ памяти и 2 ядер.
- Домен для панели (например, `panel.example.com`) с записью A на адрес сервера.
- Свободные порты 80 и 443 — на них встанет Caddy и сам получит сертификат.
- Два ключа GitHub (ниже). Образы и репозитории закрытые, без ключей сервер их не скачает.

Wave и Remnawave на одном сервере вместе не работают: у них одинаковые имена контейнеров и томов. Если на сервере
уже стоит Remnawave — см. [Переход с Remnawave](#переход-с-remnawave).

## Ключи GitHub

Оба ключа создаются на GitHub: аватар → **Settings** → **Developer settings** → **Personal access tokens**.

**Ключ 1 — чтение файлов и версий.** Раздел **Fine-grained tokens** → **Generate new token**:

- **Resource owner** — `feauche-labs`;
- **Repository access** → **Only select repositories** → `wave-backend`, `wave-node`, `wave-subscription-page`;
- **Permissions** → **Repository permissions** → **Contents** → **Read-only**.

Этим ключом сервер скачает файлы установки, а панель раз в час проверяет, вышла ли новая версия Wave.

**Ключ 2 — скачивание образов.** Раздел **Tokens (classic)** → **Generate new token (classic)** → отметить
только **read:packages**. Хранилище образов GitHub понимает только такие ключи.

Сохраните оба ключа: GitHub показывает их один раз.

## Установка с нуля

Все команды — от `root` на сервере.

**1. Docker**

```bash
curl -fsSL https://get.docker.com | sh
```

**2. Файлы установки**

```bash
mkdir -p /opt/wave && cd /opt/wave
KEY1="вставьте_ключ_1"
for pair in docker-compose-prod.yml:docker-compose.yml .env.sample:.env; do
  curl -fsSL -H "Authorization: Bearer $KEY1" -H "Accept: application/vnd.github.raw" \
    "https://api.github.com/repos/feauche-labs/wave-backend/contents/${pair%%:*}" -o "${pair#*:}"
done
ls -la
```

Должны появиться `docker-compose.yml` и `.env`.

**3. Вход в хранилище образов**

```bash
echo "вставьте_ключ_2" | docker login ghcr.io -u ВАШ_ЛОГИН_НА_GITHUB --password-stdin
```

Должно ответить `Login Succeeded`. Docker запомнит вход, повторять при обновлениях не нужно.

**4. Настройки (`.env`)**

Пароли и секреты — случайные, одной командой:

```bash
cd /opt/wave
sed -i "s/^APP_SECRET=.*/APP_SECRET=$(openssl rand -hex 64)/" .env
sed -i "s/^METRICS_PASS=.*/METRICS_PASS=$(openssl rand -hex 32)/" .env
sed -i "s/^WEBHOOK_SECRET_HEADER=.*/WEBHOOK_SECRET_HEADER=$(openssl rand -hex 32)/" .env
pw=$(openssl rand -hex 24)
sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$pw/" .env
sed -i "s|^DATABASE_URL=.*|DATABASE_URL=\"postgresql://postgres:$pw@remnawave-db:5432/postgres\"|" .env
```

Домен панели и ключ 1 (вместо `panel.example.com` — свой домен):

```bash
DOMAIN="panel.example.com"
KEY1="вставьте_ключ_1"
sed -i "s/^PANEL_DOMAIN=.*/PANEL_DOMAIN=$DOMAIN/" .env
sed -i "s|^SUB_PUBLIC_DOMAIN=.*|SUB_PUBLIC_DOMAIN=$DOMAIN/api/sub|" .env
sed -i "s/^WAVE_GITHUB_TOKEN=.*/WAVE_GITHUB_TOKEN=$KEY1/" .env
grep -E "^(PANEL_DOMAIN|SUB_PUBLIC_DOMAIN)=" .env
```

`SUB_PUBLIC_DOMAIN` — адрес, по которому пользователи получают подписку. Пока страницы подписки нет, это сама
панель. Когда поставите страницу подписки на отдельный домен — впишите его сюда (без `https://` и `/` в конце) и
перезапустите панель.

Telegram-уведомления, вебхук и оповещения об окончании подписки настраиваются потом в самой панели
(**Настройки**), в `.env` их трогать не нужно.

**5. Caddy — защищённый вход по домену**

Панель открывается только через HTTPS-прокси. Caddy получает сертификат сам.

```bash
DOMAIN=$(grep '^PANEL_DOMAIN=' /opt/wave/.env | cut -d= -f2)
mkdir -p /opt/wave/caddy && cd /opt/wave/caddy
cat > Caddyfile <<EOF
$DOMAIN {
    reverse_proxy 127.0.0.1:3000
}
EOF
cat > docker-compose.yml <<'EOF'
services:
  caddy:
    image: caddy:2.10
    container_name: caddy
    restart: always
    network_mode: host
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
volumes:
  caddy-data:
EOF
docker compose up -d
```

Если на сервере уже есть nginx или другой прокси — Caddy не нужен: направьте домен на `127.0.0.1:3000` и
передавайте заголовки `X-Forwarded-For` и `X-Forwarded-Proto: https`.

**6. Запуск панели**

```bash
cd /opt/wave
docker compose up -d && docker compose logs -f -t remnawave
```

Первый запуск — около минуты: панель создаёт базу. Готово, когда в журнале появится
`Nest application successfully started`. Выйти из журнала — `Ctrl+C` (панель продолжит работать).

**7. Администратор**

Сразу откройте `https://ваш-домен` и зарегистрируйте администратора: **первый, кто откроет панель, становится
администратором**. Пароль — не короче 24 знаков, с большими и маленькими буквами и цифрами. Дальше панель сама
проведёт по первой настройке.

## Переход с Remnawave

Для сервера, где уже работает Remnawave из стандартной установки (`/opt/remnawave`). Все пользователи, ноды, хосты
и настройки остаются — меняется только образ панели.

**До начала**

- Версия Remnawave у вас должна быть **не новее** основы Wave. Основа Wave видна в панели Wave — окно версии в
  шапке, строка «Remnawave». Свою версию Remnawave смотрите там же у себя.
- Вход в Wave — тот же логин и пароль администратора. Вход через GitHub, PocketID, Яндекс и Keycloak в Wave
  убран (остался Telegram). Если входили только так — Wave включит вход по паролю, пароль при необходимости
  сбросьте: `docker exec -it remnawave cli` → «Reset superadmin».

**1. Копия базы.** Без неё откатиться назад будет нельзя: Wave добавляет в базу свои таблицы.

```bash
cd /opt/remnawave
docker exec remnawave-db pg_dumpall -c -U postgres | gzip > /root/before-wave-$(date +%F).sql.gz
ls -lh /root/before-wave-*.sql.gz
```

Файл должен быть не пустым (обычно мегабайты). Если в `.env` другой `POSTGRES_USER` — подставьте его вместо
`postgres`.

**2. Вход в хранилище образов** — как в [шаге 3 установки](#установка-с-нуля), ключом 2.

**3. Образ Wave вместо Remnawave**

```bash
cd /opt/remnawave
cp docker-compose.yml docker-compose.yml.before-wave
sed -i 's|image: remnawave/backend:.*|image: ghcr.io/feauche-labs/wave-backend:stable|' docker-compose.yml
grep -n "image:" docker-compose.yml
```

В выводе у панели должен стоять `ghcr.io/feauche-labs/wave-backend:stable`. Строку базы (`postgres:…`) не меняйте:
у базы остаётся прежняя версия.

**4. Папка для резервных копий.** Откройте файл: `nano docker-compose.yml`.

В службе `remnawave` в список `volumes:` добавьте строку (с тем же отступом, что соседние):

```yaml
      - wave-backups:/var/lib/wave/backups
```

В самом конце файла, в разделе `volumes:`, добавьте:

```yaml
  wave-backups:
    name: wave-backups
    driver: local
```

Сохранить — `Ctrl+O`, `Enter`, выйти — `Ctrl+X`. Проверка, что файл без ошибок: `docker compose config -q`
(ничего не выводит — значит всё верно).

**5. Запуск**

```bash
docker compose pull && docker compose up -d && docker compose logs -f -t remnawave
```

Дождитесь `Nest application successfully started` и откройте панель — в шапке будет Wave.

**Откат на Remnawave** — только из копии базы шага 1:

```bash
cd /opt/remnawave
docker compose down
cp docker-compose.yml.before-wave docker-compose.yml
docker volume rm remnawave-db-data
docker compose up -d remnawave-db && sleep 10
zcat /root/before-wave-ДАТА.sql.gz | docker exec -i remnawave-db psql -U postgres -d postgres
docker compose up -d
```

Две строки `ERROR` при восстановлении — про пользователя `postgres` («cannot be dropped», «already exists») — это
нормально. Всё, что изменилось в панели после перехода (новые пользователи, оплаты), при откате пропадёт.

## Обновление

Перед обновлением сделайте копию: **Настройки → Резервные копии** в панели.

```bash
cd /opt/wave
docker compose pull && docker compose down && docker compose up -d && docker compose logs -f -t remnawave
```

`stable` — всегда последняя выпущенная версия. Чтобы стоять на конкретной, впишите номер вместо `stable`
(например, `ghcr.io/feauche-labs/wave-backend:1.2.0`). Вернуться на прежний номер можно, но изменения базы назад
не откатываются — надёжный откат только из резервной копии.

### Limiter: автоматическое отключение

Чтобы Limiter мог сам отключать подписки (режим «Автоматический»), хранилище панели (Valkey) должно сохранять
данные на диск — иначе после перезапуска он забудет, когда включить подписку обратно. В новых файлах запуска это уже
включено. Если панель ставилась раньше, откройте `/opt/wave/docker-compose.yml` и в разделе `remnawave-redis`:

1. замените строку `--appendonly no` на две строки:
   ```
         --appendonly yes
         --appendfsync everysec
   ```
2. в `volumes:` этого же раздела добавьте строку `- valkey-data:/data`;
3. в самом конце файла, в общем разделе `volumes:`, добавьте:
   ```
     valkey-data:
       name: valkey-data
       driver: local
       external: false
   ```

Затем перезапустите: `cd /opt/wave && docker compose down && docker compose up -d`. Ручной режим Limiter работает и
без этого.

## Если что-то не так

| Что видно                                       | Что делать                                                                                   |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `unauthorized` или `denied` при скачивании образа | Нет входа в хранилище или у ключа 2 нет `read:packages` — повторите `docker login ghcr.io`. |
| `curl: (22) … 404` при скачивании файлов         | У ключа 1 нет доступа к репозиторию или нет права Contents → Read-only.                      |
| Браузер показывает ошибку 502                   | Панель ещё запускается или упала: `docker compose logs -t remnawave` в `/opt/wave`.          |
| Сертификат не выдаётся                          | Запись A домена не указывает на сервер или закрыт порт 80: `docker logs caddy`.               |
| Забыли пароль администратора                    | `docker exec -it remnawave cli` → «Reset superadmin», затем зарегистрироваться заново.       |

## Для разработчика: выпуск новой версии

Каждый пуш в `main` обновляет на GitHub запрос «подготовить релиз» (release-please). Влили его — выходит релиз
`vX.Y.Z` и образ `ghcr.io/feauche-labs/<репозиторий>:X.Y.Z` и `:stable`.

Внешний вид вшивается в образ сервера **из релиза `wave-frontend`**, номер которого записан в
`frontend-version.txt`. Поэтому, если менялся внешний вид, порядок такой:

1. Влить запрос «подготовить релиз» в `wave-frontend` и дождаться релиза с архивом `remnawave-frontend.zip`.
2. Вписать номер этого релиза в `frontend-version.txt` здесь и запушить.
3. Влить запрос «подготовить релиз» в `wave-backend`.

Для сборки нужен секрет репозитория `WAVE_GITHUB_TOKEN` — ключ только на чтение `wave-frontend`.

Разработка и стенд — в [DEVELOPMENT.md](DEVELOPMENT.md).
