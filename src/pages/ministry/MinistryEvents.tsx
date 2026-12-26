import React, { useEffect, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  Grid,
  IconButton,
  InputLabel,
  Menu,
  MenuItem,
  Paper,
  Select,
  Snackbar,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import { Calendar, Clock, Lock, MapPin, MoreVertical, Plus } from 'lucide-react';
import { ministryLeaderService } from '../../services/ministryLeaderService';
import { churchApi } from '../../services/churchApi';

interface MinistryOption {
  id: string;
  name: string;
}

interface MinistryEvent {
  id: string;
  title: string;
  description?: string;
  location?: string;
  startTime?: string;
  endTime?: string;
  category?: string;
  status?: string;
  isPast?: boolean;
  locked?: boolean;
  canManage?: boolean;
}

const toLocalInput = (value?: string) => {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const MinistryEvents: React.FC = () => {
  const [ministries, setMinistries] = useState<MinistryOption[]>([]);
  const [ministryId, setMinistryId] = useState<string>('');
  const [events, setEvents] = useState<MinistryEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<MinistryEvent | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLElement | null; event: MinistryEvent | null }>({
    anchor: null,
    event: null,
  });
  const [toast, setToast] = useState<{ msg: string; sev: 'success' | 'error' } | null>(null);

  const emptyForm = {
    title: '',
    description: '',
    location: '',
    startTime: '',
    endTime: '',
    category: 'ministry',
  };
  const [form, setForm] = useState<any>(emptyForm);

  useEffect(() => {
    (async () => {
      try {
        const list = await ministryLeaderService.getManagedMinistries();
        setMinistries(list || []);
        const requested = new URLSearchParams(window.location.search).get('ministryId');
        if (list && list.length > 0) {
          setMinistryId(list.some((m) => m.id === requested) ? requested! : list[0].id);
        } else setLoading(false);
      } catch {
        setToast({ msg: 'Failed to load ministries', sev: 'error' });
        setLoading(false);
      }
    })();
  }, []);

  const loadEvents = async (mid: string) => {
    if (!mid) return;
    setLoading(true);
    try {
      const data = await ministryLeaderService.getEvents(mid);
      setEvents(data || []);
    } catch {
      setToast({ msg: 'Failed to load events', sev: 'error' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (ministryId) void loadEvents(ministryId);
  }, [ministryId]);

  const openCreate = () => {
    setEditing(null);
    setForm(emptyForm);
    setDialogOpen(true);
  };

  const openEdit = (ev: MinistryEvent) => {
    setEditing(ev);
    setForm({
      title: ev.title || '',
      description: ev.description || '',
      location: ev.location || '',
      startTime: toLocalInput(ev.startTime),
      endTime: toLocalInput(ev.endTime),
      category: ev.category || 'ministry',
    });
    setDialogOpen(true);
  };

  const save = async () => {
    if (!form.title.trim()) {
      setToast({ msg: 'Event title is required', sev: 'error' });
      return;
    }
    if (!form.startTime) {
      setToast({ msg: 'Choose the date and time of the event', sev: 'error' });
      return;
    }
    setSaving(true);
    try {
      const payload = {
        title: form.title.trim(),
        description: form.description.trim() || null,
        location: form.location.trim() || null,
        startTime: new Date(form.startTime).toISOString(),
        endTime: form.endTime ? new Date(form.endTime).toISOString() : null,
        category: form.category,
      };
      if (editing) {
        await churchApi.updateEvent(editing.id, payload);
        setToast({ msg: 'Event updated — ministry members can see the change.', sev: 'success' });
      } else {
        await ministryLeaderService.createEvent(ministryId, payload as any);
        setToast({ msg: 'Event scheduled for your ministry members.', sev: 'success' });
      }
      setDialogOpen(false);
      setEditing(null);
      setForm(emptyForm);
      await loadEvents(ministryId);
    } catch (e: any) {
      setToast({ msg: e?.response?.data?.error || 'Failed to save the event', sev: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const cancelEvent = async (ev: MinistryEvent) => {
    if (!window.confirm(`Cancel "${ev.title}"? Registered members will be notified.`)) return;
    try {
      const res = await churchApi.cancelEvent(ev.id);
      setToast({ msg: res?.message || 'Event cancelled.', sev: 'success' });
      await loadEvents(ministryId);
    } catch (e: any) {
      setToast({ msg: e?.response?.data?.error || 'Could not cancel the event', sev: 'error' });
    }
  };

  const now = Date.now();

  return (
    <Box>
      <Box sx={{ mb: 4, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 2 }}>
        <Box>
          <Typography variant="h4" fontWeight={800} sx={{ letterSpacing: '-1px' }}>Ministry Events</Typography>
          <Typography variant="body1" color="text.secondary">
            Organize meetings, rehearsals and activities — visible only to members of your ministry or department.
          </Typography>
        </Box>
        <Stack direction="row" spacing={2} alignItems="center">
          {ministries.length > 0 && (
            <FormControl size="small" sx={{ minWidth: 200 }}>
              <InputLabel id="ministry-selector-label">Ministry</InputLabel>
              <Select labelId="ministry-selector-label" value={ministryId} label="Ministry" onChange={(e) => setMinistryId(e.target.value)}>
                {ministries.map((m) => (
                  <MenuItem key={m.id} value={m.id}>{m.name}</MenuItem>
                ))}
              </Select>
            </FormControl>
          )}
          <Button variant="contained" startIcon={<Plus size={18} />} sx={{ borderRadius: 2 }} disabled={!ministryId} onClick={openCreate}>
            Schedule event
          </Button>
        </Stack>
      </Box>

      {ministries.length === 0 && !loading && (
        <Paper sx={{ p: 4, borderRadius: 4, textAlign: 'center' }}>
          <Typography color="text.secondary">You are not leading any ministries yet. Ask a church admin to assign you as a ministry leader.</Typography>
        </Paper>
      )}

      {ministryId && (
        loading ? (
          <Box sx={{ display: 'flex', justifyContent: 'center', p: 6 }}><CircularProgress /></Box>
        ) : events.length === 0 ? (
          <Paper sx={{ p: 4, borderRadius: 4, textAlign: 'center' }}>
            <Calendar size={32} style={{ opacity: 0.3 }} />
            <Typography color="text.secondary" sx={{ mt: 1 }}>No events scheduled yet.</Typography>
          </Paper>
        ) : (
          <Grid container spacing={2}>
            {events.map((ev) => {
              const start = ev.startTime ? new Date(ev.startTime) : null;
              const isPast = ev.isPast ?? (start ? start.getTime() < now : false);
              const cancelled = (ev.status || 'scheduled') === 'cancelled';
              const locked = Boolean(ev.locked) || isPast || cancelled;
              const canManage = Boolean(ev.canManage) && !locked;
              return (
                <Grid size={{ xs: 12, md: 6 }} key={ev.id}>
                  <Card sx={{ borderRadius: 3, height: '100%', opacity: cancelled ? 0.8 : 1 }}>
                    <CardContent>
                      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 1 }}>
                        <Typography fontWeight={700}>{ev.title}</Typography>
                        <Stack direction="row" spacing={0.5} alignItems="center">
                          {cancelled ? (
                            <Chip size="small" color="error" label="Cancelled" />
                          ) : isPast ? (
                            <Chip size="small" icon={<Lock size={12} />} label="Past · locked" />
                          ) : (
                            <Chip size="small" color="success" label="Upcoming" />
                          )}
                          {canManage && (
                            <Tooltip title="Event actions">
                              <IconButton
                                size="small"
                                aria-label="Event actions"
                                onClick={(e) => setMenu({ anchor: e.currentTarget, event: ev })}
                              >
                                <MoreVertical size={18} />
                              </IconButton>
                            </Tooltip>
                          )}
                        </Stack>
                      </Box>
                      {ev.description && (
                        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>{ev.description}</Typography>
                      )}
                      <Stack spacing={0.5} sx={{ mt: 1.5 }}>
                        {start && (
                          <Stack direction="row" spacing={1} alignItems="center">
                            <Clock size={14} />
                            <Typography variant="body2">{start.toLocaleString()}</Typography>
                          </Stack>
                        )}
                        {ev.location && (
                          <Stack direction="row" spacing={1} alignItems="center">
                            <MapPin size={14} />
                            <Typography variant="body2">{ev.location}</Typography>
                          </Stack>
                        )}
                      </Stack>
                      {locked && !cancelled && (
                        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1.5 }}>
                          Past events are locked to keep attendance history accurate.
                        </Typography>
                      )}
                    </CardContent>
                  </Card>
                </Grid>
              );
            })}
          </Grid>
        )
      )}

      <Menu anchorEl={menu.anchor} open={Boolean(menu.anchor)} onClose={() => setMenu({ anchor: null, event: null })}>
        <MenuItem onClick={() => { const ev = menu.event; setMenu({ anchor: null, event: null }); if (ev) openEdit(ev); }}>
          Edit
        </MenuItem>
        <MenuItem sx={{ color: 'error.main' }} onClick={() => { const ev = menu.event; setMenu({ anchor: null, event: null }); if (ev) void cancelEvent(ev); }}>
          Cancel event
        </MenuItem>
      </Menu>

      <Dialog open={dialogOpen} onClose={() => { if (!saving) setDialogOpen(false); }} fullWidth maxWidth="sm">
        <DialogTitle>{editing ? 'Edit ministry event' : 'Schedule event'}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <TextField label="Title" fullWidth required value={form.title}
              onChange={(e) => setForm({ ...form, title: e.target.value })} />
            <TextField label="Description" fullWidth multiline rows={3} value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })} />
            <TextField label="Location" fullWidth value={form.location}
              onChange={(e) => setForm({ ...form, location: e.target.value })} />
            <TextField label="Start" type="datetime-local" fullWidth required InputLabelProps={{ shrink: true }}
              value={form.startTime} onChange={(e) => setForm({ ...form, startTime: e.target.value })} />
            <TextField label="End" type="datetime-local" fullWidth InputLabelProps={{ shrink: true }}
              value={form.endTime} onChange={(e) => setForm({ ...form, endTime: e.target.value })} />
            <Alert severity="info">Only members of this ministry or department will see this event in their account.</Alert>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button disabled={saving} onClick={() => setDialogOpen(false)}>Cancel</Button>
          <Button variant="contained" onClick={save} disabled={saving}>{saving ? 'Saving…' : editing ? 'Save changes' : 'Schedule'}</Button>
        </DialogActions>
      </Dialog>

      <Snackbar open={!!toast} autoHideDuration={4000} onClose={() => setToast(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}>
        {toast ? <Alert severity={toast.sev} onClose={() => setToast(null)}>{toast.msg}</Alert> : undefined}
      </Snackbar>
    </Box>
  );
};

export default MinistryEvents;
