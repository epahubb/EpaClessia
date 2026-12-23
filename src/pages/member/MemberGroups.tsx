import { useEffect, useState } from 'react';
import {
  Box,
  Typography,
  Grid,
  Card,
  CardContent,
  CardActions,
  Button,
  Chip,
  Snackbar,
  Alert,
  CircularProgress,
  Stack,
  TextField,
  InputAdornment,
} from '@mui/material';
import { Users, MapPin, Clock, Search } from 'lucide-react';
import { memberEngagementService, MemberGroup } from '../../services/memberEngagementService';

type Toast = { open: boolean; message: string; severity: 'success' | 'error' | 'info' };

export default function MemberGroups() {
  const [groups, setGroups] = useState<MemberGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [toast, setToast] = useState<Toast>({ open: false, message: '', severity: 'success' });

  const notify = (message: string, severity: Toast['severity'] = 'success') =>
    setToast({ open: true, message, severity });

  const load = async () => {
    setLoading(true);
    try {
      const res = await memberEngagementService.getGroups();
      setGroups(res);
    } catch (e: any) {
      notify(e.message || 'Could not load groups. Please retry.', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const requestJoin = async (g: MemberGroup) => {
    setBusyId(g.id);
    try {
      const res = g.requestPending
        ? await memberEngagementService.leaveGroup(g.id)
        : await memberEngagementService.joinGroup(g.id);
      notify(res?.message || (g.requestPending ? 'Join request cancelled.' : 'Join request sent for approval.'), g.requestPending ? 'info' : 'success');
      await load();
    } catch (e: any) {
      notify(e?.friendlyMessage || e?.response?.data?.error || 'Action failed. Please try again.', 'error');
    } finally {
      setBusyId(null);
    }
  };

  const filtered = groups.filter((g) =>
    [g.name, g.description, g.type].filter(Boolean).join(' ').toLowerCase().includes(search.toLowerCase()),
  );

  return (
    <Box>
      <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 3, flexWrap: 'wrap', gap: 2 }}>
        <Box>
          <Typography variant="h4" fontWeight={700}>
            Groups &amp; Ministries
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Find a community and get involved.
          </Typography>
        </Box>
        <TextField
          size="small"
          placeholder="Search groups"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          InputProps={{
            startAdornment: (
              <InputAdornment position="start">
                <Search size={16} />
              </InputAdornment>
            ),
          }}
          sx={{ minWidth: 240 }}
        />
      </Stack>

      <Alert severity="info" sx={{ mb: 2 }}>
        To join a ministry or department, send a request using the button on its card. A church administrator or the ministry leader must approve it before you are added. Group assignments are managed by the church administrator.
      </Alert>

      <Button onClick={load} disabled={loading} sx={{ mb: 2 }}>Refresh groups</Button>
      {loading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', p: 6 }}>
          <CircularProgress />
        </Box>
      ) : filtered.length === 0 ? (
        <Alert severity="info">No groups found.</Alert>
      ) : (
        <Grid container spacing={3}>
          {filtered.map((g) => (
            <Grid size={{ xs: 12, sm: 6, md: 4 }} key={g.id}>
              <Card sx={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
                <CardContent sx={{ flexGrow: 1 }}>
                  <Stack direction="row" justifyContent="space-between" alignItems="flex-start" sx={{ mb: 1 }}>
                    <Typography variant="h6" fontWeight={700}>
                      {g.name}
                    </Typography>
                    {g.joined && <Chip size="small" color="success" label="Joined" />}
                  </Stack>
                  {g.type && <Chip size="small" label={g.type} sx={{ mb: 1 }} />}
                  {g.description && (
                    <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
                      {g.description}
                    </Typography>
                  )}
                  <Stack spacing={0.75}>
                    {g.leaderName && (
                      <Typography variant="caption" color="text.secondary">
                        Led by {g.leaderName}
                      </Typography>
                    )}
                    {(g.meetingDays?.length || g.meetingDay || g.meetingTime) && (
                      <Stack direction="row" spacing={0.5} alignItems="center">
                        <Clock size={14} />
                        <Typography variant="caption" color="text.secondary">
                          {[g.meetingDays?.join(', ') || g.meetingDay, g.meetingTime].filter(Boolean).join(' at ')}
                        </Typography>
                      </Stack>
                    )}
                    {g.location && (
                      <Stack direction="row" spacing={0.5} alignItems="center">
                        <MapPin size={14} />
                        <Typography variant="caption" color="text.secondary">
                          {g.location}
                        </Typography>
                      </Stack>
                    )}
                    <Stack direction="row" spacing={0.5} alignItems="center">
                      <Users size={14} />
                      <Typography variant="caption" color="text.secondary">
                        {g.memberCount} member(s)
                      </Typography>
                    </Stack>
                    <Chip
                      size="small"
                      variant={g.joined ? 'filled' : 'outlined'}
                      color={g.joined ? 'success' : g.requestPending ? 'warning' : 'default'}
                      label={g.joined
                        ? (g.kind === 'ministry' ? 'Member of ministry' : 'Assigned group')
                        : g.requestPending ? 'Awaiting approval' : 'Not joined'}
                      sx={{ alignSelf: 'flex-start', mt: 0.5 }}
                    />
                  </Stack>
                </CardContent>
                {g.kind === 'ministry' && !g.joined && (
                  <CardActions sx={{ p: 2, pt: 0 }}>
                    <Button
                      fullWidth
                      variant={g.requestPending ? 'outlined' : 'contained'}
                      color={g.requestPending ? 'inherit' : 'primary'}
                      disabled={busyId === g.id || (!g.requestPending && g.canRequest === false)}
                      onClick={() => requestJoin(g)}
                    >
                      {busyId === g.id ? 'Working…' : g.requestPending ? 'Cancel request' : g.canRequest === false ? 'Complete member profile to request' : 'Request to join'}
                    </Button>
                  </CardActions>
                )}
              </Card>
            </Grid>
          ))}
        </Grid>
      )}

      <Snackbar
        open={toast.open}
        autoHideDuration={5000}
        onClose={() => setToast((t) => ({ ...t, open: false }))}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      >
        <Alert severity={toast.severity} onClose={() => setToast((t) => ({ ...t, open: false }))}>
          {toast.message}
        </Alert>
      </Snackbar>
    </Box>
  );
}
