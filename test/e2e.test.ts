import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app';
import { Db, istDate } from '../src/common';
import { OrdersService } from '../src/orders';
import { SandboxProvider } from '../src/payments';
import { seed } from '../src/seed';

let app: Awaited<ReturnType<typeof createApp>>;
let db: Db;
let base: string;
const here = { lat: 12.9716, lng: 77.5946 };

async function api(path: string, opts: { user?: string; body?: unknown; method?: string; headers?: Record<string, string>; raw?: string } = {}) {
  const res = await fetch(base + path, {
    method: opts.method ?? (opts.body || opts.raw ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(opts.user ? { authorization: `Bearer dev:${opts.user}` } : {}), ...opts.headers },
    body: opts.raw ?? (opts.body ? JSON.stringify(opts.body) : undefined),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

let day = 1;
/** A fresh future day for each test, so tests do not share slot capacity. */
async function freshSlot() {
  const n = ++day - 2; // days 2 to 13 ahead, then round again with a later time of day
  const date = istDate(new Date(Date.now() + (2 + (n % 12)) * 86_400_000));
  const r = await api(`/availability/slots?lat=${here.lat}&lng=${here.lng}&date=${date}`);
  return r.body.slots[2 + Math.floor(n / 12)].id as string;
}
const variant = async (slug: string) => (await db.variant.findFirstOrThrow({ where: { product: { slug } }, orderBy: { pricePaise: 'asc' } }));
const home = { label: 'Home', receiverName: 'Demo Person', receiverPhone: '9000000000', line1: '12', street: 'Demo Street', pincode: '560001', ...here };
const addressOf = async (user: string, over: object = {}) => (await api('/addresses', { user, body: { ...home, ...over } })).body.id as string;
const buy = async (user: string, slotId: string, variantId: string, key = `${user}-${slotId}`, quantity = 1) => {
  let addressId = user ? saved.get(user) : '00000000-0000-4000-8000-000000000000';
  if (!addressId) {
    addressId = await addressOf(user);
    saved.set(user, addressId);
  }
  return api('/orders', { user, headers: { 'idempotency-key': key }, body: { slotId, fulfilment: 'DELIVERY', addressId, items: [{ variantId, quantity }] } });
};
const saved = new Map<string, string>();

before(async () => {
  db = new Db();
  await seed(db);
  await seed(db);
  // Offers are switched off here so that totals are simple; they have their own test.
  await db.setting.updateMany({ where: { key: { in: ['firstOrderPercent', 'freeDeliveryAbovePaise'] } }, data: { value: 0 } });
  app = await createApp();
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as any).port}/api/v1`;
});
after(async () => {
  await app.close();
  await db.$disconnect();
});

test('seeding twice does not duplicate and the catalogue is public', async () => {
  const r = await api('/products');
  assert.equal(r.status, 200);
  assert.equal(r.body.length, 19);
  assert.equal(await db.slotTemplate.count(), 30);
});

test('address outside the radius is not serviceable', async () => {
  const r = await api(`/availability/slots?lat=13.5&lng=77.6&date=${istDate(new Date(Date.now() + 86_400_000))}`);
  assert.equal(r.body.serviceable, false);
});

test('checkout needs sign-in, prices come from the server, pay confirms', async () => {
  const slot = await freshSlot();
  const v = await variant('red-romance');
  assert.equal((await buy('', slot, v.id)).status, 401);
  const o = await buy('a@test.in', slot, v.id);
  assert.equal(o.status, 201);
  assert.equal(o.body.totalPaise, 49900 + 10000 + 1000);
  assert.equal((await api(`/orders/${o.body.id}`, { user: 'other@test.in' })).status, 404);
  const paid = await api(`/payments/sandbox/${o.body.id}/pay`, { user: 'a@test.in', body: {} });
  assert.equal(paid.body.status, 'CONFIRMED');
  const after = await variant('red-romance');
  assert.equal(after.stock, v.stock! - 1);
  assert.equal(after.reserved, 0);
});

test('two buyers, one last item: exactly one wins', async () => {
  const slot = await freshSlot();
  const v = await variant('hug-teddy');
  await db.variant.update({ where: { id: v.id }, data: { stock: 1 } });
  const results = await Promise.all(['b1@test.in', 'b2@test.in', 'b3@test.in', 'b4@test.in'].map((u) => buy(u, slot, v.id)));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409]);
});

test('slot capacity of 3 is never exceeded', async () => {
  const slot = await freshSlot();
  const v = await variant('drip-cake');
  const results = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => buy(`s${n}@test.in`, slot, v.id)));
  assert.equal(results.filter((r) => r.status === 201).length, 3);
  assert.equal((await db.slot.findUniqueOrThrow({ where: { id: slot } })).used, 3);
});

test('the same checkout sent twice at once makes one order', async () => {
  const slot = await freshSlot();
  const v = await variant('chocolate-box');
  saved.set('c@test.in', await addressOf('c@test.in'));
  const [a, b] = await Promise.all([buy('c@test.in', slot, v.id, 'same'), buy('c@test.in', slot, v.id, 'same')]);
  assert.equal(a.body.id, b.body.id);
  assert.equal((await db.slot.findUniqueOrThrow({ where: { id: slot } })).used, 1);
  assert.equal((await buy('c@test.in', slot, v.id, 'same', 2)).status, 409);
});

test('webhook: bad signature refused, repeats ignored', async () => {
  const slot = await freshSlot();
  const v = await variant('ribbon-gift-box');
  const o = (await buy('d@test.in', slot, v.id)).body;
  const raw = JSON.stringify({ eventId: 'evt_1', orderId: o.id, providerRef: 'ref_1', amountPaise: o.totalPaise });
  assert.equal((await api('/payments/sandbox/webhook', { raw, headers: { 'x-signature': 'nope' } })).status, 400);
  const headers = { 'x-signature': app.get(SandboxProvider).sign(raw) };
  const all = await Promise.all([1, 2, 3].map(() => api('/payments/sandbox/webhook', { raw, headers })));
  assert.equal(all.filter((r) => r.body.status === 'CONFIRMED').length, 1);
  assert.equal((await db.payment.count({ where: { orderId: o.id } })), 1);
});

test('late payment after the slot was taken by others asks for a refund', async () => {
  const slot = await freshSlot();
  const v = await variant('drip-cake');
  const late = (await buy('late@test.in', slot, v.id)).body;
  await db.order.update({ where: { id: late.id }, data: { expiresAt: new Date(0) } });
  await app.get(OrdersService).expireDue();
  for (const n of [1, 2, 3]) assert.equal((await buy(`l${n}@test.in`, slot, v.id)).status, 201);
  const paid = await api(`/payments/sandbox/${late.id}/pay`, { user: 'late@test.in', body: {} });
  assert.equal(paid.body.status, 'REFUND_PENDING');
  assert.equal((await db.slot.findUniqueOrThrow({ where: { id: slot } })).used, 3);
});

test('late payment still confirms when there is room, and cancel gives everything back', async () => {
  const slot = await freshSlot();
  const v = await variant('pink-blush');
  const o = (await buy('e@test.in', slot, v.id)).body;
  await db.order.update({ where: { id: o.id }, data: { expiresAt: new Date(0) } });
  await app.get(OrdersService).expireDue();
  assert.equal((await api(`/payments/sandbox/${o.id}/pay`, { user: 'e@test.in', body: {} })).body.status, 'CONFIRMED');
  const c = await api(`/orders/${o.id}/cancel`, { user: 'e@test.in', body: {} });
  assert.equal(c.body.status, 'REFUND_PENDING');
  assert.equal((await variant('pink-blush')).stock, v.stock);
  assert.equal((await db.slot.findUniqueOrThrow({ where: { id: slot } })).used, 0);
});

test('admin adds a product and customers see it without an app update', async () => {
  const category = await db.category.findUniqueOrThrow({ where: { slug: 'flowers' } });
  const body = { slug: 'new-lily', categoryId: category.id, title: 'New Lily', description: 'Fresh lilies', imageUrl: '/static/white.jpg', variants: [{ sku: 'lily-1', name: 'Bunch', pricePaise: 59900, stock: 5 }] };
  assert.equal((await api('/admin/products', { user: 'a@test.in', body })).status, 403);
  assert.equal((await api('/admin/products', { user: 'admin@test.in', body })).status, 201);
  assert.ok((await api('/products?category=flowers')).body.some((p: any) => p.slug === 'new-lily'));
  assert.equal(await db.auditLog.count({ where: { action: 'product.create' } }), 1);
});

test('two first-time requests at once from a new customer both work', async () => {
  const all = await Promise.all([1, 2, 3, 4].map(() => api('/orders', { user: 'brandnew@test.in' })));
  assert.deepEqual(all.map((r) => r.status), [200, 200, 200, 200]);
});

test('store pickup has no delivery fee, and nearby shops are sorted', async () => {
  const shops = (await api(`/stores/nearby?lat=${here.lat}&lng=${here.lng}`)).body;
  assert.equal(shops.length, 5);
  assert.ok(shops[0].distanceKm <= shops[1].distanceKm);
  const date = istDate(new Date(Date.now() + 12 * 86_400_000));
  const slots = (await api(`/availability/slots?lat=${here.lat}&lng=${here.lng}&date=${date}&storeId=${shops[1].id}`)).body.slots;
  const v = await variant('balloon-bunch');
  const o = await api('/orders', { user: 'p@test.in', headers: { 'idempotency-key': 'pick' }, body: { slotId: slots[2].id, fulfilment: 'PICKUP', items: [{ variantId: v.id, quantity: 1 }] } });
  assert.equal(o.status, 201);
  assert.equal(o.body.deliveryFeePaise, 0);
  assert.equal(o.body.totalPaise, 29900 + 1000);
});

test("nobody can use someone else's address, and pick and drop is priced by the server", async () => {
  const mine = await addressOf('q@test.in');
  const slot = await freshSlot();
  const v = await variant('drip-cake');
  const stolen = await api('/orders', { user: 'thief@test.in', headers: { 'idempotency-key': 't' }, body: { slotId: slot, fulfilment: 'DELIVERY', addressId: mine, items: [{ variantId: v.id, quantity: 1 }] } });
  assert.equal(stolen.status, 400);
  const other = await addressOf('q@test.in', { label: 'Work', lat: here.lat + 0.03 });
  const body = { pickupAddressId: mine, dropAddressId: other, kind: 'Gift', farePaise: 1 };
  const quote = (await api('/parcels/quote', { user: 'q@test.in', body })).body;
  assert.equal(quote.farePaise, 5000 + 4 * 1000);
  const [a, b] = await Promise.all([1, 2].map(() => api('/parcels', { user: 'q@test.in', headers: { 'idempotency-key': 'p1' }, body })));
  assert.equal(a.body.id, b.body.id);
  assert.equal((await api('/parcels/quote', { user: 'thief@test.in', body })).status, 400);
});

test('a party package takes a 30% advance, needs notice and cannot be picked up', async () => {
  const slot = await freshSlot();
  const v = await variant('birthday-room');
  const items = [{ variantId: v.id, quantity: 1 }];
  const o = (await buy('pk@test.in', slot, v.id)).body;
  assert.equal(o.totalPaise, 199900 + 1000); // no delivery partner for a booking
  assert.equal(o.payNowPaise, 59970 + 1000);
  assert.equal((await api(`/payments/sandbox/${o.id}/pay`, { user: 'pk@test.in', body: {} })).body.status, 'CONFIRMED');
  assert.equal((await api('/orders/quote', { user: 'pk@test.in', body: { fulfilment: 'PICKUP', items } })).status, 400);
  const date = istDate();
  const today = (await api(`/availability/slots?lat=${here.lat}&lng=${here.lng}&date=${date}&leadHours=24`)).body.slots;
  assert.ok(today.every((s: any) => !s.available));
});

test('offers: first order discount once, free delivery above the limit', async () => {
  await db.setting.update({ where: { key: 'firstOrderPercent' }, data: { value: 10 } });
  await db.setting.update({ where: { key: 'freeDeliveryAbovePaise' }, data: { value: 149900 } });
  assert.equal((await api('/offers')).body.length, 2);
  const v = await variant('ribbon-gift-box');
  const q = (n: number) => api('/orders/quote', { user: 'of@test.in', body: { fulfilment: 'DELIVERY', items: [{ variantId: v.id, quantity: n }] } });
  assert.equal((await q(1)).body.discountPaise, 8990);
  assert.equal((await q(2)).body.deliveryFeePaise, 0);
  assert.equal((await buy('of@test.in', await freshSlot(), v.id)).body.discountPaise, 8990);
  assert.equal((await q(1)).body.discountPaise, 0);
});

test('support bot answers simple questions and hands over the rest', async () => {
  const send = async (text: string) => (await api('/support/messages', { user: 'h@test.in', body: { text } })).body;
  assert.match((await send('where is my order')).at(-1).text, /no orders/);
  assert.equal((await send('my flowers were damaged')).at(-1).needsAgent, true);
  assert.equal((await send('hello?')).at(-1).sender, 'CUSTOMER');
  const waiting = (await api('/admin/support', { user: 'admin@test.in' })).body;
  assert.equal(waiting.length, 1);
  assert.equal((await api(`/admin/support/${waiting[0].userId}`, { user: 'admin@test.in', body: { text: 'Sorry! Looking into it.' } })).status, 201);
  assert.equal((await api('/admin/support', { user: 'admin@test.in' })).body.length, 0);
  assert.equal((await api('/admin/support', { user: 'h@test.in' })).status, 403);
});

test('rider and customer can call each other without seeing numbers', async () => {
  const o = (await buy('cu@test.in', await freshSlot(), (await variant('drip-cake')).id)).body;
  await api(`/payments/sandbox/${o.id}/pay`, { user: 'cu@test.in', body: {} });
  assert.equal((await api(`/orders/${o.id}/call`, { user: 'cu@test.in', method: 'POST' })).status, 409);
  await api('/orders', { user: 'ride@test.in' });
  const rider = (await api('/admin/riders', { user: 'admin@test.in', body: { email: 'ride@test.in', phone: '9111111111' } })).body;
  await api(`/admin/orders/${o.id}/rider`, { user: 'admin@test.in', method: 'PATCH', body: { riderId: rider.id } });
  const list = await api('/rider/orders', { user: 'ride@test.in' });
  assert.equal(list.body.length, 1);
  const calls = [await api(`/rider/orders/${o.id}/call`, { user: 'ride@test.in', method: 'POST' }), await api(`/orders/${o.id}/call`, { user: 'cu@test.in', method: 'POST' })];
  assert.deepEqual(calls.map((c) => c.status), [200, 200]);
  assert.doesNotMatch(JSON.stringify([list.body, calls.map((c) => c.body)]), /9000000000|9111111111/);
  assert.equal((await api('/rider/orders', { user: 'cu@test.in' })).status, 403);
  assert.equal((await api(`/orders/${o.id}/call`, { user: 'thief@test.in', method: 'POST' })).status, 404);
});

test('one bag becomes three orders, paid once, each with its own status', async () => {
  await db.setting.update({ where: { key: 'firstOrderPercent' }, data: { value: 0 } });
  const user = 'bag@test.in';
  const addressId = await addressOf(user);
  const [a, b, c] = [await variant('red-romance'), await variant('chocolate-box'), await variant('birthday-room')];
  const slot = await freshSlot();
  const one = (v: { id: string }) => [{ variantId: v.id, quantity: 1 }];
  const groups = [{ kind: 'DELIVERY', slotId: slot, items: one(a) }, { kind: 'PICKUP', slotId: slot, items: one(b) }, { kind: 'PARTY', slotId: slot, items: one(c) }];
  const quote = (await api('/orders/bag/quote', { user, body: { groups } })).body;
  assert.equal(quote.platformFeePaise, 1000); // once, not three times
  assert.equal(quote.groups[1].deliveryFeePaise, 0); // nothing for a delivery partner on pickup
  const send = () => api('/orders/bag', { user, headers: { 'idempotency-key': 'bag1' }, body: { groups, addressId } });
  const [x, y] = await Promise.all([send(), send()]);
  assert.equal(x.status, 201);
  assert.equal(x.body.groupId, y.body.groupId);
  assert.equal(x.body.payNowPaise, quote.payNowPaise);
  assert.equal(await db.order.count({ where: { groupId: x.body.groupId } }), 3);
  assert.equal((await api(`/payments/sandbox/bag/${x.body.groupId}/pay`, { user: 'thief@test.in', body: {} })).status, 404);
  const paid = (await api(`/payments/sandbox/bag/${x.body.groupId}/pay`, { user, body: {} })).body;
  assert.ok(paid.orders.every((o: any) => o.status === 'CONFIRMED'));
  await api(`/payments/sandbox/bag/${x.body.groupId}/pay`, { user, body: {} });
  assert.equal(await db.payment.count({ where: { order: { groupId: x.body.groupId } } }), 3);
  const pickup = paid.orders.find((o: any) => o.kind === 'PICKUP');
  assert.deepEqual(pickup.stages, ['Order confirmed', 'Shop is preparing', 'Ready to collect', 'Collected']);
  const next = () => api(`/admin/orders/${pickup.id}/next-stage`, { user: 'admin@test.in', body: { value: 0 } });
  assert.deepEqual((await Promise.all([next(), next()])).map((r) => r.status).sort(), [201, 409]);
  assert.equal((await api(`/orders/${pickup.id}/cancel`, { user, body: {} })).status, 409);
});

test('a bag fails as a whole, and party items cannot hide in a delivery group', async () => {
  const user = 'bag2@test.in';
  const addressId = await addressOf(user);
  const [a, b, party] = [await variant('pink-blush'), await variant('balloon-bunch'), await variant('birthday-room')];
  await db.variant.update({ where: { id: b.id }, data: { stock: b.reserved } });
  const slot = await freshSlot();
  const body = { addressId, groups: [{ kind: 'DELIVERY', slotId: slot, items: [{ variantId: a.id, quantity: 1 }] }, { kind: 'PICKUP', slotId: slot, items: [{ variantId: b.id, quantity: 1 }] }] };
  assert.equal((await api('/orders/bag', { user, headers: { 'idempotency-key': 'x' }, body })).status, 409);
  assert.equal((await variant('pink-blush')).reserved, a.reserved);
  assert.equal((await db.slot.findUniqueOrThrow({ where: { id: slot } })).used, 0);
  const hidden = { addressId, groups: [{ kind: 'DELIVERY', slotId: slot, items: [{ variantId: party.id, quantity: 1 }] }] };
  assert.equal((await api('/orders/bag', { user, headers: { 'idempotency-key': 'y' }, body: hidden })).status, 400);
});

test('liked products are saved per customer', async () => {
  const id = (await api('/products')).body[0].id;
  assert.equal((await api(`/favourites/${id}`, { method: 'PUT' })).status, 401);
  for (const _ of [1, 2]) assert.equal((await api(`/favourites/${id}`, { user: 'fav@test.in', method: 'PUT' })).status, 200);
  assert.equal((await api('/favourites', { user: 'fav@test.in' })).body.length, 1);
  assert.equal((await api('/favourites', { user: 'other@test.in' })).body.length, 0);
  await api(`/favourites/${id}`, { user: 'fav@test.in', method: 'DELETE' });
  assert.equal((await api('/favourites', { user: 'fav@test.in' })).body.length, 0);
});

test('an artist cannot be booked twice for the same time, and no delivery fee is charged for a booking', async () => {
  const people = (await api('/partners')).body;
  const artist = people.find((p: any) => p.slug === 'mehndi-house');
  const profile = (await api(`/partners/${artist.id}`)).body;
  assert.equal(profile.services[0].partnerId, artist.id);
  const items = [{ variantId: profile.services[0].variants[0].id, quantity: 1 }];
  const slot = await freshSlot();
  const book = async (user: string) => {
    const addressId = await addressOf(user);
    return api('/orders/bag', { user, headers: { 'idempotency-key': 'art' }, body: { addressId, groups: [{ kind: 'PARTY', slotId: slot, items }] } });
  };
  const results = await Promise.all([book('art1@test.in'), book('art2@test.in')]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  assert.equal(results.find((r) => r.status === 201)!.body.orders[0].deliveryFeePaise, 0);
  const s = await db.slot.findUniqueOrThrow({ where: { id: slot } });
  const free = (await api(`/availability/slots?lat=${here.lat}&lng=${here.lng}&date=${s.date}&storeId=${s.storeId}&partners=${artist.id}`)).body;
  assert.equal(free.slots.find((x: any) => x.id === slot).available, false);
});
