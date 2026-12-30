import React, { useEffect, useState, useRef } from 'react';
import { Box, Typography, Tabs, Tab, Grid, Card, CardContent, Chip, Button, Alert, Stack, CircularProgress, Menu, MenuItem, IconButton, Tooltip } from '@mui/material';
import { MoreVertical } from 'lucide-react';
import { BarChart, Bar, PieChart, Pie, Cell, XAxis, YAxis, Tooltip as RTooltip, ResponsiveContainer, CartesianGrid, Legend } from 'recharts';
import CrudTable from '../../components/church/CrudTable';
import api from '../../services/api';
import { financeMoney } from '../../lib/financeLedger';
import FinanceDocuments from './FinanceDocuments';
import ReceiptDialog from '../../components/finance/ReceiptDialog';
import churchApi from '../../services/churchApi';
import MemberAvatar from '../../components/common/MemberAvatar';
import { useAuth } from '../../contexts/AuthContext';

const FinanceRowActions: React.FC<{
  receiptLabel?: string;
  onReceipt: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
}> = ({ receiptLabel = 'Receipt', onReceipt, onEdit, onDelete }) => {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const close = () => setAnchor(null);
  return (
    <Stack direction="row" spacing={0.25} alignItems="center" justifyContent="flex-end">
      <Button size="small" onClick={onReceipt}>{receiptLabel}</Button>
      {(onEdit || onDelete) && (
        <>
          <Tooltip title="More actions">
            <IconButton size="small" aria-label="More actions" onClick={(e) => setAnchor(e.currentTarget)}>
              <MoreVertical size={18} />
            </IconButton>
          </Tooltip>
          <Menu anchorEl={anchor} open={Boolean(anchor)} onClose={close}>
            {onEdit && <MenuItem onClick={() => { close(); onEdit(); }}>Edit</MenuItem>}
            {onDelete && <MenuItem sx={{ color: 'error.main' }} onClick={() => { close(); onDelete(); }}>Delete</MenuItem>}
          </Menu>
        </>
      )}
    </Stack>
  );
};

