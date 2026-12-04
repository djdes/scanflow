#!/usr/bin/env bash
# «Чужой» JS на публичных страницах: какие скрипты грузит главная без входа и нет ли среди
# них кода кабинета (путь с (dashboard), cabinet, admin, dashboard). Так 28.11.2026 найден
# HASSR-Online #370: главная wesetup.ru тянула chunks/app/(dashboard)/layout-*.js — 344 КБ,
# из-за ошибки Next (webpack) со склейкой манифестов route groups.
# Печатает число <script src>, суммарный вес и подозрительные файлы. Только чтение.
#   bash bundle-audit.sh                         # все сайты
#   bash bundle-audit.sh https://wesetup.ru/blog # свои адреса
set -u
URLS=("$@")
[ ${#URLS[@]} -eq 0 ] && URLS=(https://wesetup.ru/ https://scanflow.ru/ https://projectsflow.ru/
                                https://ordersflow.ru/ https://tasksflow.ru/ https://yesbeat.ru/)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
for u in "${URLS[@]}"; do
  if ! curl -s --retry 3 -m 40 -A "Mozilla/5.0" -o "$tmp/p.html" "$u" || [ ! -s "$tmp/p.html" ]; then
    echo "== $u  НЕ ОТКРЫЛСЯ (прокси облака? перепроверить)"; continue
  fi
  origin=$(echo "$u" | grep -oE '^https?://[^/]+')
  grep -oE '<script[^>]*src="[^"]+"' "$tmp/p.html" | sed -E 's/.*src="([^"]+)"/\1/' | sort -u > "$tmp/src"
  total=0; flagged=""
  while read -r s; do
    case "$s" in http*) full="$s" ;; //*) full="https:$s" ;; *) full="$origin$s" ;; esac
    full=$(echo "$full" | sed 's/(/%28/g; s/)/%29/g')
    size=$(curl -s --retry 2 -m 40 -A "Mozilla/5.0" -o /dev/null -w '%{size_download}' "$full" || echo 0)
    total=$((total + size))
    if echo "$s" | grep -qiE '\(dashboard\)|cabinet|/admin|dashboard'; then flagged+="   ← $((size / 1024)) КБ $s"$'\n'; fi
  done < "$tmp/src"
  echo "== $u  скриптов: $(wc -l < "$tmp/src"), JS: $((total / 1024)) КБ, HTML: $(( $(wc -c < "$tmp/p.html") / 1024 )) КБ"
  [ -n "$flagged" ] && printf '   находка: код кабинета на публичной странице\n%s' "$flagged"
done
