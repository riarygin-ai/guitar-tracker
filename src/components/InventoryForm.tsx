'use client';
// v2
import { useEffect, useMemo, useRef, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import ItemPhotos, { type ItemPhotosHandle } from '@/components/ItemPhotos';
import AiAssistantCard, { type AiAssistantCardHandle } from '@/components/AiAssistantCard';
import TagsSelector from '@/components/TagsSelector';
import CopyItemContextButton from '@/components/CopyItemContextButton';
import { getOpenDraftForIncomingItem } from '@/lib/operations/operationDraftsClient';
import type {
  Brand,
  Condition,
  DealChannel,
  HistoricalAcquisitionMethod,
  InventoryTag,
  ItemCategory,
  ItemListing,
  ItemPurpose,
  ItemSubtype,
  InventoryItem,
  NewBrand,
  NewInventoryItem,
} from '@/types';
import {
  createBrand,
  createInventoryItem,
  createItemWithHistoricalImport,
  getAcquiredDateForItem,
  getBrands,
  getDealChannels,
  supabase,
  getHistoricalImportByItemId,
  getInventoryExpensesByItemIds,
  getInventoryItemById,
  getInventoryItemWithValueById,
  getItemCategories,
  getItemPurposes,
  getItemSubtypes,
  getDealItemsByItemId,
  getItemListings,
  getItemTags,
  getMainPhotosForItems,
  getPhotoUrl,
  getTags,
  setItemTags,
  updateInventoryItem,
  type HistoricalImportInfo,
} from '@/lib/supabase';
import { calculateItemProfitMetrics } from '@/lib/profit';
import { buildItemContext } from '@/lib/itemContext';
import { ITEM_DESCRIPTION_MAX, ITEM_WEIGHT_MAX_KG, kgToLb, weightToKg, weightView, type WeightUnit } from '@/lib/inventory/itemFields';
import { loadItemContextHistory } from '@/lib/itemContextData';


const conditionOptions: Array<{ label: string; value: Condition }> = [
  { label: 'Mint', value: 'Mint' },
  { label: 'Excellent', value: 'Excellent' },
  { label: 'Very Good', value: 'Very Good' },
  { label: 'Good', value: 'Good' },
  { label: 'Fair', value: 'Fair' },
];


const statusClasses: Record<string, string> = {
  new: 'bg-sky-100 text-sky-800 dark:bg-sky-900/30 dark:text-sky-300',
  owned: 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300',
  listed: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-300',
  sold: 'bg-slate-100 text-slate-800 dark:bg-slate-700 dark:text-slate-200',
  traded: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/30 dark:text-indigo-300',
};

interface InventoryFormProps {
  itemId?: string;
  onCreated?: (item: InventoryItem) => void;
  onClose?: () => void;
  hideHeader?: boolean;
  hideSidebar?: boolean;
  backHref?: string;
  /** Text of the back link (default "Back to Inventory"). */
  backLabel?: string;
}

export default function InventoryForm({
  itemId,
  onCreated,
  onClose,
  hideHeader = false,
  hideSidebar = false,
  backHref,
  backLabel = 'Back to Inventory',
}: InventoryFormProps) {
  const router = useRouter();
  const photosRef          = useRef<ItemPhotosHandle>(null);
  const aiAssistantRef     = useRef<AiAssistantCardHandle>(null);
  const formCardRef        = useRef<HTMLDivElement>(null);
  const photosWrapperRef   = useRef<HTMLDivElement>(null);
  const wasPhotosShownRef  = useRef(false);

  // Form state
  const [brands, setBrands] = useState<Brand[]>([]);
  const [allSubtypes, setAllSubtypes] = useState<ItemSubtype[]>([]);
  const [selectedSubtypeId, setSelectedSubtypeId] = useState<number | null>(null);
  const [formDataReady, setFormDataReady] = useState(false);
  const [brandSuggestions, setBrandSuggestions] = useState<Brand[]>([]);
  const [brandInput, setBrandInput] = useState('');
  const [selectedBrandId, setSelectedBrandId] = useState<number | null>(null);
  const [showBrandSuggestions, setShowBrandSuggestions] = useState(false);
  const [brandSearchLoading, setBrandSearchLoading] = useState(false);
  const [model, setModel] = useState('');
  const [serialNumber, setSerialNumber] = useState('');
  const [year, setYear] = useState('');
  const [color, setColor] = useState('');
  const [condition, setCondition] = useState<Condition | ''>('');
  const [purposeId, setPurposeId] = useState<number | null>(null);
  const [allPurposes, setAllPurposes] = useState<ItemPurpose[]>([]);
  const [estimatedSoldValue, setEstimatedSoldValue] = useState('');
  const [notes, setNotes] = useState('');
  const [description, setDescription] = useState('');
  const [weightValue, setWeightValue] = useState('');
  const [weightUnit, setWeightUnit] = useState<WeightUnit>('lb');
  // Weight / description need migration 20261216000000; until it is applied the
  // fields stay hidden and are never sent (saving keeps working unchanged).
  const [detailFieldsSupported, setDetailFieldsSupported] = useState(false);
  const [conditionError, setConditionError] = useState<string | null>(null);
  const [purposeError, setPurposeError] = useState<string | null>(null);
  const [estimatedSoldValueError, setEstimatedSoldValueError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [creatingBrand, setCreatingBrand] = useState(false);
  const [existingItem, setExistingItem] = useState<InventoryItem | null>(null);
  // Incoming item of an OPEN operation draft: may be saved incomplete (photos first); finalization requires the fields.
  const [openDraft, setOpenDraft] = useState<{ id: number; type: string } | null>(null);
  const [mainPhotoUrl, setMainPhotoUrl] = useState<string | null>(null);
  const [showPhotos,   setShowPhotos]   = useState(false);

  // Tags
  const [allTags,        setAllTags]        = useState<InventoryTag[]>([]);
  const [selectedTagIds, setSelectedTagIds] = useState<number[]>([]);

  // Reference data + per-item listings for "Copy Item Context" (see
  // src/lib/itemContext.ts) — categories/channels are loaded once alongside
  // the other reference data, listings alongside the rest of the item load.
  const [allCategories, setAllCategories] = useState<ItemCategory[]>([]);
  const [dealChannels,  setDealChannels]  = useState<DealChannel[]>([]);
  const [itemListings,  setItemListings]  = useState<ItemListing[]>([]);

  // Scroll to photo card when opened, scroll back to form when closed.
  // Runs after React commits DOM changes so layout is stable.
  useEffect(() => {
    if (showPhotos) {
      wasPhotosShownRef.current = true;
      console.log('[scroll] photos shown, scrolling to photo card', photosWrapperRef.current);
      requestAnimationFrame(() => {
        console.log('[scroll] rAF: photosWrapper =', photosWrapperRef.current);
        photosWrapperRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    } else if (wasPhotosShownRef.current) {
      console.log('[scroll] photos hidden, scrolling to form card', formCardRef.current);
      requestAnimationFrame(() => {
        console.log('[scroll] rAF: formCard =', formCardRef.current);
        formCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
  }, [showPhotos]); // eslint-disable-line react-hooks/exhaustive-deps

  // Metrics state (edit mode only)
  const [valueIn, setValueIn] = useState<number | null>(null);
  const [valueOut, setValueOut] = useState<number | null>(null);
  const [totalItemExpenses, setTotalItemExpenses] = useState(0);

  // Historical import state
  const [historicalImport,          setHistoricalImport]          = useState(false);
  const [histAcquisitionMethod,     setHistAcquisitionMethod]     = useState<HistoricalAcquisitionMethod>('unknown');
  const [histAcquisitionDate,       setHistAcquisitionDate]       = useState('');
  const [histValueIn,               setHistValueIn]               = useState('');

  // Edit mode: existing historical import record (read-only display)
  const [existingHistImport, setExistingHistImport] = useState<HistoricalImportInfo | null>(null);
  const [acquiredDate, setAcquiredDate] = useState<string | null>(null);

  const existingBrand = useMemo(
    () => brands.find((b) => b.name.toLowerCase() === brandInput.trim().toLowerCase()),
    [brandInput, brands],
  );

  // Load brands, subtypes, tags, and purposes on mount
  useEffect(() => {
    async function loadFormData() {
      setLoading(true);
      const [brandsResult, subsResult, tagsResult, purposesResult, categoriesResult, channelsResult] = await Promise.all([
        getBrands(),
        getItemSubtypes(),
        getTags(),
        getItemPurposes(),
        getItemCategories(),
        getDealChannels(),
      ]);
      setLoading(false);
      if (brandsResult.error) { setError('Could not load brands.'); return; }
      const fetchedBrands = brandsResult.data || [];
      setBrands(fetchedBrands);
      setBrandSuggestions(fetchedBrands);
      const fetchedSubs = (subsResult.data || []) as ItemSubtype[];
      setAllSubtypes(fetchedSubs);
      if (!tagsResult.error) setAllTags((tagsResult.data ?? []) as InventoryTag[]);
      if (!purposesResult.error) setAllPurposes((purposesResult.data ?? []) as ItemPurpose[]);
      if (!categoriesResult.error) setAllCategories((categoriesResult.data ?? []) as ItemCategory[]);
      if (!channelsResult.error) setDealChannels((channelsResult.data ?? []) as DealChannel[]);
      const probe = await supabase.from('inventory_items').select('weight_kg, description').limit(1);
      setDetailFieldsSupported(!probe.error);
      setFormDataReady(true);
    }
    loadFormData();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Brand search debounce
  useEffect(() => {
    if (!brandInput.trim()) { setBrandSuggestions(brands); return; }
    const handler = window.setTimeout(async () => {
      setBrandSearchLoading(true);
      const result = await getBrands(brandInput.trim());
      setBrandSearchLoading(false);
      if (!result.error) setBrandSuggestions(result.data || []);
    }, 250);
    return () => window.clearTimeout(handler);
  }, [brandInput, brands]);

  // Load existing item when editing
  useEffect(() => {
    if (!itemId || !formDataReady) return;

    async function loadItem() {
      setLoading(true);
      const [itemResult, withValueResult, dealItemsResult, photosResult, histImportResult, expensesResult, itemTagsResult, acquiredDateResult, listingsResult] = await Promise.all([
        getInventoryItemById(Number(itemId)),
        getInventoryItemWithValueById(Number(itemId)),
        getDealItemsByItemId(Number(itemId)),
        getMainPhotosForItems([Number(itemId)]),
        getHistoricalImportByItemId(Number(itemId)),
        getInventoryExpensesByItemIds([Number(itemId)]),
        getItemTags(Number(itemId)),
        getAcquiredDateForItem(Number(itemId)),
        getItemListings(Number(itemId)),
      ]);
      setLoading(false);

      if (itemResult.error || !itemResult.data) {
        setError('Could not load the inventory item.');
        return;
      }

      const item = itemResult.data;
      setExistingItem(item);
      setOpenDraft(item.status === 'new' ? await getOpenDraftForIncomingItem(item.id) : null);

      // Resolve subtype
      if (item.item_subtype_id) {
        const sub = allSubtypes.find((s) => s.id === item.item_subtype_id);
        if (sub) setSelectedSubtypeId(sub.id);
      }

      setModel(item.model);
      setSerialNumber(item.serial_number ?? '');
      setYear(item.year != null ? String(item.year) : '');
      setColor(item.color ?? '');
      setCondition(item.condition ?? '');
      setPurposeId(item.purpose_id ?? null);
      setEstimatedSoldValue(item.estimated_sold_value?.toString() ?? '');
      setNotes(item.notes ?? '');
      setDescription(item.description ?? '');
      setWeightValue(item.weight_kg != null ? String(weightUnit === 'lb' ? kgToLb(Number(item.weight_kg)) : Number(item.weight_kg)) : '');
      setSelectedBrandId(item.brand_id);
      const brand = brands.find((b) => b.id === item.brand_id);
      setBrandInput(brand?.name ?? '');

      // Main photo for sticky panel
      if (!photosResult.error && photosResult.data && photosResult.data.length > 0) {
        setMainPhotoUrl(getPhotoUrl(photosResult.data[0].storage_path));
      }

      // Metrics
      if (!withValueResult.error && withValueResult.data) {
        setValueIn((withValueResult.data as any).value_in ?? null);
      }
      if (!dealItemsResult.error && dealItemsResult.data) {
        const outSum = dealItemsResult.data
          .filter((di) => di.direction === 'out')
          .reduce((s, di) => s + Number(di.total_value ?? 0), 0);
        setValueOut(outSum > 0 ? outSum : null);
      }

      // Historical import (read-only display in edit mode)
      if (!histImportResult.error && histImportResult.data) {
        setExistingHistImport(histImportResult.data);
      }

      // Acquired date — for listing date validation (listed_at cannot
      // predate when the item was actually acquired).
      if (!acquiredDateResult.error) {
        setAcquiredDate(acquiredDateResult.data);
      }

      // Total item-level expenses (reduces cost basis / profit)
      if (!expensesResult.error && expensesResult.data) {
        const total = expensesResult.data.reduce((sum: number, exp: any) => sum + (exp.amount ?? 0), 0);
        setTotalItemExpenses(total);
      }

      // Load existing tags
      if (!itemTagsResult.error && itemTagsResult.data) {
        setSelectedTagIds((itemTagsResult.data as { tag_id: number }[]).map((r) => r.tag_id));
      }

      // Listing history, for the "Copy Item Context" per-platform summary
      if (!listingsResult.error && listingsResult.data) {
        setItemListings(listingsResult.data as unknown as ItemListing[]);
      }
    }

    loadItem();
  }, [itemId, formDataReady]); // eslint-disable-line react-hooks/exhaustive-deps

  // Sync selected brand id when user types an existing brand name
  useEffect(() => {
    setSelectedBrandId(existingBrand ? existingBrand.id : null);
  }, [existingBrand]);

  // Sync brand input when brand id is set externally
  useEffect(() => {
    if (!selectedBrandId || brands.length === 0) return;
    const brand = brands.find((b) => b.id === selectedBrandId);
    if (brand) setBrandInput(brand.name);
  }, [selectedBrandId, brands]);

  const activeSubtypes = allSubtypes.filter((s) => s.is_active);
  const selectedSubtype = allSubtypes.find((s) => s.id === selectedSubtypeId) ?? null;

  const handleCreateBrand = async () => {
    if (!brandInput.trim()) { setError('Brand name is required.'); return; }
    setCreatingBrand(true);
    try {
      const result = await createBrand({ name: brandInput.trim() } as NewBrand);
      if (result.error || !result.data) { setError('Could not create brand.'); return; }
      const created = result.data;
      setBrands((prev) => [...prev, created]);
      setSelectedBrandId(created.id);
      setError(null);
      setSuccessMessage('Brand created.');
      setTimeout(() => setSuccessMessage(null), 3000);
    } catch {
      setError('An unexpected error occurred.');
    } finally {
      setCreatingBrand(false);
    }
  };

  // Start/End/Cancel Listing (fired from AiAssistantCard) write immediately
  // and can flip inventory_items.status via the DB sync trigger — refetch
  // right away so the status badge doesn't wait for the form's own Save.
  const handleListingStatusChange = async () => {
    if (!itemId) return;
    const [refreshed, listingsResult] = await Promise.all([
      getInventoryItemById(Number(itemId)),
      getItemListings(Number(itemId)),
    ]);
    if (!refreshed.error && refreshed.data) setExistingItem(refreshed.data);
    if (!listingsResult.error && listingsResult.data) {
      setItemListings(listingsResult.data as unknown as ItemListing[]);
    }
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    setSuccessMessage(null);

    if (!model.trim()) { setError('Model is required.'); return; }
    if (!brandInput.trim() && !selectedBrandId) { setError('Brand is required.'); return; }
    const draftCapture = !!itemId && openDraft != null && existingItem?.status === 'new';
    if (!selectedSubtypeId && !draftCapture) { setError('Item type is required.'); return; }
    if (year) {
      const n = Number(year);
      const max = new Date().getFullYear() + 1;
      if (!Number.isInteger(n) || n < 1900 || n > max) {
        setError(`Year must be between 1900 and ${max}.`);
        return;
      }
    }

    let weightKg: number | null = null;
    if (detailFieldsSupported && weightValue.trim()) {
      const n = Number(weightValue);
      weightKg = Number.isFinite(n) && n > 0 ? weightToKg(n, weightUnit) : NaN;
      if (!Number.isFinite(weightKg) || weightKg <= 0 || weightKg > ITEM_WEIGHT_MAX_KG) {
        setError(`Weight must be a positive number (at most ${ITEM_WEIGHT_MAX_KG} kg).`);
        return;
      }
    }
    if (detailFieldsSupported && description.trim().length > ITEM_DESCRIPTION_MAX) {
      setError(`Description is too long (max ${ITEM_DESCRIPTION_MAX} characters).`);
      return;
    }
    const detailPayload = detailFieldsSupported ? { weight_kg: weightKg, description: description.trim() || null } : {};

    // Historical import validation (create mode only)
    if (!itemId && historicalImport) {
      if (!histAcquisitionDate) {
        setError('Acquisition date is required for Historical Import.');
        return;
      }
      const parsedValueIn = Number(histValueIn);
      if (!histValueIn || isNaN(parsedValueIn) || parsedValueIn <= 0) {
        setError('Value In must be greater than 0 for Historical Import.');
        return;
      }
    }

    // Per-field required validation (applies to create and update; an open draft's incoming
    // item may stay incomplete until the draft is finalized, which requires these fields)
    const conditionErr  = !condition && !draftCapture       ? 'Please select a Condition.'              : null;
    const purposeErr    = purposeId == null && !draftCapture ? 'Please select a Purpose.'               : null;
    const estValueErr   = !estimatedSoldValue && !draftCapture ? 'Please enter an Estimated Sold Value.' : null;
    setConditionError(conditionErr);
    setPurposeError(purposeErr);
    setEstimatedSoldValueError(estValueErr);
    if (conditionErr || purposeErr || estValueErr) return;

    setSaving(true);

    let brandId = selectedBrandId;
    if (!brandId) {
      const brandResult = await createBrand({ name: brandInput.trim() });
      if (brandResult.error || !brandResult.data) {
        setSaving(false);
        setError('Could not create brand.');
        return;
      }
      brandId = brandResult.data.id;
      setBrands((prev) => [...prev, brandResult.data]);
    }

    // ── Create mode + Historical Import: use atomic RPC ───────────────────────
    if (!itemId && historicalImport) {
      const rpcResult = await createItemWithHistoricalImport({
        brandId:            brandId!,
        itemSubtypeId:      selectedSubtypeId,
        model:              model.trim(),
        serialNumber:       serialNumber.trim() || null,
        year:               year ? Number(year) : null,
        color:              color.trim() || null,
        condition:          condition || null,
        purposeId:          purposeId,
        estimatedSoldValue: estimatedSoldValue ? Number(estimatedSoldValue) : null,
        notes:              notes.trim() || null,
        acquisitionDate:    histAcquisitionDate,
        valueIn:            Number(histValueIn),
        historicalAcquisitionMethod: histAcquisitionMethod,
      });
      setSaving(false);
      if (rpcResult.error || !rpcResult.data) {
        setError(rpcResult.error ?? 'Could not create item with historical import.');
        return;
      }
      if (selectedTagIds.length > 0) {
        await setItemTags(rpcResult.data.item_id, selectedTagIds);
      }
      if (detailFieldsSupported && (detailPayload.weight_kg != null || detailPayload.description)) {
        await updateInventoryItem(rpcResult.data.item_id, { id: rpcResult.data.item_id, ...detailPayload });
      }
      // Standalone form: navigate to inventory
      if (!hideHeader) {
        router.push(backHref ?? '/inventory');
        return;
      }
      // Embedded form: fetch and return the created item
      const created = await import('@/lib/supabase').then((m) =>
        m.getInventoryItemById(rpcResult.data!.item_id),
      );
      if (onCreated && created.data) onCreated(created.data as any);
      // Reset form
      setBrandInput(''); setSelectedBrandId(null);
      setSelectedSubtypeId(null);
      setModel(''); setSerialNumber(''); setYear(''); setColor('');
      setCondition(''); setPurposeId(null); setEstimatedSoldValue(''); setNotes(''); setDescription(''); setWeightValue('');
      setConditionError(null); setPurposeError(null); setEstimatedSoldValueError(null);
      setHistoricalImport(false); setHistAcquisitionMethod('unknown'); setHistAcquisitionDate(''); setHistValueIn('');
      setSelectedTagIds([]);
      setSuccessMessage('Item saved.'); setError(null);
      return;
    }

    // ── Normal create / update path ───────────────────────────────────────────
    const payload: NewInventoryItem = {
      brand_id: brandId!,
      item_subtype_id: selectedSubtypeId,
      model: model.trim(),
      serial_number: serialNumber.trim() || null,
      year: year ? Number(year) : null,
      color: color.trim() || null,
      condition: condition || null,
      collection_type: null,
      purpose_id: purposeId,
      estimated_sold_value: estimatedSoldValue ? Number(estimatedSoldValue) : null,
      notes: notes.trim() || null,
      ...detailPayload,
      sold_date: existingItem?.sold_date ?? null,
      status: existingItem?.status ?? 'new',
    };

    // status/sold_date are lifecycle fields owned by the item_listings sync
    // trigger and the sale/trade RPCs, not by this form — they're only in
    // `payload` above because create mode needs a full NewInventoryItem.
    // Re-sending them on update would overwrite whatever the DB/trigger has
    // computed since `existingItem` was last fetched with a stale value
    // (e.g. a listing started earlier in this same visit, before Update
    // Item was clicked) — omit them so update() only ever touches the
    // fields this form actually edits.
    const { status: _status, sold_date: _soldDate, ...updatePayload } = payload;

    const result = itemId
      ? await updateInventoryItem(Number(itemId), { id: Number(itemId), ...updatePayload })
      : await createInventoryItem(payload);

    if (result.error || !result.data) {
      setSaving(false);
      setError('Could not save inventory item.');
      return;
    }

    // Save tags
    const savedItemId = (result.data as { id: number }).id;
    await setItemTags(savedItemId, selectedTagIds);

    // Upload any pending photos that were queued before the form was submitted
    if (itemId && photosRef.current?.hasPending()) {
      const { error: photoError } = await photosRef.current.uploadPending();
      if (photoError) {
        setSaving(false);
        setError(`Item saved but photo upload failed: ${photoError}`);
        return;
      }
      setShowPhotos(false);
    }

    // Save all pending platform listing changes (edit mode only — the Listings
    // section only renders once the item exists). One coordinated save: the
    // item update is not reported as successful if listings fail to save.
    if (itemId) {
      const { error: listingsError } = (await aiAssistantRef.current?.savePending()) ?? { error: null };
      if (listingsError) {
        setSaving(false);
        setError(`Item saved but listings failed to save: ${listingsError}`);
        return;
      }

      // Listing changes may have flipped owned<->listed via the DB sync
      // trigger — refetch so the status badge reflects the latest platform dates.
      const refreshed = await getInventoryItemById(Number(itemId));
      if (!refreshed.error && refreshed.data) setExistingItem(refreshed.data);
    }

    setSaving(false);

    // Standalone form: navigate back to the list with filters intact
    if (!hideHeader) {
      router.push(backHref ?? '/inventory');
      return;
    }

    // Embedded form (inside operation forms): notify parent and reset
    if (onCreated) onCreated(result.data);
    setBrandInput('');
    setSelectedBrandId(null);
    setSelectedSubtypeId(null);
    setModel('');
    setSerialNumber('');
    setYear('');
    setColor('');
    setCondition('');
    setPurposeId(null);
    setEstimatedSoldValue('');
    setNotes('');
    setDescription('');
    setWeightValue('');
    setConditionError(null);
    setPurposeError(null);
    setEstimatedSoldValueError(null);
    setHistoricalImport(false);
    setHistAcquisitionMethod('unknown');
    setHistAcquisitionDate('');
    setHistValueIn('');
    setSelectedTagIds([]);
    setSuccessMessage('Item saved.');
    setError(null);
  };

  const modelError = Boolean(error?.includes('Model'));
  const brandError = Boolean(error?.includes('Brand'));
  const saveLabel = saving ? 'Saving...' : itemId ? 'Update item' : 'Save item';
  const disabled = loading || saving;
  const brandCreateDisabled = !brandInput.trim() || !!existingBrand || disabled || creatingBrand;

  const parsedEstimated = estimatedSoldValue ? Number(estimatedSoldValue) : null;
  const {
    potentialReward,
    potentialROI: potentialRoi,
    realizedGain,
    realizedROI: realizedRoi,
  } = calculateItemProfitMetrics({
    valueIn,
    valueOut,
    estimatedSoldValue: parsedEstimated,
    totalExpenses: totalItemExpenses,
  });
  // "Copy Item Context" derived data — reuses everything this form already
  // loaded/computed (see src/lib/itemContext.ts for the actual formatting).
  const tagNames = useMemo(
    () => allTags.filter((t) => selectedTagIds.includes(t.id)).map((t) => t.name),
    [allTags, selectedTagIds],
  );
  const categoryName = useMemo(
    () => (selectedSubtype ? allCategories.find((c) => c.id === selectedSubtype.category_id)?.name ?? null : null),
    [selectedSubtype, allCategories],
  );
  const purposeName = useMemo(
    () => allPurposes.find((p) => p.id === purposeId)?.name ?? null,
    [allPurposes, purposeId],
  );
  // Async: listing cycles, price history, leads and the exit deal id are
  // loaded at click time (6 queries total, see itemContextData.ts) so the
  // snapshot is current.
  const getItemContextText = async (): Promise<string> => {
    if (!existingItem) return '';
    const history = await loadItemContextHistory(supabase, existingItem.id);
    return buildItemContext(existingItem, {
        brandName: brandInput.trim() || null,
        categoryName,
        typeName: selectedSubtype?.name ?? null,
        purposeName,
        tagNames,
        valueIn,
        valueOut,
        totalExpenses: totalItemExpenses,
        potentialReward,
        potentialRoi,
        realizedGain,
        realizedRoi,
        acquiredDate,
        exitDealId: history.exitDealId,
        listingCycles: history.listingCycles,
        leads: history.leads,
      });
  };

  const isOwned = existingItem?.status === 'owned' || existingItem?.status === 'listed';
  const isSoldOrTraded = existingItem?.status === 'sold' || existingItem?.status === 'traded';
  const showMetrics = !!itemId && !!existingItem && !hideSidebar;
  const fmt = (v: number | null) => (v != null ? `$${v.toFixed(2)}` : '—');
  const fmtPct = (v: number | null, gain?: number | null) =>
    v != null ? `${v.toFixed(1)}%` : gain != null ? 'N/A' : '—';
  const metricColor = (v: number | null) =>
    v == null ? 'text-slate-900 dark:text-slate-100' : v > 0 ? 'text-emerald-600' : v < 0 ? 'text-rose-600' : 'text-slate-900 dark:text-slate-100';

  const itemTitle = existingItem
    ? `${brandInput} ${existingItem.model}${existingItem.color ? ` — ${existingItem.color}` : ''}`
    : null;

  const inputClass = 'h-10 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm text-slate-900 outline-none transition focus:border-slate-400 focus:ring-2 focus:ring-slate-100 dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100 dark:focus:ring-slate-600';
  const errorInputClass = 'h-10 w-full rounded-xl border border-rose-300 bg-rose-50 px-3 text-sm text-slate-900 outline-none transition focus:border-rose-400 focus:ring-2 focus:ring-rose-100 dark:border-rose-700 dark:bg-rose-900/20 dark:text-slate-100 dark:focus:ring-rose-900/30';

  // Shared form fields used in both single-column and two-column layouts
  const formFields = (
    <div className="grid gap-5 sm:grid-cols-2">

      {/* Subtype */}
      <div className="space-y-1.5">
        <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">
          Type <span className="text-rose-500">*</span>
        </label>
        <select
          value={selectedSubtypeId ?? ''}
          onChange={(e) => setSelectedSubtypeId(Number(e.target.value))}
          disabled={disabled || activeSubtypes.length === 0}
          className={inputClass}
        >
          <option value="" disabled>Select Type</option>
          {activeSubtypes.map((s) => (
            <option key={s.id} value={s.id}>{s.name}</option>
          ))}
        </select>
      </div>

      {/* Brand */}
      <div className="space-y-1.5">
        <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">
          Brand <span className="text-rose-500">*</span>
        </label>
        <div className="flex gap-2">
          <div className="relative flex-1">
            <input
              value={brandInput}
              onChange={(e) => { setBrandInput(e.target.value); setShowBrandSuggestions(true); }}
              onFocus={() => setShowBrandSuggestions(true)}
              onBlur={() => window.setTimeout(() => setShowBrandSuggestions(false), 120)}
              disabled={disabled}
              placeholder="Search or add brand"
              className={`min-w-0 w-full rounded-xl border px-3 py-2 text-sm outline-none transition focus:ring-2 focus:ring-slate-100 dark:focus:ring-slate-600 ${
                brandError
                  ? 'border-rose-300 bg-rose-50 focus:border-rose-400 dark:border-rose-700 dark:bg-rose-900/20'
                  : 'border-slate-200 bg-white focus:border-slate-400 dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100'
              }`}
            />
            {brandSearchLoading && (
              <div className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-500 dark:text-slate-400">
                Searching...
              </div>
            )}
            {showBrandSuggestions && brandSuggestions.length > 0 && (
              <ul className="absolute left-0 right-0 z-20 mt-1 max-h-52 overflow-auto rounded-2xl border border-slate-200 bg-white text-sm shadow-lg dark:border-slate-600 dark:bg-slate-800">
                {brandSuggestions.map((brand) => (
                  <li
                    key={brand.id}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setBrandInput(brand.name);
                      setSelectedBrandId(brand.id);
                      setShowBrandSuggestions(false);
                    }}
                    className="cursor-pointer px-3 py-2 text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    {brand.name}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <button
            type="button"
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); handleCreateBrand(); }}
            disabled={brandCreateDisabled}
            className="inline-flex h-10 items-center justify-center rounded-xl bg-slate-950 px-4 text-sm font-medium text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-400 dark:bg-white dark:text-slate-900 dark:hover:bg-slate-100 dark:disabled:bg-slate-600 dark:disabled:text-slate-400"
          >
            {creatingBrand ? 'Creating...' : 'Create'}
          </button>
        </div>
      </div>

      {/* Model */}
      <div className="space-y-1.5 sm:col-span-2">
        <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">
          Model <span className="text-rose-500">*</span>
        </label>
        <input
          value={model}
          onChange={(e) => setModel(e.target.value)}
          disabled={disabled}
          placeholder="e.g. Stratocaster"
          className={`w-full rounded-xl border px-3 py-2 text-sm outline-none transition focus:ring-2 focus:ring-slate-100 dark:focus:ring-slate-600 ${
            modelError
              ? 'border-rose-300 bg-rose-50 text-slate-900 focus:border-rose-400 dark:border-rose-700 dark:bg-rose-900/20 dark:text-slate-100'
              : 'border-slate-200 bg-white text-slate-900 focus:border-slate-400 dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100'
          }`}
        />
      </div>

      {/* Year */}
      <div className="space-y-1.5">
        <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">Year</label>
        <input
          type="number"
          min="1900"
          max={new Date().getFullYear() + 1}
          value={year}
          onChange={(e) => setYear(e.target.value)}
          disabled={disabled}
          placeholder="e.g. 2023"
          className={inputClass}
        />
      </div>

      {/* Color */}
      <div className="space-y-1.5">
        <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">Color</label>
        <input
          value={color}
          onChange={(e) => setColor(e.target.value)}
          disabled={disabled}
          placeholder="e.g. Seafoam Green"
          className={inputClass}
        />
      </div>

      {/* Serial number */}
      <div className="space-y-1.5">
        <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">Serial number</label>
        <input
          value={serialNumber}
          onChange={(e) => setSerialNumber(e.target.value)}
          disabled={disabled}
          placeholder="e.g. MX22345678"
          className={inputClass}
        />
      </div>

      {/* Weight (stored in kg; entered in lb or kg) */}
      {detailFieldsSupported && (
        <div className="space-y-1.5">
          <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">Weight</label>
          <div className="flex gap-2">
            <input
              type="number"
              min="0"
              step="0.01"
              value={weightValue}
              onChange={(e) => setWeightValue(e.target.value)}
              disabled={disabled}
              placeholder={weightUnit === 'lb' ? 'e.g. 8.2' : 'e.g. 3.7'}
              className={inputClass}
              data-testid="item-weight"
            />
            <select
              value={weightUnit}
              onChange={(e) => {
                const next = e.target.value as WeightUnit;
                const n = Number(weightValue);
                if (weightValue.trim() && Number.isFinite(n) && n > 0 && next !== weightUnit) {
                  const kg = weightToKg(n, weightUnit);
                  setWeightValue(String(next === 'lb' ? kgToLb(kg) : kg));
                }
                setWeightUnit(next);
              }}
              disabled={disabled}
              className="h-10 w-20 shrink-0 rounded-xl border border-slate-200 bg-white px-2 text-sm text-slate-900 outline-none dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100"
              aria-label="Weight unit"
            >
              <option value="lb">lb</option>
              <option value="kg">kg</option>
            </select>
          </div>
          {weightValue.trim() && Number(weightValue) > 0 && (
            <p className="text-xs text-slate-500 dark:text-slate-400">{weightView(weightToKg(Number(weightValue), weightUnit))?.display}</p>
          )}
        </div>
      )}

      {/* Condition */}
      <div className="space-y-1.5">
        <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">
          Condition <span className="text-rose-500">*</span>
        </label>
        <select
          value={condition}
          onChange={(e) => { setCondition(e.target.value as Condition); setConditionError(null); }}
          disabled={disabled}
          className={conditionError ? errorInputClass : inputClass}
        >
          <option value="">Select Condition</option>
          {conditionOptions.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
        {conditionError && <p className="text-xs text-rose-600 dark:text-rose-400">{conditionError}</p>}
      </div>

      {/* Purpose */}
      <div className="space-y-1.5">
        <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">
          Purpose <span className="text-rose-500">*</span>
        </label>
        <select
          value={purposeId ?? ''}
          onChange={(e) => { setPurposeId(e.target.value ? Number(e.target.value) : null); setPurposeError(null); }}
          disabled={disabled}
          className={purposeError ? errorInputClass : inputClass}
        >
          <option value="">Select Purpose</option>
          {allPurposes.filter((p) => p.is_active || p.id === purposeId).map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
        {purposeError && <p className="text-xs text-rose-600 dark:text-rose-400">{purposeError}</p>}
      </div>

      {/* Estimated sold value */}
      <div className="space-y-1.5">
        <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">
          Estimated sold value <span className="text-rose-500">*</span>
        </label>
        <div className="relative">
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-slate-500 dark:text-slate-400">$</span>
          <input
            type="number"
            min="0"
            step="0.01"
            value={estimatedSoldValue}
            onChange={(e) => { setEstimatedSoldValue(e.target.value); setEstimatedSoldValueError(null); }}
            disabled={disabled}
            placeholder="0.00"
            className={estimatedSoldValueError
              ? 'h-10 w-full rounded-xl border border-rose-300 bg-rose-50 pl-7 pr-3 text-sm text-slate-900 outline-none transition focus:border-rose-400 focus:ring-2 focus:ring-rose-100 dark:border-rose-700 dark:bg-rose-900/20 dark:text-slate-100 dark:focus:ring-rose-900/30'
              : 'h-10 w-full rounded-xl border border-slate-200 bg-white pl-7 pr-3 text-sm text-slate-900 outline-none transition focus:border-slate-400 focus:ring-2 focus:ring-slate-100 dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100 dark:focus:ring-slate-600'}
          />
        </div>
        {estimatedSoldValueError
          ? <p className="text-xs text-rose-600 dark:text-rose-400">{estimatedSoldValueError}</p>
          : <p className="text-xs text-slate-500 dark:text-slate-400">Estimated values help track potential returns.</p>}
      </div>

      {/* Description — factual specs / what is included */}
      {detailFieldsSupported && (
        <div className="space-y-1.5 sm:col-span-2">
          <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">Description</label>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            disabled={disabled}
            placeholder="Specs and what is included, e.g. HSH, locking tremolo, original case"
            rows={3}
            maxLength={ITEM_DESCRIPTION_MAX}
            className="w-full resize-none rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-slate-400 focus:ring-2 focus:ring-slate-100 dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100 dark:focus:ring-slate-600"
            data-testid="item-description"
          />
        </div>
      )}

      {/* Notes */}
      <div className="space-y-1.5 sm:col-span-2">
        <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">Notes</label>
        <textarea
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          disabled={disabled}
          placeholder="Add any additional notes..."
          rows={3}
          className="w-full resize-none rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-slate-400 focus:ring-2 focus:ring-slate-100 dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100 dark:focus:ring-slate-600"
        />
      </div>

      {/* Tags */}
      <div className="space-y-1.5 sm:col-span-2">
        <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">Tags</label>
        <TagsSelector
          allTags={allTags}
          selectedTagIds={selectedTagIds}
          onChange={setSelectedTagIds}
          onTagCreated={(tag) => setAllTags((prev) => [...prev, tag].sort((a, b) => a.name.localeCompare(b.name)))}
          disabled={disabled}
        />
      </div>

      {/* ── Historical import ───────────────────────────────────────────────── */}

      {/* Create mode: checkbox + conditional fields */}
      {!itemId && (
        <div className="sm:col-span-2">
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-700 dark:bg-slate-800/50">
            <label className="flex cursor-pointer items-center gap-2.5">
              <input
                type="checkbox"
                id="historicalImport"
                checked={historicalImport}
                onChange={(e) => {
                  setHistoricalImport(e.target.checked);
                  if (e.target.checked) setHistAcquisitionMethod('unknown');
                }}
                disabled={disabled}
                className="h-4 w-4 cursor-pointer rounded border-slate-300 accent-slate-800 dark:border-slate-600"
              />
              <span className="text-sm font-medium text-slate-700 dark:text-slate-300">
                Historical import
              </span>
            </label>
            <p className="mt-1 pl-6 text-xs text-slate-500 dark:text-slate-400">
              Records acquisition date and cost without affecting cash balance.
            </p>

            {historicalImport && (
              <div className="mt-4 space-y-4">
                {/* Deal type — maps to deal_type server-side (see
                    create_item_with_historical_import): Purchase ->
                    'Historical Purchase', Trade -> 'Historical Trade',
                    Unknown -> 'Historical Import'. Never sent as the raw
                    stored string. */}
                <div className="space-y-1.5">
                  <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">
                    Deal type <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={histAcquisitionMethod}
                    onChange={(e) => setHistAcquisitionMethod(e.target.value as HistoricalAcquisitionMethod)}
                    disabled={disabled}
                    className={inputClass}
                  >
                    <option value="unknown">Unknown</option>
                    <option value="purchase">Purchase</option>
                    <option value="trade">Trade</option>
                  </select>
                </div>

                <div className="grid gap-4 sm:grid-cols-2">
                  {/* Acquisition date */}
                  <div className="space-y-1.5">
                    <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">
                      Acquisition date <span className="text-rose-500">*</span>
                    </label>
                    <input
                      type="date"
                      value={histAcquisitionDate}
                      onChange={(e) => setHistAcquisitionDate(e.target.value)}
                      disabled={disabled}
                      className={inputClass}
                    />
                  </div>

                  {/* Value in */}
                  <div className="space-y-1.5">
                    <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">
                      Value in <span className="text-rose-500">*</span>
                    </label>
                    <div className="relative">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-slate-500 dark:text-slate-400">$</span>
                      <input
                        type="number"
                        min="0.01"
                        step="0.01"
                        value={histValueIn}
                        onChange={(e) => setHistValueIn(e.target.value)}
                        disabled={disabled}
                        placeholder="0.00"
                        className="h-10 w-full rounded-xl border border-slate-200 bg-white pl-7 pr-3 text-sm text-slate-900 outline-none transition focus:border-slate-400 focus:ring-2 focus:ring-slate-100 dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100 dark:focus:ring-slate-600"
                      />
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Edit mode: show existing historical acquisition as read-only —
          Historical Import (method unknown) or a corrected Historical
          Purchase / Historical Trade (see
          correct_historical_import_operations.sql). Never routes into the
          normal Buy/Trade edit workflow — this box is purely informational. */}
      {itemId && existingHistImport && (
        <div className="sm:col-span-2">
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-700 dark:bg-slate-800/50">
            <p className="text-xs font-semibold uppercase tracking-[0.15em] text-slate-500 dark:text-slate-400">
              {existingHistImport.dealType}
            </p>
            <div className="mt-2 flex flex-wrap gap-6 text-sm">
              <div>
                <span className="text-slate-500 dark:text-slate-400">Acquired </span>
                <span className="font-medium text-slate-900 dark:text-slate-100">
                  {new Date(existingHistImport.deal_date + 'T12:00:00').toLocaleDateString('en-US', {
                    month: 'short', day: 'numeric', year: 'numeric',
                  })}
                </span>
              </div>
              <div>
                <span className="text-slate-500 dark:text-slate-400">Value in </span>
                <span className="font-medium text-slate-900 dark:text-slate-100">
                  ${existingHistImport.total_value.toLocaleString()}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  const formActionButtons = (
    <div className={`mt-6 ${hideHeader ? 'flex' : 'hidden lg:flex'} items-center gap-3`}>
      {/* Add image — only in edit mode */}
      {existingItem && (
        <button
          type="button"
          onClick={() => setShowPhotos(true)}
          className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 text-sm font-medium text-slate-700 transition hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-700 dark:text-slate-200 dark:hover:bg-slate-600"
        >
          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>
          </svg>
          Add image
        </button>
      )}
      <div className="ml-auto flex items-center gap-3">
        <button
          type="button"
          onClick={() => { if (onClose) { onClose(); return; } router.push(backHref ?? '/inventory'); }}
          className="inline-flex h-10 items-center justify-center rounded-xl border border-slate-200 bg-white px-6 text-sm font-medium text-slate-900 transition hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100 dark:hover:bg-slate-600"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={disabled}
          className="inline-flex h-10 items-center justify-center rounded-xl bg-slate-950 px-6 text-sm font-medium text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-400 dark:bg-white dark:text-slate-900 dark:hover:bg-slate-100 dark:disabled:bg-slate-600 dark:disabled:text-slate-400"
        >
          {saveLabel}
        </button>
      </div>
    </div>
  );

  return (
    <div className={hideHeader ? '' : 'min-h-screen bg-slate-50 dark:bg-slate-900'}>
      <div className={hideHeader ? '' : 'mx-auto max-w-4xl px-4 py-6 sm:px-6 lg:px-8'}>

        {/* Header */}
        {!hideHeader && (
          <div className="mb-6 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-700 dark:bg-slate-800">
            {itemId ? (
              <>
                <div className="flex items-center justify-between gap-4">
                  <Link
                    href={backHref ?? '/inventory'}
                    className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-500 transition hover:text-slate-900 dark:text-slate-400 dark:hover:text-white"
                  >
                    <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M19 12H5M12 19l-7-7 7-7"/>
                    </svg>
                    {backLabel}
                  </Link>
                  {existingItem && (
                    <span className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold ${statusClasses[existingItem.status] ?? 'bg-slate-100 text-slate-800 dark:bg-slate-700 dark:text-slate-200'}`}>
                      {existingItem.status}
                    </span>
                  )}
                </div>
                <div className="mt-4">
                  <p className="text-xs uppercase tracking-[0.35em] text-slate-500 dark:text-slate-400">Inventory</p>
                  <h1 className="mt-1 text-3xl font-semibold tracking-tight text-slate-950 dark:text-white">
                    {itemTitle ?? 'Update item'}
                  </h1>
                </div>
              </>
            ) : (
              <>
                <p className="text-xs uppercase tracking-[0.35em] text-slate-500 dark:text-slate-400">Inventory</p>
                <h1 className="mt-2 text-3xl font-semibold tracking-tight text-slate-950 dark:text-white">
                  Add inventory item
                </h1>
              </>
            )}
          </div>
        )}

        {loading && (
          <div className="mb-4 rounded-2xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
            Loading...
          </div>
        )}

        {/* Edit mode: two-column layout on desktop (sticky photo panel + form) */}
        {itemId && !hideHeader ? (
          <div className="lg:flex lg:items-start lg:gap-6">

            {/* Left: sticky photo panel with summary + metrics */}
            <div className="mb-6 lg:mb-0 lg:w-72 lg:shrink-0 lg:sticky lg:top-6">
              <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm dark:border-slate-700 dark:bg-slate-800">
                {/* Photo: 16:9 on mobile, square on desktop */}
                <div className="relative aspect-square w-full bg-slate-100 dark:bg-slate-700">
                  {mainPhotoUrl ? (
                    <Image
                      src={mainPhotoUrl}
                      alt={itemTitle ?? 'Item photo'}
                      fill
                      className="object-cover"
                      sizes="(max-width: 1024px) 100vw, 288px"
                      unoptimized
                    />
                  ) : (
                    <div className="absolute inset-0 flex items-center justify-center">
                      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-12 w-12 text-slate-300 dark:text-slate-600">
                        <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/>
                      </svg>
                    </div>
                  )}
                </div>

                {/* Item summary */}
                {existingItem && (
                  <div className="p-4">
                    <p className="text-xs uppercase tracking-[0.2em] text-slate-500 dark:text-slate-400">
                      {selectedSubtype?.name ?? '—'}
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${statusClasses[existingItem.status] ?? 'bg-slate-100 text-slate-800 dark:bg-slate-700 dark:text-slate-200'}`}>
                        {existingItem.status}
                      </span>
                    </div>
                    <p className="mt-1 text-base font-semibold leading-snug text-slate-900 dark:text-white">
                      {itemTitle}
                    </p>
                    {(existingItem.year || existingItem.color) && (
                      <p className="mt-0.5 text-sm text-slate-500 dark:text-slate-400">
                        {[existingItem.year, existingItem.color].filter(Boolean).join(' · ')}
                      </p>
                    )}

                    {/* Metrics */}
                    {showMetrics && (
                      <div className="mt-4 border-t border-slate-100 pt-4 dark:border-slate-700">
                        <div className="space-y-3">
                          <div>
                            <p className="text-xs text-slate-500 dark:text-slate-400">Value In</p>
                            <p className="mt-0.5 text-lg font-semibold text-slate-900 dark:text-slate-100">{fmt(valueIn)}</p>
                          </div>
                          {isOwned && (
                            <>
                              <div>
                                <p className="text-xs text-slate-500 dark:text-slate-400">Est. Sold</p>
                                <p className="mt-0.5 text-lg font-semibold text-slate-900 dark:text-slate-100">{fmt(parsedEstimated)}</p>
                              </div>
                              {totalItemExpenses > 0 && (
                                <div>
                                  <p className="text-xs text-slate-500 dark:text-slate-400">Expenses</p>
                                  <p className="mt-0.5 text-lg font-semibold text-rose-600 dark:text-rose-400">−{fmt(totalItemExpenses)}</p>
                                </div>
                              )}
                              <div>
                                <p className="text-xs text-slate-500 dark:text-slate-400">Est. Profit</p>
                                <p className={`mt-0.5 text-lg font-semibold ${metricColor(potentialReward)}`}>{fmt(potentialReward)}</p>
                              </div>
                              <div>
                                <p className="text-xs text-slate-500 dark:text-slate-400">Est. ROI</p>
                                <p className={`mt-0.5 text-lg font-semibold ${metricColor(potentialRoi)}`}>{fmtPct(potentialRoi, potentialReward)}</p>
                              </div>
                            </>
                          )}
                          {isSoldOrTraded && (
                            <>
                              <div>
                                <p className="text-xs text-slate-500 dark:text-slate-400">Value Out</p>
                                <p className="mt-0.5 text-lg font-semibold text-slate-900 dark:text-slate-100">{fmt(valueOut)}</p>
                              </div>
                              {totalItemExpenses > 0 && (
                                <div>
                                  <p className="text-xs text-slate-500 dark:text-slate-400">Expenses</p>
                                  <p className="mt-0.5 text-lg font-semibold text-rose-600 dark:text-rose-400">−{fmt(totalItemExpenses)}</p>
                                </div>
                              )}
                              <div>
                                <p className="text-xs text-slate-500 dark:text-slate-400">Realized Profit</p>
                                <p className={`mt-0.5 text-lg font-semibold ${metricColor(realizedGain)}`}>{fmt(realizedGain)}</p>
                              </div>
                              <div>
                                <p className="text-xs text-slate-500 dark:text-slate-400">Realized ROI</p>
                                <p className={`mt-0.5 text-lg font-semibold ${metricColor(realizedRoi)}`}>{fmtPct(realizedRoi, realizedGain)}</p>
                              </div>
                              {existingItem.sold_date && (
                                <div>
                                  <p className="text-xs text-slate-500 dark:text-slate-400">Sold</p>
                                  <p className="mt-0.5 text-sm font-medium text-slate-900 dark:text-slate-100">
                                    {new Date(existingItem.sold_date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                                  </p>
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    )}

                    {/* Copy Item Context + View Chain — bottom of summary card */}
                    <div className="mt-4 flex flex-wrap items-start justify-between gap-3 border-t border-slate-100 pt-4 dark:border-slate-700">
                      <CopyItemContextButton getText={getItemContextText} />
                      <Link
                        href={`/inventory/${itemId}/chain`}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-sm font-medium text-white transition hover:bg-slate-700 dark:bg-white dark:text-slate-900 dark:hover:bg-slate-200"
                      >
                        View Deal Chain
                        <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/>
                        </svg>
                      </Link>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Right: form fields + photo management */}
            <div className="min-w-0 flex-1 space-y-6">
              <form onSubmit={handleSubmit} aria-busy={disabled}>
                {openDraft && existingItem?.status === 'new' && (
                  <div className="mb-4 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-300" data-testid="item-draft-notice">
                    Incoming item of{' '}
                    <Link href={`/operations/drafts/${openDraft.id}`} className="font-semibold underline">Draft {openDraft.type} #{openDraft.id}</Link>
                    {' '}— not acquired yet. You can save photos and details now; type, condition, purpose and estimated sold value are required to finalize the draft.
                  </div>
                )}
                <div ref={formCardRef} className="scroll-mt-4 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-700 dark:bg-slate-800">
                  {formFields}
                  {error && (
                    <div className="mt-5 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700">
                      {error}
                    </div>
                  )}
                  {successMessage && (
                    <div className="mt-5 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-700">
                      {successMessage}
                    </div>
                  )}
                  {formActionButtons}
                </div>
              </form>

              {/* Always-present wrapper so photosWrapperRef is stable for scroll targeting */}
              <div ref={photosWrapperRef} className="scroll-mt-4">
                {showPhotos && (
                  <ItemPhotos
                    ref={photosRef}
                    itemId={Number(itemId)}
                    onMainPhotoChange={setMainPhotoUrl}
                    onClose={() => {
                      console.log('[scroll] close button clicked, hiding photos');
                      setShowPhotos(false);
                    }}
                  />
                )}
              </div>

              {existingItem && (
                <AiAssistantCard
                  ref={aiAssistantRef}
                  itemId={Number(itemId)}
                  itemLabel={`${brandInput} ${model}`.trim()}
                  acquiredDate={acquiredDate}
                  onListingStatusChange={handleListingStatusChange}
                />
              )}
            </div>
          </div>
        ) : (
          /* Create mode or embedded in operation forms: single-column */
          <form onSubmit={handleSubmit} aria-busy={disabled}>
            <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-700 dark:bg-slate-800">
              {formFields}
              {error && (
                <div className="mt-5 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700">
                  {error}
                </div>
              )}
              {successMessage && (
                <div className="mt-5 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-700">
                  {successMessage}
                </div>
              )}
              {formActionButtons}
            </div>
          </form>
        )}

        {/* Mobile sticky footer */}
        {!hideHeader && (
          <div className="fixed inset-x-0 bottom-0 z-30 border-t border-slate-200 bg-white/95 p-4 backdrop-blur-sm lg:hidden dark:border-slate-700 dark:bg-slate-900/95">
            <div className="mx-auto flex max-w-4xl items-center gap-3">
              <button
                type="button"
                onClick={() => router.push(backHref ?? '/inventory')}
                className="flex-1 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm font-medium text-slate-900 transition hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
              >
                Cancel
              </button>
              {/* Add image — edit mode only */}
              {existingItem && (
                <button
                  type="button"
                  onClick={() => setShowPhotos(true)}
                  aria-label="Add image"
                  className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-700 transition hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>
                  </svg>
                </button>
              )}
              <button
                type="submit"
                onClick={() => document.querySelector('form')?.requestSubmit()}
                disabled={disabled}
                className="flex-1 rounded-xl bg-slate-950 px-4 py-3 text-sm font-medium text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-400 dark:bg-white dark:text-slate-900 dark:hover:bg-slate-100 dark:disabled:bg-slate-600 dark:disabled:text-slate-400"
              >
                {saveLabel}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
