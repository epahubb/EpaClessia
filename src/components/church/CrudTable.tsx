import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Box, Button, Table, TableBody, TableCell, TableContainer, TableHead, TableRow,
  Paper, IconButton, Dialog, DialogTitle, DialogContent, DialogActions, TextField,
  MenuItem, CircularProgress, Stack, Checkbox, FormControlLabel, Tooltip,
  Autocomplete, Divider, Typography, Alert, TablePagination, Card, CardContent, useMediaQuery
} from '@mui/material';
import { Add, Edit, Delete, Refresh } from '@mui/icons-material';
import AuthedImageField from '../common/AuthedImageField';

export type CrudField = {
  name: string; label: string;
  type?: 'text' | 'password' | 'number' | 'select' | 'date' | 'datetime' | 'textarea' | 'checkbox' | 'image' | 'autocomplete' | 'section'
    | 'multiselect' | 'list';
  options?: { value: string; label: string }[];
  /**
   * For `list` fields: the fields of a single entry. The value is an array of
   * objects, used for repeating groups like a member's schools attended or the
   * children in their household.
   */
  itemFields?: CrudField[];
  /** For `list` fields: wording of the add button, e.g. "Add child". */
  itemLabel?: string;
  required?: boolean; defaultValue?: any;
  /** Registration-only controls are not submitted to profile update endpoints. */
  createOnly?: boolean;
  /** For `image` fields: whether to preview as a round avatar or a wide logo. */
  imageVariant?: 'avatar' | 'logo';
  /**
   * For `image` fields: API path of the image already stored for this row, used
   * to show the current picture when editing. Return null when there is none.
   */
  imagePath?: (row: any) => string | null;
  /**
   * Shows this field only when the current form values satisfy the predicate.
   * Used for detail fields that only apply to one payment method, so a cash
   * entry is not cluttered with bank-transfer boxes.
   */
  showIf?: (form: any) => boolean;
  /** Small grey hint shown under the input. */
  helperText?: string;
  /**
   * For `autocomplete` fields: allows a value that is not in `options`, so a
   * user can type their own (a new giving purpose, a new inventory category).
   */
  freeSolo?: boolean;
};
export type CrudColumn = { key: string; label: string; render?: (row: any) => React.ReactNode };

type Props = {
  searchable?: boolean;
  columns: CrudColumn[];
  fields: CrudField[];
  fetchRows: () => Promise<any[]>;
  /** Optional server pagination; preserve totals instead of silently dropping later pages. */
  fetchPage?: (params: { page: number; limit: number; search: string }) => Promise<{ data: any[]; pagination: { total: number } }>;
  createRow?: (data: any) => Promise<any>;
  onCreated?: (result: any) => void;
  updateRow?: (id: string, data: any) => Promise<any>;
  deleteRow?: (id: string) => Promise<any>;
  idKey?: string;
  addLabel?: string;
  rowActions?: (row: any, reload: () => void, actions?: { edit: () => void; remove: () => void }) => React.ReactNode;
  /**
   * Hides the standard pencil/trash icons when the page places edit/delete in
   * its own row menu (for example beside a Receipt button).
   */
  hideDefaultRowActions?: boolean;
  /**
   * Extra controls rendered in the toolbar next to the Add button, for things
   * like spreadsheet import. Receives `reload` so the action can refresh the
   * table once it has changed data -- the same shape as `rowActions`.
   */
  toolbarActions?: (reload: () => void) => React.ReactNode;
  emptyText?: string;
  /**
   * Called every time the add/edit dialog is opened, with the row being edited
   * (or null when adding). Lets a page refresh dropdown options that another
   * screen may have changed since this page was first loaded -- e.g. groups
   * added under Settings must appear on the member form without a page reload.
   */
  onDialogOpen?: (row: any | null) => void;
  /** Wording of the delete confirmation for this table. */
  deleteConfirmText?: string;
};

/**
 * Reads a field value, where a dotted name addresses a nested group.
 *
 * A member's medical details are one object on the record, so the form
 * addresses them as `medical.bloodGroup` rather than flattening them into a
 * dozen separate columns.
 */
const getField = (obj: any, name: string): any =>
  name.includes('.')
    ? name.split('.').reduce((acc: any, key) => (acc === null || acc === undefined ? acc : acc[key]), obj)
    : obj?.[name];

/** Returns a copy of `obj` with a (possibly nested) field set. */
const setField = (obj: any, name: string, value: any): any => {
  if (!name.includes('.')) return { ...obj, [name]: value };
  const [head, ...rest] = name.split('.');
  return { ...obj, [head]: setField(obj?.[head] ?? {}, rest.join('.'), value) };
};

