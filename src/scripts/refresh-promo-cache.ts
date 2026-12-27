import fs from 'fs';
import {
  readPromoEnvelopeSync,
  refreshPromoBundle,
  resolvePromoBundlePath,
  resolvePromoCacheDir,
} from '../seo/promoCache';
import { refreshAllTranslationSnapshots } from '../translations/snapshots';
import { closeDb } from '../database/db';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dir = resolvePromoCacheDir();
  const bundlePath = resolvePromoBundlePath(dir);

  if (args.includes('--status')) {
    console.log(`[scanflow promo-cache] dir=${dir}`);
    const env = readPromoEnvelopeSync(dir);
    if (env && fs.existsSync(bundlePath)) {
      const size = fs.statSync(bundlePath).size;
      const articlesCount = Object.keys(env.data.articlesBySlug || {}).length;
      console.log(
        `  OK   promo-bundle           ${String(size).padStart(8)} B  articles=${articlesCount}  sig=${env.sourceSignature}  generatedAt=${env.generatedAt}`
      );
    } else {
      console.log('  MISS promo-bundle                  —  not generated');
    }
    return;
  }

  const t0 = Date.now();
  const env = refreshPromoBundle();
  const size = fs.statSync(bundlePath).size;
  const articlesCount = Object.keys(env.data.articlesBySlug || {}).length;
  console.log(
    `[scanflow promo-cache] refreshed ${bundlePath} (${size} B, ${articlesCount} articles, ${Date.now() - t0} ms)`
  );

  if (process.env.DB_NAME && process.env.DB_HOST) {
    try {
      await refreshAllTranslationSnapshots(dir);
      console.log('[scanflow promo-cache] refreshed translation snapshots from DB');
    } catch (err) {
      console.warn('[scanflow promo-cache] skipped translation snapshots:', (err as Error).message);
    } finally {
      await closeDb().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error('[scanflow promo-cache] failed:', err);
  process.exit(1);
});
