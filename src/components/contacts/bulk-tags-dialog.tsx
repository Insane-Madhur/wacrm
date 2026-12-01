'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Loader2, MinusCircle, PlusCircle, Tag as TagIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import type { BulkTargetSpec } from '@/lib/contacts/bulk-update';
import type { Tag } from '@/types';

interface BulkTagsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selectedCount: number;
  target: BulkTargetSpec;
  tags: Tag[];
  onCompleted: () => void;
}

export function BulkTagsDialog({
  open,
  onOpenChange,
  selectedCount,
  target,
  tags,
  onCompleted,
}: BulkTagsDialogProps) {
  const t = useTranslations('Contacts.bulkTags');

  const [addIds, setAddIds] = useState<Set<string>>(new Set());
  const [removeIds, setRemoveIds] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setAddIds(new Set());
    setRemoveIds(new Set());
  }, [open]);

  const toggleAdd = (tagId: string) => {
    setAddIds((prev) => {
      const next = new Set(prev);
      if (next.has(tagId)) {
        next.delete(tagId);
      } else {
        next.add(tagId);
        setRemoveIds((rem) => {
          if (!rem.has(tagId)) return rem;
          const updated = new Set(rem);
          updated.delete(tagId);
          return updated;
        });
      }
      return next;
    });
  };

  const toggleRemove = (tagId: string) => {
    setRemoveIds((prev) => {
      const next = new Set(prev);
      if (next.has(tagId)) {
        next.delete(tagId);
      } else {
        next.add(tagId);
        setAddIds((add) => {
          if (!add.has(tagId)) return add;
          const updated = new Set(add);
          updated.delete(tagId);
          return updated;
        });
      }
      return next;
    });
  };

  const hasChanges = addIds.size > 0 || removeIds.size > 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hasChanges || selectedCount === 0) return;

    setSaving(true);
    try {
      const response = await fetch('/api/contacts/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'manage_tags',
          target,
          addTagIds: Array.from(addIds),
          removeTagIds: Array.from(removeIds),
        }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
        processedContacts?: number;
      };
      if (!response.ok) {
        throw new Error(body.error ?? t('updateError'));
      }
      toast.success(
        t('updateSuccess', {
          count: body.processedContacts ?? selectedCount,
        })
      );
      onOpenChange(false);
      onCompleted();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('updateError'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t('title', { count: selectedCount })}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {tags.length === 0 ? (
            <div className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
              <TagIcon className="mx-auto mb-2 h-6 w-6 opacity-40" />
              {t('noTags')}
            </div>
          ) : (
            <>
              <div className="space-y-2">
                <Label className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  <PlusCircle className="h-3.5 w-3.5 text-emerald-500" />
                  {t('addHeading')}
                </Label>
                <div className="flex flex-wrap gap-2">
                  {tags.map((tag) => {
                    const active = addIds.has(tag.id);
                    return (
                      <button
                        key={`add-${tag.id}`}
                        type="button"
                        onClick={() => toggleAdd(tag.id)}
                        className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                          active
                            ? 'border-emerald-500 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : 'border-border bg-card text-foreground hover:bg-muted/60'
                        }`}
                      >
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{ backgroundColor: tag.color }}
                        />
                        {tag.name}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2 border-t pt-3">
                <Label className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  <MinusCircle className="h-3.5 w-3.5 text-destructive" />
                  {t('removeHeading')}
                </Label>
                <div className="flex flex-wrap gap-2">
                  {tags.map((tag) => {
                    const active = removeIds.has(tag.id);
                    return (
                      <button
                        key={`rem-${tag.id}`}
                        type="button"
                        onClick={() => toggleRemove(tag.id)}
                        className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                          active
                            ? 'border-destructive bg-destructive/15 text-destructive'
                            : 'border-border bg-card text-foreground hover:bg-muted/60'
                        }`}
                      >
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{ backgroundColor: tag.color }}
                        />
                        {tag.name}
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={saving}
            >
              {t('cancel')}
            </Button>
            <Button
              type="submit"
              disabled={saving || !hasChanges || selectedCount === 0}
            >
              {saving && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
              {t('apply', { count: selectedCount })}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
