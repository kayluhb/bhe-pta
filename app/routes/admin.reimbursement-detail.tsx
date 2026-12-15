import {
  type ButtonHTMLAttributes,
  type ChangeEvent,
  type DragEvent,
  type ReactNode,
  useEffect,
  useState,
} from 'react';
import {useLoaderData, useRevalidator} from 'react-router';
import {SearchableBudgetAccountSelect} from '~/components/reimbursement/SearchableBudgetAccountSelect';
import {requireAdmin, type SessionPayload} from '~/lib/admin/auth';
import {
  ADMIN_SUBMISSION_STATUS_LABELS,
  ADMIN_SUBMISSION_STATUSES,
  isAdminSubmissionStatus,
} from '~/lib/admin/reimbursement-submission-statuses';
import {getCloudflare} from '~/lib/cloudflare-context';
import {formatUsd} from '~/lib/format-currency';
import {mergeParentMeta} from '~/lib/meta';
import type {Route} from './+types/admin.reimbursement-detail';

export function meta({matches}: Route.MetaArgs) {
  return mergeParentMeta(matches, [{title: 'Submission Details | Admin'}]);
}

interface SchoolYearOption {
  id: string;
  label: string;
}

interface Submission {
  id: string;
  requester_name: string;
  requester_email: string;
  requester_phone: string | null;
  school_year_id: string;
  school_year_label: string | null;
  status: string;
  total_amount: number;
  pdf_key: string | null;
  submitted_at: string;
  updated_at: string;
  admin_notes: string | null;
  check_amount: number | null;
  check_number: string | null;
  date_approved?: string | null;
  date_paid?: string | null;
}

interface ReceiptEntry {
  id: string;
  submission_id: string;
  receipt_date: string;
  description: string;
  amount: number;
  category: string | null;
  vendor: string | null;
  sort_order: number;
}

interface FileAttachment {
  id: string;
  submission_id: string;
  r2_key: string;
  original_filename: string;
  content_type: string;
  file_size: number;
  sort_order: number;
}

export async function loader({request, params, context}: Route.LoaderArgs) {
  const env = getCloudflare(context).env;
  const auth = await requireAdmin(request, env);
  if (auth instanceof Response) return auth;
  const user: SessionPayload = auth;

  const id = params.id;
  const db = env.REIMBURSEMENT_DB;

  const results = await db.batch([
    db
      .prepare(
        `SELECT s.*, y.label AS school_year_label
         FROM submissions s
         LEFT JOIN school_years y ON y.id = s.school_year_id
         WHERE s.id = ?`,
      )
      .bind(id),
    db
      .prepare('SELECT * FROM receipt_entries WHERE submission_id = ? ORDER BY sort_order')
      .bind(id),
    db
      .prepare('SELECT * FROM file_attachments WHERE submission_id = ? ORDER BY sort_order')
      .bind(id),
    db.prepare('SELECT id, label FROM school_years ORDER BY sort_order DESC, starts_on DESC'),
  ]);

  const submission = results[0].results[0] as Submission | undefined;
  if (!submission) {
    throw new Response('Not Found', {status: 404});
  }

  const receipts = results[1].results as ReceiptEntry[];
  const files = results[2].results as FileAttachment[];
  const schoolYears = results[3].results as SchoolYearOption[];

  return {files, receipts, schoolYears, submission, user};
}

function StatusBadge({status}: {status: string}) {
  const label = isAdminSubmissionStatus(status) ? ADMIN_SUBMISSION_STATUS_LABELS[status] : status;
  const delivered = status === 'check_delivered';
  const rejected = status === 'rejected';
  const positive =
    status === 'approved' || status === 'check_written' || status === 'check_deposited';
  const tone =
    delivered || positive
      ? 'bg-[#DCEBE0] text-[#2E6B43]'
      : rejected
        ? 'bg-[#F8E4E2] text-[#B42318]'
        : 'bg-[#F3E6C8] text-[#1C2B24]';

  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-body font-semibold text-xs ${tone}`}
    >
      {delivered ? <CheckIcon /> : null}
      {label}
    </span>
  );
}

function formatDate(dateStr: string): string {
  try {
    const trimmed = dateStr.trim();
    const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    const date = day
      ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
      : new Date(trimmed);
    return date.toLocaleDateString('en-US', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return dateStr;
  }
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isoDateForInput(value: string | null | undefined): string {
  if (value == null || !String(value).trim()) return '';
  const t = String(value).trim();
  return t.length >= 10 ? t.slice(0, 10) : t;
}

function checkAmountInputFromDb(value: number | null): string {
  if (value == null || Number.isNaN(Number(value))) return '';
  return Number(value).toFixed(2);
}

function titleCaseName(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return 'Requester';
  return trimmed
    .split(/\s+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

function formatPhoneDisplay(value: string): string {
  const digits = value.replace(/\D/g, '');
  const local = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (local.length !== 10) return value;
  return `(${local.slice(0, 3)}) ${local.slice(3, 6)}-${local.slice(6)}`;
}

function fileKindBadge(contentType: string, filename: string): 'PDF' | 'IMG' {
  const type = contentType.toLowerCase();
  const name = filename.toLowerCase();
  if (type.includes('pdf') || name.endsWith('.pdf')) return 'PDF';
  return 'IMG';
}

function amountsMatch(input: string, total: number): boolean {
  if (input.trim() === '') return false;
  const amount = Number(input);
  if (Number.isNaN(amount)) return false;
  return Math.abs(amount - total) < 0.005;
}

type TrackerStepState = 'complete' | 'current' | 'upcoming';

interface TrackerStep {
  detail: string;
  label: string;
  state: TrackerStepState;
  tone?: 'danger';
}

function trackerSteps(submission: Submission): TrackerStep[] {
  const submittedDetail = formatDate(submission.submitted_at);
  const approvedDetail = submission.date_approved?.trim()
    ? formatDate(submission.date_approved)
    : '';
  const paidParts = [
    submission.date_paid?.trim() ? formatDate(submission.date_paid) : '',
    submission.check_number?.trim() ? `Check #${submission.check_number.trim()}` : '',
  ].filter(Boolean);
  const paidDetail = paidParts.join(' · ');
  const flow: Array<{detail: string; key: string; label: string}> = [
    {detail: submittedDetail, key: 'pending', label: 'Submitted'},
    {detail: approvedDetail, key: 'approved', label: 'Approved'},
    {detail: paidDetail, key: 'check_written', label: 'Paid'},
    {detail: '', key: 'check_delivered', label: 'Delivered'},
  ];

  if (submission.status === 'rejected' || !isAdminSubmissionStatus(submission.status)) {
    return [
      {detail: submittedDetail, label: 'Submitted', state: 'complete'},
      {
        detail: 'Current status',
        label: submission.status === 'rejected' ? 'Rejected' : submission.status,
        state: 'current',
        tone: submission.status === 'rejected' ? 'danger' : undefined,
      },
    ];
  }

  if (submission.status === 'check_deposited') {
    return [
      ...flow.map((step) => ({detail: step.detail, label: step.label, state: 'complete' as const})),
      {detail: 'Current status', label: 'Deposited', state: 'current'},
    ];
  }

  const currentIndex = Math.max(
    0,
    flow.findIndex((step) => step.key === submission.status),
  );
  return flow.map((step, index) => {
    const state: TrackerStepState =
      index < currentIndex ? 'complete' : index === currentIndex ? 'current' : 'upcoming';
    let detail = step.detail;
    if (state === 'current' && (step.key === 'check_delivered' || detail === '')) {
      detail = 'Current status';
    }
    return {detail, label: step.label, state};
  });
}

