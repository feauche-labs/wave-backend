#!/usr/bin/env bash
# Wave — установка и управление панелью.
#
#   Установка:  bash <(curl -fsSL https://raw.githubusercontent.com/feauche-labs/wave-backend/main/wave.sh) install
#   Потом:      wave            — меню
#               wave help       — все команды
#
# Ставит в /opt/wave панель (Docker), Caddy с сертификатом и команду wave. Можно поставить без домена —
# тогда панель открывается только через туннель SSH с вашего компьютера, а домен подключается позже:
# wave domain.
set -uo pipefail
# Папку, где стоит терминал, удалили (например, после wave uninstall) — уходим в корень, иначе каждый запуск
# docker пишет «getcwd: cannot access parent directories».
pwd -P >/dev/null 2>&1 || cd / 2>/dev/null

WAVE_REPO="feauche-labs/wave-backend"
RAW="https://raw.githubusercontent.com/${WAVE_REPO}/main"
DIR="/opt/wave"
CADDY_DIR="${DIR}/caddy"
BIN="/usr/local/bin/wave"
TUNNEL_PORT=8443
APP_PORT=3000

if [[ -t 1 ]]; then
    G='\033[0;32m'; R='\033[1;31m'; Y='\033[1;33m'; C='\033[0;36m'; GR='\033[0;90m'; B='\033[1m'; N='\033[0m'
else
    G=''; R=''; Y=''; C=''; GR=''; B=''; N=''
fi
ok()   { echo -e "${G}✓${N} $*"; }
info() { echo -e "${C}›${N} $*"; }
warn() { echo -e "${Y}!${N} $*"; }
fail() { echo -e "${R}✗ $*${N}" >&2; }
die()  { fail "$*"; exit 1; }
hint() { echo -e "  ${GR}$*${N}"; }

need_root() { [[ $EUID -eq 0 ]] || die "Запустите от root (sudo -i, затем команду ещё раз)."; }
installed() { [[ -f "${DIR}/docker-compose.yml" && -f "${DIR}/.env" ]]; }
need_installed() { installed || die "Wave не установлена (нет ${DIR}). Установка: wave install"; }

yes_no() {   # вопрос [по умолчанию y|n]
    local a def="${2:-n}" hintyn="[y/N]"
    [[ "$def" == y ]] && hintyn="[Y/n]"
    read -rp "$(echo -e "${B}?${N} $1 ${hintyn}: ")" a || return 1
    a="${a:-$def}"
    [[ "$a" =~ ^([yY]|[yY][eE][sS]|[дД]|[дД][аА])$ ]]
}
ask() {   # вопрос [по умолчанию] — ответ в stdout
    local a
    read -rp "$(echo -e "${B}?${N} $1: ")" a || return 1
    a="${a#"${a%%[![:space:]]*}"}"; a="${a%"${a##*[![:space:]]}"}"
    echo "${a:-${2:-}}"
}

# ---------- .env ----------
env_get() { local v; v=$(grep -m1 "^$1=" "${DIR}/.env" 2>/dev/null | cut -d= -f2-); v="${v%\"}"; echo "${v#\"}"; }
env_set() {
    local f="${DIR}/.env" tmp
    tmp=$(mktemp)
    if grep -q "^$1=" "$f"; then
        awk -v k="$1" -v v="$2" 'index($0, k "=") == 1 { print k "=" v; next } { print }' "$f" > "$tmp"
    else
        cat "$f" > "$tmp"; printf '%s=%s\n' "$1" "$2" >> "$tmp"
    fi
    cat "$tmp" > "$f"; rm -f "$tmp"
}

# ---------- сеть ----------
valid_domain() { [[ "$1" =~ ^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$ ]]; }
is_private_ip() { [[ "$1" =~ ^(10\.|127\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.) ]]; }
server_ip() {
    local ip
    ip=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "src") { print $(i + 1); exit }}')
    if [[ -z "$ip" ]] || is_private_ip "$ip"; then
        ip=$(curl -4 -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)
    fi
    echo "$ip"
}
domain_ip() { getent ahostsv4 "$1" 2>/dev/null | awk 'NR == 1 { print $1 }'; }
# Кто слушает порт (кроме Caddy): пусто — свободен.
port_user() {
    local out who
    out=$(ss -Hltnp "sport = :$1" 2>/dev/null)
    [[ -n "$out" ]] || return 0
    grep -q '"caddy"' <<<"$out" && return 0
    who=$(sed -nE 's/.*users:\(\("([^"]+)".*/\1/p' <<<"$out" | head -1)
    echo "${who:-неизвестная программа}"
}

# ---------- Caddy ----------
# Домен, на который настроен Caddy (пусто — только вход через туннель).
caddy_domain() { grep -m1 -oE '^[a-z0-9.-]+\.[a-z]{2,63} \{' "${CADDY_DIR}/Caddyfile" 2>/dev/null | cut -d' ' -f1; }
write_caddy() {   # домен (пусто — только туннель)
    local domain="$1"
    mkdir -p "$CADDY_DIR"
    {
        echo "# Создано командой wave. Домен меняется командой: wave domain"
        echo "{"
        echo "    skip_install_trust"
        [[ -z "$domain" ]] && echo "    auto_https disable_redirects"
        echo "}"
        echo ""
        if [[ -n "$domain" ]]; then
            echo "${domain} {"
            echo "    reverse_proxy 127.0.0.1:${APP_PORT}"
            echo "}"
            echo ""
        fi
        echo "# Вход через туннель SSH с вашего компьютера (только с самого сервера, снаружи недоступен): wave tunnel"
        echo "https://localhost:${TUNNEL_PORT} {"
        echo "    bind 127.0.0.1"
        echo "    tls internal"
        echo "    reverse_proxy 127.0.0.1:${APP_PORT}"
        echo "}"
    } > "${CADDY_DIR}/Caddyfile"
    sed -i 's/^    /\t/' "${CADDY_DIR}/Caddyfile"   # отступы табами, как у caddy fmt
    cat > "${CADDY_DIR}/docker-compose.yml" <<'EOF'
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
}
caddy_up() { ( cd "$CADDY_DIR" && docker compose up -d --force-recreate ) >/dev/null 2>&1; }