const GHS = (n: number) => new Intl.NumberFormat('en-GH', { style: 'currency', currency: 'GHS', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(n) || 0);
const COLORS = ['#6366f1', '#22c55e', '#f59e0b', '#ef4444', '#06b6d4', '#a855f7', '#ec4899'];

const DEFAULT_PURPOSES = ['Tithe', 'Offering', 'Welfare', 'Donation', 'Building Fund', 'Missions'];
const currencyField: any = { name: 'currency', label: 'Currency', type: 'autocomplete', options: ['GHS','USD','EUR','GBP'].map(value => ({ value, label: value })), defaultValue: 'GHS', required: true, freeSolo: true, helperText: 'Three-letter currency code. Currencies are never added together.' };
const methodOpts = [{ value: 'cash', label: 'Cash' }, { value: 'card', label: 'Card' }, { value: 'mobile_money', label: 'Mobile Money' }, { value: 'bank', label: 'Bank Transfer' }, { value: 'cheque', label: 'Cheque' }];
const asOptions = (values: string[]) => values.map(v => ({ value: v, label: v }));
const momoNetworks = asOptions(['MTN MoMo', 'Telecel Cash', 'AirtelTigo Money', 'Other']);

/**
 * The extra boxes a user fills once they pick a payment method other than
 * cash. Money that arrives through mobile money or a bank must carry enough
 * information (transaction ID, sender, bank reference) to be matched against
 * the wallet statement later; cash entries stay short and simple.
 *
 * `field` is the name of the payment-method field on the form, because giving
 * and expenses store it under the same name but pledges are recorded
 * separately.
 */
const paymentDetailFields = (field = 'paymentMethod'): any[] => {
  const is = (...methods: string[]) => (form: any) => methods.includes(form?.[field]);
  return [
    { name: '__momoSection', label: 'Mobile money details', type: 'section', helperText: 'Recorded so this gift can be traced in the mobile money statement.', showIf: is('mobile_money') },
    { name: 'transactionId', label: 'Transaction ID', required: true, showIf: is('mobile_money'), helperText: 'The reference from the mobile money confirmation message.' },
    { name: 'senderName', label: "Sender's name", required: true, showIf: is('mobile_money') },
    { name: 'senderNumber', label: "Sender's number", required: true, showIf: is('mobile_money'), helperText: 'For example 0244123456.' },
    { name: 'mobileMoneyNetwork', label: 'Network', type: 'select', options: momoNetworks, showIf: is('mobile_money') },

    { name: '__bankSection', label: 'Bank transfer details', type: 'section', helperText: 'Recorded so this transfer can be matched to the bank statement.', showIf: is('bank') },
    { name: 'bankName', label: 'Bank name', required: true, showIf: is('bank') },
    { name: 'transferReference', label: 'Transfer reference', required: true, showIf: is('bank') },
    { name: 'bankAccountName', label: 'Account name', showIf: is('bank') },
    { name: 'bankAccountNumber', label: 'Account number', showIf: is('bank') },
    { name: 'bankBranch', label: 'Branch', showIf: is('bank') },

    { name: '__cardSection', label: 'Card details', type: 'section', helperText: 'Never enter a full card number - only the last four digits.', showIf: is('card') },
    { name: 'transactionId', label: 'Transaction ID', required: true, showIf: is('card') },
    { name: 'cardHolderName', label: 'Card holder name', showIf: is('card') },
    { name: 'cardLastFour', label: 'Last 4 digits', showIf: is('card') },
    { name: 'authorizationCode', label: 'Authorisation code', showIf: is('card') },

    { name: '__chequeSection', label: 'Cheque details', type: 'section', showIf: is('cheque') },
    { name: 'transactionId', label: 'Cheque number', required: true, showIf: is('cheque') },
    { name: 'bankName', label: 'Bank name', showIf: is('cheque') },

    { name: 'paymentDate', label: 'Date received', type: 'date', showIf: is('mobile_money', 'bank', 'card', 'cheque') },
    { name: 'paymentNotes', label: 'Notes', type: 'textarea', showIf: is('mobile_money', 'bank', 'card', 'cheque') },
  ];
};

const ServiceChargesPanel: React.FC = () => {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [paying, setPaying] = useState(false);
  const [payingInvoiceId, setPayingInvoiceId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ severity: 'success' | 'error'; text: string } | null>(null);

  const load = async () => {
    setLoading(true);
    try { setData(await churchApi.getServiceChargeSummary()); }
    catch (e: any) { setNotice({ severity: 'error', text: e?.friendlyMessage || 'Could not load platform service charges.' }); }
    finally { setLoading(false); }
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const reference = params.get('reference') || params.get('trxref');
    if (reference?.startsWith('svc_') || reference?.startsWith('invpay_')) {
      const verify = reference.startsWith('invpay_')
        ? churchApi.verifySubscriptionPayment(reference)
        : churchApi.verifyServiceChargePayment(reference);
      verify
        .then((result) => setNotice({ severity: result.status === 'completed' ? 'success' : 'error', text: result.status === 'completed' ? (reference.startsWith('invpay_') ? 'Subscription invoice paid successfully.' : 'Collected platform service charges remitted successfully.') : 'The platform payment could not be confirmed.' }))
        .catch((e: any) => setNotice({ severity: 'error', text: e?.friendlyMessage || 'Could not verify the service-charge payment.' }))
        .finally(() => { window.history.replaceState({}, '', window.location.pathname); void load(); });
    } else { void load(); }
  }, []);

  const pay = async () => {
    setPaying(true); setNotice(null);
    try {
      const result = await churchApi.initializeServiceChargePayment(`${window.location.origin}${window.location.pathname}`);
      if (!result.authorizationUrl) throw new Error('Paystack did not return a checkout link.');
      window.location.href = result.authorizationUrl;
    } catch (e: any) {
      setNotice({ severity: 'error', text: e?.friendlyMessage || e?.message || 'Could not start payment.' });
      setPaying(false);
    }
  };

  const payInvoice = async (invoiceId: string) => {
    setPayingInvoiceId(invoiceId); setNotice(null);
    try {
      const result = await churchApi.initializeSubscriptionPayment(invoiceId, `${window.location.origin}${window.location.pathname}`);
      if (!result.authorizationUrl) throw new Error('Paystack did not return a checkout link.');
      window.location.href = result.authorizationUrl;
    } catch (e: any) {
      setNotice({ severity: 'error', text: e?.friendlyMessage || e?.message || 'Could not start subscription payment.' });
      setPayingInvoiceId(null);
    }
  };

  if (loading && !data) return <Box sx={{ py: 6, textAlign: 'center' }}><CircularProgress /></Box>;
  return (
    <Stack spacing={2}>
      {notice && <Alert severity={notice.severity} onClose={() => setNotice(null)}>{notice.text}</Alert>}
      <Card variant="outlined"><CardContent>
        <Typography color="text.secondary" variant="body2">Collected service charges awaiting remittance</Typography>
        <Typography variant="h4" fontWeight={800} sx={{ my: 1 }}>{GHS(data?.outstanding || 0)}</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          Current service charge: {Number(data?.charge?.percent || 0)}%. Members paid these charges on top of their donations or dues into your church Paystack account. Remitting this amount transfers the platform funds already collected; it is not an expense borne by the church.
        </Typography>
        <Button variant="contained" onClick={pay} disabled={paying || Number(data?.outstanding || 0) <= 0}>
          {paying ? 'Opening Paystack…' : 'Remit collected service charges'}
        </Button>
      </CardContent></Card>
      <Card variant="outlined"><CardContent>
        <Typography fontWeight={700} sx={{ mb: 1 }}>Subscription invoices</Typography>
        <Stack spacing={1}>
          {(data?.invoices || []).map((invoice: any) => (
            <Box key={invoice.id} sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 2 }}>
              <Box><Typography variant="body2" fontWeight={700}>{invoice.description || invoice.id}</Typography>
                <Typography variant="caption" color="text.secondary">{invoice.status} · due {invoice.dueDate ? new Date(invoice.dueDate).toLocaleDateString() : '—'}</Typography></Box>
              <Stack direction="row" spacing={1} alignItems="center"><Typography variant="body2" fontWeight={700}>{GHS(invoice.amount)}</Typography>
                {invoice.status !== 'paid' && <Button size="small" variant="outlined" onClick={() => payInvoice(invoice.id)} disabled={payingInvoiceId === invoice.id}>{payingInvoiceId === invoice.id ? 'Opening…' : 'Pay'}</Button>}
              </Stack>
            </Box>
          ))}
          {!(data?.invoices || []).length && <Typography variant="body2" color="text.secondary">No subscription invoices.</Typography>}
        </Stack>
      </CardContent></Card>
      <Card variant="outlined"><CardContent>
        <Typography fontWeight={700} sx={{ mb: 1 }}>Settlement history</Typography>
        <Stack spacing={1}>
          {(data?.history || []).map((row: any) => (
            <Box key={row.id} sx={{ display: 'flex', justifyContent: 'space-between', gap: 2 }}>
              <Typography variant="body2">{row.createdAt ? new Date(row.createdAt).toLocaleDateString() : '—'} · {row.status}</Typography>
              <Typography variant="body2" fontWeight={700}>{GHS(row.amount)}</Typography>
            </Box>
          ))}
          {!(data?.history || []).length && <Typography variant="body2" color="text.secondary">No settlements yet.</Typography>}
        </Stack>
      </CardContent></Card>
    </Stack>
  );
};

