import React, { useEffect, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  Grid,
  IconButton,
  Menu,
  MenuItem,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import { CalendarPlus, MoreVertical, RefreshCw, Calendar, Lock } from 'lucide-react';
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
  const [groups, setGroups] = useState<any[]>([]);
  const emptyForm = {
    ministryId: '',
    groupId: '',
    name: '',
    location: '',
    startTime: '',
    endTime: '',
    category: 'service',
    description: '',
  };
  const [form, setForm] = useState<any>(emptyForm);
  const [editing, setEditing] = useState<any | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLElement | null; event: any | null }>({
    anchor: null,
    event: null,
  });

  useEffect(() => {
    churchApi.getMinistries().then(setMinistries).catch(() => {});
    churchApi.getGroups().then(setGroups).catch(() => {});
  }, []);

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
  useEffect(() => { void load(); }, []);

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
      groupId: event.groupId || '',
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
      if (!form.name?.trim()) throw { friendlyMessage: 'Please give the event a name.' };
      if (!form.startTime) throw { friendlyMessage: 'Please choose a start time.' };
      if (form.endTime && form.endTime < form.startTime) {
        throw { friendlyMessage: 'The end time cannot be before the start time.' };
      }
      if (form.ministryId && form.groupId) {
        throw { friendlyMessage: 'Choose either a ministry/department or a group, not both.' };
      }
      const payload = {
        title: form.name.trim(),
        ministryId: form.ministryId || null,
        groupId: form.groupId || null,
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
      setMsg({
        type: 'error',
        text: e?.friendlyMessage || e?.response?.data?.error || (editing ? 'Failed to update event.' : 'Failed to create event.'),
      });
    } finally {
      setSaving(false);
    }
  };

  const cancelEvent = async (event: any) => {
    if (!window.confirm(`Cancel "${event.title}"? Registered members will be notified.`)) return;
    try {
      const res = await churchApi.cancelEvent(event.id);
      setMsg({ type: 'success', text: res?.message || 'Event cancelled.' });
      await load();
    } catch (e: any) {
      setMsg({ type: 'error', text: e?.response?.data?.error || 'Could not cancel this event.' });
    }
  };

  const statusChip = (ev: any) => {
    if ((ev.status || 'scheduled') === 'cancelled') return <Chip size="small" color="error" label="Cancelled" />;
    if (ev.isPast) return <Chip size="small" label="Past · locked" icon={<Lock size={12} />} />;
    return <Chip size="small" color="success" label="Upcoming" />;
  };

  const audience = (ev: any) =>
    ev.ministryName || (ev.ministryId ? 'Ministry event' : ev.groupName || (ev.groupId ? 'Group event' : 'Church-wide'));

  return (
    <Box sx={{ p: { xs: 2, md: 3 } }}>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 2, mb: 3 }}>
        <Box>
          <Typography variant="h4" fontWeight={800} sx={{ letterSpacing: '-0.5px' }}>Events &amp; Services</Typography>
          <Typography variant="body2" color="text.secondary">
            Plan church-wide services or events for a ministry, department or group. Past events are locked.
          </Typography>
        </Box>
        <Box sx={{ display: 'flex', gap: 1.5 }}>
          <Button variant="outlined" startIcon={<RefreshCw size={18} />} onClick={() => void load()} sx={{ borderRadius: 2 }}>Refresh</Button>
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
                  <TableCell sx={{ fontWeight: 700 }}>Audience</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Location</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Registered</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Status</TableCell>
                  <TableCell align="right" sx={{ fontWeight: 700 }}>Actions</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {events.map((ev) => {
                  const locked = ev.locked || ev.isPast || (ev.status || 'scheduled') === 'cancelled';
                  const canManage = Boolean(ev.canManage) && !locked;
                  return (
                    <TableRow key={ev.id} hover>
                      <TableCell>
                        <Typography variant="body2" fontWeight={700}>{ev.title || ev.name}</Typography>
                        <Typography variant="caption" color="text.secondary">{ev.description}</Typography>
                      </TableCell>
                      <TableCell>{ev.startTime ? new Date(ev.startTime).toLocaleString() : '—'}</TableCell>
                      <TableCell>{audience(ev)}</TableCell>
                      <TableCell>{ev.location || '—'}</TableCell>
                      <TableCell>{Number(ev.registeredCount || 0)}</TableCell>
                      <TableCell>{statusChip(ev)}</TableCell>
                      <TableCell align="right">
                        {canManage ? (
                          <Tooltip title="Event actions">
                            <IconButton
                              size="small"
                              aria-label="Event actions"
                              onClick={(e) => setMenu({ anchor: e.currentTarget, event: ev })}
                            >
                              <MoreVertical size={18} />
                            </IconButton>
                          </Tooltip>
                        ) : (
                          <Tooltip title={locked ? 'Past or cancelled events are locked to keep history correct.' : 'Only the creator, a pastor or an admin can manage this event.'}>
                            <Lock size={16} style={{ opacity: 0.45 }} />
                          </Tooltip>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </Paper>

      <Menu anchorEl={menu.anchor} open={Boolean(menu.anchor)} onClose={() => setMenu({ anchor: null, event: null })}>
        <MenuItem onClick={() => { const ev = menu.event; setMenu({ anchor: null, event: null }); if (ev) openEdit(ev); }}>
          Edit
        </MenuItem>
        <MenuItem sx={{ color: 'error.main' }} onClick={() => { const ev = menu.event; setMenu({ anchor: null, event: null }); if (ev) void cancelEvent(ev); }}>
          Cancel event
        </MenuItem>
      </Menu>

      <Dialog open={open} onClose={() => { if (!saving) { setOpen(false); setEditing(null); } }} maxWidth="sm" fullWidth>
        <DialogTitle sx={{ fontWeight: 800 }}>{editing ? 'Edit event' : 'Create event'}</DialogTitle>
        <DialogContent>
          <Grid container spacing={2} sx={{ mt: 0.5 }}>
            <Grid size={{ xs: 12 }}>
              <TextField
                select
                fullWidth
                label="Audience — ministry / department (optional)"
                SelectProps={{ native: true }}
                value={form.ministryId}
                onChange={(e) => setForm({ ...form, ministryId: e.target.value, groupId: '' })}
              >
                <option value="">Church-wide (or choose a group below)</option>
                {ministries.map((m) => (
                  <option key={m.id} value={m.id}>{m.name}{m.type === 'department' ? ' (department)' : ''}</option>
                ))}
              </TextField>
            </Grid>
            <Grid size={{ xs: 12 }}>
              <TextField
                select
                fullWidth
                label="Audience — group (optional)"
                SelectProps={{ native: true }}
                value={form.groupId}
                onChange={(e) => setForm({ ...form, groupId: e.target.value, ministryId: '' })}
              >
                <option value="">No group</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>{g.name}</option>
                ))}
              </TextField>
            </Grid>
            <Grid size={{ xs: 12 }}>
              <TextField fullWidth label="Event name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </Grid>
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField fullWidth required type="datetime-local" label="Start time" InputLabelProps={{ shrink: true }} value={form.startTime} onChange={(e) => setForm({ ...form, startTime: e.target.value })} helperText="Required" />
            </Grid>
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField fullWidth type="datetime-local" label="End time" InputLabelProps={{ shrink: true }} value={form.endTime} onChange={(e) => setForm({ ...form, endTime: e.target.value })} helperText="Optional" />
            </Grid>
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField fullWidth select label="Type" SelectProps={{ native: true }} value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
                <option value="service">Service</option>
                <option value="programme">Programme</option>
                <option value="meeting">Meeting</option>
                <option value="conference">Conference</option>
                <option value="outreach">Outreach</option>
                <option value="other">Other</option>
              </TextField>
            </Grid>
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField fullWidth label="Location" value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} />
            </Grid>
            <Grid size={{ xs: 12 }}>
              <TextField fullWidth multiline minRows={2} label="Description" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </Grid>
          </Grid>
          <Alert severity="info" sx={{ mt: 2 }}>
            A ministry/department or group event is visible only to members of that unit. Leave both empty for a church-wide event.
            {editing ? ' Past and cancelled events cannot be edited.' : ''}
          </Alert>
        </DialogContent>
        <DialogActions sx={{ p: 2.5 }}>
          <Button onClick={() => { setOpen(false); setEditing(null); }} disabled={saving}>Cancel</Button>
          <Button variant="contained" onClick={save} disabled={saving || !form.name?.trim() || !form.startTime} sx={{ fontWeight: 700 }}>
            {saving ? 'Saving…' : editing ? 'Save changes' : 'Create'}
          </Button>
        </DialogActions>
      </Dialog>

      <Divider sx={{ mt: 3 }} />
    </Box>
  );
};

export default ChurchEventsPage;
