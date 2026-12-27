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
  // More demo flower shops around the same point.
  const shop = (code: string, name: string, dLat: number, dLng: number, prepMinutes: number) =>
    db.store.upsert({ where: { code }, update: {}, create: { code, name, address: 'DEMO address - not a real shop', lat: store.lat + dLat, lng: store.lng + dLng, radiusKm: 10, prepMinutes } });
  const extra = [
    await shop('demo-rose', 'DEMO Rose Corner', 0.008, -0.012, 120),
    await shop('demo-petal', 'DEMO Petal House', -0.015, 0.006, 180),
    await shop('demo-bloom', 'DEMO Bloom Street', -0.006, -0.022, 240),
  ];
  // Set STORE_LAT and STORE_LNG to where you are testing, then seed again, to bring the demo shops there.
  if (process.env.STORE_LAT && process.env.STORE_LNG) {
    const [lat, lng] = [Number(process.env.STORE_LAT), Number(process.env.STORE_LNG)];
    const spots: [string, number, number][] = [['demo-main', 0, 0], ['demo-second', 0.02, 0.01], ['demo-rose', 0.008, -0.012], ['demo-petal', -0.015, 0.006], ['demo-bloom', -0.006, -0.022]];
    for (const [code, dLat, dLng] of spots) await db.store.update({ where: { code }, data: { lat: lat + dLat, lng: lng + dLng } });
  }
  await db.slotTemplate.createMany({
    data: [store, second, ...extra].flatMap((s) => [8, 10, 12, 14, 16, 18].map((h) => ({ storeId: s.id, startMinute: h * 60, endMinute: (h + 2) * 60, capacity: 3 }))),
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

  // DEMO creators and artists. The pictures are drawings, not real people or real work.
  const services = await category('services', 'Creators and artists', 5);
  const partner = async (slug: string, type: string, name: string, image: string, about: string, offers: [string, string, string[], [string, number][]][]) => {
    const p = await db.partner.upsert({
      where: { slug }, update: {},
      create: { slug, type, name, about, area: 'DEMO area', imageUrl: `/static/${image}.jpg`, portfolio: [1, 2, 3].map((n) => `/static/${image}-${n}.jpg`).join('\n') },
    });
    for (const [serviceSlug, title, includes, variants] of offers) {
      await product(serviceSlug, services.id, title, image, variants.map(([n, r]) => [n, r, null]));
      await db.product.updateMany({ where: { slug: serviceSlug, ownerId: null }, data: { ownerType: 'PARTNER', ownerId: p.id, advancePercent: 30, leadHours: 24, includes: includes.join('\n') } });
    }
  };
  await partner('glow-studio', 'Makeup artist', 'DEMO Glow Studio', 'makeup', 'Demo profile, not a real business. Party and bridal makeup at your place.', [
    ['party-makeup', 'Party Makeup', ['Makeup and hair styling', 'Lashes', 'At your place'], [['1 person', 2499], ['3 people', 6499]]],
    ['bridal-makeup', 'Bridal Makeup', ['Trial session', 'Makeup, hair and draping', 'Touch-up kit'], [['Classic', 9999], ['Premium', 17999]]],
  ]);
  await partner('mehndi-house', 'Mehndi artist', 'DEMO Mehndi House', 'mehndi', 'Demo profile, not a real business. Mehndi for functions and festivals.', [
    ['mehndi-booking', 'Mehndi at Home', ['Design of your choice', 'Natural cones', 'At your place'], [['Both hands', 1499], ['Bridal', 5999]]],
  ]);
  await partner('lens-and-light', 'Photographer', 'DEMO Lens and Light', 'photo', 'Demo profile, not a real business. Birthdays, proposals and small functions.', [
    ['event-photography', 'Event Photography', ['Edited photos online', 'One photographer'], [['2 hours', 3999], ['4 hours', 6999]]],
  ]);
  await partner('decor-crew', 'Decorator', 'DEMO Decor Crew', 'decor', 'Demo profile, not a real business. Stage, flower and balloon decoration.', [
    ['stage-decor', 'Flower Stage Decor', ['Backdrop with fresh flowers', 'Setup and clean-up'], [['Small', 4999], ['Large', 9999]]],
  ]);
  await partner('reel-story', 'Creator', 'DEMO Reel Story', 'creator', 'Demo profile, not a real business. Short videos of your celebration.', [
    ['celebration-reel', 'Celebration Reel', ['Filming at your event', 'One edited reel'], [['1 reel', 1999], ['3 reels', 4499]]],
  ]);
}

if (require.main === module) {
  const db = new Db();
  seed(db).then(() => console.log('Demo data ready.')).finally(() => db.$disconnect());
}
