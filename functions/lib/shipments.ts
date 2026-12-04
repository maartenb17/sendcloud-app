import type { SendcloudParcel } from './sendcloud';

// sendcloud_shipment_status values
export const SHIPMENT_CREATED = 'created';
export const SHIPPED_ELSEWHERE = 'shipped_elsewhere';

// the order's items were shipped elsewhere, refunded or canceled; the message is the reason
export class ItemsAlreadyShipped extends Error {}

// shipments locked or items reserved by another write; the next webhook for the parcel retries
export class ShipmentPending extends Error {}

export function itemsShippedNote(reason: string): string {
  return `No Swell shipment was created for this parcel: the order's items were already shipped by another shipment, or refunded or canceled (${reason}). Cancel the label in Sendcloud if it isn't needed.`;
}

function nonNegativeInt(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

// already shipped units, when the deliverable fields are missing and the reserve total is all that remains
function alreadyShipped(item: any): number {
  const fromShipment = nonNegativeInt(item?.quantity_shipment_delivered);
  if (fromShipment !== null) return fromShipment;
  return nonNegativeInt(item?.quantity_delivered) ?? 0;
}

// bundle components use quantity_total when Swell has not stored a deliverable quantity yet
function shippableQuantity(item: any, useQuantityTotal: boolean): number {
  const fromShipment = nonNegativeInt(item?.quantity_shipment_deliverable);
  if (fromShipment !== null) return fromShipment;
  const fromDeliverable = nonNegativeInt(item?.quantity_deliverable);
  if (fromDeliverable !== null) return fromDeliverable;

  const canceled = Math.max(0, Number(item?.quantity_canceled) || 0);
  let base = Math.max(0, Number(item?.quantity) || 0);
  if (useQuantityTotal) {
    const total = nonNegativeInt(item?.quantity_total);
    if (total !== null && total > 0) base = total;
  }
  return Math.max(0, Math.floor(base - canceled - alreadyShipped(item)));
}

function bundleChildren(item: any): any[] {
  const children = Array.isArray(item?.bundle_items) ? item.bundle_items : [];
  return children.filter((child: any) => child?.id && child?.product_id);
}

function lineKey(item: { order_item_id: string; bundle_item_id?: string }): string {
  return item.bundle_item_id ? `${item.order_item_id}:${item.bundle_item_id}` : String(item.order_item_id);
}

// the order's items left to ship; a bundle is one line per component, not one line for the bundle
export function deliverableItems(order: any) {
  const lines = [];
  for (const item of order.items || []) {
    if (item?.delivery !== 'shipment') continue;
    const children = bundleChildren(item);
    if (children.length) {
      for (const child of children) {
        const quantity = shippableQuantity(child, true);
        if (quantity <= 0) continue;
        lines.push({
          order_item_id: item.id,
          bundle_item_id: child.id,
          product_id: child.product_id,
          quantity,
          ...(child.variant_id ? { variant_id: child.variant_id } : {}),
        });
      }
      continue;
    }
    if (!(item.quantity_shipment_deliverable > 0)) continue;
    lines.push({
      order_item_id: item.id,
      product_id: item.product_id,
      variant_id: item.variant_id,
      quantity: item.quantity_shipment_deliverable,
    });
  }
  return lines;
}

function originalComponentQuantity(child: any, parent: any): number {
  const total = Number(child?.quantity_total);
  if (Number.isFinite(total) && total > 0) return total;
  const each = Number(child?.quantity) || 0;
  const bundles = Number(parent?.quantity) || 1;
  return each * bundles;
}

function scaleAmount(value: unknown, ratio: number, decimals: number): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  const factor = 10 ** decimals;
  return Math.round(n * ratio * factor) / factor;
}