/** Blank values for one entry of a `list` field. */
const emptyItem = (fields: CrudField[]): any => {
  const item: any = {};
  fields.forEach((f) => { item[f.name] = f.defaultValue ?? (f.type === 'image' ? undefined : f.type === 'checkbox' ? false : ''); });
  return item;
};

/**
 * A repeating group of fields - a member's schools attended, the children in
 * their household. Entries are added and removed one at a time, and each entry
 * honours `showIf` against its OWN values, so a child's dedication date only
 * appears once that child is marked as dedicated.
 */
const ListField: React.FC<{
  field: CrudField;
  value: any[];
  onChange: (rows: any[]) => void;
}> = ({ field, value, onChange }) => {
  const itemFields = field.itemFields || [];
  const rows = Array.isArray(value) ? value : [];

  const setRow = (index: number, key: string, v: any) => {
    onChange(rows.map((row, i) => (i === index ? { ...row, [key]: v } : row)));
  };

  return (
    <Box>
      <Divider sx={{ mb: 1.5 }} />
      <Typography variant="subtitle2" fontWeight={700}>{field.label}</Typography>
      {field.helperText && (
        <Typography variant="caption" color="text.secondary">{field.helperText}</Typography>
      )}
      <Stack spacing={2} sx={{ mt: 1.5 }}>
        {rows.length === 0 && (
          <Typography variant="body2" color="text.secondary">
            None added yet.
          </Typography>
        )}
        {rows.map((row, index) => (
          <Paper key={index} variant="outlined" sx={{ p: 2 }}>
            <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 1 }}>
              <Typography variant="caption" fontWeight={700} color="text.secondary">
                {(field.itemLabel || 'Entry')} {index + 1}
              </Typography>
              <Tooltip title="Remove">
                <IconButton
                  size="small"
                  color="error"
                  onClick={() => onChange(rows.filter((_, i) => i !== index))}
                >
                  <Delete fontSize="small" />
                </IconButton>
              </Tooltip>
            </Stack>
            <Stack spacing={1.5}>
              {itemFields
                .filter((f) => !f.showIf || f.showIf(row))
                .map((f) => f.type === 'checkbox' ? (
                  <FormControlLabel
                    key={f.name}
                    control={(
                      <Checkbox
                        checked={!!row[f.name]}
                        onChange={(e) => setRow(index, f.name, e.target.checked)}
                      />
                    )}
                    label={f.label}
                  />
                ) : f.type === 'select' ? (
                  <TextField
                    key={f.name} select size="small" fullWidth label={f.label}
                    value={row[f.name] ?? ''} helperText={f.helperText}
                    onChange={(e) => setRow(index, f.name, e.target.value)}
                  >
                    {(f.options || []).map((o) => (
                      <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>
                    ))}
                  </TextField>
                ) : (
                  <TextField
                    key={f.name} size="small" fullWidth label={f.label}
                    type={f.type === 'password' ? 'password' : f.type === 'number' ? 'number' : f.type === 'date' ? 'date' : 'text'}
                    value={row[f.name] ?? ''} helperText={f.helperText}
                    multiline={f.type === 'textarea'} minRows={f.type === 'textarea' ? 2 : undefined}
                    onChange={(e) => setRow(index, f.name, e.target.value)}
                    InputLabelProps={f.type === 'date' ? { shrink: true } : undefined}
                  />
                ))}
            </Stack>
          </Paper>
        ))}
        <Box>
          <Button
            size="small"
            startIcon={<Add />}
            onClick={() => onChange([...rows, emptyItem(itemFields)])}
          >
            {field.itemLabel ? `Add ${field.itemLabel.toLowerCase()}` : 'Add entry'}
          </Button>
        </Box>
      </Stack>
    </Box>
  );
};