# ---------- панель ----------
panel_logs_has_start() { local l; l=$(docker logs --since "$1" remnawave 2>&1); grep -q "Nest application successfully started" <<<"$l"; }
wait_panel() {   # момент запуска (для docker logs --since)
    local since="$1" i
    info "Жду запуска панели (первый запуск — около минуты)..."
    for i in $(seq 1 60); do
        if panel_logs_has_start "$since"; then ok "Панель запущена."; return 0; fi
        sleep 3
    done
    fail "Панель не запустилась за 3 минуты. Последние строки журнала:"
    docker logs --tail 30 remnawave 2>&1 | sed 's/^/    /'
    return 1
}
compose() { ( cd "$DIR" && docker compose "$@" ); }
pull_images() {
    local out
    info "Скачиваю образы (первый раз — пара минут)..."
    if ! out=$(compose pull 2>&1); then
        fail "Образы не скачались:"
        tail -5 <<<"$out" | sed 's/^/    /'
        if grep -qiE 'denied|unauthorized' <<<"$out"; then
            hint "Образ на GitHub закрыт: откройте его (Package settings → Change visibility → Public) или войдите: docker login ghcr.io"
        fi
        return 1
    fi
}
# Контейнер панели запущен после момента $1 (иначе docker compose up ничего не пересоздал).
started_after() { local s; s=$(docker inspect -f '{{.State.StartedAt}}' remnawave 2>/dev/null); [[ -n "$s" && "$s" > "$1" ]]; }
panel_version() { docker exec remnawave printenv __RW_METADATA_VERSION 2>/dev/null || true; }