const ADMIN_LINKS = [
  {current: true, href: '/admin/reimbursements', label: 'Reimbursements'},
  {current: false, href: '/admin/membership', label: 'Membership'},
  {current: false, href: '/admin/budgets', label: 'Budgets'},
  {current: false, href: '/admin/annual-fund', label: 'Annual Fund'},
  {current: false, href: '/admin/school-years', label: 'School years'},
] as const;

const fieldClass =
  'h-11 w-full rounded-lg border border-[#D9D1C0] bg-white px-3 font-body text-[#1C2B24] text-sm focus:border-[#1F3B2D] focus:outline-none';
const labelClass = 'mb-1.5 block font-body font-medium text-[#1C2B24] text-sm';
const cardClass = 'rounded-[14px] border border-[#E3DCCD] bg-white px-5 py-5 sm:px-6 sm:py-6';
const cardTitleClass = 'mb-4 font-heading font-bold text-[#1C2B24] text-lg';
const sectionLabelClass =
  'mb-3 font-body font-bold text-[#5B665F] text-[13px] uppercase tracking-[0.06em]';

function CheckIcon() {
  return (
    <svg aria-hidden="true" className="h-3.5 w-3.5" fill="none" viewBox="0 0 16 16">
      <path
        d="M3.5 8.2 6.4 11l6.1-6.2"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.8"
      />
    </svg>
  );
}

function IconButton({
  children,
  disabled,
  label,
  onClick,
}: {
  children: ReactNode;
  disabled?: boolean;
  label: string;
  onClick?: ButtonHTMLAttributes<HTMLButtonElement>['onClick'];
}) {
  return (
    <button
      aria-label={label}
      className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-[#D9D1C0] bg-white text-[#1C2B24] hover:bg-[#F5F1E8] disabled:cursor-not-allowed disabled:opacity-50"
      disabled={disabled}
      onClick={onClick}
      type="button"
    >
      {children}
    </button>
  );
}

function FileGlyph() {
  return (
    <svg
      aria-hidden="true"
      className="h-8 w-8 shrink-0 text-[#1F3B2D]"
      fill="none"
      viewBox="0 0 24 24"
    >
      <path
        d="M7 3h7l5 5v13a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth="1.6"
      />
      <path d="M14 3v6h6" stroke="currentColor" strokeLinejoin="round" strokeWidth="1.6" />
    </svg>
  );
}

function RefreshGlyph() {
  return (
    <svg aria-hidden="true" className="h-4 w-4" fill="none" viewBox="0 0 24 24">
      <path
        d="M20 12a8 8 0 1 1-2.2-5.6M20 4v5h-5"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="2"
      />
    </svg>
  );
}

function TrashGlyph() {
  return (
    <svg aria-hidden="true" className="h-4 w-4" fill="none" viewBox="0 0 24 24">
      <path
        d="M4 7h16M9 7V5h6v2M8 7l1 12h6l1-12"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="2"
      />
    </svg>
  );
}

const RECEIPT_CONVERSION_NOTE_PREFIX = '[Receipt conversion] ';

/** Lines written by convert/upload amount checks (tax included, wrong total, etc.). */
function receiptConversionAlertsFromNotes(notes: string | null | undefined): string[] {
  if (!notes) return [];
  return notes
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith(RECEIPT_CONVERSION_NOTE_PREFIX))
    .map((line) => line.slice(RECEIPT_CONVERSION_NOTE_PREFIX.length).trim())
    .filter(Boolean);
}