// the same order, with each line's quantity reduced to what is still to ship.
// a bundle keeps one row per component that still has a quantity.
export function orderWithRemainingQuantities(order: any): any {
  const byParent = new Map<string, { bundle_item_id?: string; quantity: number }[]>();
  for (const line of deliverableItems(order)) {
    const list = byParent.get(line.order_item_id) || [];
    list.push(line);
    byParent.set(line.order_item_id, list);
  }

  const items = [];
  for (const item of order?.items || []) {
    const lines = item?.id ? byParent.get(item.id) : undefined;
    if (!lines?.length) continue;
    const componentLines = lines.filter((line) => line.bundle_item_id);
    if (componentLines.length) {
      const qtyByChild = new Map(componentLines.map((line) => [line.bundle_item_id, line.quantity]));
      const bundleItems = (item.bundle_items || []).flatMap((child: any) => {
        const quantity = qtyByChild.get(child?.id) || 0;
        if (quantity <= 0) return [];
        const original = originalComponentQuantity(child, item);
        const ratio = original > 0 ? quantity / original : 1;
        return [
          {
            ...child,
            quantity,
            quantity_total: quantity,
            quantity_shipment_deliverable: quantity,
            ...(child?.shipment_weight != null ? { shipment_weight: scaleAmount(child.shipment_weight, ratio, 3) } : {}),
          },
        ];
      });
      if (!bundleItems.length) continue;
      items.push({ ...item, bundle_items: bundleItems });
      continue;
    }
    const quantity = lines[0].quantity;
    const original = Number(item.quantity) || quantity;
    const ratio = original > 0 ? quantity / original : 1;
    items.push({
      ...item,
      quantity,
      quantity_shipment_deliverable: quantity,
      price_total: scaleAmount(item.price_total, ratio, 2),
      ...(item.shipment_weight != null ? { shipment_weight: scaleAmount(item.shipment_weight, ratio, 3) } : {}),
    });
  }
  return { ...order, items };
}

