const assert = require('node:assert/strict');
const test = require('node:test');
const {
  cleanText,
  sanitizeFilenamePart,
  parseDateLabel,
  extractYearText,
  extractResultYear,
  formatAccountPrefix,
  createFilenameAllocator,
  isPdfBuffer,
  isConfirmButtonLabel,
  listMatchesYear,
  formatYearsSummary,
  extractLast4Digits,
  normalizeCardsSiteUrl,
  buildUploadedIndex,
  isStatementDocType,
  isCreditCardAccount,
  isUploadedInIndex,
} = require('./bea-estatement-downloader.user.js');

test('parseDateLabel handles BEA Chinese and English date strings', () => {
  assert.equal(parseDateLabel('2026年11月5日'), '2026-11-05');
  assert.equal(parseDateLabel('2026年9月5日'), '2026-09-05');
  assert.equal(parseDateLabel('2026年11月'), '2026-11');
  assert.equal(parseDateLabel('05 Nov 2026'), '2026-11-05');
  assert.equal(parseDateLabel('Nov 5, 2026'), '2026-11-05');
  assert.equal(parseDateLabel('05/11/2026'), '2026-11-05');
  assert.equal(parseDateLabel('2026/11/5'), '2026-11-05');
});

test('extractYearText and extractResultYear parse filter years and summary line', () => {
  assert.equal(extractYearText('2026'), '2026');
  assert.equal(extractYearText(' 2025年 '), '2025');
  assert.equal(extractYearText('全部'), null);
  assert.equal(extractResultYear('顯示2026共11條結果'), '2026');
  assert.equal(extractResultYear('Showing 2025 total 12 results'), '2025');
});

test('formatAccountPrefix combines account name and number cleanly without duplication', () => {
  assert.equal(
    formatAccountPrefix('顯卓理財戶口', '015-000-00-00000-0'),
    '顯卓理財戶口 015-000-00-00000-0'
  );
  assert.equal(
    formatAccountPrefix('顯卓理財戶口 015-000-00-00000-0', '015-000-00-00000-0'),
    '顯卓理財戶口 015-000-00-00000-0'
  );
  assert.equal(formatAccountPrefix('', ''), 'BEA_Account');
});

test('createFilenameAllocator builds clean names and deduplicates same-day advices', () => {
  const next = createFilenameAllocator();
  assert.equal(
    next('顯卓理財戶口 015-000-00-00000-0', '2026-11-05', '結單'),
    '顯卓理財戶口 015-000-00-00000-0_2026-11-05_結單.pdf'
  );
  assert.equal(
    next('顯卓理財戶口 015-000-00-00000-0', '2026-11-05', '轉賬/通知書'),
    '顯卓理財戶口 015-000-00-00000-0_2026-11-05_轉賬-通知書.pdf'
  );
  assert.equal(
    next('顯卓理財戶口 015-000-00-00000-0', '2026-11-05', '轉賬/通知書'),
    '顯卓理財戶口 015-000-00-00000-0_2026-11-05_轉賬-通知書_2.pdf'
  );
});

test('isPdfBuffer verifies %PDF- magic header (including with leading banner) and rejects non-PDF data', () => {
  const pdfBuf = Uint8Array.from(Buffer.from('%PDF-1.7\n...')).buffer;
  const bannerPdfBuf = Uint8Array.from(Buffer.from('164000000000000     0000-0000-00     \n%PDF-1.4\n...')).buffer;
  const jsonBuf = Uint8Array.from(Buffer.from('{"error":"timeout"}')).buffer;
  assert.equal(isPdfBuffer(pdfBuf), true);
  assert.equal(isPdfBuffer(bannerPdfBuf), true);
  assert.equal(isPdfBuffer(jsonBuf), false);
  assert.equal(isPdfBuffer(new ArrayBuffer(3)), false);
});

test('cleanText and sanitizeFilenamePart strip illegal chars', () => {
  assert.equal(cleanText('  World\u00a0Card  '), 'World Card');
  assert.equal(sanitizeFilenamePart('A/B:C*D?'), 'A-B-C-D');
});

