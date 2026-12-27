/** DEMO DATA ONLY. Safe to run again: it never duplicates rows or overwrites your later edits. */
import { Db } from './common';

export async function seed(db: Db) {
  const store = await db.store.upsert({
    where: { code: 'demo-main' },
    update: {},
    create: {
      code: 'demo-main', name: 'DEMO store', address: 'DEMO address - replace with your shop address',
      lat: Number(process.env.STORE_LAT ?? 12.9716), lng: Number(process.env.STORE_LNG ?? 77.5946),
      radiusKm: 10, prepMinutes: 120,
    },
  });
  const second = await db.store.upsert({
    where: { code: 'demo-second' },
    update: {},
    create: { code: 'demo-second', name: 'DEMO pickup point', address: 'DEMO address - replace or delete', lat: store.lat + 0.02, lng: store.lng + 0.01, radiusKm: 10, prepMinutes: 180 },
  });
  await db.slotTemplate.createMany({
    data: [store, second].flatMap((s) => [8, 10, 12, 14, 16, 18].map((h) => ({ storeId: s.id, startMinute: h * 60, endMinute: (h + 2) * 60, capacity: 3 }))),
    skipDuplicates: true,
  });
  await db.setting.createMany({
    data: [
      { key: 'deliveryFeePaise', value: 10000 },
      { key: 'platformFeePaise', value: 1000 },
      { key: 'holdMinutes', value: 10 },
      { key: 'cancelNoticeHours', value: 24 },
      { key: 'parcelBasePaise', value: 5000 },
      { key: 'parcelPerKmPaise', value: 1000 },
      // Offers. Set to 0 (admin API) to switch off.
      { key: 'firstOrderPercent', value: 10 },
      { key: 'firstOrderCapPaise', value: 15000 },
      { key: 'freeDeliveryAbovePaise', value: 149900 },
    ],
    skipDuplicates: true,
  });

  const category = async (slug: string, name: string, sort: number) => db.category.upsert({ where: { slug }, update: {}, create: { slug, name, sort } });
  const flowers = await category('flowers', 'Flowers', 1);
  const gifts = await category('gifts', 'Gifts', 2);
  const cakes = await category('cakes', 'Cakes', 3);

  const product = async (slug: string, categoryId: string, title: string, image: string, variants: [string, number, number | null][]) => {
    const p = await db.product.upsert({
      where: { slug }, update: {},
      create: { slug, categoryId, title, description: `DEMO item: ${title}. Picture is a computer render.`, imageUrl: `/static/${image}.jpg`, publishedAt: new Date() },
    });
    await db.variant.createMany({
      data: variants.map(([name, rupees, stock], i) => ({ productId: p.id, sku: `${slug}-${i + 1}`, name, pricePaise: rupees * 100, stock })),
      skipDuplicates: true,
    });
  };
  const bouquet: [string, number, number][] = [['6 roses', 499, 20], ['12 roses', 849, 15], ['24 roses', 1549, 8], ['50 roses', 2999, 3]];
  await product('red-romance', flowers.id, 'Red Romance', 'red', bouquet);
  await product('pink-blush', flowers.id, 'Pink Blush', 'pink', bouquet);
  await product('pure-white', flowers.id, 'Pure White', 'white', bouquet);
  await product('ribbon-gift-box', gifts.id, 'Ribbon Gift Box', 'gift', [['Standard', 899, 10]]);
  await product('hug-teddy', gifts.id, 'Hug Teddy', 'teddy', [['Standard', 399, 12]]);
  await product('chocolate-box', gifts.id, 'Chocolate Box', 'choco', [['12 pieces', 249, 25]]);
  await product('balloon-bunch', gifts.id, 'Balloon Bunch', 'balloons', [['5 balloons', 299, 20]]);
  await product('drip-cake', cakes.id, 'Chocolate Drip Cake', 'cake', [['1 kg', 599, null]]);

  const parties = await category('celebrations', 'Celebrations', 4);
  const pack = async (slug: string, title: string, image: string, includes: string[], variants: [string, number][]) => {
    await product(slug, parties.id, title, image, variants.map(([n, r]) => [n, r, null]));
    // Only fills in the package terms the first time, so your later edits are kept.
    await db.product.updateMany({ where: { slug, advancePercent: 100, includes: '' }, data: { advancePercent: 30, leadHours: 24, includes: includes.join('\n') } });
  };
  await pack('birthday-room', 'Birthday Room Decor', 'balloons', ['Balloon decoration', 'Happy Birthday banner', 'Setup and clean-up'], [['Basic', 1999], ['Premium', 3999]]);
  await pack('anniversary-candlelight', 'Anniversary Candlelight', 'red', ['Candles and rose petals', 'Table setup', 'Bouquet of 12 roses'], [['Classic', 2499], ['Grand', 4499]]);
  await pack('kids-party', 'Kids Party', 'teddy', ['Theme backdrop', 'Balloon arch', 'Party hats for 10'], [['10 kids', 4999], ['25 kids', 8999]]);
  await pack('proposal-setup', 'Proposal Setup', 'hero', ['Rose pathway', 'Light-up letters', 'Candles'], [['Standard', 3499]]);
  await pack('house-party', 'Festive House Party', 'cake', ['Festive decor', '1 kg cake', 'Balloons'], [['Standard', 2999]]);
}

if (require.main === module) {
  const db = new Db();
  seed(db).then(() => console.log('Demo data ready.')).finally(() => db.$disconnect());
}
