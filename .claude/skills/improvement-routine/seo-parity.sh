#!/usr/bin/env bash
# Матрица «у кого из сайтов есть SEO-приём»: одно и то же, сделанное в одном
# репозитории, легко забыть в соседних. Пустая клетка = кандидат в PR.
# Сеть не нужна: grep по исходникам в /home/user/<repo>.
cd "${1:-/home/user}" || exit 1
REPOS="scanflow ProjectsFlow OrdersFlow TasksFlow HASSR-Online yesbeatru"
declare -A PAT=(
  [Clean-param]='Clean-param'
  [Content-Signal]='Content-Signal'
  [llms.txt]='llms\.txt'
  [IndexNow]='indexnow|IndexNow'
  [RSS]='application/rss\+xml'
  [og-png]='og:image[^>]*\.png|/og/[^"]*\.png|["'\'']/og[-a-z0-9]*\.png'
  [FAQPage]='FAQPage'
  [BreadcrumbList]='BreadcrumbList'
  [hreflang]='hreflang'
)
printf '%-15s' ''; for r in $REPOS; do printf '%-14s' "$r"; done; echo
for k in "${!PAT[@]}"; do
  printf '%-15s' "$k"
  for r in $REPOS; do
    if git -C "$r" grep -qiE "${PAT[$k]}" -- ':!*.md' ':!*.lock' ':!package-lock.json' 2>/dev/null; then printf '%-14s' '+'; else printf '%-14s' '—'; fi
  done; echo
done
# Наличие файла, а не строки: /favicon.ico ищут Яндекс, RSS-читалки и старые браузеры
# (у ProjectsFlow был 404 до 06.12). Сгенерированный маршрутом — проверить curl'ом.
printf '%-15s' 'favicon.ico'
for r in $REPOS; do
  if git -C "$r" ls-files 2>/dev/null | grep -qE '(^|/)favicon\.ico$'; then printf '%-14s' '+'; else printf '%-14s' '—'; fi
done; echo