install_self() {
    local src="${BASH_SOURCE[0]:-}" tmp
    if [[ -f "$src" && "$src" != /dev/fd/* && "$src" != /proc/* && "$(readlink -f "$src")" != "$BIN" ]]; then
        install -m 0755 "$src" "$BIN"
    elif [[ "$(readlink -f "${src:-/nonexistent}")" != "$BIN" ]]; then
        tmp=$(mktemp)
        if curl -fsSL "${RAW}/wave.sh" -o "$tmp" && bash -n "$tmp"; then install -m 0755 "$tmp" "$BIN"; fi
        rm -f "$tmp"
    fi
}

tunnel_text() {
    local ip; ip=$(server_ip)
    echo -e "  1. На своём компьютере, в терминале (окно не закрывайте, пока работаете в панели):"
    echo -e "     ${B}ssh -N -L ${TUNNEL_PORT}:127.0.0.1:${TUNNEL_PORT} root@${ip:-АДРЕС_СЕРВЕРА}${N}"
    echo -e "  2. В браузере: ${B}https://localhost:${TUNNEL_PORT}${N}"
    echo -e "     ${GR}Браузер предупредит о сертификате — для входа через туннель это нормально:${N}"
    echo -e "     ${GR}«Подробнее» → «Перейти на сайт».${N}"
}

# =====================================================================
cmd_install() {
    need_root
    [[ -r /etc/os-release ]] && . /etc/os-release
    [[ "${ID:-}" == ubuntu || "${ID:-}" == debian || "${ID_LIKE:-}" == *debian* ]] \
        || die "Поддерживаются Ubuntu 22.04/24.04 и Debian 12."
    [[ "$(uname -m)" == x86_64 ]] || die "Нужен процессор x86_64 (amd64): образы Wave собираются только под него. У этого сервера — $(uname -m)."
    if installed; then
        warn "Wave уже установлена в ${DIR}."
        hint "Обновить: wave update   ·   подключить домен: wave domain   ·   меню: wave"
        install_self; return 0
    fi
    command -v curl >/dev/null 2>&1 || { apt-get update -qq && apt-get install -y -qq curl >/dev/null; } \
        || die "Не удалось поставить curl."

    echo -e "\n${B}Установка Wave${N}\n"

    # Docker
    if ! command -v docker >/dev/null 2>&1; then
        info "Ставлю Docker..."
        curl -fsSL https://get.docker.com | sh >/dev/null 2>&1 || die "Docker не установился (запустите вручную: curl -fsSL https://get.docker.com | sh)."
        ok "Docker установлен."
    fi
    docker compose version >/dev/null 2>&1 || die "Нет docker compose — обновите Docker (curl -fsSL https://get.docker.com | sh)."
    local names; names=$(docker ps -a --format '{{.Names}}' 2>/dev/null)
    if grep -qxE 'remnawave|remnawave-db|remnawave-redis' <<<"$names"; then
        die "На сервере уже есть контейнеры Remnawave — Wave рядом с ней не встанет (одинаковые имена). Переход с Remnawave — по инструкции: https://github.com/${WAVE_REPO}#переход-с-remnawave"
    fi
    local busy; busy=$(port_user "$APP_PORT")
    [[ -z "$busy" ]] || die "Порт ${APP_PORT} занят (${busy}) — на нём должна работать панель."

    # Домен
    echo -e "Домен панели — например ${B}panel.example.com${N}; его запись A должна указывать на этот сервер."
    echo -e "${GR}Enter — пока без домена: панель будет открываться только через туннель SSH с вашего компьютера,${N}"
    echo -e "${GR}а домен подключите потом командой wave domain (удобно при переезде со старой панели).${N}"
    local domain ip dip
    ip=$(server_ip)
    while true; do
        domain=$(ask "Домен (Enter — пока без домена)") || exit 1
        domain="${domain,,}"; domain="${domain#https://}"; domain="${domain#http://}"; domain="${domain%%/*}"
        [[ -z "$domain" ]] && break
        valid_domain "$domain" || { warn "Не похоже на домен: ${domain}"; continue; }
        dip=$(domain_ip "$domain")
        if [[ -n "$ip" && "$dip" == "$ip" ]]; then ok "${domain} указывает на этот сервер (${ip})."; break; fi
        if [[ -n "$dip" ]]; then warn "${domain} указывает на ${dip}, а адрес этого сервера — ${ip:-не определён}."
        else warn "${domain} пока не указывает ни на какой адрес (адрес этого сервера — ${ip:-не определён})."; fi
        hint "Сертификат получится только после того, как запись A домена будет указывать сюда."
        if yes_no "Всё равно использовать этот домен?" n; then break; fi
        hint "Можно оставить поле пустым и подключить домен позже: wave domain"
    done
    if [[ -n "$domain" ]]; then
        local p u
        for p in 80 443; do
            u=$(port_user "$p")
            [[ -z "$u" ]] || die "Порт ${p} занят (${u}) — Caddy не сможет получить сертификат. Освободите порт или поставьте без домена."
        done
    fi
    local sub=""
    if [[ -n "$domain" ]]; then
        echo -e "\nАдрес, по которому пользователи получают подписку. ${GR}При переезде со старой панели впишите прежний${N}"
        echo -e "${GR}(SUB_PUBLIC_DOMAIN из её .env), иначе у пользователей поменяются ссылки.${N}"
        sub=$(ask "Адрес подписок (Enter — ${domain}/api/sub)" "${domain}/api/sub") || exit 1
        sub="${sub#https://}"; sub="${sub#http://}"; sub="${sub%/}"
    fi

    # Файлы
    info "Скачиваю файлы установки..."
    mkdir -p "$DIR"
    local tmp; tmp=$(mktemp -d)
    if ! curl -fsSL "${RAW}/docker-compose-prod.yml" -o "${tmp}/docker-compose.yml" \
        || ! curl -fsSL "${RAW}/.env.sample" -o "${tmp}/.env"; then
        rm -rf "$tmp"; die "Не скачались файлы с GitHub (${RAW}). Репозиторий ${WAVE_REPO} открыт? Есть ли сеть?"
    fi
    install -m 0644 "${tmp}/docker-compose.yml" "${DIR}/docker-compose.yml"
    install -m 0600 "${tmp}/.env" "${DIR}/.env"
    rm -rf "$tmp"

    # Настройки: случайные пароли и секреты
    local pw; pw=$(openssl rand -hex 24)
    env_set APP_SECRET "$(openssl rand -hex 64)"
    env_set METRICS_PASS "$(openssl rand -hex 32)"
    env_set WEBHOOK_SECRET_HEADER "$(openssl rand -hex 32)"
    env_set POSTGRES_PASSWORD "$pw"
    env_set DATABASE_URL "\"postgresql://postgres:${pw}@remnawave-db:5432/postgres\""
    env_set PANEL_DOMAIN "${domain:-localhost}"
    env_set SUB_PUBLIC_DOMAIN "${sub:-localhost:${TUNNEL_PORT}/api/sub}"
    ok "Настройки записаны (${DIR}/.env), пароли — случайные."

    write_caddy "$domain"
    pull_images || exit 1
    local since; since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    info "Запускаю панель..."
    compose up -d >/dev/null 2>&1 || { compose up -d; die "Панель не запустилась."; }
    caddy_up || warn "Caddy не запустился: cd ${CADDY_DIR} && docker compose up -d"
    install_self
    wait_panel "$since" || exit 1

    echo ""
    echo -e "${G}${B}Wave установлена.${N}  Версия: $(panel_version)"
    echo ""
    if [[ -n "$domain" ]]; then
        echo -e "  Откройте ${B}https://${domain}${N} и сразу зарегистрируйте администратора —"
        echo -e "  ${Y}первый, кто откроет панель, становится администратором.${N}"
        echo -e "  ${GR}Сертификат Caddy получает за минуту; пока его нет, браузер может ругаться.${N}"
    else
        echo -e "  Панель пока без домена и снаружи не видна. Вход:"
        tunnel_text
        echo -e "  3. Зарегистрируйте администратора. Чтобы перенести данные со старой панели —"
        echo -e "     Настройки → Резервные копии → загрузить копию → восстановить."
        echo -e "  4. Когда переключите запись A домена на этот сервер: ${B}wave domain${N}"
    fi
    echo ""
    echo -e "  ${GR}Управление: wave (меню) · wave update · wave logs · wave status${N}"
}

cmd_domain() {
    need_root; need_installed
    local domain="${1:-}" ip dip cur_sub sub old
    old=$(env_get PANEL_DOMAIN)
    if [[ -z "$domain" ]]; then
        local suggest=""
        [[ -n "$(caddy_domain)" ]] && echo -e "Сейчас домен: ${B}$(caddy_domain)${N}"
        [[ "$old" != localhost && -n "$old" ]] && suggest="$old"
        domain=$(ask "Домен панели${suggest:+ (Enter — ${suggest})}" "$suggest") || exit 1
    fi
    domain="${domain,,}"; domain="${domain#https://}"; domain="${domain#http://}"; domain="${domain%%/*}"
    valid_domain "$domain" || die "Не похоже на домен: ${domain}"
    ip=$(server_ip); dip=$(domain_ip "$domain")
    if [[ -n "$ip" && "$dip" == "$ip" ]]; then
        ok "${domain} указывает на этот сервер (${ip})."
    else
        if [[ -n "$dip" ]]; then warn "${domain} указывает на ${dip}, а адрес этого сервера — ${ip:-не определён}."
        else warn "${domain} пока не указывает ни на какой адрес (адрес этого сервера — ${ip:-не определён})."; fi
        hint "Если запись A только что поменяли — подождите несколько минут (иногда до часа) и повторите."
        yes_no "Всё равно подключить?" n || exit 0
    fi
    local p u
    for p in 80 443; do
        u=$(port_user "$p")
        [[ -z "$u" ]] || die "Порт ${p} занят (${u}) — Caddy не сможет получить сертификат."
    done
    cur_sub=$(env_get SUB_PUBLIC_DOMAIN)
    if [[ -z "$cur_sub" || "$cur_sub" == localhost* || "$cur_sub" == "${old}/api/sub" ]]; then
        echo -e "Адрес подписок. ${GR}При переезде со старой панели впишите прежний (SUB_PUBLIC_DOMAIN из её .env).${N}"
        sub=$(ask "Адрес подписок (Enter — ${domain}/api/sub)" "${domain}/api/sub") || exit 1
    else
        echo -e "Адрес подписок сейчас: ${B}${cur_sub}${N}"
        sub=$(ask "Enter — оставить, или впишите новый" "$cur_sub") || exit 1
    fi
    sub="${sub#https://}"; sub="${sub#http://}"; sub="${sub%/}"

    env_set PANEL_DOMAIN "$domain"
    env_set SUB_PUBLIC_DOMAIN "$sub"
    write_caddy "$domain"
    local since; since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    info "Перезапускаю панель с новым доменом..."
    compose up -d --force-recreate remnawave >/dev/null 2>&1 || die "Панель не перезапустилась: cd ${DIR} && docker compose up -d"
    caddy_up || die "Caddy не запустился: docker logs caddy"
    wait_panel "$since" || exit 1
    info "Жду сертификат для ${domain}..."
    local code=""
    for _ in $(seq 1 30); do
        code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 --resolve "${domain}:443:127.0.0.1" "https://${domain}/" 2>/dev/null || true)
        [[ "$code" =~ ^[23] ]] && break
        sleep 3
    done
    if [[ "$code" =~ ^[23] ]]; then
        ok "Готово: ${B}https://${domain}${N}  ·  подписки: https://${sub}"
    else
        warn "Сертификат пока не получен. Обычно запись A ещё не обновилась или закрыт порт 80."
        hint "Проверка: docker logs caddy --tail 20   ·   Caddy продолжит пробовать сам; ускорить: wave restart"
    fi
}

cmd_update() {
    need_root; need_installed
    local before since
    before=$(panel_version)
    # Сначала свежая команда wave (если репозиторий отвечает), затем образы.
    local tmp; tmp=$(mktemp)
    if curl -fsSL "${RAW}/wave.sh" -o "$tmp" 2>/dev/null && bash -n "$tmp" && ! cmp -s "$tmp" "$BIN"; then
        install -m 0755 "$tmp" "$BIN" && ok "Команда wave обновлена."
    fi
    rm -f "$tmp"
    info "Сделайте копию перед обновлением, если ещё нет: Настройки → Резервные копии."
    pull_images || exit 1
    since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    compose up -d --remove-orphans >/dev/null 2>&1 || die "Не удалось перезапустить: cd ${DIR} && docker compose up -d"
    if started_after "$since"; then wait_panel "$since" || exit 1; fi
    local after; after=$(panel_version)
    if [[ "$before" == "$after" ]]; then ok "Уже последняя версия: ${after}."
    else ok "Обновлено: ${before:-?} → ${after}."; fi
    docker image prune -f >/dev/null 2>&1 || true
}

cmd_logs() {
    need_installed
    echo -e "${GR}Журнал панели. Выход — Ctrl+C.${N}"
    trap ':' INT
    compose logs -f -t --tail 200 remnawave
    trap - INT
}

cmd_restart() {
    need_root; need_installed
    local since; since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    info "Перезапускаю панель и Caddy..."
    compose restart remnawave >/dev/null 2>&1 || die "Не удалось перезапустить: cd ${DIR} && docker compose up -d"
    caddy_up || warn "Caddy не перезапустился: docker logs caddy"
    wait_panel "$since"
}

# Последний выпуск Wave на GitHub (пусто — GitHub не ответил).
latest_version() {
    local j; j=$(curl -fsS --max-time 5 "https://api.github.com/repos/${WAVE_REPO}/releases/latest" 2>/dev/null) || return 0
    sed -nE 's/.*"tag_name": *"v?([^"]+)".*/\1/p' <<<"$j" | head -1
}
running() { [[ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" == true ]]; }
need_running() { running remnawave || die "Панель не запущена. Запустить: wave start"; }

cmd_status() {
    need_installed
    local domain sub st cur new
    domain=$(caddy_domain); sub=$(env_get SUB_PUBLIC_DOMAIN)
    cur=$(panel_version); new=$(latest_version)
    echo -e "\n${B}Wave${N}  ${GR}${DIR}${N}"
    if [[ -n "$new" && -n "$cur" && "$new" != "$cur" ]]; then
        echo -e "  Версия:          ${cur}  ${Y}→ вышла ${new}: wave update${N}"
    else
        echo -e "  Версия:          ${cur:-—}${new:+ ${GR}(последняя)${N}}"
    fi
    if [[ -z "$domain" ]]; then
        echo -e "  Домен:           ${Y}пока нет${N} ${GR}(вход через туннель: wave tunnel; подключить: wave domain)${N}"
    else
        echo -e "  Домен:           https://${domain}"
    fi
    echo -e "  Подписки:        https://${sub}"
    echo -e "  Адрес сервера:   $(server_ip)"
    echo ""
    for st in remnawave remnawave-db remnawave-redis caddy; do
        local s; s=$(docker inspect -f '{{.State.Status}}{{if .State.Health}} · {{.State.Health.Status}}{{end}}' "$st" 2>/dev/null || echo "нет")
        if [[ "$s" == running* ]]; then echo -e "  ${G}●${N} ${st}  ${GR}${s}${N}"; else echo -e "  ${R}●${N} ${st}  ${s}"; fi
    done
    echo ""
}

cmd_check() {
    need_installed
    local bad=0 domain ip dip days end free mem s
    echo -e "\n${B}Проверка сервера и панели${N}\n"
    for s in remnawave remnawave-db remnawave-redis caddy; do
        if running "$s"; then ok "Контейнер ${s} работает."; else fail "Контейнер ${s} не работает."; bad=1; fi
    done
    if curl -fsS --max-time 5 "http://127.0.0.1:$(env_get METRICS_PORT | grep -E '^[0-9]+$' || echo 3001)/health" >/dev/null 2>&1; then
        ok "Панель отвечает."
    else
        fail "Панель не отвечает — журнал: wave logs"; bad=1
    fi
    s=$(docker exec remnawave-redis valkey-cli -s /var/run/valkey/valkey.sock CONFIG GET appendonly 2>/dev/null | tail -1)
    if [[ "$s" == yes ]]; then ok "Хранилище сохраняет данные на диск (нужно Limiter в автоматическом режиме)."
    else warn "Хранилище не сохраняет данные на диск — автоматический режим Limiter не включится."; fi
    domain=$(caddy_domain)
    if [[ -z "$domain" ]]; then
        warn "Домен не подключён — панель доступна только через туннель (wave tunnel). Подключить: wave domain"
    else
        ip=$(server_ip); dip=$(domain_ip "$domain")
        if [[ "$dip" == "$ip" ]]; then ok "${domain} указывает на этот сервер."
        else fail "${domain} указывает на ${dip:-никакой адрес}, а сервер — ${ip}."; bad=1; fi
        end=$(echo | timeout 8 openssl s_client -connect 127.0.0.1:443 -servername "$domain" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
        if [[ -n "$end" ]]; then
            days=$(( ( $(date -d "$end" +%s) - $(date +%s) ) / 86400 ))
            if (( days > 14 )); then ok "Сертификат ${domain} действует ещё ${days} дн. (Caddy продлевает сам)."
            else warn "Сертификат ${domain} истекает через ${days} дн. — проверьте: docker logs caddy --tail 30"; fi
        else
            fail "Сертификат для ${domain} не получен — docker logs caddy --tail 30"; bad=1
        fi
    fi
    free=$(df -Pm / | awk 'NR == 2 { print $4 }')
    if (( free > 3072 )); then ok "Свободно на диске: $(( free / 1024 )) ГБ."
    else warn "На диске мало места: ${free} МБ."; bad=1; fi
    mem=$(awk '/MemAvailable/ { print int($2 / 1024) }' /proc/meminfo)
    if (( mem > 300 )); then ok "Свободно памяти: ${mem} МБ."
    else warn "Мало свободной памяти: ${mem} МБ."; fi
    s=$(latest_version)
    if [[ -n "$s" && "$s" != "$(panel_version)" ]]; then warn "Вышла новая версия Wave ${s} — wave update"
    elif [[ -n "$s" ]]; then ok "Стоит последняя версия Wave ($s)."; fi
    echo ""
    if (( bad )); then warn "Есть замечания — см. выше."; else ok "Всё в порядке."; fi
}

cmd_start() {
    need_root; need_installed
    local since; since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    info "Запускаю панель..."
    compose up -d >/dev/null 2>&1 || die "Не запустилась: cd ${DIR} && docker compose up -d"
    caddy_up || warn "Caddy не запустился: docker logs caddy"
    if started_after "$since"; then wait_panel "$since"; else ok "Панель уже работала."; fi
}

cmd_stop() {
    need_root; need_installed
    warn "Панель и выдача подписок остановятся. VPN у пользователей продолжит работать — ноды без панели не отключаются."
    yes_no "Остановить панель?" n || exit 0
    compose stop >/dev/null 2>&1 && ok "Панель остановлена. Запустить: wave start"
}

cmd_cli() {
    need_root; need_installed; need_running
    echo -e "${GR}Консоль Remnawave: сброс пароля администратора, сертификаты и прочее. Выход — пункт Exit или Ctrl+C.${N}"
    docker exec -it remnawave cli
}

edit_file() {   # файл
    local editor="${EDITOR:-}"
    if [[ -z "$editor" ]]; then
        if command -v nano >/dev/null 2>&1; then editor="nano"; else editor="vi"; fi
    fi
    "$editor" "$1"
}

cmd_edit() {
    need_root; need_installed
    local before; before=$(sha256sum "${DIR}/.env")
    cp -p "${DIR}/.env" "${DIR}/.env.before-edit"
    edit_file "${DIR}/.env"
    if [[ "$(sha256sum "${DIR}/.env")" == "$before" ]]; then rm -f "${DIR}/.env.before-edit"; ok "Ничего не изменено."; return 0; fi
    ok "Настройки сохранены (прежние — ${DIR}/.env.before-edit)."
    if yes_no "Перезапустить панель, чтобы они применились?" y; then
        local since; since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
        compose up -d --force-recreate remnawave >/dev/null 2>&1 || die "Не перезапустилась: cd ${DIR} && docker compose up -d"
        wait_panel "$since"
    fi
}

cmd_edit_compose() {
    need_root; need_installed
    local f="${DIR}/docker-compose.yml" before err
    before=$(sha256sum "$f"); cp -p "$f" "${f}.before-edit"
    while true; do
        edit_file "$f"
        [[ "$(sha256sum "$f")" == "$before" ]] && { rm -f "${f}.before-edit"; ok "Ничего не изменено."; return 0; }
        if err=$(compose config -q 2>&1); then break; fi
        fail "Docker не принимает файл:"; echo "$err" | tail -3 | sed 's/^/    /'
        if yes_no "Открыть ещё раз и исправить? (нет — вернуть как было)" y; then continue; fi
        cp -p "${f}.before-edit" "$f"; ok "Вернул файл как был."; return 1
    done
    ok "Файл сохранён (прежний — ${f}.before-edit)."
    if yes_no "Применить сейчас (контейнеры пересоздадутся, панель недоступна полминуты)?" y; then
        local since; since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
        compose up -d --remove-orphans >/dev/null 2>&1 || die "Не применилось: cd ${DIR} && docker compose up -d"
        if started_after "$since"; then wait_panel "$since"; fi
    fi
}

# Копия в формате Wave (база + настройки) — её же понимает восстановление в панели.
cmd_backup() {
    need_root; need_installed
    running remnawave-db || die "База не запущена: wave start"
    local stamp name work out user db
    stamp=$(date -u +%Y%m%d%H%M%S); name="wave-${stamp}-manual.tar.gz"; out="${DIR}/backups"
    user=$(env_get POSTGRES_USER); db=$(env_get POSTGRES_DB)
    mkdir -p "$out"; chmod 700 "$out"
    work=$(mktemp -d)
    info "Снимаю копию базы..."
    if ! docker exec remnawave-db pg_dump -U "${user:-postgres}" -d "${db:-postgres}" -Fc > "${work}/database.dump" 2>"${work}/err" \
        || [[ ! -s "${work}/database.dump" ]]; then
        fail "Копия базы не снялась:"; tail -3 "${work}/err" | sed 's/^/    /'; rm -rf "$work"; return 1
    fi
    install -m 0600 "${DIR}/.env" "${work}/panel.env"
    cat > "${work}/wave-backup.json" <<EOF
{
  "format": "wave-backup",
  "version": 1,
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)",
  "kind": "manual",
  "wave": { "version": "$(panel_version)" },
  "database": { "file": "database.dump", "format": "custom", "name": "${db:-postgres}" },
  "envFile": "panel.env"
}
EOF
    rm -f "${work}/err"
    tar -czf "${out}/${name}" -C "$work" . && chmod 600 "${out}/${name}"
    rm -rf "$work"
    ok "Копия: ${B}${out}/${name}${N} ($(du -h "${out}/${name}" | cut -f1))"
    if running remnawave && docker cp "${out}/${name}" "remnawave:/var/lib/wave/backups/${name}" >/dev/null 2>&1; then
        docker exec remnawave chmod 600 "/var/lib/wave/backups/${name}" >/dev/null 2>&1 || true
        hint "Она же — в панели: Настройки → Резервные копии."
    fi
    hint "В копии и настройки панели с паролями — храните её в надёжном месте."
}

# Настройки из .env копии — как были на старой панели: секрет (прежний вход), адреса, Telegram, вебхук,
# уведомления, формат коротких ссылок и пароль базы (меняется и в самой базе). Свои у Wave только подключение
# к хранилищу (сокет), порты, имена базы и пользователя и настройки Wave.
ENV_KEEP_RE='^(DATABASE_URL|POSTGRES_USER|POSTGRES_DB|REDIS_.*|APP_PORT|METRICS_PORT|API_INSTANCES|FRONT_END_DOMAIN|SERVICE_SNI_VERIFICATION|WAVE_.*)$'

import_env_from_backup() {   # файл копии [norestart]
    local file="$1" mode="${2:-}" work entry k v cur shown=0
    [[ "$file" == *.enc ]] && return 0
    work=$(mktemp -d)
    entry=$(tar -tzf "$file" 2>/dev/null | grep -E '(^|/)panel\.env$' | head -1)
    [[ -n "$entry" ]] || entry=$(tar -tzf "$file" 2>/dev/null | grep -E '(^|/)\.env$' | grep -viE 'bot|sub' \
        | awk -F/ '{ print NF "\t" $0 }' | sort -n | head -1 | cut -f2-)
    if [[ -z "$entry" ]] || ! tar -xzf "$file" -C "$work" "$entry" 2>/dev/null; then rm -rf "$work"; return 0; fi
    local -a keys=() vals=()
    while IFS= read -r line; do
        [[ "$line" =~ ^([A-Z][A-Z0-9_]*)=(.*)$ ]] || continue
        k="${BASH_REMATCH[1]}"; v="${BASH_REMATCH[2]}"
        [[ "$k" =~ $ENV_KEEP_RE ]] && continue
        grep -q "^${k}=" "${DIR}/.env" || continue
        cur=$(grep -m1 "^${k}=" "${DIR}/.env" | cut -d= -f2-)
        [[ "${cur//\"/}" == "${v//\"/}" ]] && continue
        keys+=("$k"); vals+=("$v")
    done < "${work}/${entry}"
    rm -rf "$work"
    (( ${#keys[@]} )) || return 0
    echo -e "\nВ копии есть настройки старой панели, которые отличаются от этой:"
    local i show
    for i in "${!keys[@]}"; do
        if [[ "${keys[$i]}" =~ SECRET|TOKEN|PASS|KEY ]]; then show="•••• (секрет)"; else show="${vals[$i]//\"/}"; fi
        echo -e "  ${B}${keys[$i]}${N} = ${show}"; shown=1
    done
    hint "APP_SECRET из копии сохранит прежний вход администратора; пароль базы сменится и в самой базе."
    (( shown )) || return 0
    if ! yes_no "Перенести эти настройки в Wave?" y; then return 0; fi
    [[ "$mode" == norestart ]] || cp -p "${DIR}/.env" "${DIR}/.env.before-restore"
    local pg_user pg_db
    pg_user=$(env_get POSTGRES_USER); pg_user="${pg_user:-postgres}"; pg_db=$(env_get POSTGRES_DB); pg_db="${pg_db:-postgres}"
    for i in "${!keys[@]}"; do
        if [[ "${keys[$i]}" == POSTGRES_PASSWORD ]]; then
            local pw="${vals[$i]//\"/}"
            # Пароль старой базы — и в самой базе, и в адресе подключения панели.
            if [[ ! "$pw" =~ ^[A-Za-z0-9._~-]+$ ]]; then
                warn "Пароль базы из копии со спецсимволами — оставляю пароль этого сервера (на данные это не влияет)."; continue
            fi
            if ! docker exec remnawave-db psql -U "$pg_user" -d "$pg_db" -c "ALTER USER \"${pg_user}\" PASSWORD '${pw}'" >/dev/null 2>&1; then
                warn "Не удалось сменить пароль в базе — оставляю пароль этого сервера (на данные это не влияет)."; continue
            fi
            env_set POSTGRES_PASSWORD "$pw"
            env_set DATABASE_URL "\"postgresql://${pg_user}:${pw}@remnawave-db:5432/${pg_db}\""
            continue
        fi
        env_set "${keys[$i]}" "${vals[$i]}"
    done
    ok "Настройки перенесены (прежние — ${DIR}/.env.before-restore)."
    [[ "$mode" == norestart ]] && return 0
    local since; since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    compose up -d --force-recreate remnawave >/dev/null 2>&1 || die "Панель не перезапустилась: cd ${DIR} && docker compose up -d"
    wait_panel "$since" || exit 1
    if printf '%s\n' "${keys[@]}" | grep -qx APP_SECRET; then
        warn "Вход в панель сбросился (новый секрет). Войдите временным администратором и восстановите копию —"
        hint "после восстановления вход будет прежним логином и паролем старой панели."
    fi
}

# Восстановление 1 в 1, как у скрипта DigneZzZ: настройки старой панели из .env копии и вся база из её дампа —
# прямо в базу, без входа в панель (пароли администраторов зашифрованы секретом той панели, поэтому после
# переноса секрета войти можно только её логином). Перед заливкой — копия текущей базы; не вышло — она же обратно.
cmd_restore() {
    need_root; need_installed
    local live="" file=""
    while (( $# )); do
        case "$1" in --live) live=1 ;; *) file="$1" ;; esac
        shift
    done
    if [[ -z "$file" ]]; then
        echo -e "Файл копии на этом сервере: копия Wave или скрипта remnawave.sh (DigneZzZ), .tar.gz"
        hint "Перенести файл с компьютера: scp ./копия.tar.gz root@$(server_ip):/opt/wave/backups/"
        file=$(ask "Путь к файлу (например /opt/wave/backups/backup.tar.gz)") || exit 1
    fi
    [[ -f "$file" ]] || die "Нет такого файла: ${file}"
    if [[ "$file" =~ \.tar\.gz\.enc$ ]]; then
        need_running
        local dest; dest="upload-$(date -u +%Y%m%d%H%M%S)-$(basename "$file" | sed 's/[^A-Za-z0-9._-]/_/g')"
        docker cp "$file" "remnawave:/var/lib/wave/backups/${dest}" >/dev/null 2>&1 || die "Не удалось передать файл в панель."
        ok "Зашифрованная копия передана в панель: ${dest}"
        echo -e "  Восстановите её в панели: ${B}Настройки → Резервные копии → «Восстановить»${N} (понадобится пароль от копии)."
        return 0
    fi
    [[ "$file" =~ \.(tar\.gz|tgz)$ ]] || die "Нужен архив .tar.gz — копия Wave или скрипта remnawave.sh."
    running remnawave-db || { compose up -d remnawave-db remnawave-redis >/dev/null 2>&1; sleep 5; }
    running remnawave-db || die "База не запускается: cd ${DIR} && docker compose up -d"

    local work dump="" format="sql" manifest
    mkdir -p "${DIR}/backups"; work=$(mktemp -d "${DIR}/backups/.restore.XXXXXX")
    info "Распаковываю копию..."
    tar -xzf "$file" -C "$work" 2>/dev/null || { rm -rf "$work"; die "Архив не распаковался — файл повреждён?"; }
    manifest=$(find "$work" -maxdepth 4 -name wave-backup.json | head -1)
    if [[ -n "$manifest" ]]; then
        dump="$(dirname "$manifest")/database.dump"; format=custom
        grep -q '"format": *"sql"' "$manifest" && format=sql
    else
        dump=$(find "$work" -maxdepth 4 -type f \( -name database.sql -o -name db_backup.sql -o -name backup.sql \
            -o -name dump.sql -o -name database.sql.gz -o -name db_backup.sql.gz \) 2>/dev/null \
            | grep -viE 'bot' | awk -F/ '{ print NF "\t" $0 }' | sort -n | head -1 | cut -f2-)
    fi
    if [[ -z "$dump" || ! -s "$dump" ]]; then
        rm -rf "$work"
        die "В копии нет дампа базы (копия только тома базы не подходит — сделайте копию с дампом SQL)."
    fi
    ok "Дамп базы: ${dump#"${work}"/} ($(du -h "$dump" | cut -f1))"

    echo ""
    warn "Всё, что сейчас в панели на этом сервере, заменится данными из копии."
    local a
    read -rp "$(echo -e "${B}?${N} Чтобы подтвердить, введите ВОССТАНОВИТЬ: ")" a || { rm -rf "$work"; exit 0; }
    [[ "$a" == "ВОССТАНОВИТЬ" ]] || { rm -rf "$work"; echo "Отменено."; exit 0; }
    cp -p "${DIR}/.env" "${DIR}/.env.before-restore"
    import_env_from_backup "$file" norestart

    local user db stamp safety
    user=$(env_get POSTGRES_USER); user="${user:-postgres}"; db=$(env_get POSTGRES_DB); db="${db:-postgres}"
    stamp=$(date -u +%Y%m%d%H%M%S); safety="${DIR}/backups/before-restore-${stamp}.dump"
    info "Сохраняю текущую базу (на случай отката)..."
    docker exec remnawave-db pg_dump -U "$user" -d "$db" -Fc > "$safety" 2>/dev/null && [[ -s "$safety" ]] \
        || { rm -rf "$work"; die "Не удалось сохранить текущую базу — ничего не менял."; }
    chmod 600 "$safety"

    info "Останавливаю панель и заливаю базу из копии..."
    compose stop remnawave >/dev/null 2>&1
    local log="${work}/restore.log" okload=1
    wipe_db() {
        docker exec remnawave-db psql -U "$user" -d "$db" -v ON_ERROR_STOP=1 -q \
            -c "DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;" >/dev/null 2>&1
    }
    wipe_db || okload=0
    if (( okload )); then
        if [[ "$format" == custom ]]; then
            docker exec -i remnawave-db pg_restore -U "$user" -d "$db" --no-owner --no-privileges < "$dump" >"$log" 2>&1 || okload=0
        else
            local reader="cat"; [[ "$dump" == *.gz ]] && reader="zcat"
            # Дамп сам создаёт схему public — тогда её не создаём заранее, иначе «уже существует».
            if "$reader" "$dump" | grep -qE '^CREATE SCHEMA public;'; then
                docker exec remnawave-db psql -U "$user" -d "$db" -q -c "DROP SCHEMA public CASCADE;" >/dev/null 2>&1
            fi
            "$reader" "$dump" | sed -E '/^ALTER .* OWNER TO /d' \
                | docker exec -i remnawave-db psql -U "$user" -d "$db" -v ON_ERROR_STOP=1 -q >"$log" 2>&1 || okload=0
        fi
    fi
    if (( okload )); then
        local admins; admins=$(docker exec remnawave-db psql -U "$user" -d "$db" -tAc "SELECT count(*) FROM admin" 2>/dev/null)
        [[ "$admins" =~ ^[1-9] ]] || { echo "в восстановленной базе нет администратора" >>"$log"; okload=0; }
    fi
    if (( ! okload )); then
        fail "База из копии не залилась:"; tail -5 "$log" | sed 's/^/    /'
        info "Возвращаю прежнюю базу..."
        wipe_db
        docker exec -i remnawave-db pg_restore -U "$user" -d "$db" --no-owner --no-privileges < "$safety" >/dev/null 2>&1
        # Настройки — как были до восстановления, в том числе пароль базы (и в самой базе).
        cp -p "${DIR}/.env.before-restore" "${DIR}/.env" 2>/dev/null || true
        local oldpw; oldpw=$(env_get POSTGRES_PASSWORD)
        [[ "$oldpw" =~ ^[A-Za-z0-9._~-]+$ ]] && docker exec remnawave-db psql -U "$user" -d "$db" -q \
            -c "ALTER USER \"${user}\" PASSWORD '${oldpw}'" >/dev/null 2>&1
        compose up -d --force-recreate remnawave >/dev/null 2>&1
        rm -rf "$work"
        die "Панель возвращена как была (база и настройки). Пришлите вывод выше."
    fi
    rm -rf "$work"
    ok "База из копии залита."

    # Безопасный запуск: то, что столкнулось бы со старой панелью, выключаем — и говорим, что выключено.
    local -a off=()
    if [[ -z "$live" ]]; then
        local nodes n k row
        nodes=$(docker exec remnawave-db psql -U "$user" -d "$db" -tA \
            -c "UPDATE nodes SET is_disabled = true WHERE is_disabled = false RETURNING uuid::text" 2>/dev/null | grep -E '^[0-9a-f-]{36}$')
        if [[ -n "$nodes" ]]; then
            printf '%s\n' "$nodes" > "${DIR}/.restore-disabled-nodes"; chmod 600 "${DIR}/.restore-disabled-nodes"
            n=$(wc -l <<<"$nodes" | tr -d ' ')
            off+=("Ноды (${n} шт.) — иначе новая панель забрала бы их у старой. Включить разом: ${B}wave nodes-on${N} (сначала остановите старую панель)")
        fi
        for k in IS_TELEGRAM_NOTIFICATIONS_ENABLED WEBHOOK_ENABLED; do
            # Настройку из панели (поверх .env) тоже — иначе она включила бы обратно.
            row=$(docker exec remnawave-db psql -U "$user" -d "$db" -tA -c "UPDATE wave_settings SET value = '\"false\"'::jsonb WHERE key = 'env:${k}' AND value::text <> '\"false\"' RETURNING key" 2>/dev/null)
            if [[ "$(env_get "$k")" == true || -n "$row" ]]; then
                env_set "$k" false
                if [[ "$k" == WEBHOOK_ENABLED ]]; then
                    off+=("Вебхук — иначе ваш бот получал бы события от двух панелей. Включить: Настройки → Уведомления → Вебхук")
                else
                    off+=("Уведомления в Telegram — иначе сообщения шли бы в ваши чаты от двух панелей. Включить: Настройки → Уведомления")
                fi
            fi
        done
    fi
    local since; since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    info "Запускаю панель (она догонит структуру базы до Wave — около минуты)..."
    compose up -d --force-recreate remnawave >/dev/null 2>&1 || die "Панель не запустилась: cd ${DIR} && docker compose up -d"
    wait_panel "$since" || die "Панель не поднялась. Откат: прежняя база в ${safety}"
    echo ""
    ok "${B}Восстановлено.${N} Входите логином и паролем старой панели."
    hint "Прежняя база этого сервера сохранена: ${safety}"
    if (( ${#off[@]} )); then
        echo ""
        warn "Чтобы не мешать старой панели, выключено:"
        local item; for item in "${off[@]}"; do echo -e "    • ${item}"; done
        hint "Всё остальное — как в копии. Переезжаете насовсем: остановите старую панель и включите выключенное."
        hint "Восстановить без выключения: wave restore --live <файл>"
    fi
}

# Включить ноды, которые выключил wave restore (и только их).
cmd_nodes_on() {
    need_root; need_installed
    local f="${DIR}/.restore-disabled-nodes" user db ids
    [[ -s "$f" ]] || die "Нет нод, выключенных при восстановлении. Включаются и в панели: Ноды → нода → «Включить»."
    warn "Ноды перейдут к этой панели. Старая панель должна быть уже остановлена — иначе они будут метаться между двумя."
    yes_no "Включить $(wc -l < "$f" | tr -d ' ') нод(ы)?" n || exit 0
    user=$(env_get POSTGRES_USER); user="${user:-postgres}"; db=$(env_get POSTGRES_DB); db="${db:-postgres}"
    ids=$(grep -E '^[0-9a-f-]{36}$' "$f" | sed "s/.*/'&'/" | paste -sd, -)
    docker exec remnawave-db psql -U "$user" -d "$db" -q -c "UPDATE nodes SET is_disabled = false WHERE uuid IN (${ids})" >/dev/null 2>&1 \
        || die "Не удалось включить ноды."
    rm -f "$f"
    local since; since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    compose restart remnawave >/dev/null 2>&1
    wait_panel "$since" && ok "Ноды включены — через минуту-две они будут онлайн (Ноды в панели)."
}

cmd_tunnel() {
    need_installed
    echo -e "\n${B}Вход в панель через туннель SSH${N} ${GR}(работает и без домена)${N}\n"
    tunnel_text
    echo ""
    hint "В Termius: Port Forwarding → Local: Local port ${TUNNEL_PORT}, Bind 127.0.0.1, Destination 127.0.0.1:${TUNNEL_PORT}."
}

cmd_uninstall() {
    need_root; need_installed
    warn "Будут остановлены и удалены контейнеры панели и Caddy."
    local a
    read -rp "$(echo -e "${B}?${N} Чтобы подтвердить, введите УДАЛИТЬ: ")" a || exit 0
    [[ "$a" == "УДАЛИТЬ" ]] || { echo "Отменено."; exit 0; }
    if yes_no "Удалить и ДАННЫЕ — базу, резервные копии, хранилище? Вернуть их будет нельзя" n; then
        compose down -v >/dev/null 2>&1
        ( cd "$CADDY_DIR" 2>/dev/null && docker compose down -v ) >/dev/null 2>&1
        rm -rf "$DIR"
        ok "Wave удалена вместе с данными."
    else
        compose down >/dev/null 2>&1
        ( cd "$CADDY_DIR" 2>/dev/null && docker compose down ) >/dev/null 2>&1
        ok "Контейнеры удалены. Данные и настройки остались (${DIR}, тома Docker) — вернуть: cd ${DIR} && docker compose up -d"
    fi
    rm -f "$BIN"
}

cmd_help() {
    cat <<EOF

Wave — управление панелью

  wave                  меню
  wave install          установить (в ${DIR})
  wave status           версия (и есть ли новая), домен, контейнеры
  wave check            проверка: контейнеры, панель, домен, сертификат, диск, память
  wave logs             журнал панели в реальном времени
  wave update           обновить панель (и саму команду wave)
  wave restart          перезапустить панель и Caddy
  wave stop | start     остановить / запустить панель
  wave cli              консоль Remnawave: сброс пароля администратора и прочее
  wave backup           резервная копия сейчас (база + настройки) — в ${DIR}/backups и в панель
  wave restore [файл]   восстановить копию (Wave или remnawave.sh) 1 в 1; ноды, Telegram и вебхук
                        выключаются, чтобы не мешать старой панели (--live — не выключать)
  wave nodes-on         включить ноды, выключенные при восстановлении
  wave domain [домен]   подключить или сменить домен панели и адрес подписок
  wave tunnel           как войти в панель через туннель SSH (без домена)
  wave edit             изменить настройки (.env) и перезапустить
  wave edit-compose     изменить docker-compose.yml (с проверкой) и применить
  wave uninstall        удалить

EOF
}

cmd_menu() {
    local a st
    while true; do
        clear 2>/dev/null || true
        cmd_status
        if running remnawave; then st="Остановить панель"; else st="Запустить панель"; fi
        echo -e "  ${GR}Состояние${N}"
        echo "   1) Проверка сервера и панели"
        echo "   2) Журнал панели"
        echo -e "  ${GR}Управление${N}"
        echo "   3) Обновить"
        echo "   4) Перезапустить"
        echo "   5) ${st}"
        echo -e "  ${GR}Панель${N}"
        echo "   6) Консоль Remnawave (сброс пароля администратора и др.)"
        echo "   7) Резервная копия сейчас"
        echo "   8) Восстановить из файла копии"
        echo "   9) Домен и адрес подписок"
        echo "  10) Вход через туннель"
        echo -e "  ${GR}Настройки${N}"
        echo "  11) Изменить настройки (.env)"
        echo "  12) Изменить docker-compose.yml"
        [[ -s "${DIR}/.restore-disabled-nodes" ]] && echo "  13) Включить ноды, выключенные при восстановлении"
        echo ""
        echo "  99) Удалить Wave"
        echo "   0) Выход"
        read -rp "$(echo -e "\n${C}Выберите пункт:${N} ")" a || exit 0
        echo ""
        case "${a:-}" in
            1) cmd_check ;;
            2) cmd_logs ;;
            3) cmd_update ;;
            4) cmd_restart ;;
            5) if running remnawave; then cmd_stop; else cmd_start; fi ;;
            6) cmd_cli ;;
            7) cmd_backup ;;
            8) cmd_restore ;;
            9) cmd_domain ;;
            10) cmd_tunnel ;;
            11) cmd_edit ;;
            12) cmd_edit_compose ;;
            13) cmd_nodes_on ;;
            99) cmd_uninstall; exit 0 ;;
            0|q|"") exit 0 ;;
            *) continue ;;
        esac
        read -rp "$(echo -e "\n${GR}Enter — в меню...${N}")" _ || exit 0
    done
}

case "${1:-}" in
    install)      cmd_install ;;
    status)       cmd_status ;;
    check)        cmd_check ;;
    logs)         cmd_logs ;;
    update)       cmd_update ;;
    restart)      cmd_restart ;;
    start)        cmd_start ;;
    stop)         cmd_stop ;;
    cli|console)  cmd_cli ;;
    backup)       cmd_backup ;;
    restore)      shift; cmd_restore "$@" ;;
    nodes-on)     cmd_nodes_on ;;
    domain)       shift; cmd_domain "${1:-}" ;;
    tunnel)       cmd_tunnel ;;
    edit)         cmd_edit ;;
    edit-compose) cmd_edit_compose ;;
    uninstall)    cmd_uninstall ;;
    help|-h|--help) cmd_help ;;
    "")           if installed; then need_root; cmd_menu; else cmd_help; fi ;;
    *)            cmd_help; exit 1 ;;
esac
