import { describe, expect, it } from 'vitest';
import {
  applyImportColumnMappings,
  autoMapImportColumns,
  parseCsvTable,
} from './import-mapping';

describe('parseCsvTable', () => {
  it('strips UTF-8 BOM, parses quoted cells and escaped quotes, and skips empty lines', () => {
    const csv = [
      '\uFEFFPhone Number,Full Name,Email,Lead Score,Notes',
      '"+91 98765 43210","Alice ""Ace"" Rao",alice@acme.com,95,"VIP, Priority"',
      '   ,   ,   ,   ,   ',
      '919876543211,Bob,"bob@acme.com",80,"Line 1',
      'Line 2"',
    ].join('\r\n');

    const parsed = parseCsvTable(csv);
    expect(parsed.headers).toEqual([
      'Phone Number',
      'Full Name',
      'Email',
      'Lead Score',
      'Notes',
    ]);
    expect(parsed.rows).toEqual([
      ['+91 98765 43210', 'Alice "Ace" Rao', 'alice@acme.com', '95', 'VIP, Priority'],
      ['919876543211', 'Bob', 'bob@acme.com', '80', 'Line 1\nLine 2'],
    ]);
  });

  it('returns empty table for blank text', () => {
    expect(parseCsvTable('   \n  ')).toEqual({ headers: [], rows: [] });
  });
});

describe('autoMapImportColumns', () => {
  const customFields = [
    { id: 'cf-1', field_name: 'Lead Source' },
    { id: 'cf-2', field_name: 'ZIP Code' },
  ];

  it('matches standard aliases and custom fields case-insensitively without duplicating scalar fields', () => {
    const headers = [
      'WhatsApp Number',
      'full_name',
      'E-Mail',
      'Organization',
      'lead-source',
      'zip_code',
      'Tags',
      'Mobile', // second phone-like column should remain ignored
      'Unknown Col',
    ];

    const mappings = autoMapImportColumns(headers, customFields);
    expect(mappings).toEqual([
      { kind: 'standard', field: 'phone' },
      { kind: 'standard', field: 'name' },
      { kind: 'standard', field: 'email' },
      { kind: 'standard', field: 'company' },
      { kind: 'custom_existing', customFieldId: 'cf-1' },
      { kind: 'custom_existing', customFieldId: 'cf-2' },
      { kind: 'standard', field: 'tags' },
      { kind: 'ignore' },
      { kind: 'ignore' },
    ]);
  });
});

describe('applyImportColumnMappings', () => {
  it('maps standard fields, existing custom fields, new custom fields, and splits tags cleanly', () => {
    const rows = [
      ['+919876543210', 'Alice', 'vip; enterprise, repeat', 'Website', 'Mumbai'],
    ];
    const mappings = [
      { kind: 'standard', field: 'phone' },
      { kind: 'standard', field: 'name' },
      { kind: 'standard', field: 'tags' },
      { kind: 'custom_existing', customFieldId: 'cf-1' },
      { kind: 'custom_new', fieldName: 'City' },
    ] as const;

    const result = applyImportColumnMappings(rows, [...mappings]);
    expect(result).toEqual([
      {
        rowNumber: 1,
        phone: '+919876543210',
        name: 'Alice',
        email: undefined,
        company: undefined,
        tagsList: ['vip', 'enterprise', 'repeat'],
        customValuesById: { 'cf-1': 'Website' },
        newCustomValuesByName: { City: 'Mumbai' },
      },
    ]);
  });
});
