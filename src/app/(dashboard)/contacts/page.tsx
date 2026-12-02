'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import Link from 'next/link';
import { createClient } from '@/lib/supabase/client';
import { toast } from 'sonner';
import type {
  Contact,
  Tag,
  ContactTag,
  CustomField,
  ContactWithDeliveryMeta,
  LastMessageStatusFilter,
  LastMessageStatusValue,
} from '@/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Search,
  Plus,
  Upload,
  MoreHorizontal,
  Pencil,
  Trash2,
  Loader2,
  Users,
  ChevronLeft,
  ChevronRight,
  SlidersHorizontal,
  Filter,
  X,
  Tag as TagIcon,
  Megaphone,
} from 'lucide-react';
import { ContactForm } from '@/components/contacts/contact-form';
import { ContactDetailView } from '@/components/contacts/contact-detail-view';
import { ImportModal } from '@/components/contacts/import-modal';
import { CustomFieldsManager } from '@/components/contacts/custom-fields-manager';
import { BulkEditDialog } from '@/components/contacts/bulk-edit-dialog';
import { BulkTagsDialog } from '@/components/contacts/bulk-tags-dialog';
import type { BulkTargetSpec } from '@/lib/contacts/bulk-update';
import { useCan } from '@/hooks/use-can';
import { GatedButton } from '@/components/ui/gated-button';
import { useTranslations } from 'next-intl';

const PAGE_SIZE_OPTIONS = [25, 50, 100] as const;
const STATUS_FILTER_OPTIONS: readonly LastMessageStatusFilter[] = [
  'pending',
  'sent',
  'delivered',
  'read',
  'replied',
  'failed',
  'none',
];

interface BroadcastOption {
  id: string;
  name: string;
  template_name: string;
}

