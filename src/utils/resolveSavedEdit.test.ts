import { describe, expect, it } from 'vitest';
import { resolveSavedEdit } from './resolveSavedEdit';

const savedAt = Date.parse('2026-12-20T10:00:00Z');
const remembered = { size: 10, modifiedMs: 5, savedAt };
const scan = { size: 10, modifiedMs: 5 };

describe('which edit a scan opens with', () => {
  it.each([
    ['nothing is remembered', null, scan, null, { use: 'none' }],
    ['nothing is remembered, with a settings file', null, scan, '2026-12-21T10:00:00Z', { use: 'none' }],
    ['the file matches', remembered, scan, null, { use: 'remembered', hasSettingsFile: false }],
    ['the settings file is older', remembered, scan, '2026-12-19T10:00:00Z', { use: 'remembered', hasSettingsFile: true }],
    ['the settings file is newer', remembered, scan, '2026-12-21T10:00:00Z', { use: 'settings-file' }],
    ['the settings file has no readable date', remembered, scan, 'yesterday', { use: 'ask', unknown: 'settings-file-date' }],
    ['the size changed', remembered, { size: 11, modifiedMs: 5 }, null, { use: 'none' }],
    ['the date changed', remembered, { size: 10, modifiedMs: 6 }, null, { use: 'none' }],
    ['the date changed, with a newer settings file', remembered, { size: 10, modifiedMs: 6 }, '2026-12-21T10:00:00Z', { use: 'none' }],
    ['the scan has no date', remembered, { size: 10, modifiedMs: null }, null, { use: 'ask', unknown: 'scan-date' }],
    ['the record has no date', { ...remembered, modifiedMs: null }, scan, null, { use: 'ask', unknown: 'scan-date' }],
    ['the size changed and a date is missing', remembered, { size: 11, modifiedMs: null }, null, { use: 'none' }],
  ] as const)('when %s', (_case, record, file, createdAt, expected) => {
    expect(resolveSavedEdit(record, file, createdAt ? { createdAt } : null)).toEqual(expected);
  });
});
