import 'dotenv/config';
import { loadStoresAndProductsAdmin, rebuildAllMonthlyAbcBoxesForStore } from '@/lib/abc-box-server';

async function main() {
  console.log('=== Monthly ABC Boxes Backfill Start ===');
  const { stores, indexes } = await loadStoresAndProductsAdmin();
  const realStores = stores.filter((s) => s.id !== 'master' && !s.isMaster);

  console.log(`Found ${realStores.length} stores: ${realStores.map((s) => `${s.name}(${s.id})`).join(', ')}`);

  for (const store of realStores) {
    console.log(`\nProcessing store: ${store.name} (${store.id})...`);
    const res = await rebuildAllMonthlyAbcBoxesForStore(store.id, indexes);
    console.log(
      `  -> Built ${res.monthsBuilt} monthly boxes (${res.daysBuilt} days). Max doc size: ${(res.maxDocBytes / 1024).toFixed(1)} KB`
    );
    res.monthDetails.forEach((m) => {
      console.log(`     - ${m.month}: ${m.days} days, ${(m.bytes / 1024).toFixed(1)} KB`);
    });
  }

  console.log('\n=== Monthly ABC Boxes Backfill Complete ===');
}

main().catch((err) => {
  console.error('Backfill failed:', err);
  process.exit(1);
});