export default function ContactsPage() {
  const t = useTranslations('Contacts.page');
  const tGate = useTranslations('GatedButton');
  const supabase = createClient();
  const canEdit = useCan('send-messages');
  const canEditSettings = useCan('edit-settings');

  const [contacts, setContacts] = useState<ContactWithDeliveryMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState<number>(25);
  const [totalCount, setTotalCount] = useState(0);
  // Tag filter — contacts shown must have ANY of these tags (OR).
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  // Combined Broadcast + Last Message Send Status filters
  const [broadcasts, setBroadcasts] = useState<BroadcastOption[]>([]);
  const [selectedBroadcastId, setSelectedBroadcastId] = useState<string>('');
  const [selectedMessageStatus, setSelectedMessageStatus] = useState<
    LastMessageStatusFilter | ''
  >('');

  // Modals
  const [formOpen, setFormOpen] = useState(false);
  const [editContact, setEditContact] = useState<Contact | null>(null);
  const [editContactTags, setEditContactTags] = useState<ContactTag[]>([]);
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailContactId, setDetailContactId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [customFieldsOpen, setCustomFieldsOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Contact | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Bulk selection (supports page-level row picks or all contacts matching current filters)
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selectAllMatching, setSelectAllMatching] = useState(false);
  const [excludedMatching, setExcludedMatching] = useState<Set<string>>(
    new Set()
  );
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkEditOpen, setBulkEditOpen] = useState(false);
  const [bulkTagsOpen, setBulkTagsOpen] = useState(false);

  // All tags & custom fields for display and bulk editing
  const [tagsMap, setTagsMap] = useState<Record<string, Tag>>({});
  const [customFields, setCustomFields] = useState<CustomField[]>([]);

  // Guards against out-of-order fetch responses: each fetchContacts run
  // claims a sequence number and only the latest is allowed to commit its
  // results. Without this, rapidly toggling tag filters could let a slower
  // earlier request resolve last and render stale rows.
  const fetchSeq = useRef(0);
  const lastFilterKeyRef = useRef<string | null>(null);
  const selectAllMatchingRef = useRef(false);
  selectAllMatchingRef.current = selectAllMatching;

  const fetchTags = useCallback(async () => {
    const { data } = await supabase.from('tags').select('*');
    if (data) {
      const map: Record<string, Tag> = {};
      data.forEach((t) => (map[t.id] = t));
      setTagsMap(map);
      // Drop any filter selections whose tag no longer exists (e.g. a tag
      // deleted elsewhere) so it can't linger invisibly in the query.
      setSelectedTagIds((prev) => {
        const pruned = prev.filter((id) => map[id]);
        return pruned.length === prev.length ? prev : pruned;
      });
    }
  }, [supabase]);

  const fetchCustomFields = useCallback(async () => {
    const { data } = await supabase
      .from('custom_fields')
      .select('*')
      .order('created_at', { ascending: true });
    if (data) {
      setCustomFields(data as CustomField[]);
    }
  }, [supabase]);

  const fetchBroadcasts = useCallback(async () => {
    const { data } = await supabase
      .from('broadcasts')
      .select('id, name, template_name')
      .order('created_at', { ascending: false });
    if (data) {
      setBroadcasts(data as BroadcastOption[]);
    }
  }, [supabase]);

  const clearSelection = useCallback(() => {
    setSelected(new Set());
    setSelectAllMatching(false);
    setExcludedMatching(new Set());
  }, []);

  const fetchContacts = useCallback(async () => {
    const seq = ++fetchSeq.current;
    setLoading(true);

    const filterKey = `${search.trim()}::${selectedTagIds.join(',')}::${selectedBroadcastId}::${selectedMessageStatus}`;
    if (
      lastFilterKeyRef.current !== null &&
      lastFilterKeyRef.current !== filterKey
    ) {
      setSelected(new Set());
      setSelectAllMatching(false);
      setExcludedMatching(new Set());
    } else if (!selectAllMatchingRef.current) {
      // Keep page-scoped selection aligned with visible rows unless user opted into all-matching mode
      setSelected(new Set());
    }
    lastFilterKeyRef.current = filterKey;

    try {
      const response = await fetch('/api/contacts/list', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          page,
          pageSize,
          search: search.trim() || undefined,
          tagIds: selectedTagIds.length > 0 ? selectedTagIds : undefined,
          broadcastId: selectedBroadcastId || undefined,
          lastMessageStatus: selectedMessageStatus || undefined,
        }),
      });
      if (seq !== fetchSeq.current) return;

      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
        contacts?: ContactWithDeliveryMeta[];
        totalCount?: number;
        page?: number;
      };
      if (!response.ok) {
        throw new Error(body.error ?? t('toastFailedLoad'));
      }

      const nextCount = body.totalCount ?? 0;
      const nextPage = body.page ?? page;
      setTotalCount(nextCount);
      if (nextPage !== page) {
        setPage(nextPage);
        return;
      }

      setContacts(body.contacts ?? []);
    } catch {
      if (seq !== fetchSeq.current) return;
      toast.error(t('toastFailedLoad'));
    } finally {
      if (seq === fetchSeq.current) {
        setLoading(false);
      }
    }
  }, [
    page,
    pageSize,
    search,
    selectedTagIds,
    selectedBroadcastId,
    selectedMessageStatus,
    t,
  ]);

  // Load-once-on-mount-ish data fetches. Each setter inside runs
  // inside an async promise completion (Supabase await), not
  // synchronously in the effect body, so the cascade the lint rule
  // warns about doesn't apply here.
  useEffect(() => {
    selectAllMatchingRef.current = selectAllMatching;
  }, [selectAllMatching]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchTags();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchCustomFields();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchBroadcasts();
  }, [fetchTags, fetchCustomFields, fetchBroadcasts]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchContacts();
  }, [fetchContacts]);

  function openAddForm() {
    setEditContact(null);
    setEditContactTags([]);
    setFormOpen(true);
  }

  async function openEditForm(contact: Contact) {
    const { data } = await supabase
      .from('contact_tags')
      .select('*')
      .eq('contact_id', contact.id);
    setEditContact(contact);
    setEditContactTags(data ?? []);
    setFormOpen(true);
  }

  function openDetail(contactId: string) {
    setDetailContactId(contactId);
    setDetailOpen(true);
  }

  function confirmDelete(contact: Contact) {
    setDeleteTarget(contact);
    setDeleteConfirmOpen(true);
  }

  async function handleDelete() {
    if (!deleteTarget) return;
    setDeleting(true);

    const { error } = await supabase
      .from('contacts')
      .delete()
      .eq('id', deleteTarget.id);

    if (error) {
      toast.error(t('toastFailedDelete'));
    } else {
      toast.success(t('toastDeleted'));
      fetchContacts();
    }

    setDeleting(false);
    setDeleteConfirmOpen(false);
    setDeleteTarget(null);
  }

  const isRowSelected = (id: string) =>
    selectAllMatching ? !excludedMatching.has(id) : selected.has(id);

  const allOnPageSelected =
    contacts.length > 0 && contacts.every((c) => isRowSelected(c.id));
  const someOnPageSelected = contacts.some((c) => isRowSelected(c.id));

  const effectiveSelectedCount = selectAllMatching
    ? Math.max(0, totalCount - excludedMatching.size)
    : selected.size;

  const bulkTarget: BulkTargetSpec = selectAllMatching
    ? {
        mode: 'filter',
        filter: {
          search: search.trim() || undefined,
          tagIds: selectedTagIds.length > 0 ? selectedTagIds : undefined,
          broadcastId: selectedBroadcastId || undefined,
          lastMessageStatus: selectedMessageStatus || undefined,
        },
        excludedIds:
          excludedMatching.size > 0 ? Array.from(excludedMatching) : undefined,
      }
    : {
        mode: 'ids',
        ids: Array.from(selected),
      };

  function toggleSelectAll() {
    if (selectAllMatching) {
      if (allOnPageSelected) {
        clearSelection();
      } else {
        setExcludedMatching((prev) => {
          const next = new Set(prev);
          contacts.forEach((c) => next.delete(c.id));
          return next;
        });
      }
      return;
    }

    setSelected((prev) => {
      const next = new Set(prev);
      if (allOnPageSelected) {
        contacts.forEach((c) => next.delete(c.id));
      } else {
        contacts.forEach((c) => next.add(c.id));
      }
      return next;
    });
  }

  function toggleSelect(id: string) {
    if (selectAllMatching) {
      setExcludedMatching((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
      return;
    }

    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function handleBulkCompleted() {
    clearSelection();
    fetchContacts();
  }

  async function handleBulkDelete() {
    if (effectiveSelectedCount === 0) return;
    setDeleting(true);

    try {
      const response = await fetch('/api/contacts/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'delete',
          target: bulkTarget,
        }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
        deletedCount?: number;
      };
      if (!response.ok) {
        throw new Error(body.error ?? t('toastBulkFailedDelete'));
      }
      toast.success(
        t('toastBulkDeleted', {
          count: body.deletedCount ?? effectiveSelectedCount,
        })
      );
      clearSelection();
      fetchContacts();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : t('toastBulkFailedDelete')
      );
    }

    setDeleting(false);
    setBulkDeleteOpen(false);
  }

  const totalPages = Math.ceil(totalCount / pageSize);
  const hasNext = page < totalPages - 1;
  const hasPrev = page > 0;

  // Filter helpers. Every change resets to page 0 — the result set
  // shrinks/grows so page N may no longer be valid.
  const allTags = Object.values(tagsMap).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  const selectedBroadcast = broadcasts.find(
    (b) => b.id === selectedBroadcastId
  );
  const hasActiveFilters =
    search.trim().length > 0 ||
    selectedTagIds.length > 0 ||
    selectedBroadcastId.length > 0 ||
    selectedMessageStatus.length > 0;

  function toggleTagFilter(tagId: string) {
    setSelectedTagIds((prev) =>
      prev.includes(tagId)
        ? prev.filter((id) => id !== tagId)
        : [...prev, tagId]
    );
    setPage(0);
  }

  function clearTagFilters() {
    setSelectedTagIds([]);
    setPage(0);
  }

  function clearAllFilters() {
    setSelectedTagIds([]);
    setSelectedBroadcastId('');
    setSelectedMessageStatus('');
    setPage(0);
  }

  function statusLabel(status: LastMessageStatusFilter | LastMessageStatusValue): string {
    switch (status) {
      case 'pending':
      case 'sending':
        return t('messageStatusLabels.pending');
      case 'sent':
        return t('messageStatusLabels.sent');
      case 'delivered':
        return t('messageStatusLabels.delivered');
      case 'read':
        return t('messageStatusLabels.read');
      case 'replied':
        return t('messageStatusLabels.replied');
      case 'failed':
        return t('messageStatusLabels.failed');
      case 'none':
        return t('messageStatusLabels.none');
    }
  }

  function statusBadgeClasses(status: LastMessageStatusValue): string {
    switch (status) {
      case 'pending':
      case 'sending':
        return 'bg-muted text-muted-foreground';
      case 'sent':
        return 'bg-sky-500/15 text-sky-600 dark:text-sky-400';
      case 'delivered':
        return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400';
      case 'read':
        return 'bg-teal-500/15 text-teal-700 dark:text-teal-300';
      case 'replied':
        return 'bg-primary/15 text-primary';
      case 'failed':
        return 'bg-destructive/15 text-destructive';
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-foreground">{t('title')}</h1>
          <p className="text-sm text-muted-foreground mt-1">
            {totalCount > 0 ? t('subtitle', { count: totalCount }) : t('subtitleZero')}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canEditSettings && (
            <Button
              variant="outline"
              onClick={() => setCustomFieldsOpen(true)}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              <SlidersHorizontal className="size-4" />
              {t('customFieldsBtn')}
            </Button>
          )}
          <GatedButton
            variant="outline"
            canAct={canEdit}
            gateReason={tGate('reasons.addOrImportContacts')}
            onClick={() => setImportOpen(true)}
            className="border-border text-muted-foreground hover:bg-muted"
          >
            <Upload className="size-4" />
            {t('importBtn')}
          </GatedButton>
          <GatedButton
            canAct={canEdit}
            gateReason={tGate('reasons.addOrImportContacts')}
            onClick={openAddForm}
            className="bg-primary hover:bg-primary/90 text-primary-foreground"
          >
            <Plus className="size-4" />
            {t('addContactBtn')}
          </GatedButton>
        </div>
      </div>

      {/* Search + combined filters + page size */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                // Reset pagination when the query changes — the result
                // set shrinks/grows, page N may no longer be valid.
                setPage(0);
              }}
              placeholder={t('searchPlaceholder')}
              className="pl-8 bg-card border-border text-foreground placeholder:text-muted-foreground"
            />
          </div>

          <Popover>
            <PopoverTrigger
              render={
                <Button
                  variant="outline"
                  className="border-border text-muted-foreground hover:bg-muted shrink-0"
                />
              }
            >
              <Filter className="size-4" />
              {t('filterByTags')}
              {selectedTagIds.length > 0 && (
                <span className="ml-1 inline-flex items-center justify-center rounded-full bg-primary px-1.5 text-[10px] font-semibold text-primary-foreground">
                  {selectedTagIds.length}
                </span>
              )}
            </PopoverTrigger>
            <PopoverContent align="start" className="w-64 p-0">
              <div className="flex items-center justify-between px-3 py-2 border-b border-border">
                <span className="text-sm font-medium text-popover-foreground">
                  {t('filterByTags')}
                </span>
                {selectedTagIds.length > 0 && (
                  <button
                    onClick={clearTagFilters}
                    className="text-xs text-muted-foreground hover:text-foreground"
                  >
                    {t('clearAll')}
                  </button>
                )}
              </div>
              {allTags.length === 0 ? (
                <p className="px-3 py-4 text-sm text-muted-foreground text-center">
                  {t('noTagsYet')}
                </p>
              ) : (
                <div className="max-h-64 overflow-y-auto py-1">
                  {allTags.map((tag) => (
                    <label
                      key={tag.id}
                      className="flex items-center gap-2.5 px-3 py-1.5 cursor-pointer hover:bg-muted/50"
                    >
                      <Checkbox
                        checked={selectedTagIds.includes(tag.id)}
                        onCheckedChange={() => toggleTagFilter(tag.id)}
                        aria-label={t('filterByTag', { name: tag.name })}
                      />
                      <span
                        className="size-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: tag.color }}
                      />
                      <span className="text-sm text-popover-foreground truncate">
                        {tag.name}
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </PopoverContent>
          </Popover>

          <Select
            value={selectedBroadcastId || 'all'}
            onValueChange={(val) => {
              const next = val === 'all' || !val ? '' : val;
              setSelectedBroadcastId(next);
              setPage(0);
            }}
          >
            <SelectTrigger className="w-48 bg-card border-border text-foreground">
              <Megaphone className="size-3.5 text-muted-foreground shrink-0" />
              <SelectValue>
                {selectedBroadcast ? selectedBroadcast.name : t('allBroadcasts')}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('allBroadcasts')}</SelectItem>
              {broadcasts.map((b) => (
                <SelectItem key={b.id} value={b.id}>
                  {b.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select
            value={selectedMessageStatus || 'all'}
            onValueChange={(val) => {
              const next =
                val === 'all' || !val ? '' : (val as LastMessageStatusFilter);
              setSelectedMessageStatus(next);
              setPage(0);
            }}
          >
            <SelectTrigger className="w-44 bg-card border-border text-foreground">
              <SelectValue>
                {selectedMessageStatus
                  ? statusLabel(selectedMessageStatus)
                  : t('allLastStatuses')}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('allLastStatuses')}</SelectItem>
              {STATUS_FILTER_OPTIONS.map((statusOpt) => (
                <SelectItem key={statusOpt} value={statusOpt}>
                  {statusLabel(statusOpt)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select
            value={String(pageSize)}
            onValueChange={(val) => {
              const parsed = Number(val);
              if (parsed === 25 || parsed === 50 || parsed === 100) {
                setPageSize(parsed);
                setPage(0);
              }
            }}
          >
            <SelectTrigger
              className="w-36 bg-card border-border text-foreground"
              aria-label={t('rowsPerPageLabel')}
            >
              <SelectValue>{t('perPageOption', { count: pageSize })}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {PAGE_SIZE_OPTIONS.map((size) => (
                <SelectItem key={size} value={String(size)}>
                  {t('perPageOption', { count: size })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {contacts.length > 0 && !selectAllMatching && (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setSelectAllMatching(true);
                setExcludedMatching(new Set());
              }}
              className="border-border text-muted-foreground hover:bg-muted shrink-0"
            >
              {t('selectAllMatching', { count: totalCount })}
            </Button>
          )}
        </div>

        {/* Active filter chips */}
        {(selectedTagIds.length > 0 ||
          selectedBroadcastId ||
          selectedMessageStatus) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {selectedTagIds.map((id) => {
              const tag = tagsMap[id];
              if (!tag) return null;
              return (
                <span
                  key={id}
                  className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                  style={{
                    backgroundColor: tag.color + '20',
                    color: tag.color,
                  }}
                >
                  {tag.name}
                  <button
                    onClick={() => toggleTagFilter(id)}
                    aria-label={t('removeTagFilter', { name: tag.name })}
                    className="hover:opacity-70"
                  >
                    <X className="size-3" />
                  </button>
                </span>
              );
            })}
            {selectedBroadcast && (
              <span className="inline-flex items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary">
                <Megaphone className="size-3" />
                {selectedBroadcast.name}
                <button
                  onClick={() => {
                    setSelectedBroadcastId('');
                    setPage(0);
                  }}
                  aria-label={t('removeBroadcastFilter')}
                  className="hover:opacity-70"
                >
                  <X className="size-3" />
                </button>
              </span>
            )}
            {selectedMessageStatus && (
              <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground">
                {t('statusChipPrefix', {
                  status: statusLabel(selectedMessageStatus),
                })}
                <button
                  onClick={() => {
                    setSelectedMessageStatus('');
                    setPage(0);
                  }}
                  aria-label={t('removeStatusFilter')}
                  className="hover:opacity-70"
                >
                  <X className="size-3" />
                </button>
              </span>
            )}
            <button
              onClick={clearAllFilters}
              className="text-xs text-muted-foreground hover:text-foreground px-1"
            >
              {t('clearAll')}
            </button>
          </div>
        )}
      </div>

      {/* Sticky bulk action bar */}
      {effectiveSelectedCount > 0 && (
        <div className="sticky top-2 z-20 flex flex-col gap-2 rounded-lg border border-border bg-card/95 px-4 py-2.5 shadow-md backdrop-blur sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-2 text-sm text-foreground">
            <span className="font-medium">
              {selectAllMatching
                ? t('allMatchingSelectedCount', { count: effectiveSelectedCount })
                : t('selectedCount', { count: effectiveSelectedCount })}
            </span>
            {!selectAllMatching &&
              allOnPageSelected &&
              totalCount > contacts.length && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectAllMatching(true);
                    setExcludedMatching(new Set());
                  }}
                  className="text-xs font-medium text-primary hover:underline"
                >
                  {t('selectAllMatching', { count: totalCount })}
                </button>
              )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <GatedButton
              variant="outline"
              size="sm"
              canAct={canEdit}
              gateReason={tGate('reasons.editContacts')}
              onClick={() => setBulkEditOpen(true)}
            >
              <Pencil className="size-3.5" />
              {t('bulkEditBtn')}
            </GatedButton>
            <GatedButton
              variant="outline"
              size="sm"
              canAct={canEdit}
              gateReason={tGate('reasons.editContacts')}
              onClick={() => setBulkTagsOpen(true)}
            >
              <TagIcon className="size-3.5" />
              {t('bulkTagsBtn')}
            </GatedButton>
            <Button
              variant="ghost"
              size="sm"
              onClick={clearSelection}
              className="text-muted-foreground hover:text-foreground"
            >
              {t('clearSelection')}
            </Button>
            <GatedButton
              variant="destructive"
              size="sm"
              canAct={canEdit}
              gateReason={tGate('reasons.deleteContacts')}
              onClick={() => setBulkDeleteOpen(true)}
            >
              <Trash2 className="size-4" />
              {t('deleteSelected')}
            </GatedButton>
          </div>
        </div>
      )}

      {/* Table */}
      <div className="rounded-lg border border-border overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow className="border-border hover:bg-transparent">
              <TableHead className="w-10">
                <Checkbox
                  checked={allOnPageSelected}
                  indeterminate={!allOnPageSelected && someOnPageSelected}
                  onCheckedChange={toggleSelectAll}
                  disabled={contacts.length === 0}
                  aria-label={t('selectAllOnPage')}
                />
              </TableHead>
              <TableHead className="text-muted-foreground">{t('tableColumns.name')}</TableHead>
              <TableHead className="text-muted-foreground">{t('tableColumns.phone')}</TableHead>
              <TableHead className="text-muted-foreground hidden md:table-cell">{t('tableColumns.email')}</TableHead>
              <TableHead className="text-muted-foreground hidden xl:table-cell">{t('tableColumns.company')}</TableHead>
              <TableHead className="text-muted-foreground hidden md:table-cell">{t('tableColumns.tags')}</TableHead>
              <TableHead className="text-muted-foreground hidden md:table-cell">{t('tableColumns.lastBroadcast')}</TableHead>
              <TableHead className="text-muted-foreground">{t('tableColumns.lastMessageStatus')}</TableHead>
              <TableHead className="text-muted-foreground hidden xl:table-cell">{t('tableColumns.createdAt')}</TableHead>
              <TableHead className="text-muted-foreground w-12" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow className="border-border">
                <TableCell colSpan={10} className="text-center py-12">
                  <div className="flex flex-col items-center gap-2">
                    <Loader2 className="size-6 animate-spin text-primary" />
                    <p className="text-sm text-muted-foreground">{t('loading')}</p>
                  </div>
                </TableCell>
              </TableRow>
            ) : contacts.length === 0 ? (
              <TableRow className="border-border">
                <TableCell colSpan={10} className="text-center py-12">
                  <div className="flex flex-col items-center gap-2">
                    <Users className="size-8 text-muted-foreground" />
                    <p className="text-sm text-muted-foreground">
                      {hasActiveFilters
                        ? t('noContactsMatch')
                        : t('noContactsYet')}
                    </p>
                    {!hasActiveFilters && (
                      <GatedButton
                        canAct={canEdit}
                        gateReason={tGate('reasons.addOrImportContacts')}
                        variant="outline"
                        size="sm"
                        onClick={openAddForm}
                        className="mt-2 border-border text-muted-foreground hover:bg-muted"
                      >
                        <Plus className="size-3.5" />
                        {t('addFirstContact')}
                      </GatedButton>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ) : (
              contacts.map((contact) => (
                <TableRow
                  key={contact.id}
                  className="border-border hover:bg-muted/50 cursor-pointer"
                  onClick={() => openDetail(contact.id)}
                >
                  <TableCell onClick={(e) => e.stopPropagation()}>
                    <Checkbox
                      checked={isRowSelected(contact.id)}
                      onCheckedChange={() => toggleSelect(contact.id)}
                      aria-label={t('selectContact', { name: contact.name || contact.phone })}
                    />
                  </TableCell>
                  <TableCell className="text-foreground font-medium">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span>
                        {contact.name || (
                          <span className="text-muted-foreground italic">
                            {t('unnamed')}
                          </span>
                        )}
                      </span>
                      {contact.deliverability_status &&
                        contact.deliverability_status !== 'valid' && (
                          <span
                            className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium ${
                              contact.deliverability_status === 'undeliverable'
                                ? 'bg-destructive/15 text-destructive'
                                : 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                            }`}
                          >
                            {contact.deliverability_status === 'undeliverable'
                              ? t('deliverabilityBadgeUndeliverable')
                              : t('deliverabilityBadgeThrottled')}
                          </span>
                        )}
                    </div>
                  </TableCell>
                  <TableCell className="text-muted-foreground font-mono text-xs">
                    {contact.phone}
                  </TableCell>
                  <TableCell className="text-muted-foreground hidden md:table-cell text-sm">
                    {contact.email || <span className="text-muted-foreground">-</span>}
                  </TableCell>
                  <TableCell className="text-muted-foreground hidden xl:table-cell text-sm">
                    {contact.company || <span className="text-muted-foreground">-</span>}
                  </TableCell>
                  <TableCell className="hidden md:table-cell">
                    <div className="flex flex-wrap gap-1">
                      {contact.tags && contact.tags.length > 0 ? (
                        contact.tags.slice(0, 3).map((tag) => (
                          <span
                            key={tag.id}
                            className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium"
                            style={{
                              backgroundColor: tag.color + '20',
                              color: tag.color,
                            }}
                          >
                            {tag.name}
                          </span>
                        ))
                      ) : (
                        <span className="text-muted-foreground text-xs">-</span>
                      )}
                      {contact.tags && contact.tags.length > 3 && (
                        <span className="text-[10px] text-muted-foreground">
                          +{contact.tags.length - 3}
                        </span>
                      )}
                    </div>
                  </TableCell>
                  <TableCell
                    className="hidden md:table-cell text-xs"
                    onClick={(e) => {
                      if (contact.lastBroadcast) e.stopPropagation();
                    }}
                  >
                    {contact.lastBroadcast ? (
                      <div className="min-w-0">
                        <Link
                          href={`/broadcasts/${contact.lastBroadcast.broadcastId}`}
                          className="font-medium text-primary hover:underline truncate block max-w-[170px]"
                          title={
                            contact.lastBroadcast.templateName
                              ? `${contact.lastBroadcast.broadcastName} (${contact.lastBroadcast.templateName})`
                              : contact.lastBroadcast.broadcastName
                          }
                        >
                          {contact.lastBroadcast.broadcastName}
                        </Link>
                        <span className="text-[11px] text-muted-foreground block">
                          {new Date(
                            contact.lastBroadcast.sentAt ??
                              contact.lastBroadcast.createdAt
                          ).toLocaleDateString('en-US', {
                            month: 'short',
                            day: 'numeric',
                          })}
                        </span>
                      </div>
                    ) : (
                      <span className="text-muted-foreground">-</span>
                    )}
                  </TableCell>
                  <TableCell className="text-xs">
                    {contact.lastMessage ? (
                      <div
                        className="flex flex-col items-start gap-0.5"
                        title={
                          contact.lastMessage.errorMessage ??
                          new Date(contact.lastMessage.sentAt).toLocaleString()
                        }
                      >
                        <span
                          className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${statusBadgeClasses(
                            contact.lastMessage.status
                          )}`}
                        >
                          {statusLabel(contact.lastMessage.status)}
                        </span>
                        <span className="text-[10px] text-muted-foreground">
                          {contact.lastMessage.source === 'broadcast'
                            ? t('statusSourceBroadcast')
                            : t('statusSourceDirect')}
                        </span>
                      </div>
                    ) : (
                      <span className="text-muted-foreground">-</span>
                    )}
                  </TableCell>
                  <TableCell className="text-muted-foreground text-xs hidden xl:table-cell">
                    {new Date(contact.created_at).toLocaleDateString('en-US', {
                      month: 'short',
                      day: 'numeric',
                      year: 'numeric',
                    })}
                  </TableCell>
                  <TableCell>
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            className="text-muted-foreground hover:text-foreground"
                            onClick={(e) => e.stopPropagation()}
                          />
                        }
                      >
                        <MoreHorizontal className="size-4" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent
                        align="end"
                        className="bg-popover border-border"
                      >
                        <DropdownMenuItem
                          onClick={(e) => {
                            e.stopPropagation();
                            openEditForm(contact);
                          }}
                          className="text-popover-foreground focus:bg-muted focus:text-foreground"
                        >
                          <Pencil className="size-4" />
                          {t('editAction')}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator className="bg-border" />
                        <DropdownMenuItem
                          variant="destructive"
                          onClick={(e) => {
                            e.stopPropagation();
                            confirmDelete(contact);
                          }}
                        >
                          <Trash2 className="size-4" />
                          {t('deleteAction')}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      {/* Pagination */}
      {totalCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            {t('showingPagination', {
              start: page * pageSize + 1,
              end: Math.min((page + 1) * pageSize, totalCount),
              total: totalCount,
            })}
          </p>
          {totalPages > 1 && (
            <div className="flex items-center gap-1">
              <Button
                variant="outline"
                size="icon-sm"
                disabled={!hasPrev}
                onClick={() => setPage((p) => p - 1)}
                className="border-border text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
              >
                <ChevronLeft className="size-4" />
              </Button>
              <span className="text-xs text-muted-foreground px-2">
                {t('pageCount', { page: page + 1, total: totalPages })}
              </span>
              <Button
                variant="outline"
                size="icon-sm"
                disabled={!hasNext}
                onClick={() => setPage((p) => p + 1)}
                className="border-border text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
              >
                <ChevronRight className="size-4" />
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Contact Form Dialog */}
      <ContactForm
        open={formOpen}
        onOpenChange={setFormOpen}
        contact={editContact}
        contactTags={editContactTags}
        onSaved={() => {
          fetchContacts();
          fetchTags();
        }}
        onViewExisting={(id) => {
          setFormOpen(false);
          openDetail(id);
        }}
      />

      {/* Contact Detail Sheet */}
      <ContactDetailView
        open={detailOpen}
        onOpenChange={setDetailOpen}
        contactId={detailContactId}
        onUpdated={fetchContacts}
      />

      {/* Import Modal */}
      <ImportModal
        open={importOpen}
        onOpenChange={setImportOpen}
        onImported={() => {
          fetchContacts();
          fetchTags();
          fetchCustomFields();
        }}
      />

      {/* Custom Fields Manager (admin+) */}
      {canEditSettings && (
        <CustomFieldsManager
          open={customFieldsOpen}
          onOpenChange={(nextOpen) => {
            setCustomFieldsOpen(nextOpen);
            if (!nextOpen) fetchCustomFields();
          }}
        />
      )}

      {/* Bulk Edit Fields Dialog */}
      <BulkEditDialog
        open={bulkEditOpen}
        onOpenChange={setBulkEditOpen}
        selectedCount={effectiveSelectedCount}
        target={bulkTarget}
        customFields={customFields}
        onCompleted={handleBulkCompleted}
      />

      {/* Bulk Manage Tags Dialog */}
      <BulkTagsDialog
        open={bulkTagsOpen}
        onOpenChange={setBulkTagsOpen}
        selectedCount={effectiveSelectedCount}
        target={bulkTarget}
        tags={allTags}
        onCompleted={handleBulkCompleted}
      />

      {/* Delete Confirmation */}
      <Dialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
        <DialogContent className="bg-popover border-border text-popover-foreground sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">{t('deleteContactTitle')}</DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {t('deleteContactDesc', { name: deleteTarget?.name || deleteTarget?.phone || '' })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="bg-popover border-border">
            <Button
              variant="outline"
              onClick={() => setDeleteConfirmOpen(false)}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t('cancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={handleDelete}
              disabled={deleting}
            >
              {deleting && <Loader2 className="size-4 animate-spin" />}
              {t('deleteBtn')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Bulk Delete Confirmation */}
      <Dialog open={bulkDeleteOpen} onOpenChange={setBulkDeleteOpen}>
        <DialogContent className="bg-popover border-border text-popover-foreground sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">
              {t('deleteBulkTitle')}
            </DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {t('deleteBulkDesc', { count: effectiveSelectedCount })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="bg-popover border-border">
            <Button
              variant="outline"
              onClick={() => setBulkDeleteOpen(false)}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t('cancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={handleBulkDelete}
              disabled={deleting}
            >
              {deleting && <Loader2 className="size-4 animate-spin" />}
              {t('deleteBtn')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
