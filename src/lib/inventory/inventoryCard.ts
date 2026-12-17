// Server-callable structured "inventory card" for one item — every field the
// item form edits, as saved: brand, model, year, color, serial number,
// category / type, condition, purpose, estimated sold value, weight (kg +
// lb), description, notes, tags, plus read-only lifecycle facts (status,
// acquired date, historical acquisition). Used by:
//   - MCP get_item_context (the `item` object beside the item_context text),
//   - create_inventory_item / update_inventory_item results (read-after-write:
//     what was actually saved, never an echo of the request).
// Reads through the caller's RLS-scoped client only: a foreign or missing
// item is null either way. select('*') on inventory_items so it works before
// and after the weight/description migration (absent columns read as null).

import type { SupabaseClient } from '@supabase/supabase-js';
import { weightView, type WeightView } from './itemFields';

export interface InventoryCard {
  item_id: number;
  status: string;
  brand: string | null;
  model: string;
  year: number | null;
  color: string | null;
  serial_number: string | null;
  category: string | null;
  type: string | null;
  condition: string | null;
  purpose: string | null;
  estimated_sold_value: number | null;
  /** Canonical kg (gram precision) + lb; null = not recorded. */
  weight: WeightView | null;
  description: string | null;
  notes: string | null;
  tags: string[];
  /** Earliest acquisition deal date (normal or historical) — read-only, managed by operations. */
  acquired_date: string | null;
  /** Present when the item was recorded by a Historical Insert. */
  historical_acquisition: { deal_type: string; acquisition_date: string; value_in: number } | null;
  /** false before the weight/description migration is applied (fields cannot be stored yet). */
  supports_weight_and_description: boolean;
  url: string | null;
}

const HISTORICAL_TYPES = ['Historical Import', 'Historical Purchase', 'Historical Trade'];

type One<T> = T | T[] | null;
const one = <T>(v: One<T>): T | null => (Array.isArray(v) ? v[0] ?? null : v);

export function itemUrl(appOrigin: string | null | undefined, itemId: number): string | null {
  return appOrigin ? `${appOrigin.replace(/\/$/, '')}/inventory/${itemId}` : null;
}

export async function readInventoryCard(client: SupabaseClient, itemId: number, appOrigin?: string | null): Promise<InventoryCard | null> {
  if (!Number.isInteger(itemId) || itemId <= 0) return null;
  const { data: row, error } = await client.from('inventory_items').select('*').eq('id', itemId).maybeSingle();
  if (error) throw new Error(`inventory_items: ${error.message}`);
  if (!row) return null;
  const r = row as Record<string, unknown>;

  const [brandRes, subtypeRes, purposeRes, tagsRes, inRes] = await Promise.all([
    client.from('brands').select('name').eq('id', r.brand_id as number).maybeSingle(),
    r.item_subtype_id != null
      ? client.from('item_subtypes').select('name, item_categories(name)').eq('id', r.item_subtype_id as number).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    r.purpose_id != null
      ? client.from('item_purposes').select('name').eq('id', r.purpose_id as number).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    client.from('inventory_item_tags').select('tag_id, inventory_tags(name)').eq('item_id', itemId),
    client.from('deal_items').select('total_value, deals(deal_date, deal_type)').eq('item_id', itemId).eq('direction', 'in'),
  ]);
  const err = brandRes.error ?? subtypeRes.error ?? purposeRes.error ?? tagsRes.error ?? inRes.error;
  if (err) throw new Error(`inventory card: ${err.message}`);

  const subtype = subtypeRes.data as { name: string; item_categories: One<{ name: string }> } | null;
  const tags = ((tagsRes.data ?? []) as unknown as { tag_id: number; inventory_tags: One<{ name: string }> }[])
    .map((t) => one(t.inventory_tags)?.name).filter((n): n is string => !!n).sort((a, b) => a.localeCompare(b));
  const ins = ((inRes.data ?? []) as unknown as { total_value: number | null; deals: One<{ deal_date: string; deal_type: string }> }[])
    .map((d) => ({ value: d.total_value, deal: one(d.deals) })).filter((d) => d.deal);
  const acquired = ins.map((d) => d.deal!.deal_date).filter(Boolean).sort()[0] ?? null;
  const hist = ins.find((d) => HISTORICAL_TYPES.includes(d.deal!.deal_type));

  return {
    item_id: itemId,
    status: r.status as string,
    brand: (brandRes.data as { name: string } | null)?.name ?? null,
    model: r.model as string,
    year: (r.year as number | null) ?? null,
    color: (r.color as string | null) ?? null,
    serial_number: (r.serial_number as string | null) ?? null,
    category: subtype ? one(subtype.item_categories)?.name ?? null : null,
    type: subtype?.name ?? null,
    condition: (r.condition as string | null) ?? null,
    purpose: (purposeRes.data as { name: string } | null)?.name ?? null,
    estimated_sold_value: r.estimated_sold_value == null ? null : Number(r.estimated_sold_value),
    weight: weightView(r.weight_kg as number | null | undefined),
    description: (r.description as string | null | undefined) ?? null,
    notes: (r.notes as string | null) ?? null,
    tags,
    acquired_date: acquired,
    historical_acquisition: hist ? { deal_type: hist.deal!.deal_type, acquisition_date: hist.deal!.deal_date, value_in: Number(hist.value ?? 0) } : null,
    supports_weight_and_description: 'weight_kg' in r && 'description' in r,
    url: itemUrl(appOrigin, itemId),
  };
}
