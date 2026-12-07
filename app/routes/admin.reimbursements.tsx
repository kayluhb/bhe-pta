import {useCallback, useEffect, useRef, useState} from 'react';
import {useLoaderData, useNavigate, useRevalidator} from 'react-router';
import {requireAdmin, type SessionPayload} from '~/lib/admin/auth';
import {
  ADMIN_SUBMISSION_STATUS_LABELS,
  ADMIN_SUBMISSION_STATUSES,
  isAdminSubmissionStatus,
} from '~/lib/admin/reimbursement-submission-statuses';
import {submissionSearchCondition} from '~/lib/admin/submission-search-sql';
import {getCloudflare} from '~/lib/cloudflare-context';
import {formatUsd} from '~/lib/format-currency';
import {mergeParentMeta} from '~/lib/meta';
import {BUDGET_ACCOUNTS, isBudgetAccount} from '~/lib/reimbursement/validation';
import type {Route} from './+types/admin.reimbursements';

export function meta({matches}: Route.MetaArgs) {
  return mergeParentMeta(matches, [{title: 'Admin | Barton Hills Elementary PTA'}]);
}

const VALID_SORT_COLUMNS = [
  'submitted_at',
  'requester_name',
  'requester_email',
  'total_amount',
  'status',
  'updated_at',
] as const;

const VALID_ORDERS = ['asc', 'desc'] as const;

interface Submission {
  budget_accounts: string | null;
  check_number: string | null;
  id: string;
  requester_email: string;
  requester_name: string;
  school_year_id: string;
  school_year_label: string | null;
  status: string;
  submitted_at: string;
  total_amount: number;
  updated_at: string;
}

interface StatusAggRow {
  count: number;
  status: string;
  sum_amount: number;
}

interface SubmissionStats {
  grandAmount: number;
  grandCount: number;
  other: null | {amount: number; count: number; statuses: string[]};
  perStatus: {amount: number; count: number; status: (typeof ADMIN_SUBMISSION_STATUSES)[number]}[];
}

const PAGE_SIZE = 25;
const LARGE_DOWNLOAD_WARNING_THRESHOLD = 4;
const BULK_CHECK_DELIVERED_NO_EMAIL = 'check_delivered__no_email';

interface UncashedRow {
  check_delivered_cnt: number | null;
  check_written_cnt: number | null;
  uncashed_amount: number | null;
}

