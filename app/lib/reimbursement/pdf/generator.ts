import {jsPDF} from 'jspdf';

export interface PDFData {
  submission: {
    checkAmount?: number | null;
    checkNumber?: string | null;
    dateApproved?: string | null;
    datePaid?: string | null;
    id: string;
    submittedAt: string;
    totalAmount: number;
  };
  requester: {
    payableTo: string;
    email: string;
    phone?: string;
    address: string;
    dateOfRequest: string;
    dateCheckNeeded: string;
    invoiceNumber?: string;
  };
  receipts: Array<{
    date: string;
    description: string;
    amount: number;
    placeOfPurchase?: string;
    budgetAccount: string;
  }>;
  budget: {
    primaryAccount: string;
    splitAccounts: boolean;
  };
}

function formatCurrency(amount: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
  }).format(amount);
}

function formatDate(dateString: string): string {
  if (!dateString) return '';
  return new Date(dateString).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function treasurerRowHeight(
  doc: jsPDF,
  boxX: number,
  y: number,
  innerRight: number,
  label: string,
  value: string,
): number {
  const labelX = boxX + 3;
  const valueStart = boxX + 36;
  const valueWidth = Math.max(14, innerRight - valueStart);
  const lineGap = 4;
  doc.text(label, labelX, y);
  if (value) {
    const lines = doc.splitTextToSize(value, valueWidth);
    doc.text(lines, valueStart, y);
    return Math.max(8, lines.length * lineGap + 4);
  }
  doc.line(valueStart, y + 1, innerRight, y + 1);
  return 8;
}

export async function generatePDF(data: PDFData): Promise<Uint8Array> {
  const {submission, requester, receipts, budget} = data;
  const doc = new jsPDF();

  // Header
  doc.setFontSize(14);
  doc.setFont('helvetica', 'bold');
  doc.text('BHE PTA Check Request', 105, 18, {align: 'center'});

  // Horizontal line
  doc.setDrawColor(200);
  doc.line(20, 23, 190, 23);

  // Submission Info
  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(0);
  doc.text(`Reference: ${submission.id}`, 20, 30);
  doc.text(`Submitted: ${formatDate(submission.submittedAt)}`, 140, 30);

  // Check Request Info Section — condensed two-column layout
  let yPos = 38;
  doc.setFontSize(10);
  doc.setFont('helvetica', 'bold');
  doc.text('Check Request Information', 20, yPos);

  yPos += 6;
  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');

  const labelX = 20;
  const valueX = 50;
  const labelX2 = 110;
  const valueX2 = 140;

  doc.text('Payable to:', labelX, yPos);
  doc.text(requester.payableTo, valueX, yPos);
  doc.text('Email:', labelX2, yPos);
  doc.text(requester.email, valueX2, yPos);
  yPos += 5;

  if (requester.phone) {
    doc.text('Phone:', labelX, yPos);
    doc.text(requester.phone, valueX, yPos);
    yPos += 5;
  }

  // Own row, full width: a street address is longer than the old column beside Phone.
  const addressText = requester.address.trim() || '—';
  doc.text('Address:', labelX, yPos);
  const addressLines = doc.splitTextToSize(addressText, 190 - valueX);
  doc.text(addressLines, valueX, yPos);
  yPos += addressLines.length > 1 ? (addressLines.length - 1) * 4 + 5 : 5;

  doc.text('Date of Request:', labelX, yPos);
  doc.text(formatDate(requester.dateOfRequest), valueX, yPos);
  doc.text('Check Needed:', labelX2, yPos);
  doc.text(formatDate(requester.dateCheckNeeded), valueX2, yPos);
  yPos += 5;
  if (requester.invoiceNumber) {
    doc.text('Invoice #:', labelX, yPos);
    doc.text(requester.invoiceNumber, valueX, yPos);
    yPos += 5;
  }

  // Budget Account Section
  yPos += 6;
  doc.setFontSize(10);
  doc.setFont('helvetica', 'bold');
  doc.text('Budget Account', 20, yPos);

  yPos += 6;
  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.text(`Primary Account: ${budget.primaryAccount}`, 20, yPos);

  // Receipts Table
  yPos += 10;
  doc.setFontSize(10);
  doc.setFont('helvetica', 'bold');
  doc.text('Expense Details', 20, yPos);

  yPos += 8;

  // Table column positions and widths
  const cols = {
    date: {x: 22, w: 18},
    desc: {x: 42, w: 46},
    place: {x: 90, w: 23},
    account: {x: 115, w: 51},
    amount: {x: 168, w: 22},
  };

  // Table header
  doc.setFontSize(9);
  doc.setFont('helvetica', 'bold');
  doc.text('Date', cols.date.x, yPos);
  doc.text('Description', cols.desc.x, yPos);
  doc.text('Place', cols.place.x, yPos);
  doc.text('Account', cols.account.x, yPos);
  doc.text('Amount', cols.amount.x, yPos);

  yPos += 8;

  // Table rows with text wrapping
  doc.setFont('helvetica', 'normal');
  const lineHeight = 4;
  receipts.forEach((receipt, index) => {
    const descLines = doc.splitTextToSize(receipt.description, cols.desc.w);
    const placeLines = doc.splitTextToSize(receipt.placeOfPurchase || '-', cols.place.w);
    const accountLines = doc.splitTextToSize(receipt.budgetAccount, cols.account.w);
    const maxLines = Math.max(descLines.length, placeLines.length, accountLines.length);
    const rowHeight = Math.max(8, maxLines * lineHeight + 4);

    if (index % 2 === 1) {
      doc.setFillColor(250, 250, 250);
      doc.rect(20, yPos - 5, 170, rowHeight, 'F');
    }

    doc.text(formatDate(receipt.date), cols.date.x, yPos);
    doc.text(descLines, cols.desc.x, yPos);
    doc.text(placeLines, cols.place.x, yPos);
    doc.text(accountLines, cols.account.x, yPos);
    doc.text(formatCurrency(receipt.amount), cols.amount.x, yPos);

    yPos += rowHeight;
  });

  // Total line
  yPos += 5;
  doc.setDrawColor(200);
  doc.line(130, yPos - 3, 190, yPos - 3);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.text('Total:', 148, yPos + 2);
  doc.text(formatCurrency(submission.totalAmount), 168, yPos + 2);

  // Treasurer's Notes box and Remarks
  yPos += 16;
  doc.setDrawColor(0);
  doc.setTextColor(0);

  // Treasurer section (filled lines when admin has saved data)
  const boxX = 20;
  const boxW = 90;
  const innerRight = boxX + boxW - 2;
  let boxY = yPos + 7;
  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');

  const dateReceivedStr = formatDate(submission.submittedAt);
  const dateApprovedStr = submission.dateApproved?.trim()
    ? formatDate(submission.dateApproved.trim())
    : '';
  const datePaidStr = submission.datePaid?.trim() ? formatDate(submission.datePaid.trim()) : '';
  const checkNumStr = submission.checkNumber?.trim() ?? '';
  const checkAmtStr =
    submission.checkAmount != null && !Number.isNaN(Number(submission.checkAmount))
      ? formatCurrency(Number(submission.checkAmount))
      : '';

  boxY += treasurerRowHeight(doc, boxX, boxY, innerRight, 'Date Received:', dateReceivedStr);
  boxY += treasurerRowHeight(doc, boxX, boxY, innerRight, 'Date Approved:', dateApprovedStr);
  boxY += treasurerRowHeight(doc, boxX, boxY, innerRight, 'Date Paid:', datePaidStr);
  boxY += treasurerRowHeight(doc, boxX, boxY, innerRight, 'Check Number:', checkNumStr);
  boxY += treasurerRowHeight(doc, boxX, boxY, innerRight, 'Amount of Check:', checkAmtStr);

  const boxH = Math.max(52, boxY - (yPos + 7) + 6);

  // Signature lines
  yPos += boxH + 14;
  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');

  doc.text('First Board Member:', 20, yPos);
  doc.line(58, yPos + 1, 190, yPos + 1);

  yPos += 10;
  doc.text('Second Board Member:', 20, yPos);
  doc.line(62, yPos + 1, 190, yPos + 1);

  // Footer
  yPos += 16;
  doc.setFontSize(8);
  doc.setFont('helvetica', 'italic');
  doc.setTextColor(128);
  doc.text('This document was automatically generated. Please retain for your records.', 105, 280, {
    align: 'center',
  });
  doc.text('Note: Sales tax cannot be reimbursed.', 105, 285, {
    align: 'center',
  });

  // Return as Uint8Array
  const arrayBuffer = doc.output('arraybuffer');
  return new Uint8Array(arrayBuffer);
}
