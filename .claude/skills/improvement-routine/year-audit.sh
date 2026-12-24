#!/usr/bin/env bash
# Что устареет на стыке годов: вписанный руками копирайт, год в заголовках
# для поиска, дедлайны «до 31 декабря», даты окончания 31 декабря.
# Запускать в декабре–январе из каталога с репозиториями (сеть не нужна).
cd "${1:-/home/user}" || exit 1
Y=${2:-$(date +%Y)}
scan() {
  echo; echo "== $1"
  grep -rnIE "$2" */ --exclude-dir={node_modules,.git,dist,build,.next,compiled,vendor,Smarty,docs,i18n} \
    --exclude='*.test.*' --exclude='*.min.*' --exclude='*.lock' \
    --include=*.{ts,tsx,js,mjs,php,tpl,html,astro,md,json} 2>/dev/null | cut -c1-180 | head -"${3:-30}"
}
scan "Копирайт с вписанным годом" "(©|&copy;) *$Y"
scan "Год в title / description статей и страниц" "(title|description|<h1|headline)[^a-zA-Z]{1,4}.{0,120}(в |обзор[^\"]{0,40})$Y"
scan "Дедлайны до конца года" "до 31 декабря|31\.12\.$Y|['\"]$Y-12-31"
