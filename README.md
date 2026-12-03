# Wave — панель

Wave — наша сборка панели [Remnawave](https://github.com/remnawave/backend) (лицензия AGPL-3.0) со своими
разделами: мониторинг и события, проверки блокировок, интеграции, сценарии, ассистент, резервные копии и
другое. Основа Remnawave обновляется отдельно и вливается в Wave.

Wave состоит из двух репозиториев:

| Репозиторий           | Что это                                      | Образ                                      |
| --------------------- | -------------------------------------------- | ------------------------------------------ |
| `wave-backend` (этот) | Сервер панели. Внешний вид вшит в его образ  | `ghcr.io/feauche-labs/wave-backend:stable` |
| `wave-frontend`       | Внешний вид панели                           | отдельного образа нет                      |

Нода и страница подписки — оригинальные Remnawave (`remnawave/node`, `remnawave/subscription-page`): кода у них
своего нет, а настройки страницы подписки (тексты, приложения, оформление) задаются в панели. Ставятся по
инструкциям Remnawave: [нода](https://docs.rw/docs/install/remnawave-node),
[страница подписки](https://docs.rw/docs/install/remnawave-subscription-page).

Ниже — как поставить панель.

- [Что понадобится](#что-понадобится)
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

Wave и Remnawave на одном сервере вместе не работают: у них одинаковые имена контейнеров и томов. Если на сервере
уже стоит Remnawave — см. [Переход с Remnawave](#переход-с-remnawave).

## Установка с нуля

### Одной командой

От `root` на сервере:

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/feauche-labs/wave-backend/main/wave.sh) install
```

Скрипт поставит Docker, скачает файлы, сам придумает пароли, спросит домен, настроит Caddy с сертификатом и
запустит панель. Домен можно не вводить (Enter): тогда панель снаружи не видна и открывается только через туннель
SSH с вашего компьютера — удобно при переезде со старой панели, пока её домен ещё указывает на старый сервер.
Домен подключается потом командой `wave domain`.

После установки на сервере есть команда `wave`:

| Команда               | Что делает                                                                        |
| --------------------- | --------------------------------------------------------------------------------- |
| `wave`                | меню                                                                              |
| `wave status`         | версия (и вышла ли новая), домен, контейнеры                                      |
| `wave check`          | проверка: контейнеры, панель, домен, сертификат, хранилище, диск, память          |
| `wave logs`           | журнал панели в реальном времени                                                  |
| `wave update`         | обновить панель (и саму команду `wave`)                                           |
| `wave restart`        | перезапустить панель и Caddy                                                      |
| `wave stop` / `start` | остановить / запустить панель (VPN у пользователей при этом работает)             |
| `wave cli`            | консоль Remnawave: сброс пароля администратора и прочее                           |
| `wave backup`         | копия базы и настроек — в `/opt/wave/backups` и в панель (**Резервные копии**)     |
| `wave restore [файл]` | восстановить копию (Wave или скрипта remnawave.sh) 1 в 1: настройки и вся база. Ноды, Telegram и вебхук выключаются, чтобы не мешать старой панели (`--live` — не выключать) |
| `wave nodes-on`       | включить ноды, выключенные при восстановлении (сначала остановите старую панель)   |
| `wave domain`         | подключить или сменить домен панели и адрес подписок                              |
| `wave tunnel`         | вход через туннель SSH: `ssh -N -L 8443:127.0.0.1:8443 root@…`, затем `https://localhost:8443` |
| `wave edit`           | изменить настройки (`.env`) и перезапустить                                       |
| `wave edit-compose`   | изменить `docker-compose.yml` с проверкой и применить                             |
| `wave uninstall`      | удалить (данные — по отдельному вопросу)                                          |

Переезд со старой панели:

1. Поставьте Wave без домена (Enter на вопрос о домене).
2. Сделайте копию на старой панели (скрипт remnawave.sh: `remnawave backup`) и положите файл на новый сервер,
   например в `/opt/wave/backups/`.
3. `wave restore /opt/wave/backups/<копия>.tar.gz` — настройки старой панели и вся её база, 1 в 1; вход — прежним
   логином. Ноды, уведомления в Telegram и вебхук будут выключены: старая панель продолжает работать как раньше,
   а новую можно спокойно посмотреть через туннель (`wave tunnel`).
4. Переезжаете насовсем: остановите старую панель, `wave nodes-on`, включите уведомления и вебхук в
   **Настройки → Уведомления**, переключите запись A домена на новый сервер и выполните `wave domain`.

Вход в старой панели был только по passkey — после восстановления: `wave cli` → «Reset superadmin» и «Enable
password authentication», затем зарегистрируйте администратора заново (passkey привязан к домену и через туннель
не работает).

### Вручную

Все команды — от `root` на сервере.

**1. Docker**

```bash
curl -fsSL https://get.docker.com | sh
```

**2. Файлы установки**

```bash
mkdir -p /opt/wave && cd /opt/wave
curl -fsSL -o docker-compose.yml https://raw.githubusercontent.com/feauche-labs/wave-backend/main/docker-compose-prod.yml
curl -fsSL -o .env https://raw.githubusercontent.com/feauche-labs/wave-backend/main/.env.sample
ls -la
```

Должны появиться `docker-compose.yml` и `.env`.

**3. Настройки (`.env`)**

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

Домен панели (вместо `panel.example.com` — свой домен):

```bash
DOMAIN="panel.example.com"
sed -i "s/^PANEL_DOMAIN=.*/PANEL_DOMAIN=$DOMAIN/" .env
sed -i "s|^SUB_PUBLIC_DOMAIN=.*|SUB_PUBLIC_DOMAIN=$DOMAIN/api/sub|" .env
grep -E "^(PANEL_DOMAIN|SUB_PUBLIC_DOMAIN)=" .env
```

`SUB_PUBLIC_DOMAIN` — адрес, по которому пользователи получают подписку. Пока страницы подписки нет, это сама
панель. Когда поставите страницу подписки на отдельный домен — впишите его сюда (без `https://` и `/` в конце) и
перезапустите панель.

Telegram-уведомления, вебхук и оповещения об окончании подписки настраиваются потом в самой панели
(**Настройки**), в `.env` их трогать не нужно.

**4. Caddy — защищённый вход по домену**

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

**5. Запуск панели**

```bash
cd /opt/wave
docker compose up -d && docker compose logs -f -t remnawave
```

Первый запуск — около минуты: панель создаёт базу. Готово, когда в журнале появится
`Nest application successfully started`. Выйти из журнала — `Ctrl+C` (панель продолжит работать).

**6. Администратор**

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

**2. Образ Wave вместо Remnawave**

```bash
cd /opt/remnawave
cp docker-compose.yml docker-compose.yml.before-wave
sed -i 's|image: remnawave/backend:.*|image: ghcr.io/feauche-labs/wave-backend:stable|' docker-compose.yml
grep -n "image:" docker-compose.yml
```

В выводе у панели должен стоять `ghcr.io/feauche-labs/wave-backend:stable`. Строку базы (`postgres:…`) не меняйте:
у базы остаётся прежняя версия.

**3. Папка для резервных копий.** Откройте файл: `nano docker-compose.yml`.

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

**4. Запуск**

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