export async function loader({request, context}: Route.LoaderArgs) {
  const env = getCloudflare(context).env;
  const auth = await requireAdmin(request, env);
  if (auth instanceof Response) return auth;
  const user: SessionPayload = auth;

  const url = new URL(request.url);
  const statusFilter = url.searchParams.get('status') || '';
  const schoolYearParam = url.searchParams.get('schoolYear') || '';
  const budgetParam = url.searchParams.get('budget') || '';
  const qRaw = url.searchParams.get('q') ?? '';
  const sort = url.searchParams.get('sort') || 'submitted_at';
  const order = url.searchParams.get('order') || 'desc';
  const page = Math.max(1, Number(url.searchParams.get('page')) || 1);

  // Validate sort column and order against allowlists
  const validSort = VALID_SORT_COLUMNS.includes(sort as (typeof VALID_SORT_COLUMNS)[number])
    ? sort
    : 'submitted_at';
  const validOrder = VALID_ORDERS.includes(order as (typeof VALID_ORDERS)[number]) ? order : 'desc';
  const budgetFilter = isBudgetAccount(budgetParam) ? budgetParam : '';

  const db = env.REIMBURSEMENT_DB;
  const offset = (page - 1) * PAGE_SIZE;

  const schoolYearsResult = await db
    .prepare(
      'SELECT id, label, is_default FROM school_years ORDER BY sort_order DESC, starts_on DESC',
    )
    .all<{id: string; is_default: number; label: string}>();
  const schoolYears = schoolYearsResult.results;
  const schoolYearIds = new Set(schoolYears.map((r) => r.id));
  // Pre-select the default (current) school year when no filter is in the URL.
  // Use the 'all' sentinel so the user can still explicitly opt out of the year filter.
  const defaultYearId = schoolYears.find((y) => y.is_default === 1)?.id ?? schoolYears[0]?.id ?? '';
  let selectedSchoolYear: string;
  if (schoolYearParam === 'all') {
    selectedSchoolYear = 'all';
  } else if (schoolYearParam && schoolYearIds.has(schoolYearParam)) {
    selectedSchoolYear = schoolYearParam;
  } else {
    selectedSchoolYear = defaultYearId || 'all';
  }
  const schoolYearFilter = selectedSchoolYear === 'all' ? '' : selectedSchoolYear;

  const baseWhereParts: string[] = [];
  const baseWhereBinds: (string | number)[] = [];
  if (schoolYearFilter) {
    baseWhereParts.push('s.school_year_id = ?');
    baseWhereBinds.push(schoolYearFilter);
  }
  const search = submissionSearchCondition(qRaw, 's');
  if (search.sql) {
    baseWhereParts.push(search.sql);
    baseWhereBinds.push(...search.binds);
  }
  // When filtering by budget line, join summed receipt amounts for that category so
  // KPIs/table amounts reflect spend on the line (not the full multi-line claim).
  const budgetJoin = budgetFilter
    ? `INNER JOIN (
         SELECT submission_id AS sid, SUM(amount) AS budget_amount
         FROM receipt_entries
         WHERE TRIM(category) = ?
         GROUP BY submission_id
       ) bl ON bl.sid = s.id`
    : '';
  const budgetJoinBinds: string[] = budgetFilter ? [budgetFilter] : [];
  const amountExpr = budgetFilter ? 'bl.budget_amount' : 's.total_amount';
  const uncashedAmountExpr = budgetFilter
    ? 'bl.budget_amount'
    : 'COALESCE(s.check_amount, s.total_amount)';

  const baseWhereClause = baseWhereParts.length > 0 ? `WHERE ${baseWhereParts.join(' AND ')}` : '';

  const whereParts = [...baseWhereParts];
  const whereBinds = [...baseWhereBinds];
  if (statusFilter && isAdminSubmissionStatus(statusFilter)) {
    whereParts.unshift('s.status = ?');
    whereBinds.unshift(statusFilter);
  }
  const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';

  const uncashedSql = `SELECT
       SUM(CASE WHEN s.status = 'check_written' THEN 1 ELSE 0 END) AS check_written_cnt,
       SUM(CASE WHEN s.status = 'check_delivered' THEN 1 ELSE 0 END) AS check_delivered_cnt,
       SUM(CASE WHEN s.status IN ('check_written', 'check_delivered') THEN ${uncashedAmountExpr} ELSE 0 END) AS uncashed_amount
     FROM submissions s
     ${budgetJoin}
     ${baseWhereClause}`;

  const uncashedBinds = [...budgetJoinBinds, ...baseWhereBinds];
  const uncashedStmt = db.prepare(uncashedSql);
  const uncashedPromise =
    uncashedBinds.length > 0
      ? uncashedStmt.bind(...uncashedBinds).first<UncashedRow>()
      : uncashedStmt.first<UncashedRow>();

  const listSql = `SELECT s.id, s.requester_name, s.requester_email, ${amountExpr} AS total_amount, s.status, s.submitted_at, s.updated_at,
       s.school_year_id, y.label AS school_year_label, s.check_number,
       (
         SELECT GROUP_CONCAT(c, ', ')
         FROM (
           SELECT DISTINCT TRIM(re.category) AS c
           FROM receipt_entries re
           WHERE re.submission_id = s.id
             AND re.category IS NOT NULL
             AND TRIM(re.category) != ''
         )
       ) AS budget_accounts
     FROM submissions s
     ${budgetJoin}
     LEFT JOIN school_years y ON y.id = s.school_year_id
     ${whereClause}
     ORDER BY ${
       validSort === 'total_amount' && budgetFilter ? 'bl.budget_amount' : `s.${validSort}`
     } ${validOrder}
     LIMIT ? OFFSET ?`;

  const countSql = `SELECT COUNT(*) as count FROM submissions s ${budgetJoin} ${whereClause}`;

  // Status breakdown for Totals cards + status dropdown (school year + budget + search).
  const statusAggSql = `SELECT s.status AS status, COUNT(*) as count, COALESCE(SUM(${amountExpr}), 0) as sum_amount
     FROM submissions s
     ${budgetJoin}
     ${baseWhereClause}
     GROUP BY s.status`;
  const statusAggBinds = [...budgetJoinBinds, ...baseWhereBinds];
  const statusAggStmt = db.prepare(statusAggSql);
  const statusAggPromise =
    statusAggBinds.length > 0
      ? statusAggStmt.bind(...statusAggBinds).all<StatusAggRow>()
      : statusAggStmt.all<StatusAggRow>();

  const listBinds = [...budgetJoinBinds, ...whereBinds];
  const countBinds = [...budgetJoinBinds, ...whereBinds];

  const [listBundle, uncashedRow, statusAggResult] = await Promise.all([
    Promise.all([
      db
        .prepare(listSql)
        .bind(...listBinds, PAGE_SIZE, offset)
        .all<Submission>(),
      db
        .prepare(countSql)
        .bind(...countBinds)
        .first<{count: number}>(),
    ]),
    uncashedPromise,
    statusAggPromise,
  ]);

  const [result, countResult] = listBundle;
  const submissions = result.results;
  const totalCount = countResult?.count ?? 0;

  const stats = buildSubmissionStatsFromAggRows(statusAggResult.results);

  const uncashed = uncashedRow ?? ({} as UncashedRow);
  const writtenCount = Number(uncashed.check_written_cnt ?? 0) || 0;
  const deliveredCount = Number(uncashed.check_delivered_cnt ?? 0) || 0;
  const uncashedStats = {
    totalAmount: Number(uncashed.uncashed_amount ?? 0) || 0,
    totalCount: writtenCount + deliveredCount,
  };

  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));

  return {
    filters: {
      budget: budgetFilter,
      order: validOrder,
      q: qRaw.trim(),
      schoolYear: selectedSchoolYear,
      sort: validSort,
      status: statusFilter,
    },
    pagination: {page, totalPages, totalCount},
    schoolYears,
    stats,
    submissions,
    uncashedStats,
    user,
  };
}

function buildSubmissionStatsFromAggRows(aggRows: StatusAggRow[]): SubmissionStats {
  const byStatus = new Map<string, {count: number; sum_amount: number}>();
  let grandCount = 0;
  let grandAmount = 0;
  for (const row of aggRows) {
    const sumAmount = Number(row.sum_amount);
    byStatus.set(row.status, {count: row.count, sum_amount: sumAmount});
    grandCount += row.count;
    grandAmount += sumAmount;
  }
  const perStatus = ADMIN_SUBMISSION_STATUSES.map((status) => {
    const row = byStatus.get(status);
    return {amount: row?.sum_amount ?? 0, count: row?.count ?? 0, status};
  });
  const unknownAgg = aggRows.filter((r) => !isAdminSubmissionStatus(r.status));
  const other: SubmissionStats['other'] =
    unknownAgg.length === 0
      ? null
      : {
          amount: unknownAgg.reduce((s, r) => s + Number(r.sum_amount), 0),
          count: unknownAgg.reduce((s, r) => s + r.count, 0),
          statuses: [...new Set(unknownAgg.map((r) => r.status))],
        };
  return {grandAmount, grandCount, other, perStatus};
}