const Overview: React.FC = () => {
  const [s, setS] = useState<any>(null);
  useEffect(() => { churchApi.getFinanceSummary().then(setS).catch(() => setS(null)); }, []);
  const kpi = (t: string, v: string, c: string) => (<Card variant="outlined"><CardContent><Typography variant="body2" color="text.secondary">{t}</Typography><Typography variant="h5" fontWeight={800} color={c}>{v}</Typography></CardContent></Card>);
  return (
    <Box>
      <Grid container spacing={2} sx={{ mb: 3 }}>
        <Grid size={{ xs: 12, md: 3 }}>{kpi('Total Income', GHS(s?.totalIncome || 0), 'success.main')}</Grid>
        <Grid size={{ xs: 12, md: 3 }}>{kpi('Total Expenses', GHS(s?.totalExpenses || 0), 'error.main')}</Grid>
        <Grid size={{ xs: 12, md: 3 }}>{kpi('Net Balance', GHS(s?.net || 0), (s?.net || 0) >= 0 ? 'success.main' : 'error.main')}</Grid>
        <Grid size={{ xs: 12, md: 3 }}>{kpi('Outstanding Pledges', GHS(s?.pledges?.outstanding || 0), 'warning.main')}</Grid>
      </Grid>
      <Grid container spacing={2}>
        <Grid size={{ xs: 12, md: 6 }}><Card variant="outlined"><CardContent>
          <Typography fontWeight={700} gutterBottom>Income by Purpose</Typography>
          <ResponsiveContainer width="100%" height={280}><PieChart>
            <Pie data={s?.incomeByPurpose || []} dataKey="total" nameKey="purpose" cx="50%" cy="50%" outerRadius={90} label>
              {(s?.incomeByPurpose || []).map((_: any, i: number) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}
            </Pie>
            <RTooltip formatter={(v: any) => GHS(v)} /><Legend />
          </PieChart></ResponsiveContainer>
        </CardContent></Card></Grid>
        <Grid size={{ xs: 12, md: 6 }}><Card variant="outlined"><CardContent>
          <Typography fontWeight={700} gutterBottom>Expenses by Category</Typography>
          <ResponsiveContainer width="100%" height={280}><BarChart data={s?.expensesByCategory || []}>
            <CartesianGrid strokeDasharray="3 3" /><XAxis dataKey="category" /><YAxis /><RTooltip formatter={(v: any) => GHS(v)} />
            <Bar dataKey="total" fill="#ef4444" radius={[4, 4, 0, 0]} />
          </BarChart></ResponsiveContainer>
        </CardContent></Card></Grid>
      </Grid>
    </Box>
  );
};

export const Finance: React.FC<{ section?: number }> = ({ section }) => {
  const { user, currentContext } = useAuth();
  const role = String(currentContext?.role || user?.role || '');
  const canManagePayments = ['CHURCH_ADMIN', 'PASTOR', 'FINANCE', 'SUPER_ADMIN'].includes(role);
  const [tab, setTab] = useState(() => {
    if (section != null) return section;
    const reference = new URLSearchParams(window.location.search).get('reference') || new URLSearchParams(window.location.search).get('trxref');
    return reference?.startsWith('svc_') || reference?.startsWith('invpay_') ? 8 : 0;
  });
  // Purposes and inventory categories are church-defined, so the forms load
  // them instead of relying on a fixed list baked into this page.
  useEffect(() => { if (section != null) setTab(section); }, [section]);
  const duesPaymentRequestId = useRef<string | null>(null);
  const [duesSchedules, setDuesSchedules] = useState<any[]>([]);
  const [purposes, setPurposes] = useState<string[]>(DEFAULT_PURPOSES);
  const [categories, setCategories] = useState<string[]>([]);
  const [members, setMembers] = useState<{ value: string; label: string }[]>([]);
  /** The payment whose printable receipt is open, if any. */
  const [receipt, setReceipt] = useState<{ kind: 'giving' | 'dues'; id: string } | null>(null);

  const loadLists = () => {
    if (section == null || section === 7) churchApi.getDues().then(setDuesSchedules).catch(() => setDuesSchedules([]));
    if (section == null || [1,2,6].includes(section)) churchApi.getPurposeOptions().then(p => { if (p.length) setPurposes(p); }).catch(() => {});
    if (section == null || section === 5) churchApi.getInventoryCategories().then(c => { if (c.length) setCategories(c); }).catch(() => {});
    if (section == null || [2,7].includes(section)) api.get('/church/finance/member-options').then(r => r.data.data).then(rows => setMembers((rows || [])
      .filter((m: any) => m.membershipStatus !== 'visitor')
      .map((m: any) => ({ value: m.id, label: `${m.firstName || ''} ${m.lastName || ''}`.trim() || m.membershipId || m.id })))).catch(() => setMembers([]));
  };
  useEffect(() => { loadLists(); }, []);

  /**
   * Saves the record, and if the user typed a purpose that does not exist yet
   * it is remembered for next time. Remembering must never block the record
   * itself, so a failure there is swallowed.
   */
  const withRememberedPurpose = (save: (data: any) => Promise<any>, category = 'giving') =>
    async (data: any) => {
      const result = await save(data.receivedAt ? { ...data, receivedAt: new Date(data.receivedAt).toISOString() } : data);
      const typed = String(data?.purpose || '').trim();
      if (typed && !purposes.some(p => p.toLowerCase() === typed.toLowerCase())) {
        try { await churchApi.rememberPurpose(typed, category); setPurposes(prev => [typed, ...prev]); } catch { /* non-blocking */ }
      }
      return result;
    };

  /** Same idea for a typed inventory category. */
  const withRememberedCategory = (save: (data: any) => Promise<any>) =>
    async (data: any) => {
      const result = await save(data.receivedAt ? { ...data, receivedAt: new Date(data.receivedAt).toISOString() } : data);
      const typed = String(data?.category || '').trim();
      if (typed && !categories.some(c => c.toLowerCase() === typed.toLowerCase())) {
        try { await churchApi.rememberInventoryCategory(typed); setCategories(prev => [typed, ...prev]); } catch { /* non-blocking */ }
      }
      return result;
    };
  const givingCols: any[] = [
    { key: 'receivedAt', label: 'Collection date & time', render: (r: any) => (r.receivedAt || r.createdAt) ? new Date(r.receivedAt || r.createdAt).toLocaleString() : '—' },
    { key: 'createdAt', label: 'Recorded at', render: (r: any) => r.createdAt ? new Date(r.createdAt).toLocaleString() : '—' },
    { key: 'donorName', label: 'Giver', render: (r: any) => {
      const name = r.memberName || r.donorName || r.name || 'Anonymous';
      return r.memberId
        ? <Stack direction="row" spacing={1} alignItems="center"><MemberAvatar memberId={r.memberId} firstName={r.donorName || r.memberName} lastName={r.memberLastName} hasPhoto={r.hasPhoto} size={26}/><span>{name}</span></Stack>
        : name;
    } },
    { key: 'purpose', label: 'Purpose' },
    { key: 'amount', label: 'Amount', render: (r: any) => financeMoney(r.amount, r.currency || 'GHS') },
    { key: 'paymentMethod', label: 'Method', render: (r: any) => methodOpts.find(m => m.value === (r.paymentMethod || r.method))?.label || r.paymentMethod || r.method || r.channel || '—' },
    {
      key: 'reference', label: 'Reference',
      render: (r: any) => r.transactionId || r.transferReference || r.reference || '—',
    },
    { key: 'status', label: 'Status', render: (r: any) => <Chip size="small" label={r.status || 'completed'} color={r.status === 'failed' ? 'error' : r.status === 'completed' ? 'success' : 'warning'} /> },
  ];
  const [ministryOptions, setMinistryOptions] = useState<{ value: string; label: string }[]>([]);
  useEffect(() => { if (section != null && ![1,3].includes(section)) return; api.get('/church/finance/ministry-options').then(r => r.data.data).then(rows => setMinistryOptions([{ value: '', label: 'Church-wide / unassigned' }, ...rows.map((m: any) => ({ value: m.id, label: m.name }))])).catch(() => {}); }, []);
  const givingFields: any[] = [
    currencyField,
    { name: 'ministryId', label: 'Ministry (optional)', type: 'select', options: ministryOptions },
    { name: 'receivedAt', label: 'Collection date & time', type: 'datetime', helperText: 'Local time; saved as a UTC instant. Leave blank to use the current time.' },
    { name: 'amount', label: 'Amount (selected currency)', type: 'number', required: true },
    {
      name: 'purpose', label: 'Purpose', type: 'autocomplete', options: asOptions(purposes),
      required: true, defaultValue: 'Tithe', freeSolo: true,
      helperText: 'Pick a purpose or type a new one - it will be saved for next time.',
    },
    { name: 'donorName', label: 'Giver name' },
    { name: 'email', label: 'Email (for receipt)' },
    // Named `paymentMethod` to match what the server stores; the old `method`
    // name was being dropped silently.
    { name: 'paymentMethod', label: 'Payment method', type: 'select', options: methodOpts, defaultValue: 'cash', required: true },
    ...paymentDetailFields('paymentMethod'),
  ];
  const expenseFields: any[] = [
    currencyField,
    { name: 'ministryId', label: 'Ministry (optional)', type: 'select', options: ministryOptions },
    { name: 'category', label: 'Category', type: 'select', options: ['Utilities', 'Salaries', 'Welfare', 'Maintenance', 'Events', 'Missions', 'Supplies', 'Other'].map(c => ({ value: c, label: c })), required: true },
    { name: 'description', label: 'Description' },
    { name: 'amount', label: 'Amount (selected currency)', type: 'number', required: true },
    { name: 'vendor', label: 'Vendor / Payee' },
    { name: 'paymentMethod', label: 'Payment method', type: 'select', options: methodOpts, defaultValue: 'cash', required: true },
    { name: 'status', label: 'Status', type: 'select', options: [{ value: 'pending', label: 'Pending' }, { value: 'approved', label: 'Approved' }, { value: 'paid', label: 'Paid' }], defaultValue: 'paid' },
    { name: 'date', label: 'Expense date & time', type: 'datetime' },
    ...paymentDetailFields('paymentMethod'),
  ];
  const expenseCols: any[] = [
    { key: 'date', label: 'Date', render: (r: any) => r.date ? new Date(r.date).toLocaleDateString() : '—' },
    { key: 'category', label: 'Category' },
    { key: 'description', label: 'Description' },
    { key: 'vendor', label: 'Vendor' },
    { key: 'amount', label: 'Amount', render: (r: any) => financeMoney(r.amount, r.currency || 'GHS') },
    { key: 'status', label: 'Status', render: (r: any) => <Chip size="small" label={r.status || 'paid'} /> },
  ];
  const budgetFields: any[] = [
    { name: 'category', label: 'Category', required: true },
    { name: 'fiscalYear', label: 'Fiscal year', defaultValue: String(new Date().getFullYear()) },
    { name: 'allocated', label: 'Allocated (GHS)', type: 'number', required: true },
    { name: 'spent', label: 'Spent (GHS)', type: 'number' },
    { name: 'notes', label: 'Notes', type: 'textarea' },
  ];
  const budgetCols: any[] = [
    { key: 'category', label: 'Category' }, { key: 'fiscalYear', label: 'Year' },
    { key: 'allocated', label: 'Allocated', render: (r: any) => GHS(r.allocated) },
    { key: 'spent', label: 'Spent', render: (r: any) => GHS(r.spent) },
    { key: 'remaining', label: 'Remaining', render: (r: any) => GHS((Number(r.allocated) || 0) - (Number(r.spent) || 0)) },
  ];
  const pledgeFields: any[] = [
    currencyField,
    { name: 'memberId', label: 'Member', type: 'autocomplete', options: members, freeSolo: false, required: true, helperText: 'Search by name or member ID. Only registered members of this church can make a pledge.' },
    {
      name: 'purpose', label: 'Purpose', type: 'autocomplete', options: asOptions(purposes),
      defaultValue: 'Building Fund', freeSolo: true,
      helperText: 'Pick a purpose or type a new one.',
    },
    { name: 'amountPledged', label: 'Amount pledged (selected currency)', type: 'number', required: true },
    { name: 'amountPaid', label: 'Amount paid (selected currency)', type: 'number' },
    { name: 'status', label: 'Status', type: 'select', options: [{ value: 'active', label: 'Active' }, { value: 'fulfilled', label: 'Fulfilled' }, { value: 'cancelled', label: 'Cancelled' }], defaultValue: 'active' },
    { name: 'dueDate', label: 'Due date', type: 'date' },
    { name: 'paymentMethod', label: 'How the pledge is being paid', type: 'select', options: methodOpts, defaultValue: 'cash' },
    ...paymentDetailFields('paymentMethod'),
  ];
  const pledgeCols: any[] = [
    { key: 'memberName', label: 'Member', render: (r: any) => <Stack direction="row" spacing={1} alignItems="center"><MemberAvatar memberId={r.memberId} firstName={r.memberName} hasPhoto={r.hasPhoto} size={26}/><span>{r.memberName || '—'}</span></Stack> }, { key: 'purpose', label: 'Purpose' },
    { key: 'amountPledged', label: 'Pledged', render: (r: any) => financeMoney(r.amountPledged, r.currency || 'GHS') },
    { key: 'amountPaid', label: 'Paid', render: (r: any) => financeMoney(r.amountPaid, r.currency || 'GHS') },
    { key: 'status', label: 'Status', render: (r: any) => <Chip size="small" label={r.status || 'active'} color={r.status === 'fulfilled' ? 'success' : r.status === 'cancelled' ? 'default' : 'warning'} /> },
  ];
  const duesFields: any[] = [
    currencyField,
    { name: 'name', label: 'Dues name', required: true, helperText: 'For example: Monthly Welfare Dues.' },
    { name: 'description', label: 'Description', type: 'textarea' },
    { name: 'amount', label: 'Amount per collection (selected currency)', type: 'number', required: true },
    { name: 'frequency', label: 'Collection frequency', type: 'select', required: true, defaultValue: 'monthly', options: [
      { value: 'weekly', label: 'Weekly' }, { value: 'monthly', label: 'Monthly' },
      { value: 'quarterly', label: 'Quarterly' }, { value: 'yearly', label: 'Yearly' },
      { value: 'one_time', label: 'One time' },
    ] },
    { name: 'startDate', label: 'Collection starts', type: 'date', required: true },
    { name: 'endDate', label: 'Collection ends (optional)', type: 'date' },
    { name: 'collectionDay', label: 'Collection day (1–31)', type: 'number', helperText: 'For monthly dues, enter the day of the month.' },
    { name: 'recurring', label: 'Recurring dues', type: 'checkbox', defaultValue: true },
    { name: 'active', label: 'Active', type: 'checkbox', defaultValue: true },
  ];
  const duesCols: any[] = [
    { key: 'name', label: 'Dues' },
    { key: 'amount', label: 'Amount', render: (r: any) => financeMoney(r.amount, r.currency || 'GHS') },
    { key: 'frequency', label: 'Frequency', render: (r: any) => String(r.frequency || 'monthly').replace('_', ' ') },
    { key: 'startDate', label: 'Starts', render: (r: any) => r.startDate ? new Date(r.startDate).toLocaleDateString() : '—' },
    { key: 'recurring', label: 'Recurring', render: (r: any) => <Chip size="small" label={r.recurring ? 'Yes' : 'No'} color={r.recurring ? 'info' : 'default'} /> },
    { key: 'active', label: 'Status', render: (r: any) => <Chip size="small" label={r.active ? 'Active' : 'Inactive'} color={r.active ? 'success' : 'default'} /> },
  ];

  const invFields: any[] = [
    { name: 'name', label: 'Item name', required: true },
    {
      name: 'category', label: 'Category', type: 'autocomplete', freeSolo: true,
      options: asOptions(categories.length ? categories : ['Equipment', 'Instruments', 'Furniture', 'Electronics', 'Vehicles']),
      helperText: 'Choose a category or type your own, such as "Sound system" or "Kitchen".',
    },
    { name: 'quantity', label: 'Quantity', type: 'number' },
    { name: 'unitValue', label: 'Unit value (GHS)', type: 'number' },
    { name: 'condition', label: 'Condition', type: 'select', options: ['New', 'Good', 'Fair', 'Needs repair'].map(c => ({ value: c, label: c })) },
    { name: 'location', label: 'Location' },
    { name: 'notes', label: 'Notes', type: 'textarea' },
  ];
  const invCols: any[] = [
    { key: 'name', label: 'Item' }, { key: 'category', label: 'Category' }, { key: 'quantity', label: 'Qty' },
    { key: 'unitValue', label: 'Unit value', render: (r: any) => GHS(r.unitValue) },
    { key: 'condition', label: 'Condition' }, { key: 'location', label: 'Location' },
  ];
  const duesPaymentFields: any[] = [
    { name: 'memberId', label: 'Member', type: 'autocomplete', options: members, freeSolo: false, required: true, helperText: 'Type a name or member ID to filter the member list.' },
    { name: 'duesId', label: 'Dues schedule', type: 'select', options: duesSchedules.filter(d => d.active).map(d => ({ value: d.id, label: `${d.name} (${d.currency || 'GHS'} ${Number(d.amount).toFixed(2)})` })), required: true },
    { name: 'amount', label: 'Amount received (schedule currency)', type: 'number', required: true },
    { name: 'collectionPeriod', label: 'Collection period', required: true, helperText: 'For example: October 2026, week of 12 October, or Annual 2026.' },
    { name: 'paidAt', label: 'Payment date & time', type: 'datetime', required: true },
    { name: 'paymentMethod', label: 'Payment method', type: 'select', options: methodOpts, defaultValue: 'cash', required: true },
    { name: 'externalReference', label: 'Transaction / receipt reference', required: true, showIf: (form: any) => form.paymentMethod !== 'cash' },
    { name: 'notes', label: 'Notes', type: 'textarea' },
  ];
  const duesPaymentCols: any[] = [
    { key: 'memberName', label: 'Member', render: (r: any) => <Stack direction="row" spacing={1} alignItems="center"><MemberAvatar memberId={r.memberId} firstName={r.memberName} hasPhoto={r.hasPhoto} size={26}/><span>{r.memberName || '—'}</span></Stack> }, { key: 'membershipId', label: 'Member ID' },
    { key: 'duesName', label: 'Dues' }, { key: 'collectionPeriod', label: 'Period' },
    { key: 'amount', label: 'Amount', render: (r: any) => `${r.currency || 'GHS'} ${Number(r.amount).toFixed(2)}` },
    { key: 'paidAt', label: 'Paid at', render: (r: any) => r.paidAt ? new Date(r.paidAt).toLocaleString() : '—' },
    { key: 'paymentMethod', label: 'Method' },
    { key: 'receiptReference', label: 'Receipt reference', render: (r: any) => r.receiptReference || r.externalReference || r.receiptNumber || r.reference || '—' },
    { key: 'status', label: 'Status' },
  ];
  const recordDuesPayment = (data: any) => {
    // Keep the same key across retries of this dialog after an uncertain response.
    duesPaymentRequestId.current ||= crypto.randomUUID();
    return api.post('/church/dues-payments', { ...data, requestId: duesPaymentRequestId.current }).then(r => r.data.data);
  };

  const purposeFields: any[] = [
    { name: 'name', label: 'Purpose name', required: true },
    { name: 'category', label: 'Used for', type: 'select', options: asOptions(['giving', 'pledge', 'expense']), defaultValue: 'giving' },
    { name: 'description', label: 'Description', type: 'textarea' },
    { name: 'active', label: 'Offer this purpose in forms', type: 'checkbox', defaultValue: true },
  ];
  const purposeCols: any[] = [
    { key: 'name', label: 'Purpose' },
    { key: 'category', label: 'Used for' },
    { key: 'description', label: 'Description' },
    { key: 'active', label: 'Active', render: (r: any) => <Chip size="small" label={r.active === false ? 'Hidden' : 'Active'} color={r.active === false ? 'default' : 'success'} /> },
  ];

  const tabDefs = ['Overview', 'Tithes & Offerings', 'Donations & Pledges', 'Expenses', 'Budget', 'Inventory', 'Purposes', 'Member Dues', 'Platform Charges', 'Payment History', 'Reports & Documents'];
  return (
    <Box>
      {section == null && <><Typography variant="h4" fontWeight={800} gutterBottom>Finance</Typography><Typography color="text.secondary" sx={{ mb: 2 }}>Tithes, offerings, donations, pledges, welfare, expenses, budgets, inventory and reports.</Typography><Tabs value={tab} onChange={(_, v) => setTab(v)} variant="scrollable" scrollButtons="auto" sx={{ mb: 2 }}>{tabDefs.map(t => <Tab key={t} label={t} />)}</Tabs></>}
      {tab === 0 && <Overview />}
      {tab === 10 && <FinanceDocuments />}
      {tab === 1 && (
        <CrudTable
          searchable
          columns={givingCols}
          fields={givingFields}
          fetchRows={() => churchApi.getGiving()}
          createRow={withRememberedPurpose(churchApi.addGiving, 'giving')}
          updateRow={canManagePayments ? churchApi.updateGiving : undefined}
          deleteRow={canManagePayments ? churchApi.deleteGiving : undefined}
          hideDefaultRowActions
          deleteConfirmText="Delete this giving record? This cannot be undone."
          addLabel="Record Giving"
          emptyText="No giving records yet."
          rowActions={(r: any, _reload: () => void, actions?: { edit: () => void; remove: () => void }) => (
            <FinanceRowActions
              onReceipt={() => setReceipt({ kind: 'giving', id: r.id })}
              onEdit={canManagePayments ? actions?.edit : undefined}
              onDelete={canManagePayments ? actions?.remove : undefined}
            />
          )}
        />
      )}
      {tab === 2 && <CrudTable searchable columns={pledgeCols} fields={pledgeFields} fetchRows={() => churchApi.getPledges()} createRow={withRememberedPurpose(churchApi.createPledge, 'pledge')} updateRow={churchApi.updatePledge} deleteRow={churchApi.deletePledge} addLabel="Add Pledge" />}
      {tab === 3 && <CrudTable searchable columns={expenseCols} fields={expenseFields} fetchRows={() => churchApi.getExpenses()} createRow={churchApi.createExpense} updateRow={churchApi.updateExpense} deleteRow={churchApi.deleteExpense} addLabel="Record Expense" />}
      {tab === 4 && <CrudTable searchable columns={budgetCols} fields={budgetFields} fetchRows={() => churchApi.getBudgets()} createRow={churchApi.createBudget} updateRow={churchApi.updateBudget} deleteRow={churchApi.deleteBudget} addLabel="Add Budget Line" />}
      {tab === 5 && <CrudTable searchable columns={invCols} fields={invFields} fetchRows={() => churchApi.getInventory()} createRow={withRememberedCategory(churchApi.createInventory)} updateRow={churchApi.updateInventory} deleteRow={churchApi.deleteInventory} addLabel="Add Inventory Item" />}
      {tab === 6 && (
        <Box>
          <Typography color="text.secondary" sx={{ mb: 2 }}>
            Purposes appear in the giving and pledge forms. You can also simply type a new purpose while recording money and it will be saved here automatically.
          </Typography>
          <CrudTable searchable
            columns={purposeCols} fields={purposeFields}
            fetchRows={() => churchApi.getPurposes()}
            createRow={async (d: any) => { const r = await churchApi.createPurpose(d); loadLists(); return r; }}
            updateRow={async (id: string, d: any) => { const r = await churchApi.updatePurpose(id, d); loadLists(); return r; }}
            deleteRow={async (id: string) => { const r = await churchApi.deletePurpose(id); loadLists(); return r; }}
            addLabel="Add Purpose" emptyText="No custom purposes yet - the standard ones are already available in the forms."
          />
        </Box>
      )}
      {tab === 7 && <Stack spacing={3}>
        <Alert severity="info">Set the dues schedule below, then use Record Dues Payment for money already received. These payments appear in the member’s dues history. This does not charge the member online or create a donation.</Alert>
        <Box><Typography variant="h6" sx={{ mb: 1 }}>Dues schedules</Typography><CrudTable searchable columns={duesCols} fields={duesFields} fetchRows={() => churchApi.getDues()} createRow={async d => { const r = await churchApi.createDues(d); loadLists(); return r; }} updateRow={async (id, d) => { const r = await churchApi.updateDues(id, d); loadLists(); return r; }} deleteRow={async id => { const r = await churchApi.deleteDues(id); loadLists(); return r; }} addLabel="Set Member Dues" emptyText="No member dues have been set." /></Box>
        <Box><Typography variant="h6" sx={{ mb: 1 }}>Dues payments</Typography>
          <CrudTable
            searchable
            columns={duesPaymentCols}
            fields={duesPaymentFields}
            fetchRows={() => api.get('/church/dues-payments').then(r => r.data.data)}
            createRow={recordDuesPayment}
            updateRow={canManagePayments ? churchApi.updateDuesPayment : undefined}
            deleteRow={canManagePayments ? churchApi.deleteDuesPayment : undefined}
            hideDefaultRowActions
            deleteConfirmText="Delete this dues payment? This cannot be undone."
            onDialogOpen={() => { duesPaymentRequestId.current = null; }}
            addLabel="Record Dues Payment"
            emptyText="No dues payments recorded yet."
            rowActions={(r: any, _reload: () => void, actions?: { edit: () => void; remove: () => void }) => (
              <FinanceRowActions
                onReceipt={() => setReceipt({ kind: 'dues', id: r.id })}
                onEdit={canManagePayments ? actions?.edit : undefined}
                onDelete={canManagePayments ? actions?.remove : undefined}
              />
            )}
          />
        </Box>
      </Stack>}
      {tab === 8 && <ServiceChargesPanel />}
      {tab === 9 && (
        <CrudTable
          searchable
          columns={givingCols}
          fields={givingFields}
          fetchRows={() => churchApi.getGiving()}
          updateRow={canManagePayments ? churchApi.updateGiving : undefined}
          deleteRow={canManagePayments ? churchApi.deleteGiving : undefined}
          hideDefaultRowActions
          deleteConfirmText="Delete this giving record? This cannot be undone."
          emptyText="No payment history yet."
          rowActions={(r: any, _reload: () => void, actions?: { edit: () => void; remove: () => void }) => (
            <FinanceRowActions
              onReceipt={() => setReceipt({ kind: 'giving', id: r.id })}
              onEdit={canManagePayments ? actions?.edit : undefined}
              onDelete={canManagePayments ? actions?.remove : undefined}
            />
          )}
        />
      )}
      {receipt && <ReceiptDialog kind={receipt.kind} recordId={receipt.id} onClose={() => setReceipt(null)} />}
    </Box>
  );
};

export default Finance;