export const CrudTable: React.FC<Props> = ({
  columns, fields, fetchRows, fetchPage, createRow, updateRow, deleteRow,
  idKey = 'id', addLabel = 'Add New', rowActions, toolbarActions, emptyText = 'No records yet.',
  onDialogOpen, onCreated, searchable = false, deleteConfirmText, hideDefaultRowActions = false,
}) => {
  const isMobile = useMediaQuery('(max-width:899px)');
  const [localSearch, setLocalSearch] = useState('');
  const [rows, setRows] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<any>(null);
  const [form, setForm] = useState<any>({});
  // Snapshot of the values when the edit dialog opened. Sending every field
  // back on every edit used to submit blank date inputs as empty strings, which
  // Postgres rejects for timestamp columns and caused otherwise valid edits to
  // be rolled back. It also overwrote unrelated values.
  const [initialForm, setInitialForm] = useState<any>({});
  const [imageProcessing, setImageProcessing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [listError, setListError] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(50);
  const [total, setTotal] = useState(0);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const requests = useRef(0);
  const loaders = useRef({ fetchRows, fetchPage });
  loaders.current = { fetchRows, fetchPage };
  const paginated = Boolean(fetchPage);
  const reload = useCallback(async (options?: { page?: number; search?: string }) => {
    const request = ++requests.current;
    setLoading(true); setListError(null);
    try {
      const loader = loaders.current;
      if (loader.fetchPage) {
        const result = await loader.fetchPage({ page: (options?.page ?? page) + 1, limit: pageSize, search: options?.search ?? search });
        if (!Array.isArray(result.data)) throw new Error('Invalid list response');
        if (request === requests.current) {
          setRows(result.data); setTotal(Number(result.pagination.total));
          // A deletion can remove the last page; move back to a valid page.
          if (result.data.length === 0 && (options?.page ?? page) > 0 && Number(result.pagination.total) > 0)
            setPage(Math.max(0, Math.ceil(Number(result.pagination.total) / pageSize) - 1));
        }
      } else {
        const result = await loader.fetchRows();
        if (!Array.isArray(result)) throw new Error('Invalid list response');
        if (request === requests.current) setRows(result);
      }
    } catch (e: any) {
      if (request === requests.current) setListError(e?.friendlyMessage || e?.response?.data?.error || 'The list could not be refreshed. Previously loaded records are retained. Try Refresh; do not register the same person again.');
    } finally { if (request === requests.current) setLoading(false); }
  }, [page, pageSize, search]);
  useEffect(() => { void reload(); return () => { requests.current++; }; }, [reload, paginated]);
  useEffect(() => {
    const refresh = () => { void reload(); };
    const visible = () => { if (document.visibilityState === 'visible') refresh(); };
    window.addEventListener('focus', refresh);
    window.addEventListener('epaclessia:data-changed', refresh);
    document.addEventListener('visibilitychange', visible);
    return () => { window.removeEventListener('focus', refresh); window.removeEventListener('epaclessia:data-changed', refresh); document.removeEventListener('visibilitychange', visible); };
  }, [reload, paginated]);

  /** The blank value a field starts from, which differs by field type. */
  const blankFor = (f: CrudField) =>
    f.defaultValue ?? (f.type === 'image' ? undefined : f.type === 'checkbox' ? false : f.type === 'multiselect' || f.type === 'list' ? [] : '');

  const openCreate = () => {
    let init: any = {};
    fields.forEach(f => { init = setField(init, f.name, blankFor(f)); });
    setForm(init); setInitialForm(init); setEditing(null); setError(null); setOpen(true);
    // Refresh any option lists this form depends on, so a group or office
    // created moments ago on another screen is already selectable here.
    onDialogOpen?.(null);
  };
  const openEdit = (row: any) => {
    let init: any = {};
    fields.forEach(f => {
      const stored = getField(row, f.name);
      // A list or multi-select must always be an array to edit. Stored values
      // can arrive as JSON text from older records, so those are parsed rather
      // than silently discarded.
      if (f.type === 'multiselect' || f.type === 'list') {
        init = setField(init, f.name, Array.isArray(stored)
          ? stored
          : typeof stored === 'string' && stored.trim().startsWith('[')
            ? (() => { try { return JSON.parse(stored); } catch { return []; } })()
            : []);
        return;
      }
      if (f.type === 'datetime' && stored) {
        const d = new Date(stored);
        init = setField(init, f.name, Number.isFinite(d.getTime()) ? new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '');
        return;
      }
      init = setField(init, f.name, stored ?? blankFor(f));
    });
    setForm(init); setInitialForm(init); setEditing(row); setError(null); setOpen(true);
    onDialogOpen?.(row);
  };
  /** Fields currently applicable, given what the user has chosen so far. */
  const visibleFields = fields.filter(f => (!editing || !f.createOnly) && (!f.showIf || f.showIf(form)));

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      // Only submit fields that are actually shown. Switching the payment
      // method from bank transfer to cash must not silently keep the bank
      // details the user had already typed.
      let payload: any = {};
      visibleFields.forEach(f => {
        if (f.type === 'section') return;
        const value = getField(form, f.name);
        const outgoing = f.type === 'datetime' && value ? new Date(value).toISOString() : value;
        // Updates are PATCH-like even though the endpoint uses PUT: submit only
        // what the user actually changed. Apart from preventing invalid blank
        // dates, this stops an edit to a phone number from clearing a photo or
        // replacing a relationship loaded by another screen.
        if (editing && JSON.stringify(value) === JSON.stringify(getField(initialForm, f.name))) return;
        if (editing && f.name.includes('.')) {
          // Nested groups (for example `medical.bloodGroup`) are normalized by
          // the server as one object. If one child changes, send the complete
          // group so unchanged siblings are not mistaken for fields to clear.
          const root = f.name.split('.')[0];
          payload = setField(payload, root, getField(form, root));
        } else {
          payload = setField(payload, f.name, outgoing);
        }
      });
      if (editing && updateRow) {
        // Clicking Save without making a change is a harmless close, not an API
        // error saying that no updatable fields were supplied.
        if (Object.keys(payload).length > 0) await updateRow(editing[idKey], payload);
      } else if (createRow) {
        const result = await createRow(payload);
        if (paginated && result?.[idKey]) {
          // A confirmed saved record remains visible even if the follow-up GET fails.
          setRows(previous => [result, ...previous.filter(row => row[idKey] !== result[idKey])].slice(0, pageSize));
          setTotal(previous => previous + 1);
        }
        onCreated?.(result);
      }
      setOpen(false);
      if (!editing && paginated) {
        // Newest-first page one ensures the registered member is visible,
        // even when the operator was on a later page or using a search.
        setPage(0); setSearch(''); setSearchInput('');
        await reload({ page: 0, search: '' });
      } else await reload();
    } catch (e: any) {
      // Shown inside the dialog instead of an alert() so the user keeps their
      // typed input and can see which requirement was missed.
      setError(e?.friendlyMessage || e?.response?.data?.error || 'Failed to save. Please check the form and try again.');
    } finally { setSaving(false); }
  };
  const del = async (row: any) => {
    if (!deleteRow) return;
    if (!window.confirm(deleteConfirmText || 'Delete this record? This cannot be undone.')) return;
    try { await deleteRow(row[idKey]); await reload(); }
    catch (e: any) { alert(e?.response?.data?.error || 'Failed to delete'); }
  };

  const displayRows = searchable && localSearch.trim() ? rows.filter(row => columns.some(c => String(row[c.key] ?? '').toLowerCase().includes(localSearch.trim().toLowerCase()))) : rows;
  const showActions = !!(updateRow || deleteRow || rowActions);
  const rowActionHandlers = (row: any) => ({ edit: () => openEdit(row), remove: () => void del(row) });
  const emptyMessage = listError ? 'Unable to load the list. Use Retry or Refresh.' : localSearch.trim() ? 'No records match your search.' : search ? 'No members match your search.' : emptyText;

  return (
    <Box>
      {listError && <Alert severity="error" sx={{ mb: 2 }} action={<Button color="inherit" onClick={() => void reload()}>Retry</Button>}>{listError}</Alert>}
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ mb: 2 }}>
        {searchable && !paginated && <TextField label="Search records" size="small" value={localSearch} onChange={e => setLocalSearch(e.target.value)} sx={{ flex: 1 }} />}
        {paginated && <Box component="form" onSubmit={e => { e.preventDefault(); setPage(0); setSearch(searchInput.trim()); }} sx={{ display: 'flex', gap: 1, flex: 1 }}>
          <TextField label="Search members" size="small" value={searchInput} onChange={e => setSearchInput(e.target.value)} fullWidth />
          <Button type="submit" variant="outlined">Search</Button>
          {search && <Button onClick={() => { setSearchInput(''); setSearch(''); setPage(0); }}>Clear</Button>}
        </Box>}
        <Button startIcon={<Refresh />} variant="outlined" onClick={() => void reload()}>Refresh</Button>
      </Stack>
      {(createRow || toolbarActions) && (
        <Stack direction="row" justifyContent="flex-end" spacing={1} sx={{ mb: 2, flexWrap: 'wrap', gap: 1 }}>
          {toolbarActions?.(reload)}
          {createRow && (
            <Button variant="contained" startIcon={<Add />} onClick={openCreate}>{addLabel}</Button>
          )}
        </Stack>
      )}
      {isMobile ? (
        <Stack spacing={1.5}>
          {loading ? (
            <Paper variant="outlined" sx={{ py: 4, textAlign: 'center' }}><CircularProgress size={28} /></Paper>
          ) : displayRows.length === 0 ? (
            <Paper variant="outlined" sx={{ py: 4, px: 2, textAlign: 'center', color: 'text.secondary' }}>{emptyMessage}</Paper>
          ) : displayRows.map((row, i) => (
            <Card key={row[idKey] || i} variant="outlined">
              <CardContent sx={{ p: 1.75, '&:last-child': { pb: 1.75 } }}>
                {columns.map(c => (
                  <Box key={c.key} sx={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 1.5, py: 0.6, borderBottom: 1, borderColor: 'divider', '&:last-of-type': { borderBottom: 0 } }}>
                    {c.label ? (
                      <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700, flex: '0 0 36%', pt: 0.25 }}>{c.label}</Typography>
                    ) : null}
                    <Box sx={{ flex: 1, minWidth: 0, textAlign: c.label ? 'right' : 'left', overflowWrap: 'anywhere', display: 'flex', justifyContent: c.label ? 'flex-end' : 'flex-start' }}>
                      {c.render ? c.render(row) : (row[c.key] ?? '—')}
                    </Box>
                  </Box>
                ))}
                {showActions && (
                  <Stack direction="row" spacing={1} justifyContent="flex-end" alignItems="center" flexWrap="wrap" useFlexGap sx={{ mt: 1.5, pt: 1.25, borderTop: 1, borderColor: 'divider' }}>
                    {rowActions?.(row, reload, rowActionHandlers(row))}
                    {!hideDefaultRowActions && updateRow && <Button size="small" variant="outlined" onClick={() => openEdit(row)}>Edit</Button>}
                    {!hideDefaultRowActions && deleteRow && <Button size="small" variant="outlined" color="error" onClick={() => void del(row)}>Delete</Button>}
                  </Stack>
                )}
              </CardContent>
            </Card>
          ))}
        </Stack>
      ) : (
      <TableContainer component={Paper} variant="outlined">
        <Table size="small">
          <TableHead>
            <TableRow>
              {columns.map(c => <TableCell key={c.key} sx={{ fontWeight: 700 }}>{c.label}</TableCell>)}
              {showActions && <TableCell align="right" sx={{ fontWeight: 700 }}>Actions</TableCell>}
            </TableRow>
          </TableHead>
          <TableBody>
            {loading ? (
              <TableRow><TableCell colSpan={columns.length + 1} align="center" sx={{ py: 4 }}><CircularProgress size={28} /></TableCell></TableRow>
            ) : displayRows.length === 0 ? (
              <TableRow><TableCell colSpan={columns.length + 1} align="center" sx={{ py: 4, color: 'text.secondary' }}>{emptyMessage}</TableCell></TableRow>
            ) : displayRows.map((row, i) => (
              <TableRow key={row[idKey] || i} hover>
                {columns.map(c => <TableCell key={c.key}>{c.render ? c.render(row) : (row[c.key] ?? '—')}</TableCell>)}
                {showActions && (
                  <TableCell align="right">
                    {rowActions?.(row, reload, rowActionHandlers(row))}
                    {!hideDefaultRowActions && updateRow && <Tooltip title="Edit"><IconButton size="small" onClick={() => openEdit(row)}><Edit fontSize="small" /></IconButton></Tooltip>}
                    {!hideDefaultRowActions && deleteRow && <Tooltip title="Delete"><IconButton size="small" color="error" onClick={() => void del(row)}><Delete fontSize="small" /></IconButton></Tooltip>}
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>
      )}
      {paginated && <TablePagination component="div" sx={{ '& .MuiTablePagination-toolbar': { px: { xs: 0, sm: 2 }, flexWrap: 'wrap' }, '& .MuiTablePagination-selectLabel': { fontSize: 12 }, '& .MuiTablePagination-displayedRows': { fontSize: 12 }, '& .MuiTablePagination-actions': { ml: { xs: 1, sm: 2 } } }} count={total} page={page} rowsPerPage={pageSize} rowsPerPageOptions={[25, 50, 100]} onPageChange={(_e, value) => setPage(value)} onRowsPerPageChange={e => { setPageSize(Number(e.target.value)); setPage(0); }} />}

      <Dialog open={open} onClose={() => { if (!imageProcessing && !saving) setOpen(false); }} fullWidth maxWidth="sm">
        <DialogTitle>{editing ? 'Edit Record' : addLabel}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            {error && (
              <Typography color="error" variant="body2" sx={{ fontWeight: 600 }}>{error}</Typography>
            )}
            {visibleFields.map(f => f.type === 'section' ? (
              <Box key={f.name}>
                <Divider sx={{ mb: 1.5 }} />
                <Typography variant="subtitle2" fontWeight={700}>{f.label}</Typography>
                {f.helperText && <Typography variant="caption" color="text.secondary">{f.helperText}</Typography>}
              </Box>
            ) : f.type === 'list' ? (
              <ListField
                key={f.name}
                field={f}
                value={getField(form, f.name)}
                onChange={rows => setForm(setField(form, f.name, rows))}
              />
            ) : f.type === 'multiselect' ? (
              <Autocomplete
                key={f.name}
                multiple
                disableCloseOnSelect
                options={(f.options || []).map(o => o.value)}
                getOptionLabel={v => (f.options || []).find(o => o.value === v)?.label || String(v)}
                value={Array.isArray(getField(form, f.name)) ? getField(form, f.name) : []}
                onChange={(_, v) => setForm(setField(form, f.name, v))}
                renderInput={(params) => (
                  <TextField
                    {...params}
                    label={f.label}
                    required={f.required}
                    helperText={f.helperText}
                    fullWidth
                  />
                )}
              />
            ) : f.type === 'autocomplete' ? (() => {
              const choices = (f.options || []).map((o: any) => typeof o === 'string' ? { value: o, label: o } : o);
              const currentValue = getField(form, f.name) ?? '';
              const selected = currentValue
                ? choices.find((o: any) => o.value === currentValue) || { value: currentValue, label: String(currentValue) }
                : null;
              const allowFreeText = f.freeSolo !== false;
              return (
                <Autocomplete
                  key={f.name}
                  freeSolo={allowFreeText}
                  options={choices}
                  getOptionLabel={(option: any) => typeof option === 'string' ? option : (option?.label ?? option?.value ?? '')}
                  isOptionEqualToValue={(option: any, value: any) => (option?.value ?? option) === (value?.value ?? value)}
                  value={selected}
                  noOptionsText="No matching choices"
                  onChange={(_, value: any) => setForm(setField(form, f.name, value && typeof value === 'object' ? (value.value ?? '') : (value ?? '')))}
                  onInputChange={(_, value, reason) => {
                    if (allowFreeText && (reason === 'input' || reason === 'clear')) {
                      setForm(setField(form, f.name, value ?? ''));
                    }
                  }}
                  renderInput={(params) => (
                    <TextField {...params} label={f.label} required={f.required} helperText={f.helperText} fullWidth />
                  )}
                />
              );
            })() : f.type === 'image' ? (
              <AuthedImageField
                key={f.name}
                label={f.label}
                onProcessingChange={setImageProcessing}
                variant={f.imageVariant || 'avatar'}
                existingPath={editing && f.imagePath ? f.imagePath(editing) : null}
                value={getField(form, f.name)}
                onChange={dataUrl => setForm(current => setField(current, f.name, dataUrl))}
              />
            ) : f.type === 'checkbox' ? (
              <FormControlLabel key={f.name} control={<Checkbox checked={!!getField(form, f.name)} onChange={e => setForm(setField(form, f.name, e.target.checked))} />} label={f.label} />
            ) : f.type === 'select' ? (
              <TextField key={f.name} select label={f.label} value={getField(form, f.name) ?? ''} required={f.required}
                helperText={f.helperText}
                onChange={e => setForm(setField(form, f.name, e.target.value))} fullWidth>
                {(f.options || []).map(o => <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>)}
              </TextField>
            ) : (
              <TextField key={f.name} label={f.label}
                type={f.type === 'password' ? 'password' : f.type === 'number' ? 'number' : f.type === 'date' ? 'date' : f.type === 'datetime' ? 'datetime-local' : 'text'}
                value={getField(form, f.name) ?? ''} required={f.required} helperText={f.helperText}
                multiline={f.type === 'textarea'} minRows={f.type === 'textarea' ? 3 : undefined}
                onChange={e => setForm(setField(form, f.name, e.target.value))} fullWidth
                InputLabelProps={f.type === 'date' || f.type === 'datetime' ? { shrink: true } : undefined} />
            ))}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button disabled={imageProcessing || saving} onClick={() => setOpen(false)}>Cancel</Button>
          <Button variant="contained" onClick={save} disabled={saving || imageProcessing}>{saving ? 'Saving…' : 'Save'}</Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
};

export default CrudTable;
