'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { BulkTargetSpec } from '@/lib/contacts/bulk-update';
import type {
  BulkContactStandardFields,
  BulkFieldUpdateMode,
  CustomField,
  DeliverabilityStatus,
} from '@/types';

interface BulkEditDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selectedCount: number;
  target: BulkTargetSpec;
  customFields: CustomField[];
  onCompleted: () => void;
}

type StandardKey = 'name' | 'email' | 'company' | 'deliverability_status';

export function BulkEditDialog({
  open,
  onOpenChange,
  selectedCount,
  target,
  customFields,
  onCompleted,
}: BulkEditDialogProps) {
  const t = useTranslations('Contacts.bulkEdit');

  const [mode, setMode] = useState<BulkFieldUpdateMode>('fill_empty');
  const [enabledStandard, setEnabledStandard] = useState<
    Record<StandardKey, boolean>
  >({
    name: false,
    email: false,
    company: false,
    deliverability_status: false,
  });
  const [standardValues, setStandardValues] = useState<{
    name: string;
    email: string;
    company: string;
    deliverability_status: DeliverabilityStatus;
  }>({
    name: '',
    email: '',
    company: '',
    deliverability_status: 'valid',
  });

  const [enabledCustom, setEnabledCustom] = useState<Record<string, boolean>>(
    {}
  );
  const [customValues, setCustomValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setMode('fill_empty');
    setEnabledStandard({
      name: false,
      email: false,
      company: false,
      deliverability_status: false,
    });
    setStandardValues({
      name: '',
      email: '',
      company: '',
      deliverability_status: 'valid',
    });
    setEnabledCustom({});
    setCustomValues({});
  }, [open]);

  const anyFieldEnabled =
    Object.values(enabledStandard).some(Boolean) ||
    Object.values(enabledCustom).some(Boolean);

  const toggleStandard = (key: StandardKey, next?: boolean) => {
    setEnabledStandard((prev) => ({
      ...prev,
      [key]: next ?? !prev[key],
    }));
  };

  const toggleCustom = (fieldId: string, next?: boolean) => {
    setEnabledCustom((prev) => ({
      ...prev,
      [fieldId]: next ?? !prev[fieldId],
    }));
  };

  const deliverabilityLabel = (status: DeliverabilityStatus) => {
    switch (status) {
      case 'valid':
        return t('deliverabilityValid');
      case 'undeliverable':
        return t('deliverabilityUndeliverable');
      case 'ecosystem_throttled':
        return t('deliverabilityThrottled');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!anyFieldEnabled || selectedCount === 0) return;

    const standardFields: BulkContactStandardFields = {};
    if (enabledStandard.name) standardFields.name = standardValues.name;
    if (enabledStandard.email) standardFields.email = standardValues.email;
    if (enabledStandard.company)
      standardFields.company = standardValues.company;
    if (enabledStandard.deliverability_status) {
      standardFields.deliverability_status =
        standardValues.deliverability_status;
    }

    const customPayload: Record<string, string> = {};
    for (const cf of customFields) {
      if (enabledCustom[cf.id]) {
        customPayload[cf.id] = customValues[cf.id] ?? '';
      }
    }

    setSaving(true);
    try {
      const response = await fetch('/api/contacts/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'update_fields',
          target,
          mode,
          standardFields,
          customFields: customPayload,
        }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
        updatedCount?: number;
        targetedCount?: number;
      };
      if (!response.ok) {
        throw new Error(body.error ?? t('updateError'));
      }
      toast.success(
        t('updateSuccess', {
          count: body.updatedCount ?? body.targetedCount ?? selectedCount,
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
          <div className="space-y-2 rounded-lg border bg-muted/30 p-3">
            <Label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t('modeLabel')}
            </Label>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => setMode('fill_empty')}
                className={`rounded-lg border px-3 py-2 text-left text-xs transition-colors ${
                  mode === 'fill_empty'
                    ? 'border-primary bg-primary/10 text-foreground'
                    : 'border-border bg-card text-muted-foreground hover:bg-muted/50'
                }`}
              >
                <div className="font-medium text-foreground">
                  {t('modeFillEmpty')}
                </div>
                <div className="mt-0.5 text-[11px] opacity-80">
                  {t('modeFillEmptyHint')}
                </div>
              </button>
              <button
                type="button"
                onClick={() => setMode('overwrite')}
                className={`rounded-lg border px-3 py-2 text-left text-xs transition-colors ${
                  mode === 'overwrite'
                    ? 'border-primary bg-primary/10 text-foreground'
                    : 'border-border bg-card text-muted-foreground hover:bg-muted/50'
                }`}
              >
                <div className="font-medium text-foreground">
                  {t('modeOverwrite')}
                </div>
                <div className="mt-0.5 text-[11px] opacity-80">
                  {t('modeOverwriteHint')}
                </div>
              </button>
            </div>
          </div>

          <div className="space-y-3">
            <Label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t('standardFieldsHeading')}
            </Label>

            {(
              [
                { key: 'name', label: t('fieldName'), placeholder: t('placeholderName') },
                { key: 'email', label: t('fieldEmail'), placeholder: t('placeholderEmail') },
                { key: 'company', label: t('fieldCompany'), placeholder: t('placeholderCompany') },
              ] as const
            ).map(({ key, label, placeholder }) => (
              <div key={key} className="flex items-center gap-3">
                <Checkbox
                  checked={enabledStandard[key]}
                  onCheckedChange={(checked) =>
                    toggleStandard(key, Boolean(checked))
                  }
                  aria-label={label}
                />
                <div className="min-w-0 flex-1 space-y-1">
                  <Label
                    className="text-xs cursor-pointer"
                    onClick={() => toggleStandard(key)}
                  >
                    {label}
                  </Label>
                  <Input
                    value={standardValues[key]}
                    placeholder={placeholder}
                    onChange={(e) => {
                      const val = e.target.value;
                      setStandardValues((prev) => ({ ...prev, [key]: val }));
                      if (val.trim() && !enabledStandard[key]) {
                        toggleStandard(key, true);
                      }
                    }}
                  />
                </div>
              </div>
            ))}

            <div className="flex items-center gap-3">
              <Checkbox
                checked={enabledStandard.deliverability_status}
                onCheckedChange={(checked) =>
                  toggleStandard('deliverability_status', Boolean(checked))
                }
                aria-label={t('fieldDeliverability')}
              />
              <div className="min-w-0 flex-1 space-y-1">
                <Label
                  className="text-xs cursor-pointer"
                  onClick={() => toggleStandard('deliverability_status')}
                >
                  {t('fieldDeliverability')}
                </Label>
                <Select
                  value={standardValues.deliverability_status}
                  onValueChange={(val) => {
                    if (!val) return;
                    setStandardValues((prev) => ({
                      ...prev,
                      deliverability_status: val as DeliverabilityStatus,
                    }));
                    if (!enabledStandard.deliverability_status) {
                      toggleStandard('deliverability_status', true);
                    }
                  }}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue>
                      {deliverabilityLabel(
                        standardValues.deliverability_status
                      )}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="valid">
                      {t('deliverabilityValid')}
                    </SelectItem>
                    <SelectItem value="undeliverable">
                      {t('deliverabilityUndeliverable')}
                    </SelectItem>
                    <SelectItem value="ecosystem_throttled">
                      {t('deliverabilityThrottled')}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>

          {customFields.length > 0 && (
            <div className="space-y-3 border-t pt-3">
              <Label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {t('customFieldsHeading')}
              </Label>
              {customFields.map((cf) => (
                <div key={cf.id} className="flex items-center gap-3">
                  <Checkbox
                    checked={Boolean(enabledCustom[cf.id])}
                    onCheckedChange={(checked) =>
                      toggleCustom(cf.id, Boolean(checked))
                    }
                    aria-label={cf.field_name}
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <Label
                      className="text-xs cursor-pointer"
                      onClick={() => toggleCustom(cf.id)}
                    >
                      {cf.field_name}
                    </Label>
                    <Input
                      value={customValues[cf.id] ?? ''}
                      placeholder={t('placeholderCustom', {
                        name: cf.field_name,
                      })}
                      onChange={(e) => {
                        const val = e.target.value;
                        setCustomValues((prev) => ({ ...prev, [cf.id]: val }));
                        if (val.trim() && !enabledCustom[cf.id]) {
                          toggleCustom(cf.id, true);
                        }
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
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
              disabled={saving || !anyFieldEnabled || selectedCount === 0}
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
