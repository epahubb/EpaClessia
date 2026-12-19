import React, { useEffect, useState } from 'react';
import {
  Box, Typography, Paper, Button, Grid, Table, TableBody, TableCell,
  TableContainer, TableHead, TableRow, Chip, IconButton, Dialog, DialogTitle,
  DialogContent, DialogActions, TextField, Alert, CircularProgress, Tooltip,
  MenuItem,
} from '@mui/material';
import { CalendarPlus, Users, QrCode, Trash2, RefreshCw, Calendar, Pencil } from 'lucide-react';
import { churchApi } from '../../services/churchApi';

const toLocalInput = (value?: string | null): string => {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export const ChurchEventsPage: React.FC = () => {
  const [events, setEvents] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [ministries, setMinistries] = useState<any[]>([]);
  useEffect(() => { churchApi.getMinistries().then(setMinistries).catch(() => {}); }, []);
  const emptyForm = { ministryId: '', name: '', location: '', startTime: '', endTime: '', category: 'service', description: '' };
  const [form, setForm] = useState<any>(emptyForm);
  const [editing, setEditing] = useState<any | null>(null);
  const [checkinFor, setCheckinFor] = useState<any | null>(null);
  const [code, setCode] = useState('');

  const load = async () => {
    setLoading(true);
    try {
      setEvents(await churchApi.getEvents());
    } catch {
      setMsg({ type: 'error', text: 'Could not load events.' });
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, []);

  const openCreate = () => {
    setEditing(null);
    setForm(emptyForm);
    setMsg(null);
    setOpen(true);
  };

  const openEdit = (event: any) => {
    setEditing(event);
    setForm({
      ministryId: event.ministryId || '',
      name: event.title || event.name || '',
      location: event.location || '',
      startTime: toLocalInput(event.startTime),
      endTime: toLocalInput(event.endTime),
      category: event.category || 'service',
      description: event.description || '',
    });
    setMsg(null);
    setOpen(true);
  };

  const save = async () => {
    setSaving(true);
    setMsg(null);
    try {
      // The API field is `title`, but this form has always held it as `name` and
      // posted the raw form object. The server therefore saw no title and replied
      // 400 "title and startTime are required", which the old bare `catch` threw
      // away and reported as a generic failure. Map it explicitly.
      if (!form.name?.trim()) throw { friendlyMessage: 'Please give the event a name.' };
      if (!form.startTime) throw { friendlyMessage: 'Please choose a start time.' };
      if (form.endTime && form.endTime < form.startTime) {
        throw { friendlyMessage: 'The end time cannot be before the start time.' };
      }
      const payload = {
        title: form.name.trim(),
        ministryId: form.ministryId || null,
        // `datetime-local` gives "2026-08-22T09:30" with no zone. Sending it as
        // an ISO string keeps the time the user actually typed instead of
        // letting the server reinterpret a half-formed value.
        startTime: new Date(form.startTime).toISOString(),
        endTime: form.endTime ? new Date(form.endTime).toISOString() : null,
        category: form.category || 'service',
        location: form.location || null,
        description: form.description || null,
      };
      if (editing) await churchApi.updateEvent(editing.id, payload);
      else await churchApi.createEvent(payload);
      setMsg({ type: 'success', text: editing ? 'Event updated.' : 'Event created.' });
      setOpen(false);
      setEditing(null);
      setForm(emptyForm);
      await load();
    } catch (e: any) {
      // Surface what the server actually said, so a validation problem is
      // readable instead of hidden behind one generic sentence.
      setMsg({
        type: 'error',
        text: e?.friendlyMessage || e?.response?.data?.error || (editing ? 'Failed to update event.' : 'Failed to create event.'),
      });
    } finally {
      setSaving(false);
    }
  };

  const remove = async (id: string) => {
    if (!window.confirm('Delete this event?')) return;
    try { await churchApi.deleteEvent(id); await load(); } catch { setMsg({ type: 'error', text: 'Delete failed.' }); }
  };

  const doCheckin = async () => {
    if (!checkinFor) return;
    try {
      await churchApi.checkIn(checkinFor.id, { code });
      setMsg({ type: 'success', text: 'Attendance recorded.' });
      setCheckinFor(null); setCode('');
    } catch {
      setMsg({ type: 'error', text: 'Check-in failed. Verify the code.' });
    }
  };

  return (
    <Box sx={{ p: { xs: 2, md: 3 } }}>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 2, mb: 3 }}>
        <Box>
          <Typography variant="h4" fontWeight={800} sx={{ letterSpacing: '-0.5px' }}>Events & Services</Typography>
          <Typography variant="body2" color="text.secondary">Plan services, programmes, and run attendance check-in.</Typography>
        </Box>
        <Box sx={{ display: 'flex', gap: 1.5 }}>
          <Button variant="outlined" startIcon={<RefreshCw size={18} />} onClick={load} sx={{ borderRadius: 2 }}>Refresh</Button>
          <Button variant="contained" startIcon={<CalendarPlus size={18} />} onClick={openCreate} sx={{ borderRadius: 2, fontWeight: 700 }}>New Event</Button>
        </Box>
      </Box>

      {msg && <Alert severity={msg.type} onClose={() => setMsg(null)} sx={{ mb: 3, borderRadius: 2 }}>{msg.text}</Alert>}

      <Paper sx={{ borderRadius: 3, border: '1px solid', borderColor: 'divider' }}>
        {loading ? (
          <Box sx={{ display: 'flex', justifyContent: 'center', p: 6 }}><CircularProgress /></Box>
        ) : events.length === 0 ? (
          <Box sx={{ textAlign: 'center', p: 6, color: 'text.secondary' }}>
            <Calendar size={40} />
            <Typography sx={{ mt: 1 }}>No events yet. Create your first service or programme.</Typography>
          </Box>
        ) : (
          <TableContainer>
            <Table>
              <TableHead>
                <TableRow>
                  <TableCell sx={{ fontWeight: 700 }}>Event</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>When</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Location</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Check-in code</TableCell>
                  <TableCell align="right" sx={{ fontWeight: 700 }}>Actions</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {events.map((ev) => (
                  <TableRow key={ev.id} hover>
                    <TableCell>
                      <Typography variant="body2" fontWeight={700}>{ev.name || ev.title}</Typography>
                      <Typography variant="caption" color="text.secondary">{ev.description}</Typography>
                    </TableCell>
                    <TableCell>{ev.startTime ? new Date(ev.startTime).toLocaleString() : '—'}</TableCell>
                    <TableCell>{ev.location || '—'}</TableCell>
                    <TableCell>{ev.checkinCode ? <Chip size="small" label={ev.checkinCode} color="primary" /> : '—'}</TableCell>
                    <TableCell align="right">
                      <Tooltip title="Check-in"><IconButton size="small" onClick={() => setCheckinFor(ev)}><QrCode size={18} /></IconButton></Tooltip>
                      <Tooltip title="Edit event"><IconButton size="small" onClick={() => openEdit(ev)}><Pencil size={17} /></IconButton></Tooltip>
                      <Tooltip title="Delete"><IconButton size="small" color="error" onClick={() => remove(ev.id)}><Trash2 size={18} /></IconButton></Tooltip>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </Paper>

      <Dialog open={open} onClose={() => { if (!saving) { setOpen(false); setEditing(null); } }} maxWidth="sm" fullWidth>
        <DialogTitle sx={{ fontWeight: 800 }}>{editing ? 'Edit event' : 'Create event'}</DialogTitle>
        <DialogContent>
          <Grid container spacing={2} sx={{ mt: 0.5 }}><Grid size={{ xs: 12 }}><TextField select fullWidth label="Ministry (optional)" value={form.ministryId} onChange={e => setForm({ ...form, ministryId: e.target.value })}><MenuItem value="">Church-wide / unassigned</MenuItem>{ministries.map(m => <MenuItem key={m.id} value={m.id}>{m.name}</MenuItem>)}</TextField></Grid>
            <Grid size={{ xs: 12 }}><TextField fullWidth label="Event name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Grid>
            <Grid size={{ xs: 12, sm: 6 }}><TextField fullWidth required type="datetime-local" label="Start time" InputLabelProps={{ shrink: true }} value={form.startTime} onChange={(e) => setForm({ ...form, startTime: e.target.value })} helperText="Required" /></Grid>
            <Grid size={{ xs: 12, sm: 6 }}><TextField fullWidth type="datetime-local" label="End time" InputLabelProps={{ shrink: true }} value={form.endTime} onChange={(e) => setForm({ ...form, endTime: e.target.value })} helperText="Optional" /></Grid>
            <Grid size={{ xs: 12, sm: 6 }}><TextField fullWidth select label="Type" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
              {[['service', 'Service'], ['programme', 'Programme'], ['meeting', 'Meeting'], ['conference', 'Conference'], ['outreach', 'Outreach'], ['other', 'Other']].map(([v, l]) => (
                <MenuItem key={v} value={v}>{l}</MenuItem>
              ))}
            </TextField></Grid>
            <Grid size={{ xs: 12, sm: 6 }}><TextField fullWidth label="Location" value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} /></Grid>
            <Grid size={{ xs: 12 }}><TextField fullWidth multiline minRows={2} label="Description" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Grid>
          </Grid>
        </DialogContent>
        <DialogActions sx={{ p: 2.5 }}>
          <Button onClick={() => { setOpen(false); setEditing(null); }} disabled={saving}>Cancel</Button>
          <Button variant="contained" onClick={save} disabled={saving || !form.name?.trim() || !form.startTime} sx={{ fontWeight: 700 }}>
            {saving ? 'Saving…' : editing ? 'Save changes' : 'Create'}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={!!checkinFor} onClose={() => setCheckinFor(null)} maxWidth="xs" fullWidth>
        <DialogTitle sx={{ fontWeight: 800, display: 'flex', alignItems: 'center', gap: 1 }}><Users size={20} /> Attendance check-in</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
            Enter the member's check-in code for <strong>{checkinFor?.title || checkinFor?.name}</strong>.
          </Typography>
          <TextField fullWidth label="Check-in code" value={code} onChange={(e) => setCode(e.target.value)} autoFocus />
        </DialogContent>
        <DialogActions sx={{ p: 2.5 }}>
          <Button onClick={() => setCheckinFor(null)}>Cancel</Button>
          <Button variant="contained" onClick={doCheckin} disabled={!code} sx={{ fontWeight: 700 }}>Record</Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
};

export default ChurchEventsPage;
