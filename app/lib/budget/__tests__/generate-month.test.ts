import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';

import {mapPlTotal} from '../category-map';
import {parseCsv, serializeCsv} from '../csv';
import {formatAsOfShort, generateMonthBudget, monthLabelFromId} from '../generate-month';
import {formatCentsAsMoney, parseBankBalanceToCents, parseMoney, roundDollars} from '../money';
import {extractPlBudgetActuals} from '../pl-parse';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const plFixture = join(root, 'budgets/Barton Hills Elementary PTA_Profit and Loss Detail.csv');
const augustFixture = join(root, 'budgets/August 2026.csv');
const hasBudgetFixtures = existsSync(plFixture) && existsSync(augustFixture);

describe('budget csv helpers', () => {
  it('round-trips quoted multiline fields', () => {
    const rows = [
      ['Title', 'balance', 'available', 'line1\nline2'],
      ['Category', '$100', '$50', 'note'],
    ];
    const text = serializeCsv(rows);
    expect(parseCsv(text)).toEqual(rows);
  });

  it('parses and formats money', () => {
    expect(parseMoney('"$33,252.25"')).toBe(33252.25);
    expect(parseMoney('$151.23')).toBe(151.23);
    expect(roundDollars(151.23)).toBe(151);
    expect(parseBankBalanceToCents('$137,289.55')).toBe(13728955);
    expect(formatCentsAsMoney(13728955)).toBe('$137,289.55');
    expect(formatAsOfShort('2026-09-12')).toBe('9/12/26');
    expect(monthLabelFromId('2026-09')).toBe('September 2026');
  });
});

describe('mapPlTotal fundraiser lines', () => {
  it('maps carnival income and expenses to distinct budget lines', () => {
    expect(mapPlTotal(['Carnival Income'])).toEqual({
      budgetLine: 'Fundraiser #1 (Carnival) - Wristbands/medallions/etc.',
    });
    expect(mapPlTotal(['Carnival Expenses'])).toEqual({
      budgetLine: 'Fundraiser #1 (Carnival)',
    });
    expect(mapPlTotal(['Spring Fling'])).toEqual({
      budgetLine: 'Fundraiser #2 (Spring Fling)',
    });
    expect(mapPlTotal(['Spring Fling Expenses'])).toEqual({
      budgetLine: 'Fundraiser #2 (Spring Fling)',
    });
  });
});

describe('extractPlBudgetActuals', () => {
  it('keeps carnival income and expenses on separate budget lines', () => {
    const pl = [
      'Carnival Income,,,,,,,,,',
      'Total for Carnival Income,,,,,,,,,1000',
      'Carnival Expenses,,,,,,,,,',
      'Total for Carnival Expenses,,,,,,,,,200',
    ].join('\n');
    const {actuals} = extractPlBudgetActuals(pl);
    expect(actuals.get('Fundraiser #1 (Carnival) - Wristbands/medallions/etc.')).toBe(1000);
    expect(actuals.get('Fundraiser #1 (Carnival)')).toBe(200);
  });

  it.skipIf(!hasBudgetFixtures)('maps income and expense totals from the sample P&L', () => {
    const pl = readFileSync(plFixture, 'utf8');
    const {actuals} = extractPlBudgetActuals(pl);

    expect(actuals.get('Business contributions')).toBe(1730);
    expect(actuals.get('Annual Fund — Businesses')).toBe(74002);
    expect(actuals.get('Annual Fund — Families')).toBe(244127);
    expect(actuals.get('Store (Online and on campus)')).toBe(20);
    expect(actuals.get('Fundraiser #1 (Carnival) - Wristbands/medallions/etc.')).toBe(9097);
    expect(actuals.get('Community Fundraisers/Parties with a Purpose')).toBe(6212);
    expect(actuals.get('Snacks for classrooms')).toBe(147);
    expect(actuals.get('Additional Staffing funds (Music, Art & PE)')).toBe(85000);
    expect(actuals.get('Admin - Accounting')).toBe(80);
    expect(actuals.get('Admin - PTA expenses')).toBe(208);
    expect(actuals.get('Admin - Bank & credit card fees')).toBe(30);
    expect(actuals.get('Admin - Google Drive')).toBe(58);
    expect(actuals.get('Admin - Liability insurance')).toBe(505);
    expect(actuals.get('Admin - Tax return preparation')).toBe(250);
    expect(actuals.get('Admin - Website')).toBe(0);
    expect(actuals.get('Fundraiser - Sponsorship signs')).toBe(6446);
    expect(actuals.get('Fundraiser #1 (Carnival)')).toBe(10994);
    expect(actuals.get('Academic Enrichment')).toBe(10000);
    expect(actuals.get('Student & teacher merch')).toBe(7036);
    expect(actuals.get('School Improvements')).toBe(1192);
    expect(actuals.get('Community events')).toBe(114);
    expect(actuals.get('Cultural arts')).toBe(3562);
    expect(actuals.get('Hospitality - End of semester gifts')).toBe(247);
    expect(actuals.get('GreenWorks')).toBe(620);
    expect(actuals.get('Library')).toBe(1188);
    expect(actuals.get('Teacher lounge coffee & food')).toBe(37);
    expect(actuals.get('Teacher grant program for Fall')).toBe(3574);
    expect(actuals.get('Unified Champions')).toBe(600);
  });
});

describe('generateMonthBudget', () => {
  it.skipIf(!hasBudgetFixtures)(
    'updates actuals, header, and totals from P&L + August template',
    () => {
      const template = readFileSync(augustFixture, 'utf8');
      const pl = readFileSync(plFixture, 'utf8');
      const {actuals} = extractPlBudgetActuals(pl);
      const result = generateMonthBudget({
        asOfDate: '2026-09-12',
        bankBalanceCents: 15000000,
        plActuals: actuals,
        previousLabel: 'August 2026',
        templateCsv: template,
      });

      expect(result.unmatchedBudgetLines).toEqual([]);
      const rows = parseCsv(result.csv);
      expect(rows[0]?.[1]).toBe('current balance $150,000.00');
      // $150,000 balance − $27,500 carry-forward − $85,000 staffing reserve
      expect(rows[0]?.[2]).toBe('available for expenses $37,500.00');
      expect(rows[0]?.[3]).toContain('Key changes from August 2026');
      expect(rows[0]?.[3]).toContain('Over budget:');
      expect(rows[0]?.[3]).toContain('Fundraiser #1 (Carnival) $10,994 vs $9,000');
      expect(rows[0]?.[3]).toContain('Fundraiser - Sponsorship signs $6,446 vs $5,300');

      const family = rows.find((r) => r[0]?.startsWith('Annual Fund — Families'));
      expect(family?.[2]).toBe('$244,127');

      const carnivalIncome = rows.find((r) =>
        r[0]?.startsWith('Fundraiser #1 (Carnival) - Wristbands'),
      );
      expect(carnivalIncome?.[2]).toBe('$9,097');

      const carnivalExpense = rows.find((r) => r[0] === 'Fundraiser #1 (Carnival)');
      expect(carnivalExpense?.[2]).toBe('$10,994');

      const section = rows.find((r) => r[0]?.startsWith('INCOME'));
      expect(section?.[2]).toContain('9/12/26');
    },
  );
});