export default function AdminReimbursementDetail() {
  const {files, receipts, schoolYears, submission} = useLoaderData<typeof loader>();
  const revalidator = useRevalidator();
  const [status, setStatus] = useState(submission.status);
  const [notes, setNotes] = useState(submission.admin_notes ?? '');
  const [requesterName, setRequesterName] = useState(submission.requester_name);
  const [requesterEmail, setRequesterEmail] = useState(submission.requester_email);
  const [requesterPhone, setRequesterPhone] = useState(submission.requester_phone ?? '');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [skipEmail, setSkipEmail] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [removingLineId, setRemovingLineId] = useState<string | null>(null);
  const [removingAttachmentId, setRemovingAttachmentId] = useState<string | null>(null);
  const [regeneratingPdf, setRegeneratingPdf] = useState(false);
  const [removingPdf, setRemovingPdf] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [convertingAttachmentId, setConvertingAttachmentId] = useState<string | null>(null);
  const [uploadFeedback, setUploadFeedback] = useState<{
    type: 'success' | 'error' | 'warning';
    message: string;
  } | null>(null);
  const [amountAlertMessages, setAmountAlertMessages] = useState<string[]>(() =>
    receiptConversionAlertsFromNotes(submission.admin_notes),
  );
  const [nudgeSending, setNudgeSending] = useState(false);
  const [copiedId, setCopiedId] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [toast, setToast] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [checkAmountInput, setCheckAmountInput] = useState(() =>
    checkAmountInputFromDb(submission.check_amount),
  );
  const [checkNumber, setCheckNumber] = useState(submission.check_number ?? '');
  const [datePaid, setDatePaid] = useState(() => isoDateForInput(submission.date_paid));
  const [schoolYearId, setSchoolYearId] = useState(submission.school_year_id);
  const [receiptCategories, setReceiptCategories] = useState<Record<string, string>>(() =>
    Object.fromEntries(receipts.map((r) => [r.id, r.category ?? ''])),
  );

  useEffect(() => {
    setRequesterName(submission.requester_name);
    setRequesterEmail(submission.requester_email);
    setRequesterPhone(submission.requester_phone ?? '');
  }, [submission.requester_name, submission.requester_email, submission.requester_phone]);

  useEffect(() => {
    setCheckAmountInput(checkAmountInputFromDb(submission.check_amount));
    setCheckNumber(submission.check_number ?? '');
    setDatePaid(isoDateForInput(submission.date_paid));
  }, [submission.check_amount, submission.check_number, submission.date_paid]);

  useEffect(() => {
    setSchoolYearId(submission.school_year_id);
  }, [submission.school_year_id]);

  useEffect(() => {
    setStatus(submission.status);
    setNotes(submission.admin_notes ?? '');
    setAmountAlertMessages(receiptConversionAlertsFromNotes(submission.admin_notes));
  }, [submission.status, submission.admin_notes]);

  useEffect(() => {
    setReceiptCategories(Object.fromEntries(receipts.map((r) => [r.id, r.category ?? ''])));
  }, [receipts]);

  const schoolYearDirty = schoolYearId !== submission.school_year_id;
  const contactDirty =
    requesterName !== submission.requester_name ||
    requesterEmail !== submission.requester_email ||
    (requesterPhone.trim() || '') !== (submission.requester_phone?.trim() || '');
  const treasurerDirty =
    checkAmountInput !== checkAmountInputFromDb(submission.check_amount) ||
    checkNumber !== (submission.check_number ?? '') ||
    datePaid !== isoDateForInput(submission.date_paid);
  const statusDirty = status !== submission.status || notes !== (submission.admin_notes ?? '');
  const dirtyReceiptCategories = receipts.filter(
    (r) => (receiptCategories[r.id] ?? '') !== (r.category ?? ''),
  );
  const receiptsDirty = dirtyReceiptCategories.length > 0;
  const isDirty = schoolYearDirty || contactDirty || treasurerDirty || statusDirty || receiptsDirty;
  const unsavedChangeCount =
    (schoolYearId !== submission.school_year_id ? 1 : 0) +
    (requesterName !== submission.requester_name ? 1 : 0) +
    (requesterEmail !== submission.requester_email ? 1 : 0) +
    ((requesterPhone.trim() || '') !== (submission.requester_phone?.trim() || '') ? 1 : 0) +
    (checkAmountInput !== checkAmountInputFromDb(submission.check_amount) ? 1 : 0) +
    (checkNumber !== (submission.check_number ?? '') ? 1 : 0) +
    (datePaid !== isoDateForInput(submission.date_paid) ? 1 : 0) +
    (status !== submission.status ? 1 : 0) +
    (notes !== (submission.admin_notes ?? '') ? 1 : 0) +
    dirtyReceiptCategories.length;

  useEffect(() => {
    if (isDirty) setFeedback(null);
  }, [isDirty]);

  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isDirty]);

  useEffect(() => {
    if (!toast) return;
    const timeoutId = window.setTimeout(() => setToast(null), 4000);
    return () => window.clearTimeout(timeoutId);
  }, [toast]);

  const handleDiscard = () => {
    setRequesterName(submission.requester_name);
    setRequesterEmail(submission.requester_email);
    setRequesterPhone(submission.requester_phone ?? '');
    setStatus(submission.status);
    setNotes(submission.admin_notes ?? '');
    setSkipEmail(false);
    setCheckAmountInput(checkAmountInputFromDb(submission.check_amount));
    setCheckNumber(submission.check_number ?? '');
    setDatePaid(isoDateForInput(submission.date_paid));
    setSchoolYearId(submission.school_year_id);
    setReceiptCategories(
      Object.fromEntries(receipts.map((receipt) => [receipt.id, receipt.category ?? ''])),
    );
    setFeedback(null);
  };

  const copySubmissionId = async () => {
    try {
      await navigator.clipboard.writeText(submission.id);
      setCopiedId(true);
      window.setTimeout(() => setCopiedId(false), 2000);
    } catch {
      setFeedback({message: 'Could not copy the submission ID.', type: 'error'});
    }
  };

  const handleSave = async () => {
    if (!isDirty || saving) return;

    let check_amount: number | null = null;
    if (treasurerDirty && checkAmountInput.trim() !== '') {
      const n = Number(checkAmountInput);
      if (Number.isNaN(n) || n < 0) {
        setFeedback({
          type: 'error',
          message: 'Check amount must be a valid non-negative number.',
        });
        return;
      }
      check_amount = n;
    } else if (treasurerDirty) {
      check_amount = null;
    }

    setSaving(true);
    setFeedback(null);
    const successes: string[] = [];
    const failures: string[] = [];

    if (schoolYearDirty) {
      try {
        const res = await fetch(
          `/api/admin/reimbursements/${encodeURIComponent(submission.id)}/school-year`,
          {
            body: JSON.stringify({school_year_id: schoolYearId}),
            headers: {'Content-Type': 'application/json'},
            method: 'POST',
          },
        );
        const data = (await res.json().catch(() => ({}))) as {error?: string};
        if (!res.ok) {
          throw new Error(data.error || 'Failed to update school year');
        }
        successes.push('School year updated');
      } catch (err) {
        failures.push(err instanceof Error ? err.message : 'Failed to update school year.');
      }
    }

    if (contactDirty) {
      try {
        const res = await fetch(
          `/api/admin/reimbursements/${encodeURIComponent(submission.id)}/contact`,
          {
            body: JSON.stringify({
              requester_email: requesterEmail,
              requester_name: requesterName,
              requester_phone: requesterPhone.trim() === '' ? null : requesterPhone.trim(),
            }),
            headers: {'Content-Type': 'application/json'},
            method: 'POST',
          },
        );
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as {error?: string};
          throw new Error(data.error || (await res.text()) || 'Failed to save contact info');
        }
        successes.push('Contact info saved');
      } catch (err) {
        failures.push(err instanceof Error ? err.message : 'Failed to save contact info.');
      }
    }

    if (treasurerDirty) {
      try {
        const res = await fetch(
          `/api/admin/reimbursements/${encodeURIComponent(submission.id)}/treasurer-fields`,
          {
            body: JSON.stringify({
              check_amount,
              check_number: checkNumber.trim() === '' ? null : checkNumber.trim(),
              date_paid: datePaid.trim() === '' ? null : datePaid.trim(),
            }),
            headers: {'Content-Type': 'application/json'},
            method: 'POST',
          },
        );
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          pdfRegenerated?: boolean;
          success?: boolean;
          warning?: string;
        };
        if (!res.ok) {
          throw new Error(data.error || (await res.text()) || 'Failed to save check details');
        }
        successes.push(
          data.warning
            ? data.warning.replace(/\.$/, '')
            : data.pdfRegenerated
              ? 'Check details saved and the request PDF was updated'
              : 'Check details saved',
        );
      } catch (err) {
        failures.push(err instanceof Error ? err.message : 'Failed to save check details.');
      }
    }

    if (statusDirty) {
      try {
        const res = await fetch(
          `/api/admin/reimbursements/${encodeURIComponent(submission.id)}/status`,
          {
            body: JSON.stringify({
              notes,
              status,
              ...(status === 'check_delivered' && skipEmail && {skipEmail: true}),
            }),
            headers: {'Content-Type': 'application/json'},
            method: 'POST',
          },
        );
        if (!res.ok) {
          const text = await res.text();
          throw new Error(text || 'Failed to update status');
        }
        successes.push('Status updated');
      } catch (err) {
        failures.push(err instanceof Error ? err.message : 'Failed to update status.');
      }
    }

    if (receiptsDirty) {
      let pdfWarning: string | undefined;
      let pdfRegenerated = false;
      let savedCount = 0;
      for (const receipt of dirtyReceiptCategories) {
        try {
          const res = await fetch(
            `/api/admin/reimbursements/${encodeURIComponent(submission.id)}/receipts/${encodeURIComponent(receipt.id)}`,
            {
              body: JSON.stringify({category: receiptCategories[receipt.id]}),
              headers: {'Content-Type': 'application/json'},
              method: 'POST',
            },
          );
          const data = (await res.json().catch(() => ({}))) as {
            error?: string;
            pdfRegenerated?: boolean;
            warning?: string;
          };
          if (!res.ok) {
            throw new Error(data.error || 'Failed to update budget account');
          }
          savedCount += 1;
          if (data.warning) pdfWarning = data.warning;
          if (data.pdfRegenerated) pdfRegenerated = true;
        } catch (err) {
          failures.push(err instanceof Error ? err.message : 'Failed to update budget account.');
        }
      }
      if (savedCount > 0) {
        successes.push(
          pdfWarning
            ? pdfWarning.replace(/\.$/, '')
            : pdfRegenerated
              ? savedCount === 1
                ? 'Budget account saved and the request PDF was updated'
                : 'Budget accounts saved and the request PDF was updated'
              : savedCount === 1
                ? 'Budget account saved'
                : 'Budget accounts saved',
        );
      }
    }

    if (successes.length > 0) {
      revalidator.revalidate();
    }

    if (failures.length > 0) {
      const prefix = successes.length > 0 ? `${successes.join('. ')}. ` : '';
      setFeedback({
        type: 'error',
        message: `${prefix}${failures.join(' ')}`,
      });
    } else {
      setFeedback({
        type: 'success',
        message: `${successes.join('. ')}.`,
      });
    }

    setSaving(false);
  };

  const handleRemoveLineItem = async (receiptId: string) => {
    if (
      !window.confirm(
        'Remove this line item? The submission total will be recalculated. This cannot be undone.',
      )
    ) {
      return;
    }
    setRemovingLineId(receiptId);
    try {
      const res = await fetch(
        `/api/admin/reimbursements/${encodeURIComponent(submission.id)}/receipts/${encodeURIComponent(receiptId)}`,
        {method: 'DELETE'},
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as {error?: string};
        throw new Error(data.error || 'Failed to remove line item');
      }
      revalidator.revalidate();
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to remove line item.');
    } finally {
      setRemovingLineId(null);
    }
  };

  const attachmentBusy =
    convertingAttachmentId !== null ||
    removingAttachmentId !== null ||
    removingPdf ||
    regeneratingPdf;

  const handleRemoveAttachment = async (attachmentId: string, filename: string) => {
    if (
      !window.confirm(
        `Remove attachment "${filename}"? The file will be deleted from storage. This cannot be undone.`,
      )
    ) {
      return;
    }
    setRemovingAttachmentId(attachmentId);
    try {
      const res = await fetch(
        `/api/admin/reimbursements/${encodeURIComponent(submission.id)}/attachments/${encodeURIComponent(attachmentId)}`,
        {method: 'DELETE'},
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as {error?: string};
        throw new Error(data.error || 'Failed to remove attachment');
      }
      revalidator.revalidate();
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to remove attachment.');
    } finally {
      setRemovingAttachmentId(null);
    }
  };

  const handleConvertAttachment = async (attachmentId: string, filename: string) => {
    setConvertingAttachmentId(attachmentId);
    setUploadFeedback(null);
    try {
      const res = await fetch(
        `/api/admin/reimbursements/${encodeURIComponent(submission.id)}/attachments/${encodeURIComponent(attachmentId)}/convert`,
        {method: 'POST'},
      );
      const data = (await res.json().catch(() => ({}))) as {
        amountAlerts?: Array<{message: string}>;
        error?: string;
        existingFilename?: string;
        skipped?: boolean;
      };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to convert attachment');
      }
      if (data.skipped) {
        setUploadFeedback({
          type: 'success',
          message: `A converted PDF already exists (${data.existingFilename ?? 'existing file'}).`,
        });
      } else if (data.amountAlerts && data.amountAlerts.length > 0) {
        const messages = data.amountAlerts.map((a) => a.message).filter(Boolean);
        setAmountAlertMessages(messages);
        setUploadFeedback({
          type: 'warning',
          message: `Converted ${filename}. See amount alert above Check & treasurer.`,
        });
      } else {
        setUploadFeedback({
          type: 'success',
          message: `Converted ${filename} to an AI PDF and added it to attachments.`,
        });
      }
      revalidator.revalidate();
    } catch (err) {
      setUploadFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to convert attachment.',
      });
    } finally {
      setConvertingAttachmentId(null);
    }
  };

  const handleRegeneratePdf = async () => {
    setRegeneratingPdf(true);
    try {
      const res = await fetch(
        `/api/admin/reimbursements/${encodeURIComponent(submission.id)}/pdf/regenerate`,
        {method: 'POST'},
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as {error?: string};
        throw new Error(data.error || 'Failed to regenerate PDF');
      }
      revalidator.revalidate();
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to regenerate PDF.');
    } finally {
      setRegeneratingPdf(false);
    }
  };

  const handleRemovePdf = async () => {
    if (
      !window.confirm(
        'Remove the submission PDF? The file will be deleted from storage. This cannot be undone.',
      )
    ) {
      return;
    }
    setRemovingPdf(true);
    try {
      const res = await fetch(
        `/api/admin/reimbursements/${encodeURIComponent(submission.id)}/pdf`,
        {method: 'DELETE'},
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as {error?: string};
        throw new Error(data.error || 'Failed to remove PDF');
      }
      revalidator.revalidate();
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to remove PDF.');
    } finally {
      setRemovingPdf(false);
    }
  };

  const handleCashCheckNudge = async () => {
    setNudgeSending(true);
    setToast(null);
    try {
      const res = await fetch(
        `/api/admin/reimbursements/${encodeURIComponent(submission.id)}/cash-check-nudge`,
        {method: 'POST'},
      );
      const data = (await res.json().catch(() => ({}))) as {error?: string};
      if (!res.ok) {
        throw new Error(data.error || 'Failed to send reminder');
      }
      setToast({message: 'Reminder email sent.', type: 'success'});
    } catch (err) {
      setToast({
        message: err instanceof Error ? err.message : 'Failed to send reminder.',
        type: 'error',
      });
    } finally {
      setNudgeSending(false);
    }
  };

  const handleDelete = async () => {
    if (!window.confirm('Are you sure you want to delete this submission?')) return;
    setDeleting(true);
    try {
      const res = await fetch(
        `/api/admin/reimbursements/${encodeURIComponent(submission.id)}/delete`,
        {
          method: 'DELETE',
        },
      );
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || 'Failed to delete submission');
      }
      window.location.href = '/admin/reimbursements';
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to delete submission.');
      setDeleting(false);
    }
  };

  const uploadReceipt = async (file: File) => {
    setUploading(true);
    setUploadFeedback(null);
    try {
      const formData = new FormData();
      formData.append('file', file);
      const res = await fetch(
        `/api/admin/reimbursements/${encodeURIComponent(submission.id)}/upload`,
        {
          body: formData,
          method: 'POST',
        },
      );
      const data = (await res.json().catch(() => ({}))) as {
        amountAlerts?: Array<{message: string}>;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || 'Upload failed');
      }
      if (data.amountAlerts && data.amountAlerts.length > 0) {
        setAmountAlertMessages(data.amountAlerts.map((alert) => alert.message).filter(Boolean));
        setUploadFeedback({
          message: `Uploaded ${file.name}. See the receipt amount check above the line items.`,
          type: 'warning',
        });
        setTimeout(() => window.location.reload(), 2500);
      } else {
        setUploadFeedback({message: `Uploaded ${file.name} successfully.`, type: 'success'});
        setTimeout(() => window.location.reload(), 1000);
      }
    } catch (err) {
      setUploadFeedback({
        message: err instanceof Error ? err.message : 'Upload failed.',
        type: 'error',
      });
    } finally {
      setUploading(false);
    }
  };

  const handleFileUpload = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    void uploadReceipt(file);
  };

  const handleReceiptDrop = (event: DragEvent<HTMLLabelElement>) => {
    event.preventDefault();
    setDragOver(false);
    if (uploading) return;
    const file = event.dataTransfer.files?.[0];
    if (!file) return;
    void uploadReceipt(file);
  };

  const receiptsTotal = receipts.reduce((sum, receipt) => sum + Number(receipt.amount), 0);
  const checkMatches = amountsMatch(checkAmountInput, receiptsTotal);
  const showCashReminder =
    submission.status === 'check_written' || submission.status === 'check_delivered';
  const steps = trackerSteps(submission);
  const metaParts = [
    receipts[0]?.description?.trim() ?? '',
    receipts[0]?.category?.trim() ?? '',
    submission.school_year_label?.trim() ?? '',
  ].filter(Boolean);
  const primaryButtonClass =
    'inline-flex h-10 items-center justify-center rounded-lg bg-[#1F3B2D] px-4 font-body font-medium text-sm text-white hover:bg-[#173026] disabled:cursor-not-allowed disabled:opacity-50';
  const secondaryButtonClass =
    'inline-flex h-10 items-center justify-center rounded-lg border border-[#D9D1C0] bg-white px-4 font-body font-medium text-[#1C2B24] text-sm hover:bg-[#F5F1E8] disabled:cursor-not-allowed disabled:opacity-50';

  return (
    <div className="min-h-screen bg-[#F5F1E8] font-body text-[#1C2B24]">
      <header className="bg-[#1F3B2D]">
        <div className="mx-auto flex w-full max-w-[1120px] flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-2 sm:px-6">
          <nav aria-label="Admin" className="flex flex-wrap items-center gap-1">
            {ADMIN_LINKS.map((link) => (
              <a
                aria-current={link.current ? 'page' : undefined}
                className={
                  link.current
                    ? 'inline-flex min-h-10 items-center rounded-full bg-[#F5F1E8] px-3 font-body font-semibold text-[#1F3B2D] text-sm'
                    : 'inline-flex min-h-10 items-center rounded-full px-3 font-body font-medium text-[#F5F1E8] text-sm hover:bg-white/10'
                }
                href={link.href}
                key={link.href}
              >
                {link.label}
              </a>
            ))}
          </nav>
          <div className="flex items-center gap-3">
            <span className="font-body text-[#F5F1E8] text-sm">Treasurer</span>
            <a
              className="inline-flex min-h-10 items-center font-body text-[#F5F1E8] text-sm underline-offset-2 hover:underline"
              href="/api/auth/logout"
            >
              Log out
            </a>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-[1120px] flex-col gap-5 px-4 py-6 pb-28 sm:px-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <a
              className="inline-flex min-h-10 items-center font-body font-medium text-[#1F3B2D] text-sm hover:underline"
              href="/admin/reimbursements"
            >
              ← All reimbursements
            </a>
            <div className="mt-1 flex flex-wrap items-center gap-3">
              <h1 className="font-heading font-bold text-[2rem] text-[#1C2B24] leading-tight">
                {titleCaseName(requesterName)}
              </h1>
              <StatusBadge status={submission.status} />
            </div>
            <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 font-body text-[#5B665F] text-sm">
              {metaParts.length > 0 ? <span>{metaParts.join(' · ')}</span> : null}
              {metaParts.length > 0 ? <span aria-hidden="true">·</span> : null}
              <button
                aria-label={
                  copiedId ? 'Submission ID copied' : `Copy submission ID ${submission.id}`
                }
                className="inline-flex h-10 items-center rounded-lg border border-[#D9D1C0] bg-white px-2.5 font-body font-medium text-[#1C2B24] text-sm tabular-nums hover:bg-[#F5F1E8]"
                onClick={() => void copySubmissionId()}
                type="button"
              >
                {copiedId ? 'Copied' : submission.id.slice(0, 8)}
              </button>
            </p>
          </div>
          <div className="ml-auto text-right">
            <p className="font-body text-[#5B665F] text-[13px]">Reimbursement</p>
            <p className="font-bold font-heading text-[2rem] text-[#1C2B24] tabular-nums leading-none">
              {formatUsd(submission.total_amount)}
            </p>
          </div>
        </div>

        <div className={cardClass}>
          <ol aria-label="Submission progress" className="m-0 flex list-none p-0">
            {steps.map((step, index) => {
              const filled = step.state !== 'upcoming';
              const danger = step.tone === 'danger';
              return (
                <li
                  aria-current={step.state === 'current' ? 'step' : undefined}
                  className="min-w-0 flex-1"
                  key={step.label}
                >
                  <div className="flex items-center">
                    <span
                      className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${
                        danger
                          ? 'bg-[#B42318] text-white shadow-[0_0_0_4px_rgba(180,35,24,0.2)]'
                          : filled
                            ? 'bg-[#2E6B43] text-white'
                            : 'border-2 border-[#D9D1C0] bg-white'
                      } ${step.state === 'current' && !danger ? 'shadow-[0_0_0_4px_rgba(46,107,67,0.35)]' : ''}`}
                    >
                      {filled && !danger ? <CheckIcon /> : null}
                      {danger ? (
                        <span aria-hidden="true" className="font-bold text-[10px] leading-none">
                          ×
                        </span>
                      ) : null}
                    </span>
                    {index < steps.length - 1 ? (
                      <span
                        aria-hidden="true"
                        className={`mx-2 h-0.5 min-w-3 flex-1 ${
                          step.state === 'complete' && !danger ? 'bg-[#2E6B43]' : 'bg-[#E3DCCD]'
                        }`}
                      />
                    ) : null}
                  </div>
                  <p className="mt-2 font-body font-semibold text-[#1C2B24] text-sm">
                    {step.label}
                  </p>
                  {step.detail ? (
                    <p className="mt-0.5 font-body text-[#5B665F] text-xs">{step.detail}</p>
                  ) : null}
                  <span className="sr-only">
                    {step.state === 'complete'
                      ? 'Completed'
                      : step.state === 'current'
                        ? 'Current'
                        : 'Upcoming'}
                  </span>
                </li>
              );
            })}
          </ol>
        </div>

        <div className="flex flex-wrap items-start gap-5">
          <div className="flex min-w-0 flex-[999_1_560px] flex-col gap-5">
            {amountAlertMessages.length > 0 ? (
              <div
                className="rounded-[14px] border border-[#E3DCCD] bg-[#F8E8C8] px-5 py-4"
                role="alert"
              >
                <h2 className="mb-2 font-heading font-bold text-[#1C2B24] text-lg">
                  Receipt amount check
                </h2>
                <ul className="space-y-2 font-body text-[#1C2B24] text-sm">
                  {amountAlertMessages.map((message) => (
                    <li key={message}>{message}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            <section className={cardClass}>
              <h2 className={cardTitleClass}>Line items</h2>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[640px] text-left">
                  <caption className="sr-only">Line items</caption>
                  <thead>
                    <tr className="border-b border-[#E3DCCD]">
                      <th
                        className="px-3 py-3 font-body font-medium text-[#5B665F] text-xs"
                        scope="col"
                      >
                        Date
                      </th>
                      <th
                        className="px-3 py-3 font-body font-medium text-[#5B665F] text-xs"
                        scope="col"
                      >
                        Description
                      </th>
                      <th
                        className="px-3 py-3 font-body font-medium text-[#5B665F] text-xs"
                        scope="col"
                      >
                        Budget line
                      </th>
                      <th
                        className="px-3 py-3 text-right font-body font-medium text-[#5B665F] text-xs"
                        scope="col"
                      >
                        Amount
                      </th>
                      <th className="sr-only" scope="col">
                        Remove
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {receipts.length === 0 ? (
                      <tr>
                        <td className="px-3 py-4 font-body text-[#5B665F] text-sm" colSpan={5}>
                          No line items yet.
                        </td>
                      </tr>
                    ) : (
                      receipts.map((receipt) => (
                        <tr className="border-b border-[#E3DCCD]" key={receipt.id}>
                          <td className="px-3 py-3 font-body text-sm whitespace-nowrap">
                            {formatDate(receipt.receipt_date)}
                          </td>
                          <td className="px-3 py-3 font-body text-sm">{receipt.description}</td>
                          <td className="min-w-[16rem] px-3 py-3">
                            <SearchableBudgetAccountSelect
                              disabled={saving || removingLineId !== null}
                              hideLabel
                              id={`budget-account-${receipt.id}`}
                              label={`Budget line for ${receipt.description}`}
                              onChange={(value) =>
                                setReceiptCategories((prev) => ({
                                  ...prev,
                                  [receipt.id]: value,
                                }))
                              }
                              value={receiptCategories[receipt.id] ?? receipt.category ?? ''}
                            />
                          </td>
                          <td className="px-3 py-3 text-right font-body text-sm tabular-nums whitespace-nowrap">
                            {formatUsd(receipt.amount)}
                          </td>
                          <td className="px-3 py-3 text-right">
                            <button
                              aria-label={
                                removingLineId === receipt.id
                                  ? `Removing ${receipt.description}`
                                  : `Remove ${receipt.description}`
                              }
                              className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-[#B42318] hover:bg-[#F8E4E2] disabled:cursor-not-allowed disabled:opacity-50"
                              disabled={removingLineId !== null || attachmentBusy}
                              onClick={() => handleRemoveLineItem(receipt.id)}
                              type="button"
                            >
                              {removingLineId === receipt.id ? '…' : <TrashGlyph />}
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                  <tfoot>
                    <tr>
                      <th
                        className="px-3 py-3 text-right font-body font-semibold text-sm"
                        colSpan={3}
                        scope="row"
                      >
                        Total
                      </th>
                      <td className="px-3 py-3 text-right font-body font-semibold text-sm tabular-nums">
                        {formatUsd(receiptsTotal)}
                      </td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>
            </section>

            <section className={cardClass}>
              <h2 className={cardTitleClass}>Check</h2>
              <p className="mb-4 font-body text-[#5B665F] text-sm">
                Saving new check details rebuilds the check-request PDF.
              </p>
              <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
                <div>
                  <label className={labelClass} htmlFor="treasurer-check-number">
                    Check number
                  </label>
                  <input
                    className={fieldClass}
                    id="treasurer-check-number"
                    onChange={(event) => setCheckNumber(event.target.value)}
                    type="text"
                    value={checkNumber}
                  />
                </div>
                <div>
                  <label className={labelClass} htmlFor="treasurer-check-amount">
                    Amount on check
                  </label>
                  <div className="relative">
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-[#5B665F]"
                    >
                      $
                    </span>
                    <input
                      aria-describedby="check-amount-hint"
                      className={`${fieldClass} pl-7 tabular-nums`}
                      id="treasurer-check-amount"
                      inputMode="decimal"
                      onBlur={() => {
                        const trimmed = checkAmountInput.trim();
                        if (trimmed === '') return;
                        const amount = Number(trimmed);
                        if (!Number.isNaN(amount) && amount >= 0) {
                          setCheckAmountInput(amount.toFixed(2));
                        }
                      }}
                      onChange={(event) => setCheckAmountInput(event.target.value)}
                      type="text"
                      value={checkAmountInput}
                    />
                  </div>
                  <p
                    className={`mt-1.5 font-body text-sm ${checkMatches ? 'text-[#2E6B43]' : 'text-[#8A5A00]'}`}
                    id="check-amount-hint"
                  >
                    {checkMatches
                      ? '✓ Matches the line-item total'
                      : `Doesn't match the ${formatUsd(receiptsTotal)} total`}
                  </p>
                </div>
                <div>
                  <label className={labelClass} htmlFor="treasurer-date-paid">
                    Date paid
                  </label>
                  <input
                    className={fieldClass}
                    id="treasurer-date-paid"
                    onChange={(event) => setDatePaid(event.target.value)}
                    type="date"
                    value={datePaid}
                  />
                </div>
                <div>
                  <p className={labelClass} id="date-approved-label">
                    Date approved
                  </p>
                  <p className="flex h-11 items-center font-body text-sm">
                    {submission.date_approved?.trim() ? formatDate(submission.date_approved) : '—'}
                  </p>
                  <p className="font-body text-[#5B665F] text-sm">
                    Set automatically when status is saved as Approved.
                  </p>
                </div>
              </div>
            </section>

            <section className={cardClass}>
              <h2 className={cardTitleClass}>Requester</h2>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="sm:col-span-2">
                  <label className={labelClass} htmlFor="requester-name">
                    Name
                  </label>
                  <input
                    className={fieldClass}
                    id="requester-name"
                    onChange={(event) => setRequesterName(event.target.value)}
                    type="text"
                    value={requesterName}
                  />
                </div>
                <div>
                  <label className={labelClass} htmlFor="requester-email">
                    Email
                  </label>
                  <input
                    className={fieldClass}
                    id="requester-email"
                    onChange={(event) => setRequesterEmail(event.target.value)}
                    type="email"
                    value={requesterEmail}
                  />
                </div>
                <div>
                  <label className={labelClass} htmlFor="requester-phone">
                    Phone
                  </label>
                  <input
                    className={fieldClass}
                    id="requester-phone"
                    onChange={(event) => setRequesterPhone(event.target.value)}
                    type="tel"
                    value={formatPhoneDisplay(requesterPhone)}
                  />
                </div>
                <div>
                  <label className={labelClass} htmlFor="school-year-select">
                    School year
                  </label>
                  <select
                    className={fieldClass}
                    id="school-year-select"
                    onChange={(event) => setSchoolYearId(event.target.value)}
                    value={schoolYearId}
                  >
                    {schoolYears.map((year) => (
                      <option key={year.id} value={year.id}>
                        {year.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <p className={labelClass} id="submitted-label">
                    Submitted
                  </p>
                  <p className="flex h-11 items-center font-body text-sm">
                    {formatDate(submission.submitted_at)}
                  </p>
                </div>
              </div>
            </section>

            <section className={cardClass}>
              <h2 className={cardTitleClass}>Documents</h2>
              <h3 className={sectionLabelClass}>Check request</h3>
              <div className="flex flex-wrap items-center gap-3">
                <FileGlyph />
                <div className="min-w-[12rem] flex-1">
                  <p className="font-body font-semibold text-sm">Check request PDF</p>
                  <p className="font-body text-[#5B665F] text-sm">
                    Includes the mailing address. Invoice number is not saved, so a rebuilt PDF
                    leaves it off.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {submission.pdf_key ? (
                    <a
                      className={primaryButtonClass}
                      href={`/api/admin/reimbursements/file?key=${encodeURIComponent(submission.pdf_key)}&download=1`}
                    >
                      Download
                    </a>
                  ) : (
                    <button className={primaryButtonClass} disabled type="button">
                      Download
                    </button>
                  )}
                  <IconButton
                    disabled={attachmentBusy || removingLineId !== null}
                    label={
                      regeneratingPdf
                        ? 'Regenerating check request PDF'
                        : 'Regenerate check request PDF'
                    }
                    onClick={handleRegeneratePdf}
                  >
                    <RefreshGlyph />
                  </IconButton>
                  <IconButton
                    disabled={!submission.pdf_key || attachmentBusy || removingLineId !== null}
                    label={removingPdf ? 'Removing check request PDF' : 'Remove check request PDF'}
                    onClick={handleRemovePdf}
                  >
                    <TrashGlyph />
                  </IconButton>
                </div>
              </div>

              <h3 className={`${sectionLabelClass} mt-6`}>Receipts ({files.length})</h3>
              {files.length > 0 ? (
                <ul className="mb-4 space-y-3">
                  {files.map((file, index) => {
                    const convertible = !file.original_filename
                      .toLowerCase()
                      .endsWith('-converted.pdf');
                    return (
                      <li className="flex flex-wrap items-center gap-3" key={file.id}>
                        <span className="inline-flex h-7 items-center rounded-md bg-[#F5F1E8] px-2 font-body font-bold text-[#1C2B24] text-[11px] tracking-wide">
                          {fileKindBadge(file.content_type, file.original_filename)}
                        </span>
                        <div className="min-w-[10rem] flex-1">
                          <p className="font-body font-semibold text-sm">Receipt {index + 1}</p>
                          <p
                            className="truncate font-body text-[#5B665F] text-sm"
                            title={file.original_filename}
                          >
                            {formatFileSize(file.file_size)} · {file.original_filename}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {convertible ? (
                            <IconButton
                              disabled={attachmentBusy || removingLineId !== null}
                              label={
                                convertingAttachmentId === file.id
                                  ? `Converting ${file.original_filename}`
                                  : `Convert ${file.original_filename} to AI PDF`
                              }
                              onClick={() =>
                                handleConvertAttachment(file.id, file.original_filename)
                              }
                            >
                              <span className="font-body font-bold text-[11px]">AI</span>
                            </IconButton>
                          ) : null}
                          <a
                            className={secondaryButtonClass}
                            href={`/api/admin/reimbursements/file?key=${encodeURIComponent(file.r2_key)}&download=1`}
                          >
                            Download
                          </a>
                          <IconButton
                            disabled={attachmentBusy || removingLineId !== null}
                            label={
                              removingAttachmentId === file.id
                                ? `Removing ${file.original_filename}`
                                : `Remove ${file.original_filename}`
                            }
                            onClick={() => handleRemoveAttachment(file.id, file.original_filename)}
                          >
                            <TrashGlyph />
                          </IconButton>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              <label
                aria-busy={uploading}
                className={`flex min-h-28 cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed px-4 py-6 text-center font-body text-[#5B665F] text-sm ${
                  dragOver ? 'border-[#1F3B2D] bg-[#DCEBE0]' : 'border-[#D9D1C0] bg-white'
                } ${uploading ? 'cursor-wait' : ''}`}
                htmlFor="receipt-upload"
                onDragLeave={() => setDragOver(false)}
                onDragOver={(event) => {
                  event.preventDefault();
                  if (!uploading) setDragOver(true);
                }}
                onDrop={handleReceiptDrop}
              >
                <input
                  accept="image/jpeg,image/png,image/webp,application/pdf"
                  className="sr-only"
                  disabled={uploading}
                  id="receipt-upload"
                  onChange={handleFileUpload}
                  type="file"
                />
                {uploading
                  ? 'Reading the receipt…'
                  : 'Drop an image or PDF here, or click to choose. AI reads it and adds its line items to this submission.'}
              </label>
              {uploadFeedback ? (
                <p
                  className={`mt-3 font-body text-sm ${
                    uploadFeedback.type === 'error'
                      ? 'text-[#B42318]'
                      : uploadFeedback.type === 'warning'
                        ? 'text-[#8A5A00]'
                        : 'text-[#2E6B43]'
                  }`}
                  role="alert"
                >
                  {uploadFeedback.message}
                </p>
              ) : null}
            </section>
          </div>

          <aside className="flex w-full min-w-0 flex-[1_1_320px] flex-col gap-5 self-start sticky top-6">
            <section className={cardClass}>
              <h2 className={cardTitleClass}>Status</h2>
              <label className={labelClass} htmlFor="status-select">
                Current status
              </label>
              <select
                className={fieldClass}
                id="status-select"
                onChange={(event) => setStatus(event.target.value)}
                value={status}
              >
                {ADMIN_SUBMISSION_STATUSES.map((option) => (
                  <option key={option} value={option}>
                    {ADMIN_SUBMISSION_STATUS_LABELS[option]}
                  </option>
                ))}
              </select>
              {status === 'check_delivered' ? (
                <label className="mt-4 flex min-h-10 items-start gap-3" htmlFor="email-requester">
                  <input
                    checked={!skipEmail}
                    className="mt-0.5 h-5 w-5 accent-[#1F3B2D]"
                    id="email-requester"
                    onChange={(event) => setSkipEmail(!event.target.checked)}
                    type="checkbox"
                  />
                  <span>
                    <span className="block font-body font-medium text-sm">
                      Email the requester when I save
                    </span>
                    <span className="block font-body text-[#5B665F] text-sm">
                      Sent to {requesterEmail || 'the requester'}
                    </span>
                  </span>
                </label>
              ) : null}
              {showCashReminder ? (
                <>
                  <div aria-hidden="true" className="my-5 h-px bg-[#E3DCCD]" />
                  <h3 className="font-body font-semibold text-sm">Check not cashed yet?</h3>
                  <p className="mt-1 font-body text-[#5B665F] text-sm">
                    Sends a polite email to the requester asking them to cash or deposit their check
                    when they can. Same tone as the treasurer notifications; includes the amount and
                    a note about picking up from the front office if needed.
                  </p>
                  <button
                    className={`${secondaryButtonClass} mt-3 w-full`}
                    disabled={nudgeSending}
                    onClick={handleCashCheckNudge}
                    type="button"
                  >
                    {nudgeSending ? 'Sending…' : 'Send cash-check reminder'}
                  </button>
                </>
              ) : null}
            </section>

            <section className={cardClass}>
              <h2 className={cardTitleClass}>
                <label htmlFor="admin-notes">Admin notes</label>
              </h2>
              <textarea
                className="min-h-28 w-full rounded-lg border border-[#D9D1C0] bg-white px-3 py-3 font-body text-[#1C2B24] text-sm focus:border-[#1F3B2D] focus:outline-none"
                id="admin-notes"
                onChange={(event) => setNotes(event.target.value)}
                placeholder="Only visible to PTA admins"
                rows={4}
                value={notes}
              />
            </section>

            <div>
              <button
                className="inline-flex min-h-10 items-center font-body font-medium text-[#B42318] text-sm underline-offset-2 hover:underline disabled:opacity-50"
                disabled={deleting}
                onClick={handleDelete}
                type="button"
              >
                {deleting ? 'Deleting…' : 'Delete submission…'}
              </button>
              <p className="font-body text-[#5B665F] text-sm">Removes it and its files for good.</p>
            </div>
          </aside>
        </div>
      </main>

      {toast ? (
        <div
          className={`fixed bottom-20 left-1/2 z-50 w-[min(24rem,calc(100%-2rem))] -translate-x-1/2 rounded-[14px] border px-4 py-3 text-center font-body text-sm shadow-sm ${
            toast.type === 'success'
              ? 'border-[#2E6B43] bg-[#DCEBE0] text-[#1C2B24]'
              : 'border-[#B42318] bg-white text-[#B42318]'
          }`}
          role={toast.type === 'success' ? 'status' : 'alert'}
        >
          {toast.message}
        </div>
      ) : null}

      <div className="fixed inset-x-0 bottom-0 z-40 border-t border-[#E3DCCD] bg-[#F5F1E8]/95 backdrop-blur-sm">
        <div className="mx-auto flex w-full max-w-[1120px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="min-w-0">
            <p className="flex items-center gap-2 font-body text-sm" role="status">
              <span
                aria-hidden="true"
                className={`h-2.5 w-2.5 rounded-full ${isDirty ? 'bg-[#C47B17]' : 'bg-[#8A9088]'}`}
              />
              {isDirty
                ? `${unsavedChangeCount} unsaved ${unsavedChangeCount === 1 ? 'change' : 'changes'}`
                : 'All changes saved'}
            </p>
            {feedback ? (
              <p
                className={`mt-1 font-body text-sm ${feedback.type === 'error' ? 'text-[#B42318]' : 'text-[#2E6B43]'}`}
                role="alert"
              >
                {feedback.message}
              </p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              className={secondaryButtonClass}
              disabled={!isDirty || saving}
              onClick={handleDiscard}
              type="button"
            >
              Discard
            </button>
            <button
              className={primaryButtonClass}
              disabled={!isDirty || saving}
              onClick={handleSave}
              type="button"
            >
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
