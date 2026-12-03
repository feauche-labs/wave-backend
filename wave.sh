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
        [[ "$old" != localhost && -n "$old" ]] && echo -e "Сейчас домен: ${B}${old}${N}"
        domain=$(ask "Домен панели (например panel.example.com)") || exit 1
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
    local i code=""
    for i in $(seq 1 30); do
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

cmd_status() {
    need_installed
    local domain sub st
    domain=$(env_get PANEL_DOMAIN); sub=$(env_get SUB_PUBLIC_DOMAIN)
    echo -e "\n${B}Wave${N}  ${GR}${DIR}${N}"
    echo -e "  Версия:          $(panel_version || true)"
    if [[ "$domain" == localhost || -z "$domain" ]]; then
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

cmd_tunnel() {
    need_installed
    echo -e "\n${B}Вход в панель через туннель SSH${N} ${GR}(работает и без домена)${N}\n"
    tunnel_text
    echo ""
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

  wave              меню
  wave install      установить (в ${DIR})
  wave domain       подключить или сменить домен панели (и адрес подписок)
  wave update       обновить панель до последней версии
  wave logs         журнал панели в реальном времени
  wave restart      перезапустить панель и Caddy
  wave status       версия, домен, состояние контейнеров
  wave tunnel       как войти в панель через туннель SSH
  wave uninstall    удалить

EOF
}

cmd_menu() {
    local a
    while true; do
        clear 2>/dev/null || true
        cmd_status
        echo "  1) Обновить              4) Подключить или сменить домен"
        echo "  2) Журнал                5) Вход через туннель"
        echo "  3) Перезапустить         6) Удалить"
        echo ""
        echo "  0) Выход"
        read -rp "$(echo -e "\n${C}Выберите пункт:${N} ")" a || exit 0
        echo ""
        case "${a:-}" in
            1) cmd_update ;;
            2) cmd_logs ;;
            3) cmd_restart ;;
            4) cmd_domain ;;
            5) cmd_tunnel ;;
            6) cmd_uninstall; exit 0 ;;
            0|q|"") exit 0 ;;
            *) continue ;;
        esac
        read -rp "$(echo -e "${GR}Enter — в меню...${N}")" _ || exit 0
    done
}

case "${1:-}" in
    install)   cmd_install ;;
    domain)    shift; cmd_domain "${1:-}" ;;
    update)    cmd_update ;;
    logs)      cmd_logs ;;
    restart)   cmd_restart ;;
    status)    cmd_status ;;
    tunnel)    cmd_tunnel ;;
    uninstall) cmd_uninstall ;;
    help|-h|--help) cmd_help ;;
    "")        if installed; then need_root; cmd_menu; else cmd_help; fi ;;
    *)         cmd_help; exit 1 ;;
esac