test('isConfirmButtonLabel matches Traditional/Simplified/English filter confirm labels', () => {
  assert.equal(isConfirmButtonLabel('確定'), true);
  assert.equal(isConfirmButtonLabel('确定'), true);
  assert.equal(isConfirmButtonLabel('Confirm'), true);
  assert.equal(isConfirmButtonLabel('清除'), false);
  assert.equal(isConfirmButtonLabel('搜尋和篩選'), false);
});

test('listMatchesYear guards against stale list from another year', () => {
  assert.equal(listMatchesYear([{ dateStr: '2025-12-05' }], '2025'), true);
  assert.equal(listMatchesYear([{ dateStr: '2026-11-05' }], '2025'), false);
  assert.equal(listMatchesYear([], '2024'), true);
});

test('formatYearsSummary shows only years that actually had statements', () => {
  assert.equal(formatYearsSummary([]), '无记录');
  assert.equal(formatYearsSummary(['2026']), '2026');
  assert.equal(formatYearsSummary(['2026', '2025']), '2026、2025');
  assert.equal(formatYearsSummary(['2026', '2025', '2024', '2023']), '2026–2023，共 4 年');
});

test('extractLast4Digits and normalizeCardsSiteUrl handle card numbers and site origins', () => {
  assert.equal(extractLast4Digits('BEA World Mastercard 5200-00XX-XXXX-1234'), '1234');
  assert.equal(extractLast4Digits('015-000-00-00000-0'), '0000');
  assert.equal(extractLast4Digits('No digits'), '');
  assert.equal(normalizeCardsSiteUrl('cards.example.com/path/'), 'https://cards.example.com');
  assert.equal(normalizeCardsSiteUrl('http://localhost:8080/api'), 'http://localhost:8080');
  assert.equal(normalizeCardsSiteUrl('javascript:alert(1)'), '');
  assert.equal(normalizeCardsSiteUrl(''), '');
});

test('buildUploadedIndex and isUploadedInIndex match statements while ignoring advices and tombstones', () => {
  const index = buildUploadedIndex({
    s1: { digits: '1234', statementDate: '2026-11-05' },
    s2: { digits: '1234', statementDate: '2026-10-05', x: 1 },
    s3: { digits: '5678', statementDate: '2026-09-12' },
  });
  assert.equal(index.count, 2);
  assert.equal(index.digitsSet.has('1234'), true);
  assert.equal(index.digitsSet.has('5678'), true);
  assert.equal(isStatementDocType('結單'), true);
  assert.equal(isStatementDocType('電子結單'), true);
  assert.equal(isStatementDocType('信用卡賬單'), true);
  assert.equal(isStatementDocType('轉賬通知書'), false);
  assert.equal(isUploadedInIndex(index, 'BEA Card 5200-XXXX-XXXX-1234', '2026-11-05', '結單'), true);
  assert.equal(isUploadedInIndex(index, 'BEA Card 5200-XXXX-XXXX-1234', '2026-11-20', '結單'), true);
  assert.equal(isUploadedInIndex(index, 'BEA Card 5200-XXXX-XXXX-1234', '2026-11-05', '轉賬通知書'), false);
  assert.equal(isUploadedInIndex(index, 'BEA Card 5200-XXXX-XXXX-1234', '2026-10-05', '結單'), false);
  assert.equal(isUploadedInIndex(index, '顯卓理財戶口 015-000-00-00000-0', '2026-11-05', '結單'), false);
});

test('isCreditCardAccount selects credit cards and skips deposit accounts', () => {
  const index = buildUploadedIndex({ s1: { digits: '1234', statementDate: '2026-11-05' } });
  assert.equal(isCreditCardAccount({ name: '顯卓理財戶口', number: '015-000-00-00000-0' }, index), false);
  assert.equal(isCreditCardAccount({ name: '銀聯雙幣鑽石信用卡', number: '6200-0000-0000-1234' }, index), true);
  assert.equal(isCreditCardAccount({ name: 'World萬事達卡', number: '5400-0000-0000-5678' }, index), true);
  assert.equal(isCreditCardAccount({ name: '某信用卡', number: '4000-0000-0000-9999' }, null), true);
});
