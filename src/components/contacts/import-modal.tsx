'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  AlertTriangle,
  CheckCircle2,
  FileSpreadsheet,
  Loader2,
  Upload,
} from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import { useCan } from '@/hooks/use-can';
import {
  applyImportColumnMappings,
  autoMapImportColumns,
  parseCsvTable,
  type MappedImportRow,
} from '@/lib/contacts/import-mapping';
import { normalizeKey } from '@/lib/contacts/dedupe';
import { Button } from '@/components/ui/button';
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
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type {
  CustomField,
  ImportColumnTarget,
  ImportDuplicateMode,
  ImportStandardField,
} from '@/types';

interface ImportModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: () => void;
}

interface ImportSummary {
  importedCount: number;
  updatedCount: number;
  skippedCount: number;
  invalidCount: number;
  ignoredNewCustomFields: string[];
}

const PREVIEW_ROW_LIMIT = 5;
const IMPORT_BATCH_SIZE = 500;

function targetToSelectValue(target: ImportColumnTarget): string {
  switch (target.kind) {
    case 'ignore':
      return 'ignore';
    case 'standard':
      return `std:${target.field}`;
    case 'custom_existing':
      return `cf:${target.customFieldId}`;
    case 'custom_new':
      return 'new_custom';
  }
}

function selectValueToTarget(
  value: string,
  fallbackHeader: string
): ImportColumnTarget {
  if (value === 'ignore') return { kind: 'ignore' };
  if (value === 'new_custom') {
    return { kind: 'custom_new', fieldName: fallbackHeader.trim() };
  }
  if (value.startsWith('std:')) {
    return {
      kind: 'standard',
      field: value.slice(4) as ImportStandardField,
    };
  }
  if (value.startsWith('cf:')) {
    return {
      kind: 'custom_existing',
      customFieldId: value.slice(3),
    };
  }
  return { kind: 'ignore' };
}

