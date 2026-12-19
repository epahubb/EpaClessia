import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions,
  DialogContent, DialogTitle, MenuItem, Paper, Stack, Table, TableBody,
  TableCell, TableContainer, TableHead, TableRow, TextField, Typography,
} from '@mui/material';
import { RotateCcw, Search, Trash2, RefreshCw } from 'lucide-react';
import api from '../services/api';
import MemberAvatar from '../components/common/MemberAvatar';

interface DeletedMember {
  id: string;
  firstName?: string | null;
  lastName?: string | null;
  name: string;
  membershipId?: string | null;
  email?: string | null;
  phone?: string | null;
  membershipStatus?: string | null;
  groupName?: string | null;
  tenantId: string;
  churchName?: string | null;
  deletedAt: string;
  deletedByName?: string | null;
  hasPhoto?: boolean;
}

interface ChurchOption {
  id: string;
  name: string;
}

export default function DeletedMembers() {
  const [rows, setRows] = useState<DeletedMember[]>([]);
  const [churches, setChurches] = useState<ChurchOption[]>([]);
  const [search, setSearch] = useState('');
  const [churchId, setChurchId] = useState('');
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmPermanent, setConfirmPermanent] = useState<DeletedMember | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const res = await api.get('/superadmin/deleted-members', {
        params: { q: search.trim() || undefined, tenantId: churchId || undefined },
      });
      setRows(res.data?.data || []);
      setChurches(res.data?.churches || []);
    } catch (e: any) {
      setError(e?.response?.data?.error || 'Could not load deleted members.');
    } finally {
      setLoading(false);
    }
  }, [search, churchId]);

  useEffect(() => {
    const timer = setTimeout(() => { void load(); }, search.trim() ? 300 : 0);
    return () => clearTimeout(timer);
  }, [load, search]);

  const total = useMemo(() => rows.length, [rows]);

  const restore = async (member: DeletedMember) => {
    setBusyId(member.id); setError(''); setNotice('');
    try {
      const res = await api.post(`/superadmin/deleted-members/${encodeURIComponent(member.id)}/restore`, {});
      setNotice(res.data?.message || `${member.name} was restored.`);
      await load();
    } catch (e: any) {
      setError(e?.response?.data?.error || 'Could not restore this member.');
    } finally {
      setBusyId('');
    }
  };

  const permanentlyDelete = async () => {
    if (!confirmPermanent) return;
    setBusyId(confirmPermanent.id); setError(''); setNotice('');
    try {
      const res = await api.delete(`/superadmin/deleted-members/${encodeURIComponent(confirmPermanent.id)}`);
      setNotice(res.data?.message || `${confirmPermanent.name} was permanently deleted.`);
      setConfirmPermanent(null);
      await load();
    } catch (e: any) {
      setError(e?.response?.data?.error || 'Could not permanently delete this member.');
    } finally {
      setBusyId('');
    }
  };

  return (
    <Stack spacing={3}>
      <Box>
        <Typography variant="h4" fontWeight={800} sx={{ letterSpacing: -0.5 }}>Deleted members</Typography>
        <Typography color="text.secondary" sx={{ mt: 0.5 }}>
          Members removed by church administrators. Restore a member back to their church, or delete the record permanently.
        </Typography>
      </Box>

      {error && <Alert severity="error" onClose={() => setError('')}>{error}</Alert>}
      {notice && <Alert severity="success" onClose={() => setNotice('')}>{notice}</Alert>}

      <Paper variant="outlined" sx={{ p: 2, borderRadius: 3 }}>
        <Stack direction={{ xs: 'column', md: 'row' }} gap={1.5} alignItems={{ md: 'center' }}>
          <TextField
            size="small"
            label="Search deleted members"
            placeholder="Name, member ID, email, phone or church"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            sx={{ flex: 1 }}
            slotProps={{ input: { startAdornment: <Search size={16} style={{ marginRight: 8 }} /> } }}
          />
          <TextField
            select
            size="small"
            label="Church"
            value={churchId}
            onChange={(event) => setChurchId(event.target.value)}
            sx={{ minWidth: 220 }}
          >
            <MenuItem value="">All churches</MenuItem>
            {churches.map((church) => (
              <MenuItem key={church.id} value={church.id}>{church.name}</MenuItem>
            ))}
          </TextField>
          <Button variant="outlined" startIcon={<RefreshCw size={16} />} onClick={() => void load()} disabled={loading}>
            Refresh
          </Button>
        </Stack>
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1.5 }}>
          {total} deleted member{total === 1 ? '' : 's'} shown. Only platform super admins can see or act on this list.
        </Typography>
      </Paper>

      <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 3 }}>
        <Table size="small">
          <TableHead>
            <TableRow>
              {['Member', 'Member ID', 'Church', 'Contact', 'Deleted', 'Actions'].map((heading) => (
                <TableCell key={heading} sx={{ fontWeight: 700 }} align={heading === 'Actions' ? 'right' : 'left'}>
                  {heading}
                </TableCell>
              ))}
            </TableRow>
          </TableHead>
          <TableBody>
            {loading ? (
              <TableRow>
                <TableCell colSpan={6} align="center" sx={{ py: 5 }}>
                  <CircularProgress size={28} aria-label="Loading deleted members" />
                </TableCell>
              </TableRow>
            ) : rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} align="center" sx={{ py: 6, color: 'text.secondary' }}>
                  {search.trim() || churchId ? 'No deleted members match these filters.' : 'No deleted members. Members removed by church admins will appear here.'}
                </TableCell>
              </TableRow>
            ) : rows.map((member) => (
              <TableRow key={member.id} hover>
                <TableCell>
                  <Stack direction="row" spacing={1.25} alignItems="center">
                    <MemberAvatar
                      memberId={member.id}
                      firstName={member.firstName || member.name}
                      lastName={member.lastName}
                      hasPhoto={member.hasPhoto}
                      photoPath={`/superadmin/deleted-members/${encodeURIComponent(member.id)}/photo`}
                      size={34}
                    />
                    <Box>
                      <Typography variant="body2" fontWeight={700}>{member.name}</Typography>
                      <Typography variant="caption" color="text.secondary">
                        {[member.membershipStatus, member.groupName].filter(Boolean).join(' · ') || 'Member record'}
                      </Typography>
                    </Box>
                  </Stack>
                </TableCell>
                <TableCell>{member.membershipId || '—'}</TableCell>
                <TableCell>{member.churchName || member.tenantId}</TableCell>
                <TableCell>
                  <Typography variant="body2">{member.email || member.phone || '—'}</Typography>
                </TableCell>
                <TableCell>
                  <Typography variant="body2">{new Date(member.deletedAt).toLocaleString()}</Typography>
                  {member.deletedByName && (
                    <Typography variant="caption" color="text.secondary">by {member.deletedByName}</Typography>
                  )}
                </TableCell>
                <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                  <Button
                    size="small"
                    startIcon={<RotateCcw size={15} />}
                    disabled={busyId === member.id}
                    onClick={() => void restore(member)}
                    sx={{ mr: 1 }}
                  >
                    Recover
                  </Button>
                  <Button
                    size="small"
                    color="error"
                    startIcon={<Trash2 size={15} />}
                    disabled={busyId === member.id}
                    onClick={() => setConfirmPermanent(member)}
                  >
                    Delete permanently
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>

      <Dialog open={Boolean(confirmPermanent)} onClose={() => { if (!busyId) setConfirmPermanent(null); }} maxWidth="xs" fullWidth>
        <DialogTitle>Delete permanently?</DialogTitle>
        <DialogContent>
          <Typography variant="body2">
            This permanently erases {confirmPermanent?.name}'s record{confirmPermanent?.churchName ? ` from ${confirmPermanent.churchName}` : ''}. It cannot be restored after this step.
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button disabled={Boolean(busyId)} onClick={() => setConfirmPermanent(null)}>Cancel</Button>
          <Button color="error" variant="contained" disabled={Boolean(busyId)} onClick={() => void permanentlyDelete()}>
            {busyId ? 'Deleting…' : 'Delete permanently'}
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
}