function buildBulkStatusApplyOptions(): {label: string; value: string}[] {
  const out: {label: string; value: string}[] = [];
  for (const s of ADMIN_SUBMISSION_STATUSES) {
    if (s === 'check_delivered') {
      out.push(
        {
          label: `${ADMIN_SUBMISSION_STATUS_LABELS.check_delivered} (send email)`,
          value: 'check_delivered',
        },
        {
          label: `${ADMIN_SUBMISSION_STATUS_LABELS.check_delivered} (no email)`,
          value: BULK_CHECK_DELIVERED_NO_EMAIL,
        },
      );
    } else {
      out.push({label: ADMIN_SUBMISSION_STATUS_LABELS[s], value: s});
    }
  }
  return out;
}

const BULK_STATUS_APPLY_OPTIONS = buildBulkStatusApplyOptions();

const STATUS_DOT: Record<string, string> = {
  approved: 'bg-creek-green',
  check_deposited: 'bg-slate-400',
  check_delivered: 'bg-purple-500',
  check_written: 'bg-indigo-500',
  pending: 'bg-spirit-gold',
  rejected: 'bg-red-500',
};

function StatusTotalLink({
  active,
  amount,
  count,
  href,
  label,
  status,
}: {
  active: boolean;
  amount: number;
  count: number;
  href: string;
  label: string;
  status?: string;
}) {
  const dot = status ? STATUS_DOT[status] : undefined;
  return (
    <a
      className={`rounded-lg border px-3 py-2 font-body transition-colors ${
        active
          ? 'border-eagle-blue bg-eagle-blue/[0.06] ring-1 ring-eagle-blue'
          : 'border-transparent bg-warm-white/70 hover:bg-warm-white'
      }`}
      href={href}
    >
      <div className="flex items-center gap-1.5 text-xs font-medium text-charcoal/70">
        {dot ? (
          <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} />
        ) : null}
        <span className="truncate">{label}</span>
      </div>
      <div className="mt-1 font-heading text-lg font-semibold tabular-nums text-charcoal">
        {count}
      </div>
      <div className="text-xs tabular-nums text-charcoal/60">{formatUsd(amount)}</div>
    </a>
  );
}

