import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert, Box, Button, Chip, CircularProgress, MenuItem, Paper, Stack, Table,
  TableBody, TableCell, TableContainer, TableHead, TableRow, TextField,
  ToggleButton, ToggleButtonGroup, Typography,
} from '@mui/material';
import { Save, Search, Users } from 'lucide-react';
import api from '../../services/api';
import MemberAvatar from '../common/MemberAvatar';

type Mark = boolean | null;

interface RollCallEntry {
  memberId: string;
  name?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  membershipId?: string | null;
  hasPhoto?: boolean | null;
  present: Mark;
  method?: string | null;
  recordedAt?: string | null;
}

interface GroupEvent {
  id: string;
  title?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  location?: string | null;
}

const displayName = (entry: RollCallEntry) => {
  const joined = [entry.firstName, entry.lastName].filter(Boolean).join(' ').trim();
  return joined || entry.name?.trim() || entry.membershipId || 'Unnamed member';
};

/**
 * Attendance marking for a group leader.
 *
 * The endpoint is scoped to the leader's assigned group and only accepts
 * members of that group, so this cannot mark the whole church from the group
 * portal. Marks save into the same event attendance records used by every
 * report and the member portal.
 */
export default function GroupRollCallPanel({ groupId, onSaved }: { groupId: string; onSaved?: () => void }) {
  const [events, setEvents] = useState<GroupEvent[]>([]);
  const [eventId, setEventId] = useState('');
  const [entries, setEntries] = useState<RollCallEntry[]>([]);
  const [changes, setChanges] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState('');
  const [loadingEvents, setLoadingEvents] = useState(true);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let active = true;
    setEvents([]); setEventId(''); setEntries([]); setChanges({}); setError(''); setNotice(''); setQuery('');
    setLoadingEvents(true);
    api.get(`/group-leader/groups/${encodeURIComponent(groupId)}/events`)
      .then((res) => {
        if (!active) return;
        const list: GroupEvent[] = res.data?.data || [];
        setEvents(list);
        setEventId(list[0]?.id || '');
      })
      .catch((e: any) => {
        if (active) setError(e?.response?.data?.error || 'Could not load events for attendance.');
      })
      .finally(() => { if (active) setLoadingEvents(false); });
    return () => { active = false; };
  }, [groupId]);

  const load = useCallback(async () => {
    if (!groupId || !eventId) { setEntries([]); setChanges({}); return; }
    setLoading(true); setError(''); setNotice('');
    try {
      const res = await api.get(`/group-leader/groups/${encodeURIComponent(groupId)}/events/${encodeURIComponent(eventId)}/rollcall`);
      setEntries(res.data?.entries || res.data?.data || []);
      setChanges({});
    } catch (e: any) {
      setError(e?.response?.data?.error || 'Could not load the roll call for this event.');
    } finally {
      setLoading(false);
    }
  }, [groupId, eventId]);

  useEffect(() => { void load(); }, [load]);

  const markOf = (entry: RollCallEntry): Mark =>
    Object.prototype.hasOwnProperty.call(changes, entry.memberId) ? changes[entry.memberId] : entry.present;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((entry) =>
      `${displayName(entry)} ${entry.membershipId || ''}`.toLowerCase().includes(q));
  }, [entries, query]);

  const summary = useMemo(() => {
    let present = 0, absent = 0, unmarked = 0;
    entries.forEach((entry) => {
      const mark = markOf(entry);
      if (mark === true) present += 1;
      else if (mark === false) absent += 1;
      else unmarked += 1;
    });
    return { present, absent, unmarked, total: entries.length };
  }, [entries, changes]);

  const dirtyCount = Object.keys(changes).length;

  const markAllVisible = (present: boolean) => {
    setChanges((previous) => {
      const next = { ...previous };
      filtered.forEach((entry) => { next[entry.memberId] = present; });
      return next;
    });
  };

  const save = async () => {
    const payload = Object.entries(changes).map(([memberId, present]) => ({ memberId, present }));
    if (!payload.length || !eventId) return;
    setSaving(true); setError(''); setNotice('');
    try {
      const res = await api.post(`/group-leader/groups/${encodeURIComponent(groupId)}/events/${encodeURIComponent(eventId)}/rollcall`, { entries: payload });
      const saved = res.data?.saved ?? payload.length;
      setNotice(`Saved ${saved} ${saved === 1 ? 'mark' : 'marks'}.`);
      await load();
      onSaved?.();
    } catch (e: any) {
      setError(e?.response?.data?.error || 'Could not save attendance. Your marks are still on screen.');
    } finally {
      setSaving(false);
    }
  };

  if (loadingEvents) {
    return <Box sx={{ display: 'flex', justifyContent: 'center', p: 6 }}><CircularProgress aria-label="Loading group events" /></Box>;
  }

  const selectedEvent = events.find((event) => event.id === eventId);

  return (
    <Stack spacing={2}>
      {error && <Alert severity="error" action={<Button color="inherit" onClick={() => void load()}>Retry</Button>}>{error}</Alert>}
      {notice && <Alert severity="success" onClose={() => setNotice('')}>{notice}</Alert>}
      <Alert severity="info">
        Mark attendance only for members of this group. Saves are recorded against the selected event and appear in attendance reports and each member's history.
      </Alert>

      {!events.length ? (
        <Alert severity="warning">
          No events are available yet. Ask your church administrator to create a service or event, then come back to mark attendance.
        </Alert>
      ) : (
        <>
          <TextField
            select
            size="small"
            label="Event or service"
            value={eventId}
            onChange={(e) => setEventId(e.target.value)}
            sx={{ maxWidth: 520 }}
          >
            {events.map((event) => (
              <MenuItem key={event.id} value={event.id}>
                {event.title || 'Untitled event'}{event.startTime ? ` · ${new Date(event.startTime).toLocaleString()}` : ''}
              </MenuItem>
            ))}
          </TextField>

          {selectedEvent && (
            <Typography variant="body2" color="text.secondary">
              {selectedEvent.title || 'Event'} · {selectedEvent.startTime ? new Date(selectedEvent.startTime).toLocaleString() : 'No start time'}{selectedEvent.location ? ` · ${selectedEvent.location}` : ''}
            </Typography>
          )}

          <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 3 }}>
            <Stack direction={{ xs: 'column', md: 'row' }} spacing={2} justifyContent="space-between" alignItems={{ md: 'center' }}>
              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                <Chip color="success" label={`Present ${summary.present}`} sx={{ fontWeight: 700 }} />
                <Chip label={`Absent ${summary.absent}`} sx={{ fontWeight: 700 }} />
                <Chip variant="outlined" label={`Unmarked ${summary.unmarked}`} sx={{ fontWeight: 700 }} />
              </Stack>
              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                <Button size="small" variant="outlined" onClick={() => markAllVisible(true)} disabled={!filtered.length}>Mark visible present</Button>
                <Button size="small" variant="outlined" onClick={() => markAllVisible(false)} disabled={!filtered.length}>Mark visible absent</Button>
                <Button
                  variant="contained"
                  startIcon={<Save size={18} />}
                  onClick={save}
                  disabled={saving || dirtyCount === 0 || loading}
                >
                  {saving ? 'Saving…' : dirtyCount > 0 ? `Save ${dirtyCount}` : 'Save'}
                </Button>
              </Stack>
            </Stack>
            <TextField
              fullWidth
              size="small"
              placeholder="Search group members"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              sx={{ mt: 2 }}
              slotProps={{ input: { startAdornment: <Search size={17} style={{ marginRight: 8 }} /> } }}
            />
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1.25 }}>
              Unmarked members are left untouched. Saving only records the members you changed here.
            </Typography>
          </Paper>

          <Paper variant="outlined" sx={{ borderRadius: 3, overflow: 'hidden' }}>
            {loading ? (
              <Box sx={{ display: 'flex', justifyContent: 'center', p: 6 }}><CircularProgress aria-label="Loading group roll call" /></Box>
            ) : filtered.length === 0 ? (
              <Box sx={{ textAlign: 'center', p: 6, color: 'text.secondary' }}>
                <Users size={38} />
                <Typography sx={{ mt: 1 }}>
                  {entries.length === 0 ? 'No active members appear in this group yet.' : 'No group members match that search.'}
                </Typography>
              </Box>
            ) : (
              <TableContainer>
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell sx={{ fontWeight: 700 }}>Member</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Member ID</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Recorded</TableCell>
                      <TableCell sx={{ fontWeight: 700 }} align="right">Attendance</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {filtered.map((entry) => {
                      const mark = markOf(entry);
                      return (
                        <TableRow key={entry.memberId} hover>
                          <TableCell>
                            <Stack direction="row" spacing={1.25} alignItems="center">
                              <MemberAvatar
                                memberId={entry.memberId}
                                firstName={entry.firstName || entry.name}
                                lastName={entry.lastName}
                                hasPhoto={entry.hasPhoto}
                                photoPath={`/group-leader/members/${encodeURIComponent(entry.memberId)}/photo`}
                                size={32}
                              />
                              <span>{displayName(entry)}</span>
                            </Stack>
                          </TableCell>
                          <TableCell>{entry.membershipId || '—'}</TableCell>
                          <TableCell>
                            {entry.recordedAt ? (
                              <Typography variant="caption" color="text.secondary">
                                {new Date(entry.recordedAt).toLocaleString()}{entry.method ? ` · ${entry.method}` : ''}
                              </Typography>
                            ) : <Typography variant="caption" color="text.secondary">—</Typography>}
                          </TableCell>
                          <TableCell align="right">
                            <ToggleButtonGroup
                              size="small"
                              exclusive
                              value={mark === null ? null : mark ? 'present' : 'absent'}
                              onChange={(_, value) => {
                                if (value === null) return;
                                setChanges((previous) => ({ ...previous, [entry.memberId]: value === 'present' }));
                              }}
                            >
                              <ToggleButton value="present" color="success">Present</ToggleButton>
                              <ToggleButton value="absent">Absent</ToggleButton>
                            </ToggleButtonGroup>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </TableContainer>
            )}
          </Paper>
        </>
      )}
    </Stack>
  );
}