export function ImportModal({
  open,
  onOpenChange,
  onImported,
}: ImportModalProps) {
  const t = useTranslations('Contacts.importModal');
  const supabase = createClient();
  const canEditSettings = useCan('edit-settings');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [loadingFields, setLoadingFields] = useState(false);

  const [fileName, setFileName] = useState<string | null>(null);
  const [headers, setHeaders] = useState<string[]>([]);
  const [rawRows, setRawRows] = useState<string[][]>([]);
  const [mappings, setMappings] = useState<ImportColumnTarget[]>([]);
  const [duplicateMode, setDuplicateMode] =
    useState<ImportDuplicateMode>('skip');
  const [dragging, setDragging] = useState(false);
  const [importing, setImporting] = useState(false);
  const [summary, setSummary] = useState<ImportSummary | null>(null);

  const resetFileState = useCallback(() => {
    setFileName(null);
    setHeaders([]);
    setRawRows([]);
    setMappings([]);
    setDuplicateMode('skip');
    setSummary(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }, []);

  useEffect(() => {
    if (!open) {
      resetFileState();
      return;
    }

    let cancelled = false;
    setLoadingFields(true);
    supabase
      .from('custom_fields')
      .select('*')
      .order('created_at', { ascending: true })
      .then(({ data }) => {
        if (cancelled) return;
        setCustomFields((data ?? []) as CustomField[]);
        setLoadingFields(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, resetFileState, supabase]);

  const handleFile = useCallback(
    (file: File) => {
      if (!file.name.toLowerCase().endsWith('.csv')) {
        toast.error(t('invalidFileType'));
        return;
      }

      const reader = new FileReader();
      reader.onload = () => {
        const text = typeof reader.result === 'string' ? reader.result : '';
        const parsed = parseCsvTable(text);
        if (parsed.headers.length === 0 || parsed.rows.length === 0) {
          toast.error(t('emptyCsvError'));
          return;
        }
        setFileName(file.name);
        setHeaders(parsed.headers);
        setRawRows(parsed.rows);
        setMappings(autoMapImportColumns(parsed.headers, customFields));
        setSummary(null);
      };
      reader.onerror = () => {
        toast.error(t('readFileError'));
      };
      reader.readAsText(file);
    },
    [customFields, t]
  );

  const hasPhoneMapping = useMemo(
    () =>
      mappings.some((m) => m.kind === 'standard' && m.field === 'phone'),
    [mappings]
  );

  const mappedRows = useMemo(
    () => applyImportColumnMappings(rawRows, mappings),
    [rawRows, mappings]
  );

  const validMappedRows = useMemo(
    () =>
      mappedRows.filter(
        (row) => row.phone.trim().length > 0 && normalizeKey(row.phone).length > 0
      ),
    [mappedRows]
  );

  const previewRows = useMemo(
    () => mappedRows.slice(0, PREVIEW_ROW_LIMIT),
    [mappedRows]
  );

  const previewColumns = useMemo(() => {
    const cols: { key: string; label: string; getValue: (r: MappedImportRow) => string }[] = [];
    const seen = new Set<string>();

    for (const target of mappings) {
      if (target.kind === 'ignore') continue;
      if (target.kind === 'standard') {
        const key = `std:${target.field}`;
        if (seen.has(key)) continue;
        seen.add(key);
        cols.push({
          key,
          label: t(`standardFields.${target.field}`),
          getValue: (r) =>
            target.field === 'tags'
              ? r.tagsList.join(', ')
              : (r[target.field] ?? ''),
        });
      } else if (target.kind === 'custom_existing') {
        const key = `cf:${target.customFieldId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const cf = customFields.find((f) => f.id === target.customFieldId);
        cols.push({
          key,
          label: cf?.field_name ?? t('customFieldFallback'),
          getValue: (r) => r.customValuesById[target.customFieldId] ?? '',
        });
      } else if (target.kind === 'custom_new' && canEditSettings) {
        const cleanName = target.fieldName.trim();
        if (!cleanName) continue;
        const key = `new:${cleanName.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        cols.push({
          key,
          label: `${cleanName} (${t('newFieldBadge')})`,
          getValue: (r) => r.newCustomValuesByName[cleanName] ?? '',
        });
      }
    }

    return cols;
  }, [canEditSettings, customFields, mappings, t]);

  const customFieldNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const cf of customFields) map.set(cf.id, cf.field_name);
    return map;
  }, [customFields]);

  const describeMapping = (target: ImportColumnTarget): string => {
    switch (target.kind) {
      case 'ignore':
        return t('skipColumn');
      case 'standard':
        return t(`standardFields.${target.field}`);
      case 'custom_existing':
        return (
          customFieldNameById.get(target.customFieldId) ??
          t('customFieldFallback')
        );
      case 'custom_new':
        return t('createNewCustomFieldLabel');
    }
  };

  const sampleValueForColumn = (colIdx: number): string => {
    for (let i = 0; i < Math.min(rawRows.length, 5); i++) {
      const val = rawRows[i]?.[colIdx]?.trim();
      if (val) return val;
    }
    return '';
  };

  const updateMappingAt = (colIdx: number, nextTarget: ImportColumnTarget) => {
    if (nextTarget.kind === 'custom_new' && !canEditSettings) {
      return;
    }
    setMappings((prev) =>
      prev.map((m, idx) => (idx === colIdx ? nextTarget : m))
    );
  };

  const handleImport = async () => {
    if (!hasPhoneMapping || validMappedRows.length === 0) return;

    // Collect any requested new custom field names (only if admin+)
    const newCustomFieldNames = canEditSettings
      ? Array.from(
          new Set(
            mappings
              .filter(
                (m): m is Extract<ImportColumnTarget, { kind: 'custom_new' }> =>
                  m.kind === 'custom_new'
              )
              .map((m) => m.fieldName.trim())
              .filter(Boolean)
          )
        )
      : [];

    setImporting(true);
    try {
      const totals: ImportSummary = {
        importedCount: 0,
        updatedCount: 0,
        skippedCount: mappedRows.length - validMappedRows.length,
        invalidCount: mappedRows.length - validMappedRows.length,
        ignoredNewCustomFields: [],
      };
      const ignoredSet = new Set<string>();

      for (let i = 0; i < validMappedRows.length; i += IMPORT_BATCH_SIZE) {
        const batch = validMappedRows.slice(i, i + IMPORT_BATCH_SIZE);
        const response = await fetch('/api/contacts/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            rows: batch,
            duplicateMode,
            newCustomFieldNames,
          }),
        });
        const body = (await response.json().catch(() => ({}))) as {
          error?: string;
          importedCount?: number;
          updatedCount?: number;
          skippedCount?: number;
          invalidCount?: number;
          ignoredNewCustomFields?: string[];
        };
        if (!response.ok) {
          throw new Error(body.error ?? t('importError'));
        }
        totals.importedCount += body.importedCount ?? 0;
        totals.updatedCount += body.updatedCount ?? 0;
        totals.skippedCount += body.skippedCount ?? 0;
        totals.invalidCount += body.invalidCount ?? 0;
        for (const name of body.ignoredNewCustomFields ?? []) {
          ignoredSet.add(name);
        }
      }

      totals.ignoredNewCustomFields = Array.from(ignoredSet);
      setSummary(totals);
      toast.success(
        t('importSuccessToast', {
          imported: totals.importedCount,
          updated: totals.updatedCount,
        })
      );
      onImported();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('importError'));
    } finally {
      setImporting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl max-h-[88vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        {summary ? (
          <div className="space-y-4 py-2">
            <div className="flex items-start gap-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-4">
              <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-500" />
              <div className="space-y-1 text-sm">
                <p className="font-medium text-foreground">
                  {t('summaryHeading')}
                </p>
                <p className="text-muted-foreground">
                  {t('summaryCounts', {
                    imported: summary.importedCount,
                    updated: summary.updatedCount,
                    skipped: summary.skippedCount,
                  })}
                </p>
                {summary.ignoredNewCustomFields.length > 0 && (
                  <p className="text-xs text-amber-600 dark:text-amber-400">
                    {t('summaryIgnoredNewFields', {
                      fields: summary.ignoredNewCustomFields.join(', '),
                    })}
                  </p>
                )}
              </div>
            </div>
            <DialogFooter>
              <Button onClick={() => onOpenChange(false)}>{t('done')}</Button>
            </DialogFooter>
          </div>
        ) : !fileName ? (
          <div className="space-y-4 py-2">
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                const file = e.dataTransfer.files?.[0];
                if (file) handleFile(file);
              }}
              onClick={() => fileInputRef.current?.click()}
              className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed p-10 text-center transition-colors ${
                dragging
                  ? 'border-primary bg-primary/5'
                  : 'border-border hover:border-primary/50 hover:bg-muted/30'
              }`}
            >
              <Upload className="mb-3 h-8 w-8 text-muted-foreground" />
              <p className="text-sm font-medium text-foreground">
                {t('dropzoneTitle')}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {t('dropzoneHint')}
              </p>
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,text/csv"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleFile(file);
                }}
              />
            </div>

            {loadingFields && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t('loadingCustomFields')}
              </div>
            )}

            <DialogFooter>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                {t('cancel')}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-5">
            {/* File header bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2">
              <div className="flex items-center gap-2 text-sm">
                <FileSpreadsheet className="h-4 w-4 text-primary" />
                <span className="font-medium">{fileName}</span>
                <span className="text-xs text-muted-foreground">
                  {t('rowCount', { count: rawRows.length })}
                </span>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={resetFileState}
                disabled={importing}
              >
                {t('changeFile')}
              </Button>
            </div>

            {/* Phone warning */}
            {!hasPhoneMapping && (
              <div className="flex items-start gap-2.5 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-destructive">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{t('phoneRequiredWarning')}</span>
              </div>
            )}

            {/* Column mapping table */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {t('columnMappingTitle')}
                </Label>
                {!canEditSettings && (
                  <span className="text-[11px] text-muted-foreground">
                    {t('createNewCustomFieldAdminHint')}
                  </span>
                )}
              </div>

              <div className="rounded-lg border overflow-hidden">
                <Table>
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="w-1/4">{t('csvColumnHeader')}</TableHead>
                      <TableHead className="w-1/4">{t('sampleValueHeader')}</TableHead>
                      <TableHead>{t('mapToHeader')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {headers.map((header, idx) => {
                      const target = mappings[idx] ?? { kind: 'ignore' };
                      const sample = sampleValueForColumn(idx);

                      return (
                        <TableRow key={`${header}-${idx}`} className="hover:bg-transparent">
                          <TableCell className="font-medium text-xs">
                            {header}
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground max-w-[160px] truncate">
                            {sample || <span className="italic">-</span>}
                          </TableCell>
                          <TableCell className="space-y-1.5">
                            <Select
                              value={targetToSelectValue(target)}
                              onValueChange={(val) => {
                                if (!val) return;
                                updateMappingAt(
                                  idx,
                                  selectValueToTarget(val, header)
                                );
                              }}
                            >
                              <SelectTrigger className="w-full h-8 text-xs">
                                <SelectValue>
                                  {describeMapping(target)}
                                </SelectValue>
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="ignore">
                                  {t('skipColumn')}
                                </SelectItem>
                                <SelectSeparator />
                                <SelectGroup>
                                  <SelectLabel>{t('standardGroupLabel')}</SelectLabel>
                                  <SelectItem value="std:phone">
                                    {t('standardFields.phone')}
                                  </SelectItem>
                                  <SelectItem value="std:name">
                                    {t('standardFields.name')}
                                  </SelectItem>
                                  <SelectItem value="std:email">
                                    {t('standardFields.email')}
                                  </SelectItem>
                                  <SelectItem value="std:company">
                                    {t('standardFields.company')}
                                  </SelectItem>
                                  <SelectItem value="std:tags">
                                    {t('standardFields.tags')}
                                  </SelectItem>
                                </SelectGroup>
                                {customFields.length > 0 && (
                                  <>
                                    <SelectSeparator />
                                    <SelectGroup>
                                      <SelectLabel>
                                        {t('existingCustomGroupLabel')}
                                      </SelectLabel>
                                      {customFields.map((cf) => (
                                        <SelectItem
                                          key={cf.id}
                                          value={`cf:${cf.id}`}
                                        >
                                          {cf.field_name}
                                        </SelectItem>
                                      ))}
                                    </SelectGroup>
                                  </>
                                )}
                                <SelectSeparator />
                                <SelectItem
                                  value="new_custom"
                                  disabled={!canEditSettings}
                                >
                                  {canEditSettings
                                    ? t('createNewCustomFieldOption')
                                    : t('createNewCustomFieldAdminOnly')}
                                </SelectItem>
                              </SelectContent>
                            </Select>

                            {target.kind === 'custom_new' && (
                              <Input
                                value={target.fieldName}
                                onChange={(e) =>
                                  updateMappingAt(idx, {
                                    kind: 'custom_new',
                                    fieldName: e.target.value,
                                  })
                                }
                                placeholder={t('newCustomFieldNamePlaceholder')}
                                className="h-7 text-xs"
                              />
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            </div>

            {/* Duplicate handling selector */}
            <div className="space-y-2 rounded-lg border bg-muted/20 p-3">
              <Label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {t('duplicateHandlingLabel')}
              </Label>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                {(
                  [
                    {
                      value: 'skip',
                      title: t('dupSkipTitle'),
                      hint: t('dupSkipHint'),
                    },
                    {
                      value: 'fill_empty',
                      title: t('dupFillTitle'),
                      hint: t('dupFillHint'),
                    },
                    {
                      value: 'overwrite',
                      title: t('dupOverwriteTitle'),
                      hint: t('dupOverwriteHint'),
                    },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setDuplicateMode(opt.value)}
                    className={`rounded-lg border px-3 py-2 text-left text-xs transition-colors ${
                      duplicateMode === opt.value
                        ? 'border-primary bg-primary/10 text-foreground'
                        : 'border-border bg-card text-muted-foreground hover:bg-muted/40'
                    }`}
                  >
                    <div className="font-medium text-foreground">
                      {opt.title}
                    </div>
                    <div className="mt-0.5 text-[11px] opacity-80">
                      {opt.hint}
                    </div>
                  </button>
                ))}
              </div>
            </div>

            {/* Live sample preview */}
            {previewColumns.length > 0 && previewRows.length > 0 && (
              <div className="space-y-2">
                <Label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {t('previewTitle', { count: previewRows.length })}
                </Label>
                <div className="rounded-lg border overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow className="hover:bg-transparent">
                        {previewColumns.map((col) => (
                          <TableHead key={col.key} className="text-xs whitespace-nowrap">
                            {col.label}
                          </TableHead>
                        ))}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {previewRows.map((row) => (
                        <TableRow key={row.rowNumber} className="hover:bg-transparent">
                          {previewColumns.map((col) => {
                            const val = col.getValue(row);
                            return (
                              <TableCell
                                key={`${row.rowNumber}-${col.key}`}
                                className="text-xs max-w-[180px] truncate"
                              >
                                {val || (
                                  <span className="text-muted-foreground">-</span>
                                )}
                              </TableCell>
                            );
                          })}
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <p className="text-xs text-muted-foreground">
                  {t('readyRowsSummary', {
                    valid: validMappedRows.length,
                    total: mappedRows.length,
                  })}
                </p>
              </div>
            )}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
                disabled={importing}
              >
                {t('cancel')}
              </Button>
              <Button
                type="button"
                onClick={handleImport}
                disabled={
                  importing || !hasPhoneMapping || validMappedRows.length === 0
                }
              >
                {importing && (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                )}
                {t('importButton', { count: validMappedRows.length })}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