function BudgetLineList({value}: {value: string | null}) {
  const lines = (value ?? '')
    .split(', ')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return <span className="text-gray-400">—</span>;
  return (
    <ul>
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}

function StatusBadge({status}: {status: string}) {
  const styles: Record<string, string> = {
    approved: 'bg-creek-green/15 text-creek-green border-creek-green/30',
    check_deposited: 'bg-slate-100 text-slate-700 border-slate-300',
    check_delivered: 'bg-purple-100 text-purple-700 border-purple-300',
    check_written: 'bg-indigo-100 text-indigo-800 border-indigo-300',
    pending: 'bg-spirit-gold/15 text-spirit-gold border-spirit-gold/30',
    rejected: 'bg-red-100 text-red-700 border-red-300',
  };

  return (
    <span
      className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium border ${styles[status] ?? 'bg-gray-100 text-gray-700 border-gray-300'}`}
    >
      {isAdminSubmissionStatus(status) ? ADMIN_SUBMISSION_STATUS_LABELS[status] : status}
    </span>
  );
}

function formatDate(dateStr: string): string {
  try {
    const date = new Date(dateStr);
    return date.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  } catch {
    return dateStr;
  }
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

interface R2OrphanRow {
  key: string;
  size: number;
  uploaded: string | null;
}

export default function AdminReimbursements() {
  const {filters, pagination, schoolYears, stats, submissions, uncashedStats, user} =
    useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const revalidator = useRevalidator();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkLoading, setBulkLoading] = useState(false);
  const [bulkStatusChoice, setBulkStatusChoice] = useState('');
  const [r2CleanupOpen, setR2CleanupOpen] = useState(false);
  const [r2DeleteLoading, setR2DeleteLoading] = useState(false);
  const [r2Error, setR2Error] = useState<string | null>(null);
  const [r2Orphans, setR2Orphans] = useState<R2OrphanRow[]>([]);
  const [r2ScanLoading, setR2ScanLoading] = useState(false);
  const [r2SelectedKeys, setR2SelectedKeys] = useState<Set<string>>(new Set());
  const [r2ScanWarning, setR2ScanWarning] = useState<string | null>(null);
  const r2DialogRef = useRef<HTMLDivElement>(null);
  const r2CloseButtonRef = useRef<HTMLButtonElement>(null);
  const r2PreviousFocusRef = useRef<Element | null>(null);
  const r2BusyRef = useRef(false);
  const [r2StatusMessage, setR2StatusMessage] = useState<string | null>(null);

  const allSelected = submissions.length > 0 && selected.size === submissions.length;
  r2BusyRef.current = r2DeleteLoading || r2ScanLoading;

  const closeR2Cleanup = useCallback(() => {
    if (r2BusyRef.current) return;
    setR2CleanupOpen(false);
    setR2Error(null);
    setR2Orphans([]);
    setR2SelectedKeys(new Set());
    setR2ScanWarning(null);
    setR2StatusMessage(null);
  }, []);

  useEffect(() => {
    if (!r2CleanupOpen) return;

    r2PreviousFocusRef.current = document.activeElement;
    r2CloseButtonRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeR2Cleanup();
        return;
      }
      if (event.key !== 'Tab') return;
      const dialog = r2DialogRef.current;
      if (!dialog) return;
      const focusable = dialog.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      if (r2PreviousFocusRef.current instanceof HTMLElement) {
        r2PreviousFocusRef.current.focus();
      }
    };
  }, [closeR2Cleanup, r2CleanupOpen]);

  useEffect(() => {
    if (selected.size === 0) setBulkStatusChoice('');
  }, [selected.size]);

  const toggleAll = () => {
    if (allSelected) {
      setSelected(new Set());
    } else {
      setSelected(new Set(submissions.map((s) => String(s.id))));
    }
  };

  const toggleOne = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleBulkStatus = async (status: string, options?: {skipEmail?: boolean}) => {
    if (selected.size === 0) return;
    setBulkLoading(true);
    try {
      const res = await fetch('/api/admin/bulk-status', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ids: Array.from(selected), status, ...options}),
      });
      if (res.ok) {
        setBulkStatusChoice('');
        setSelected(new Set());
        revalidator.revalidate();
      }
    } finally {
      setBulkLoading(false);
    }
  };

  const applyBulkStatus = () => {
    if (selected.size === 0 || !bulkStatusChoice) return;
    if (bulkStatusChoice === BULK_CHECK_DELIVERED_NO_EMAIL) {
      void handleBulkStatus('check_delivered', {skipEmail: true});
    } else {
      void handleBulkStatus(bulkStatusChoice);
    }
  };

  const handleBulkDelete = async () => {
    if (selected.size === 0) return;
    if (
      !window.confirm(
        `Are you sure you want to delete ${selected.size} submission${selected.size !== 1 ? 's' : ''}? This cannot be undone.`,
      )
    )
      return;
    setBulkLoading(true);
    try {
      const res = await fetch('/api/admin/bulk-delete', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ids: Array.from(selected)}),
      });
      if (res.ok) {
        setSelected(new Set());
        revalidator.revalidate();
      }
    } finally {
      setBulkLoading(false);
    }
  };

  const handleDownloadFiles = () => {
    if (selected.size === 0) return;
    const ids = Array.from(selected).join(',');
    window.location.href = `/api/admin/bulk-download?ids=${encodeURIComponent(ids)}`;
  };

  const buildSearch = (overrides: Record<string, string | undefined>) => {
    const params = new URLSearchParams();
    const merged = {
      budget: filters.budget,
      order: filters.order,
      page: String(pagination.page),
      q: filters.q,
      schoolYear: filters.schoolYear,
      sort: filters.sort,
      status: filters.status,
      ...overrides,
    };
    if (merged.status) params.set('status', merged.status);
    if (merged.schoolYear) params.set('schoolYear', merged.schoolYear);
    if (merged.budget) params.set('budget', merged.budget);
    if (merged.sort !== 'submitted_at') params.set('sort', merged.sort);
    if (merged.order !== 'desc') params.set('order', merged.order);
    if (merged.page && merged.page !== '1') params.set('page', merged.page);
    if (merged.q) params.set('q', merged.q);
    const qs = params.toString();
    return qs ? `?${qs}` : '/admin';
  };

  const handleSchoolYearChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    navigate(buildSearch({page: '1', schoolYear: e.target.value}));
  };

  const handleBudgetChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    navigate(buildSearch({budget: e.target.value || undefined, page: '1'}));
  };

  const scanR2Orphans = async () => {
    setR2ScanLoading(true);
    setR2Error(null);
    setR2ScanWarning(null);
    setR2SelectedKeys(new Set());
    setR2StatusMessage('Scanning R2 bucket for unused objects…');
    try {
      const res = await fetch('/api/admin/reimbursements/r2-cleanup');
      const data = (await res.json()) as {
        count?: number;
        error?: string;
        listIncomplete?: boolean;
        listWarning?: string;
        orphaned?: R2OrphanRow[];
      };
      if (!res.ok) {
        setR2Error(data.error || 'Scan failed');
        setR2Orphans([]);
        setR2ScanWarning(null);
        setR2StatusMessage('Scan failed.');
        return;
      }
      const orphans = data.orphaned ?? [];
      setR2Orphans(orphans);
      setR2ScanWarning(
        data.listIncomplete
          ? (data.listWarning ??
              'Listing stopped before every object was scanned. Some unused objects may be missing; try again after deleting found orphans, or check Worker/subrequest limits for very large buckets.')
          : null,
      );
      setR2StatusMessage(
        orphans.length === 0
          ? 'Scan complete. No unused objects found.'
          : `Scan complete. Found ${orphans.length} unused object${orphans.length === 1 ? '' : 's'}.`,
      );
    } catch {
      setR2Error('Network error while scanning');
      setR2Orphans([]);
      setR2StatusMessage('Scan failed.');
    } finally {
      setR2ScanLoading(false);
    }
  };

  const toggleR2Key = (key: string) => {
    setR2SelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAllR2Orphans = () => {
    if (r2Orphans.length === 0) return;
    const allSelected = r2SelectedKeys.size === r2Orphans.length;
    if (allSelected) setR2SelectedKeys(new Set());
    else setR2SelectedKeys(new Set(r2Orphans.map((o) => o.key)));
  };

  const deleteSelectedR2Orphans = async () => {
    if (r2SelectedKeys.size === 0) return;
    if (
      !window.confirm(
        `Permanently delete ${r2SelectedKeys.size} object${r2SelectedKeys.size !== 1 ? 's' : ''} from R2? This cannot be undone.`,
      )
    )
      return;
    setR2DeleteLoading(true);
    setR2Error(null);
    setR2StatusMessage('Deleting selected objects…');
    try {
      const res = await fetch('/api/admin/reimbursements/r2-cleanup', {
        body: JSON.stringify({keys: Array.from(r2SelectedKeys)}),
        headers: {'Content-Type': 'application/json'},
        method: 'POST',
      });
      const data = (await res.json()) as {deleted?: number; error?: string; rejected?: number};
      if (!res.ok) {
        setR2Error(data.error || 'Delete failed');
        setR2StatusMessage('Delete failed.');
        return;
      }
      setR2SelectedKeys(new Set());
      await scanR2Orphans();
    } catch {
      setR2Error('Network error while deleting');
      setR2StatusMessage('Delete failed.');
    } finally {
      setR2DeleteLoading(false);
    }
  };

  const r2AllOrphansSelected = r2Orphans.length > 0 && r2SelectedKeys.size === r2Orphans.length;

  return (
    <div className="min-h-screen bg-warm-white">
      {/* Admin Header */}
      <header className="bg-gradient-to-r from-eagle-blue to-night-blue shadow-md">
        <div className="max-w-7xl mx-auto px-4 py-4 flex items-center justify-between">
          <h1 className="text-xl md:text-2xl font-heading font-bold text-white">
            Reimbursement Admin
          </h1>
          <div className="flex flex-wrap items-center gap-3 sm:gap-4">
            <a
              className="text-sm font-body text-white/90 hover:text-white underline underline-offset-2 transition-colors"
              href="/admin/reimbursements/paper"
            >
              Add paper
            </a>
            <a
              className="text-sm font-body text-white/90 hover:text-white underline underline-offset-2 transition-colors"
              href="/admin/membership"
            >
              Membership
            </a>
            <a
              className="text-sm font-body text-white/90 hover:text-white underline underline-offset-2 transition-colors"
              href="/admin/budgets"
            >
              Budgets
            </a>
            <a
              className="text-sm font-body text-white/90 hover:text-white underline underline-offset-2 transition-colors"
              href="/admin/annual-fund"
            >
              Annual Fund
            </a>
            <a
              className="text-sm font-body text-white/90 hover:text-white underline underline-offset-2 transition-colors"
              href="/admin/school-years"
            >
              School years
            </a>
            <span className="text-sm text-white/80 hidden sm:inline">{user.name}</span>
            <a
              className="text-sm text-white/70 hover:text-white underline underline-offset-2 transition-colors"
              href="/api/auth/logout"
            >
              Logout
            </a>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 py-8">
        <section
          aria-labelledby="submission-stats-heading"
          className="mb-6 rounded-xl border border-gray-200 bg-white p-4 shadow-sm sm:p-5"
        >
          <h2 className="sr-only" id="submission-stats-heading">
            Totals by status
          </h2>
          <p
            className="font-body text-xs font-medium text-charcoal/60"
            title={
              filters.budget
                ? 'Written and delivered checks. Amount is the selected budget line.'
                : 'Written and delivered checks. Amount uses the treasurer check total when set, otherwise the submission total.'
            }
          >
            Uncashed checks
          </p>
          <p className="mt-1 flex items-baseline gap-3">
            <span className="font-bold font-heading tabular-nums text-3xl text-charcoal">
              {uncashedStats.totalCount}
            </span>
            <span className="font-heading font-semibold tabular-nums text-charcoal text-xl">
              {formatUsd(uncashedStats.totalAmount)}
            </span>
          </p>
          <div className="mt-4 grid grid-cols-2 gap-2 border-t border-gray-100 pt-4 sm:grid-cols-4 lg:grid-cols-7">
            <StatusTotalLink
              active={filters.status === ''}
              amount={stats.grandAmount}
              count={stats.grandCount}
              href={buildSearch({page: '1', status: ''})}
              label="All"
            />
            {stats.perStatus.map(({amount, count, status}) => (
              <StatusTotalLink
                active={filters.status === status}
                amount={amount}
                count={count}
                href={buildSearch({page: '1', status})}
                key={status}
                label={ADMIN_SUBMISSION_STATUS_LABELS[status]}
                status={status}
              />
            ))}
            {stats.other ? (
              <div
                className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 font-body"
                title={stats.other.statuses.join(', ')}
              >
                <div className="text-xs font-medium text-amber-900/80">Other</div>
                <div className="mt-1 font-heading text-lg font-semibold tabular-nums text-charcoal">
                  {stats.other.count}
                </div>
                <div className="text-xs tabular-nums text-charcoal/60">
                  {formatUsd(stats.other.amount)}
                </div>
              </div>
            ) : null}
          </div>
        </section>

        <div className="mb-6 flex flex-col gap-3">
          <div className="flex flex-wrap items-end gap-3">
            <label
              className="flex flex-col gap-1 font-body text-xs font-medium text-charcoal/70"
              htmlFor="school-year-filter"
            >
              School year
              <select
                className="min-w-[8rem] rounded-lg border border-gray-200 bg-white px-3 py-2 font-body text-charcoal text-sm focus:border-eagle-blue focus:ring-1 focus:ring-eagle-blue"
                id="school-year-filter"
                onChange={handleSchoolYearChange}
                value={filters.schoolYear}
              >
                <option value="all">All years</option>
                {schoolYears.map((y) => (
                  <option key={y.id} value={y.id}>
                    {y.label}
                  </option>
                ))}
              </select>
            </label>
            <label
              className="flex min-w-[12rem] max-w-sm flex-1 flex-col gap-1 font-body text-xs font-medium text-charcoal/70"
              htmlFor="budget-filter"
            >
              Budget line
              <select
                className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2 font-body text-charcoal text-sm focus:border-eagle-blue focus:ring-1 focus:ring-eagle-blue"
                id="budget-filter"
                onChange={handleBudgetChange}
                value={filters.budget}
              >
                <option value="">All budget lines</option>
                {BUDGET_ACCOUNTS.map((account) => (
                  <option key={account} value={account}>
                    {account}
                  </option>
                ))}
              </select>
            </label>
            <button
              className="rounded-lg border border-gray-200 bg-white px-3 py-2 font-body font-medium text-charcoal text-sm transition-colors hover:bg-gray-50"
              onClick={() => {
                setR2CleanupOpen(true);
                setR2Error(null);
                setR2Orphans([]);
                setR2SelectedKeys(new Set());
              }}
              type="button"
            >
              Unused R2 files…
            </button>
          </div>
          <form
            className="flex w-full min-w-0 max-w-3xl flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              const next = String(fd.get('q') ?? '').trim();
              navigate(buildSearch({page: '1', q: next || undefined}));
            }}
          >
            <label className="sr-only" htmlFor="admin-reimb-search">
              Search by requester name, email, check number, or submission ID
            </label>
            <input
              autoComplete="off"
              className="min-h-[2.5rem] min-w-0 flex-1 rounded-lg border border-gray-200 bg-white px-3 py-2 font-body text-charcoal text-sm placeholder:text-gray-400 focus:border-eagle-blue focus:ring-1 focus:ring-eagle-blue"
              defaultValue={filters.q}
              id="admin-reimb-search"
              key={filters.q}
              name="q"
              placeholder="Search name, email, check #, or submission ID"
              type="search"
            />
            <button
              className="rounded-lg border border-gray-200 bg-white px-3 py-2 font-body font-medium text-charcoal text-sm transition-colors hover:bg-gray-50"
              type="submit"
            >
              Search
            </button>
            {filters.q ? (
              <button
                className="font-body font-medium text-eagle-blue text-sm underline-offset-2 hover:underline"
                onClick={() => navigate(buildSearch({page: '1', q: undefined}))}
                type="button"
              >
                Clear
              </button>
            ) : null}
          </form>
        </div>

        {/* Bulk Action Bar */}
        {selected.size > 0 && (
          <div className="mb-4 flex flex-wrap items-center gap-3 rounded-lg bg-eagle-blue/5 border border-eagle-blue/20 px-4 py-3">
            <span className="text-sm font-medium text-charcoal font-body">
              {selected.size} selected
            </span>
            <div className="h-4 w-px bg-gray-300" />
            <label
              className="text-sm font-medium text-charcoal font-body"
              htmlFor="bulk-status-select"
            >
              Set status:
            </label>
            <select
              className="rounded-md border border-gray-300 bg-white px-2 py-1.5 text-xs text-charcoal shadow-sm focus:border-eagle-blue focus:ring-1 focus:ring-eagle-blue font-body max-w-[16rem]"
              disabled={bulkLoading}
              id="bulk-status-select"
              onChange={(e) => setBulkStatusChoice(e.target.value)}
              value={bulkStatusChoice}
            >
              <option value="">Choose status…</option>
              {BULK_STATUS_APPLY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <button
              className="rounded-md bg-eagle-blue px-3 py-1.5 text-xs font-medium text-white hover:bg-eagle-blue/90 disabled:opacity-50 transition-colors"
              disabled={bulkLoading || !bulkStatusChoice}
              onClick={applyBulkStatus}
              type="button"
            >
              Apply
            </button>
            <button
              className="rounded-md bg-spirit-gold px-3 py-1.5 text-xs font-medium text-charcoal hover:bg-spirit-gold/90 disabled:opacity-50 transition-colors"
              disabled={bulkLoading}
              onClick={handleDownloadFiles}
              type="button"
            >
              Download Files
            </button>
            {selected.size >= LARGE_DOWNLOAD_WARNING_THRESHOLD && (
              <span className="text-xs text-charcoal/80 font-body">
                Large batch: ZIP is uncompressed to avoid CPU limit errors, so download size may be
                bigger.
              </span>
            )}
            <div className="h-4 w-px bg-gray-300" />
            <button
              className="rounded-md border border-red-300 bg-white px-3 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50 disabled:opacity-50 transition-colors"
              disabled={bulkLoading}
              onClick={handleBulkDelete}
              type="button"
            >
              Delete
            </button>
            <button
              className="ml-auto text-xs text-gray-500 hover:text-charcoal transition-colors"
              onClick={() => setSelected(new Set())}
              type="button"
            >
              Clear selection
            </button>
          </div>
        )}

        {/* Table Card */}
        <div className="bg-white rounded-xl shadow-sm border border-gray-200 overflow-hidden">
          {submissions.length === 0 ? (
            <div className="px-6 py-16 text-center">
              <p className="text-gray-500 font-body text-lg">No submissions found</p>
              {(filters.status || filters.q || filters.budget) && (
                <p className="text-gray-400 font-body text-sm mt-1">
                  {filters.budget
                    ? 'Try a different budget line, school year, or search'
                    : filters.q && filters.status
                      ? 'Try a different search or status'
                      : filters.q
                        ? 'Try a different search term'
                        : 'Try another status'}
                </p>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left">
                <caption className="sr-only">Reimbursement submissions</caption>
                <thead>
                  <tr className="border-b border-gray-200 bg-gray-50/50">
                    <th className="w-10 px-4 py-3" scope="col">
                      <input
                        aria-label="Select all submissions"
                        checked={allSelected}
                        className="h-4 w-4 rounded border-gray-300 text-eagle-blue focus:ring-eagle-blue"
                        onChange={toggleAll}
                        type="checkbox"
                      />
                    </th>
                    <th
                      className="px-4 py-3 font-body text-xs font-medium text-charcoal/60"
                      scope="col"
                    >
                      Date
                    </th>
                    <th
                      className="px-4 py-3 font-body text-xs font-medium text-charcoal/60"
                      scope="col"
                    >
                      Requester
                    </th>
                    <th
                      className="px-4 py-3 font-body text-xs font-medium text-charcoal/60 hidden md:table-cell"
                      scope="col"
                    >
                      Email
                    </th>
                    <th
                      className="px-4 py-3 font-body text-xs font-medium text-charcoal/60 text-right"
                      scope="col"
                    >
                      Amount
                    </th>
                    <th
                      className="px-4 py-3 font-body text-xs font-medium text-charcoal/60"
                      scope="col"
                    >
                      Budget line
                    </th>
                    <th
                      className="px-4 py-3 font-body text-xs font-medium text-charcoal/60 hidden md:table-cell text-right"
                      scope="col"
                    >
                      Check #
                    </th>
                    <th
                      className="px-4 py-3 font-body text-xs font-medium text-charcoal/60 hidden lg:table-cell"
                      scope="col"
                    >
                      School year
                    </th>
                    <th
                      className="px-4 py-3 font-body text-xs font-medium text-charcoal/60"
                      scope="col"
                    >
                      Status
                    </th>
                    <th
                      className="px-4 py-3 font-body text-xs font-medium text-charcoal/60 text-right"
                      scope="col"
                    >
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {submissions.map((sub) => (
                    <tr
                      className={`hover:bg-gray-50/50 transition-colors ${selected.has(String(sub.id)) ? 'bg-eagle-blue/5' : ''}`}
                      key={sub.id}
                    >
                      <td className="w-10 px-4 py-3">
                        <input
                          aria-label={`Select submission from ${sub.requester_name}`}
                          checked={selected.has(String(sub.id))}
                          className="h-4 w-4 rounded border-gray-300 text-eagle-blue focus:ring-eagle-blue"
                          onChange={() => toggleOne(String(sub.id))}
                          type="checkbox"
                        />
                      </td>
                      <td className="px-4 py-3 text-sm text-charcoal font-body whitespace-nowrap">
                        {formatDate(sub.submitted_at)}
                      </td>
                      <td className="px-4 py-3 text-sm font-medium text-charcoal font-body">
                        {sub.requester_name}
                      </td>
                      <td className="px-4 py-3 text-sm text-gray-600 font-body hidden md:table-cell">
                        {sub.requester_email}
                      </td>
                      <td className="px-4 py-3 text-sm text-charcoal font-body text-right tabular-nums">
                        {formatUsd(sub.total_amount)}
                      </td>
                      <td className="max-w-[18rem] px-4 py-3 font-body text-gray-600 text-sm">
                        <BudgetLineList value={sub.budget_accounts} />
                      </td>
                      <td className="px-4 py-3 text-sm text-charcoal font-body hidden md:table-cell text-right tabular-nums whitespace-nowrap">
                        {sub.check_number?.trim() ? sub.check_number.trim() : '—'}
                      </td>
                      <td className="px-4 py-3 text-sm text-gray-600 font-body hidden lg:table-cell whitespace-nowrap">
                        {sub.school_year_label ?? sub.school_year_id}
                      </td>
                      <td className="px-4 py-3">
                        <StatusBadge status={sub.status} />
                      </td>
                      <td className="px-4 py-3 text-right">
                        <a
                          className="text-sm text-eagle-blue hover:text-eagle-blue/80 font-medium font-body transition-colors"
                          href={`/admin/reimbursements/${sub.id}`}
                        >
                          View<span className="sr-only"> submission from {sub.requester_name}</span>
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Pagination */}
        {pagination.totalCount > 0 && (
          <div className="mt-4 flex items-center justify-between">
            <p className="text-sm text-gray-400 font-body">
              {pagination.totalCount} submission{pagination.totalCount !== 1 ? 's' : ''}
              {pagination.totalPages > 1 &&
                ` — page ${pagination.page} of ${pagination.totalPages}`}
            </p>
            {pagination.totalPages > 1 && (
              <div className="flex items-center gap-1">
                <a
                  aria-disabled={pagination.page <= 1}
                  className={`rounded-md border px-3 py-1.5 text-sm font-medium transition-colors ${
                    pagination.page <= 1
                      ? 'pointer-events-none border-gray-200 text-gray-300'
                      : 'border-gray-300 text-charcoal hover:bg-gray-50'
                  }`}
                  href={buildSearch({page: String(pagination.page - 1)})}
                >
                  Previous
                </a>
                <a
                  aria-disabled={pagination.page >= pagination.totalPages}
                  className={`rounded-md border px-3 py-1.5 text-sm font-medium transition-colors ${
                    pagination.page >= pagination.totalPages
                      ? 'pointer-events-none border-gray-200 text-gray-300'
                      : 'border-gray-300 text-charcoal hover:bg-gray-50'
                  }`}
                  href={buildSearch({page: String(pagination.page + 1)})}
                >
                  Next
                </a>
              </div>
            )}
          </div>
        )}
      </main>

      {r2CleanupOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <button
            aria-label="Close dialog"
            className="absolute inset-0 bg-charcoal/40"
            onClick={closeR2Cleanup}
            tabIndex={-1}
            type="button"
          />
          <div
            aria-labelledby="r2-cleanup-title"
            aria-modal="true"
            className="relative z-10 max-h-[85vh] w-full max-w-3xl overflow-hidden rounded-xl bg-white shadow-xl border border-gray-200 flex flex-col"
            ref={r2DialogRef}
            role="dialog"
          >
            <div className="flex items-start justify-between gap-4 border-b border-gray-200 px-5 py-4">
              <div>
                <h2
                  className="text-lg font-heading font-semibold text-charcoal"
                  id="r2-cleanup-title"
                >
                  Unused R2 objects
                </h2>
                <p className="mt-1 text-sm text-gray-600 font-body">
                  Lists objects under{' '}
                  <code className="text-xs bg-gray-100 px-1 rounded">uploads/</code> and{' '}
                  <code className="text-xs bg-gray-100 px-1 rounded">submissions/</code> that are
                  not linked from the database (submission PDFs or file attachments). Abandoned
                  uploads and orphaned files after DB changes appear here.
                </p>
              </div>
              <button
                aria-disabled={r2DeleteLoading || r2ScanLoading}
                className="rounded-md p-1 text-gray-500 hover:bg-gray-100 hover:text-charcoal"
                onClick={closeR2Cleanup}
                ref={r2CloseButtonRef}
                type="button"
              >
                <span className="sr-only">Close</span>
                <span aria-hidden>×</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2 border-b border-gray-100 px-5 py-3 bg-gray-50/80">
              <button
                className="rounded-md bg-eagle-blue px-3 py-1.5 text-sm font-medium text-white hover:bg-eagle-blue/90 disabled:opacity-50 font-body"
                disabled={r2ScanLoading || r2DeleteLoading}
                onClick={scanR2Orphans}
                type="button"
              >
                {r2ScanLoading ? 'Scanning…' : 'Scan bucket'}
              </button>
              <button
                className="rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50 font-body"
                disabled={r2SelectedKeys.size === 0 || r2DeleteLoading || r2ScanLoading}
                onClick={deleteSelectedR2Orphans}
                type="button"
              >
                {r2DeleteLoading ? 'Deleting…' : `Delete selected (${r2SelectedKeys.size})`}
              </button>
              {r2StatusMessage && (
                <p className="sr-only" role="status">
                  {r2StatusMessage}
                </p>
              )}
            </div>

            <div className="flex-1 overflow-auto px-5 py-3">
              {r2Error && (
                <p className="mb-3 rounded-md bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-800 font-body">
                  {r2Error}
                </p>
              )}
              {r2ScanWarning && (
                <p className="mb-3 rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-950 font-body">
                  {r2ScanWarning}
                </p>
              )}
              {r2Orphans.length === 0 && !r2ScanLoading && (
                <p className="text-sm text-gray-500 font-body">
                  {r2Error
                    ? ''
                    : 'Run a scan to find objects that are not referenced by any submission.'}
                </p>
              )}
              {r2Orphans.length > 0 && (
                <div className="overflow-x-auto rounded-lg border border-gray-200">
                  <table className="w-full text-left text-sm">
                    <caption className="sr-only">Orphaned R2 objects</caption>
                    <thead>
                      <tr className="border-b border-gray-200 bg-gray-50/50">
                        <th className="w-10 px-3 py-2" scope="col">
                          <input
                            aria-label="Select all orphaned objects"
                            checked={r2AllOrphansSelected}
                            className="h-4 w-4 rounded border-gray-300 text-eagle-blue focus:ring-eagle-blue"
                            onChange={toggleAllR2Orphans}
                            type="checkbox"
                          />
                        </th>
                        <th
                          className="px-3 py-2 font-body text-xs font-medium text-charcoal/60"
                          scope="col"
                        >
                          Key
                        </th>
                        <th
                          className="px-3 py-2 font-body text-xs font-medium text-charcoal/60 whitespace-nowrap"
                          scope="col"
                        >
                          Size
                        </th>
                        <th
                          className="px-3 py-2 font-body text-xs font-medium text-charcoal/60 whitespace-nowrap hidden sm:table-cell"
                          scope="col"
                        >
                          Uploaded
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 font-mono text-xs">
                      {r2Orphans.map((row) => (
                        <tr className="hover:bg-gray-50/50" key={row.key}>
                          <td className="px-3 py-2">
                            <input
                              aria-label={`Select ${row.key}`}
                              checked={r2SelectedKeys.has(row.key)}
                              className="h-4 w-4 rounded border-gray-300 text-eagle-blue focus:ring-eagle-blue"
                              onChange={() => toggleR2Key(row.key)}
                              type="checkbox"
                            />
                          </td>
                          <td className="px-3 py-2">
                            <a
                              aria-label={`View file ${row.key} in new tab`}
                              className="break-all font-mono text-eagle-blue hover:text-eagle-blue/80 underline-offset-2 hover:underline"
                              href={`/api/admin/reimbursements/file?key=${encodeURIComponent(row.key)}`}
                              rel="noopener noreferrer"
                              target="_blank"
                            >
                              {row.key}
                            </a>
                          </td>
                          <td className="px-3 py-2 text-charcoal tabular-nums whitespace-nowrap">
                            {formatBytes(row.size)}
                          </td>
                          <td className="px-3 py-2 text-gray-600 whitespace-nowrap hidden sm:table-cell">
                            {row.uploaded
                              ? new Date(row.uploaded).toLocaleString('en-US', {
                                  day: 'numeric',
                                  hour: '2-digit',
                                  minute: '2-digit',
                                  month: 'short',
                                  year: 'numeric',
                                })
                              : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {r2Orphans.length > 0 && (
                <p className="mt-2 text-xs text-gray-500 font-body">
                  {r2Orphans.length} unused object{r2Orphans.length !== 1 ? 's' : ''} found. Only
                  selected rows are deleted.
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
