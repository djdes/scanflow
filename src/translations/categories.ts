export interface TranslationCategory {
  id: string;
  labelKey: string;
  labelFallback: string;
  prefixes: string[];
  /** 0 — публичные страницы, 1 — кабинет и мобильное, 2 — сам редактор переводов. */
  priority: 0 | 1 | 2;
}

export const CURATED_CATEGORIES: readonly TranslationCategory[] = [
  {
    id: 'landing',
    labelKey: 'translationEditor.categories.landing',
    labelFallback: 'Сайт и главная',
    prefixes: ['landing.', 'landingJs.', 'error404.'],
    priority: 0,
  },
  {
    id: 'blog',
    labelKey: 'translationEditor.categories.blog',
    labelFallback: 'Блог',
    prefixes: ['blogIndex.', 'blog.'],
    priority: 0,
  },
  {
    id: 'regional',
    labelKey: 'translationEditor.categories.regional',
    labelFallback: 'Региональные страницы СНГ',
    prefixes: ['regional.'],
    priority: 0,
  },
  {
    id: 'media',
    labelKey: 'translationEditor.categories.media',
    labelFallback: 'Субтитры и медиа',
    prefixes: ['vtt.'],
    priority: 0,
  },
  {
    id: 'legal',
    labelKey: 'translationEditor.categories.legal',
    labelFallback: 'Правовые документы',
    prefixes: ['legal.'],
    priority: 0,
  },
  {
    id: 'cabinet-nav',
    labelKey: 'translationEditor.categories.cabinet-nav',
    labelFallback: 'Навигация и общее',
    prefixes: ['nav.', 'common.', 'language.', 'currency.'],
    priority: 1,
  },
  {
    id: 'cabinet-ui',
    labelKey: 'translationEditor.categories.cabinet-ui',
    labelFallback: 'Интерфейс кабинета',
    prefixes: ['cabinet.', 'appHtml.'],
    priority: 1,
  },
  {
    id: 'billing',
    labelKey: 'translationEditor.categories.billing',
    labelFallback: 'Тарифы и оплата',
    prefixes: ['billing.'],
    priority: 1,
  },
  {
    id: 'mobile',
    labelKey: 'translationEditor.categories.mobile',
    labelFallback: 'Мобильное приложение /m/',
    prefixes: ['mobile.', 'mobileHtml.'],
    priority: 1,
  },
  {
    id: 'errors',
    labelKey: 'translationEditor.categories.errors',
    labelFallback: 'Ошибки и статусы',
    prefixes: ['errors.', 'status.', 'apiError.'],
    priority: 1,
  },
  {
    id: 'cabinet-js',
    labelKey: 'translationEditor.categories.cabinet-js',
    labelFallback: 'Динамика кабинета (JS)',
    prefixes: ['jsCabinet.'],
    priority: 1,
  },
  {
    id: 'mobile-js',
    labelKey: 'translationEditor.categories.mobile-js',
    labelFallback: 'Динамика /m/ (JS)',
    prefixes: ['jsMobile.'],
    priority: 1,
  },
  {
    id: 'emails',
    labelKey: 'translationEditor.categories.emails',
    labelFallback: 'Письма и вход',
    prefixes: ['email.', 'magic.'],
    priority: 1,
  },
  {
    id: 'notifications',
    labelKey: 'translationEditor.categories.notifications',
    labelFallback: 'Уведомления (Telegram/Push)',
    prefixes: ['notify.'],
    priority: 1,
  },
  {
    id: 'translation-editor',
    labelKey: 'translationEditor.categories.translation-editor',
    labelFallback: 'Редактор переводов',
    prefixes: ['translationEditor.'],
    priority: 2,
  },
];

export interface CategoryMatch {
  id: string;
  labelKey: string | null;
  labelFallback: string;
  priority: 0 | 1 | 2;
}

export function categoryForKey(key: string): CategoryMatch {
  for (const cat of CURATED_CATEGORIES) {
    if (cat.prefixes.some((p) => key.startsWith(p))) {
      return { id: cat.id, labelKey: cat.labelKey, labelFallback: cat.labelFallback, priority: cat.priority };
    }
  }
  const ns = key.split('.')[0] || 'other';
  return { id: `ns:${ns}`, labelKey: null, labelFallback: ns, priority: 1 };
}

export function autoTranslatePriority(key: string): 0 | 1 | 2 {
  return categoryForKey(key).priority;
}

export interface BuiltCategory {
  id: string;
  labelKey: string | null;
  label: string;
  count: number;
  priority: 0 | 1 | 2;
}

/** Строит упорядоченный список разделов по всем ключам каталога. */
export function buildCategories(keys: readonly string[], labelMap?: Readonly<Record<string, string>>): BuiltCategory[] {
  const counts = new Map<string, { meta: CategoryMatch; count: number }>();
  for (const cat of CURATED_CATEGORIES) {
    counts.set(cat.id, {
      meta: { id: cat.id, labelKey: cat.labelKey, labelFallback: cat.labelFallback, priority: cat.priority },
      count: 0,
    });
  }
  for (const key of keys) {
    const meta = categoryForKey(key);
    const existing = counts.get(meta.id);
    if (existing) existing.count++;
    else counts.set(meta.id, { meta, count: 1 });
  }
  const curatedOrder = CURATED_CATEGORIES.map((c) => c.id);
  return [...counts.values()]
    .filter((entry) => entry.count > 0)
    .sort((a, b) => {
      const ia = curatedOrder.indexOf(a.meta.id);
      const ib = curatedOrder.indexOf(b.meta.id);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.meta.labelFallback.localeCompare(b.meta.labelFallback, 'ru');
    })
    .map(({ meta, count }) => ({
      id: meta.id,
      labelKey: meta.labelKey,
      label: (meta.labelKey && labelMap?.[meta.labelKey]) || meta.labelFallback,
      count,
      priority: meta.priority,
    }));
}