// hash of the lines, quantities, shipping address and name Sendcloud was given
export async function sendcloudSyncHash(order: any): Promise<string> {
  const items = deliverableItems(order)
    .map((line) => ({
      order_item_id: String(line.order_item_id || ''),
      bundle_item_id: line.bundle_item_id ? String(line.bundle_item_id) : '',
      product_id: line.product_id ? String(line.product_id) : '',
      variant_id: line.variant_id ? String(line.variant_id) : '',
      quantity: line.quantity,
    }))
    .sort((a, b) =>
      `${a.order_item_id}\0${a.bundle_item_id}`.localeCompare(`${b.order_item_id}\0${b.bundle_item_id}`),
    );
  const shipping = order?.shipping || {};
  const named = typeof shipping.name === 'string' ? shipping.name.trim() : '';
  const snapshot = {
    items,
    name: named || `${shipping.first_name || ''} ${shipping.last_name || ''}`.trim(),
    address1: shipping.address1 || '',
    address2: shipping.address2 || '',
    city: shipping.city || '',
    state: shipping.state || '',
    zip: shipping.zip || '',
    country: typeof shipping.country === 'string' ? shipping.country : '',
    phone: shipping.phone || '',
    company: shipping.company || '',
  };
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(snapshot)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

// active Swell shipments of the order with this tracking number, oldest first
async function findShipmentsByTracking(swell: SwellAPI, orderId: string, trackingNumber?: string): Promise<any[]> {
  if (!trackingNumber) return [];
  const result: any = await swell.get('/shipments', {
    where: { order_id: orderId, tracking_code: trackingNumber, canceled: { $ne: true } },
    limit: 25,
  });
  return (result?.results || []).sort(
    (a: any, b: any) => String(a.date_created).localeCompare(String(b.date_created)) || String(a.id).localeCompare(String(b.id)),
  );
}

// errors of a write Swell refused, from the SwellError's body
function validationErrors(err: any): Record<string, any> | undefined {
  if (!(err?.status >= 400 && err.status < 500)) return undefined;
  const errors = err.body?.errors ?? err.body;
  return errors && typeof errors === 'object' ? errors : undefined;
}

// Swell's "Cannot ship …" reason when $validate_items refused the items
function itemsRefusal(errors: Record<string, any>): string | undefined {
  const message = errors.items?.message;
  return typeof message === 'string' && /^Cannot ship /.test(message) ? message : undefined;
}

function errorText(errors: Record<string, any>): string {
  return Object.entries(errors)
    .map(([field, error]) => `${field}: ${error?.message || error}`)
    .join('; ');
}

// remaining quantity per shipment line; bundle components are keyed apart from their parent order item
function deliverableLeft(order: any): Map<string, number> {
  const left = new Map<string, number>();
  for (const item of order?.items || []) {
    const children = bundleChildren(item);
    if (children.length) {
      for (const child of children) {
        left.set(lineKey({ order_item_id: item.id, bundle_item_id: child.id }), shippableQuantity(child, true));
      }
      continue;
    }
    left.set(String(item.id), Number(item.quantity_shipment_deliverable) || 0);
  }
  return left;
}

// whether the order's saved shipments (not reservations) still leave every requested item to ship
async function stillDeliverable(
  swell: SwellAPI,
  orderId: string,
  requested: { order_item_id: string; bundle_item_id?: string; quantity: number }[],
) {
  const order: any = await swell.get(`/orders/${orderId}`);
  const left = deliverableLeft(order);
  return requested.every((item) => (left.get(lineKey(item)) || 0) >= item.quantity);
}

const pending = (order: any, reason: string) =>
  new ShipmentPending(`Swell couldn't create the shipment for order ${order.number} yet (${reason})`);

// Swell shipment for everything left to ship; reuses one with the parcel's tracking number
export async function createSwellShipment(
  swell: SwellAPI,
  order: any,
  parcel: SendcloudParcel,
  options?: { notify?: boolean },
): Promise<string> {
  const [existing] = await findShipmentsByTracking(swell, order.id, parcel.tracking_number);
  if (existing) {
    console.log(`Sendcloud: order ${order.number} already has shipment ${existing.id} for ${parcel.tracking_number}`);
    return existing.id;
  }

  const items = deliverableItems(order);
  // same as Swell refusing the items below
  if (!items.length) {
    console.log(`Sendcloud: order ${order.number} has nothing left to ship`);
    throw new ItemsAlreadyShipped('nothing left to ship');
  }

  const shipping = order.shipping || {};
  let shipment: any;
  try {
    shipment = await swell.post('/shipments', {
      order_id: order.id,
      items,
      destination: {
        name: shipping.name,
        first_name: shipping.first_name,
        last_name: shipping.last_name,
        address1: shipping.address1,
        address2: shipping.address2,
        city: shipping.city,
        state: shipping.state,
        zip: shipping.zip,
        country: shipping.country,
        phone: shipping.phone,
      },
      carrier: parcel.carrier?.code,
      carrier_name: parcel.carrier?.code,
      // the dashboard shows `service` in the shipment dialog, so use the readable method name, not the numeric id
      service: parcel.shipment?.name || (parcel.shipment?.id ? String(parcel.shipment.id) : undefined),
      service_name: parcel.shipment?.name,
      tracking_code: parcel.tracking_number,
      notes: `Sendcloud parcel ${parcel.id}${parcel.tracking_url ? `: ${parcel.tracking_url}` : ''}`,
      // Swell refuses items the order has no longer left to ship, so they can't be shipped twice
      $validate_items: true,
      // same notification Swell sends when a shipment is created in the dashboard; reuse returns earlier
      ...(options?.notify && { $notify: 'orders.shipped' }),
    });
  } catch (err) {
    // a refused write throws a SwellError with the errors in `body`
    const errors = validationErrors(err);
    // shipments locked by another write
    if (errors?.order_id) throw pending(order, errorText(errors));
    const refused = errors && itemsRefusal(errors);
    if (!refused) throw err;
    // a parallel webhook for this parcel shipped the items: use its shipment
    const [copy] = await findShipmentsByTracking(swell, order.id, parcel.tracking_number);
    if (copy) {
      console.log(`Sendcloud: order ${order.number} was shipped meanwhile; keeps shipment ${copy.id}`);
      return copy.id;
    }
    // saved shipments still leave every item: Swell counted a reservation of a write in progress
    if (await stillDeliverable(swell, order.id, items)) throw pending(order, refused);
    console.warn(`Sendcloud: Swell refused the shipment for order ${order.number}: ${refused}`);
    throw new ItemsAlreadyShipped(refused);
  }

  console.log(`Sendcloud: created shipment ${shipment.id} for order ${order.number}`);

  const copies = await findShipmentsByTracking(swell, order.id, parcel.tracking_number);
  const oldest = copies[0];
  if (oldest && oldest.id !== shipment.id) {
    await swell.put(`/shipments/${shipment.id}`, { canceled: true });
    console.log(`Sendcloud: canceled duplicate shipment ${shipment.id}; order ${order.number} keeps ${oldest.id}`);
    return oldest.id;
  }
  return shipment.id;
}

function shipmentList(order: any): any[] {
  const shipments = order?.shipments;
  if (Array.isArray(shipments)) return shipments;
  if (Array.isArray(shipments?.results)) return shipments.results;
  return [];
}

// units already on a shipment that still counts, per order line; bundle components stay apart from the parent
function shippedQuantities(order: any): Map<string, number> {
  const totals = new Map<string, number>();
  for (const shipment of shipmentList(order)) {
    if (shipment?.canceled) continue;
    for (const item of shipment.items || []) {
      if (!item?.order_item_id) continue;
      const quantity = Number(item.quantity) || 0;
      if (quantity <= 0) continue;
      const key = lineKey(item);
      totals.set(key, (totals.get(key) || 0) + quantity);
    }
  }
  return totals;
}

// delivered quantity to store: never below what is already delivered, never above what was ordered
function coveredQuantity(record: any, shipped: number): number {
  const current = Number(record?.quantity_delivered) || 0;
  if (!(shipped > 0)) return current;
  const ordered = Number(record?.quantity_total) || Number(record?.quantity) || shipped;
  return Math.max(current, Math.min(shipped, ordered > 0 ? ordered : shipped));
}

function componentTotal(child: any): number {
  return Number(child?.quantity_total) || Number(child?.quantity) || 0;
}

// item patches that put a shipment's quantities back onto the order.
// an order save that overlapped creating the shipment keeps the shipment and drops these quantities.
export function deliveredQuantityUpdates(order: any): { id: string; quantity_delivered?: number; bundle_items?: { id: string; quantity_delivered: number }[] }[] {
  const shipped = shippedQuantities(order);
  if (!shipped.size) return [];

  const updates = [];
  for (const item of order?.items || []) {
    if (!item?.id) continue;
    const children = bundleChildren(item);
    if (children.length) {
      let changed = false;
      const bundleItems = children.map((child: any) => {
        const key = lineKey({ order_item_id: item.id, bundle_item_id: child.id });
        const next = coveredQuantity(child, shipped.get(key) || 0);
        if (next !== (Number(child?.quantity_delivered) || 0)) changed = true;
        return { id: child.id, quantity_delivered: next };
      });
      const allCovered = children.every((child: any) => {
        const total = componentTotal(child);
        const key = lineKey({ order_item_id: item.id, bundle_item_id: child.id });
        return total > 0 && (shipped.get(key) || 0) >= total;
      });
      const parentCurrent = Number(item.quantity_delivered) || 0;
      const parentNext = allCovered ? Math.max(parentCurrent, Number(item.quantity) || 0) : parentCurrent;
      if (!changed && parentNext === parentCurrent) continue;
      updates.push({
        id: item.id,
        ...(parentNext !== parentCurrent ? { quantity_delivered: parentNext } : {}),
        bundle_items: bundleItems,
      });
      continue;
    }

    const next = coveredQuantity(item, shipped.get(String(item.id)) || 0);
    if (next > (Number(item.quantity_delivered) || 0)) {
      updates.push({ id: item.id, quantity_delivered: next });
    }
  }
  return updates;
}

// Swell recomputes quantity_shipment_deliverable from quantity_delivered; the sync hash reads that field
function applyDeliveredQuantity(record: any, nextDelivered: number): void {
  const current = Number(record?.quantity_delivered) || 0;
  const delta = nextDelivered - current;
  record.quantity_delivered = nextDelivered;
  if (!(delta > 0) || record?.quantity_shipment_deliverable == null || record.quantity_shipment_deliverable === '') return;
  const left = Number(record.quantity_shipment_deliverable);
  if (!Number.isFinite(left)) return;
  record.quantity_shipment_deliverable = Math.max(0, left - delta);
}

// the order order.updated will read after the quantity write, so its hash matches and no label note is stored
function orderAfterDeliveredQuantities(order: any, updates: { id: string; quantity_delivered?: number; bundle_items?: { id: string; quantity_delivered: number }[] }[]): any {
  const copy = JSON.parse(JSON.stringify(order));
  const byId = new Map(updates.map((update) => [String(update.id), update]));
  for (const item of copy?.items || []) {
    const update = item?.id ? byId.get(String(item.id)) : undefined;
    if (!update) continue;
    if (update.quantity_delivered !== undefined) applyDeliveredQuantity(item, update.quantity_delivered);
    const children = new Map((update.bundle_items || []).map((child) => [String(child.id), child.quantity_delivered]));
    for (const child of item?.bundle_items || []) {
      const next = child?.id ? children.get(String(child.id)) : undefined;
      if (next === undefined) continue;
      applyDeliveredQuantity(child, next);
    }
  }
  return copy;
}

// the last status webhook to finish calls this, so its write wins over the one that cleared the quantities.
// the hash goes in the same write: a later put would be too late, because order.updated already compared the old hash
export async function restoreDeliveredQuantities(
  swell: SwellAPI,
  orderId: string,
  appValues: (data: Record<string, any>) => any,
): Promise<void> {
  const order: any = await swell.get(`/orders/${orderId}`, { expand: ['shipments'] });
  const items = deliveredQuantityUpdates(order);
  if (!items.length) return;
  const sendcloud_sync_hash = await sendcloudSyncHash(orderAfterDeliveredQuantities(order, items));
  await swell.put(`/orders/${orderId}`, { items, ...appValues({ sendcloud_sync_hash }) });
  console.log(`Sendcloud: restored delivered quantities for order ${order?.number || orderId}`);
}
