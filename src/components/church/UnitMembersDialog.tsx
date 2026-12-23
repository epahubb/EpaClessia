import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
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
import { UserMinus } from 'lucide-react';
import churchApi from '../../services/churchApi';
import MemberAvatar from '../common/MemberAvatar';

type UnitType = 'ministry' | 'department' | 'group';

type RosterRow = {
  id: string;
  name?: string;
  firstName?: string;
  lastName?: string;
  membershipId?: string;
  membershipStatus?: string;
  phone?: string;
  email?: string;
  role?: string;
  joinStatus?: string;
  hasPhoto?: boolean | null;
};

type MemberOption = { id: string; name: string; membershipId?: string; membershipStatus?: string };

/**
 * Manage who belongs to a ministry, department or group.
 *
 * The same dialog serves all three because the question is identical: show the
 * people already in the unit, let an administrator add an existing member, and
 * remove someone without deleting their church record. A member is never
 * created here -- that belongs on the member form -- so nobody is registered
 * twice by mistake.
 */
export default function UnitMembersDialog({
  open,
  unitType,
  unit,
  onClose,
  onChanged,
}: {
  open: boolean;
  unitType: UnitType;
  unit: any;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const [rows, setRows] = useState<RosterRow[]>([]);
  const [joinRequests, setJoinRequests] = useState<any[]>([]);
  const [options, setOptions] = useState<MemberOption[]>([]);
  const [picked, setPicked] = useState<MemberOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const unitId = unit?.id || '';

  const load = useCallback(async () => {
    if (!unitId) return;
    setLoading(true);
    setError('');
    try {
      const [res, requestRes] = await Promise.all([
        unitType === 'group' ? churchApi.getGroupMembers(unitId) : churchApi.getMinistryMembers(unitId),
        unitType === 'group' ? Promise.resolve({ data: [] }) : churchApi.getMinistryJoinRequests(unitId).catch(() => ({ data: [] })),
      ]);
      setRows(Array.isArray(res?.data) ? res.data : []);
      setJoinRequests(Array.isArray(requestRes?.data) ? requestRes.data : []);
    } catch (e: any) {
      setError(e?.friendlyMessage || 'The member list could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [unitId, unitType]);

  useEffect(() => {
    if (!open) return;
    setPicked([]);
    setNotice('');
    setError('');
    void load();
    churchApi
      .getMemberOptions()
      .then((list: any[]) => setOptions(Array.isArray(list) ? list : []))
      .catch(() => setOptions([]));
  }, [open, load]);

  const available = useMemo(() => {
    const present = new Set(rows.map(r => r.id));
    return options.filter(o => !present.has(o.id));
  }, [options, rows]);

  const add = async () => {
    if (!picked.length) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const ids = picked.map(p => p.id);
      const res = unitType === 'group'
        ? await churchApi.addGroupMembers(unitId, ids)
        : await churchApi.addMinistryMembers(unitId, ids);
      setNotice(res?.message || 'The members were added.');
      setPicked([]);
      await load();
      onChanged?.();
    } catch (e: any) {
      setError(e?.friendlyMessage || 'The members could not be added.');
    } finally {
      setBusy(false);
    }
  };

  const decideRequest = async (requestId: string, action: 'approve' | 'reject') => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await churchApi.decideMinistryJoinRequest(unitId, requestId, action);
      setNotice(res?.message || (action === 'approve' ? 'Request approved.' : 'Request rejected.'));
      await load();
      onChanged?.();
    } catch (e: any) {
      setError(e?.friendlyMessage || e?.response?.data?.error || `Could not ${action} this request.`);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (row: RosterRow) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = unitType === 'group'
        ? await churchApi.removeGroupMember(unitId, row.id)
        : await churchApi.removeMinistryMember(unitId, row.id);
      setNotice(res?.message || 'The member was removed.');
      await load();
      onChanged?.();
    } catch (e: any) {
      setError(e?.friendlyMessage || 'This member could not be removed.');
    } finally {
      setBusy(false);
    }
  };

  const displayName = (r: RosterRow) =>
    r.name || [r.firstName, r.lastName].filter(Boolean).join(' ') || r.membershipId || 'Unnamed member';

  return (
    <Dialog open={open} onClose={() => { if (!busy) onClose(); }} fullWidth maxWidth="md">
      <DialogTitle>
        <Stack direction="row" alignItems="center" justifyContent="space-between">
          <Box>
            <Typography variant="h6">{unit?.name || 'Members'}</Typography>
            <Typography variant="caption" color="text.secondary">
              {rows.length} member{rows.length === 1 ? '' : 's'} in this {unitType === 'group' ? 'group' : unitType}
            </Typography>
          </Box>
        </Stack>
      </DialogTitle>
      <DialogContent dividers>
        {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert>}
        {notice && <Alert severity="success" sx={{ mb: 2 }} onClose={() => setNotice('')}>{notice}</Alert>}

        <Alert severity="info" sx={{ mb: 2 }}>
          Add an existing church member here. To register a brand-new person, use Members → Add Member; they will
          then be available in this list.
        </Alert>

        {unitType !== 'group' && joinRequests.length > 0 && (
          <Box sx={{ mb: 2, p: 1.5, border: 1, borderColor: 'warning.main', borderRadius: 2 }}>
            <Typography variant="subtitle2" fontWeight={700} sx={{ mb: 1 }}>
              Pending join requests ({joinRequests.length})
            </Typography>
            <Stack spacing={1}>
              {joinRequests.map((request: any) => (
                <Stack key={request.id} direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems={{ sm: 'center' }} justifyContent="space-between">
                  <Stack direction="row" spacing={1} alignItems="center">
                    <MemberAvatar memberId={request.memberId} firstName={request.firstName} lastName={request.lastName} hasPhoto={request.hasPhoto} size={30} />
                    <Box>
                      <Typography variant="body2" fontWeight={600}>{request.name}</Typography>
                      <Typography variant="caption" color="text.secondary">
                        {[request.membershipId, request.email || request.phone].filter(Boolean).join(' · ')}
                      </Typography>
                    </Box>
                  </Stack>
                  <Stack direction="row" spacing={1}>
                    <Button size="small" variant="contained" color="success" disabled={busy} onClick={() => decideRequest(request.id, 'approve')}>Approve</Button>
                    <Button size="small" variant="outlined" color="error" disabled={busy} onClick={() => decideRequest(request.id, 'reject')}>Reject</Button>
                  </Stack>
                </Stack>
              ))}
            </Stack>
          </Box>
        )}

        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} sx={{ mb: 2 }}>
          <Autocomplete
            multiple
            options={available}
            value={picked}
            onChange={(_e, value) => setPicked(value)}
            getOptionLabel={(o) => `${o.name}${o.membershipId ? ` · ${o.membershipId}` : ''}`}
            isOptionEqualToValue={(a, b) => a.id === b.id}
            sx={{ flex: 1 }}
            renderInput={(params) => (
              <TextField {...params} size="small" label="Find members to add" placeholder="Type a name or member ID" />
            )}
          />
          <Button variant="contained" onClick={add} disabled={busy || !picked.length}>
            {busy ? 'Saving…' : `Add ${picked.length || ''}`.trim()}
          </Button>
        </Stack>

        {loading ? (
          <Box sx={{ py: 4, textAlign: 'center' }}><CircularProgress size={24} /></Box>
        ) : rows.length === 0 ? (
          <Typography color="text.secondary" sx={{ py: 3, textAlign: 'center' }}>
            Nobody has been added to this {unitType === 'group' ? 'group' : unitType} yet.
          </Typography>
        ) : (
          <TableContainer sx={{ border: 1, borderColor: 'divider', borderRadius: 1 }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  {['Member', 'Member ID', 'Contact', 'Role', 'Status', ''].map((h) => (
                    <TableCell key={h} sx={{ fontWeight: 700 }}>{h}</TableCell>
                  ))}
                </TableRow>
              </TableHead>
              <TableBody>
                {rows.map((r) => (
                  <TableRow key={r.id} hover>
                    <TableCell>
                      <Stack direction="row" spacing={1} alignItems="center">
                        <MemberAvatar memberId={r.id} firstName={r.firstName} lastName={r.lastName} hasPhoto={r.hasPhoto} size={30} />
                        <span>{displayName(r)}</span>
                      </Stack>
                    </TableCell>
                    <TableCell>{r.membershipId || '—'}</TableCell>
                    <TableCell>
                      <Typography variant="body2">{r.phone || '—'}</Typography>
                      <Typography variant="caption" color="text.secondary">{r.email || ''}</Typography>
                    </TableCell>
                    <TableCell sx={{ textTransform: 'capitalize' }}>{r.role || 'member'}</TableCell>
                    <TableCell>
                      <Chip
                        size="small"
                        label={r.joinStatus || r.membershipStatus || 'active'}
                        color={(r.membershipStatus && r.membershipStatus !== 'active') ? 'default' : 'success'}
                        variant="outlined"
                      />
                    </TableCell>
                    <TableCell align="right">
                      <Tooltip title="Remove from this unit">
                        <span>
                          <IconButton size="small" color="error" disabled={busy} onClick={() => remove(r)}>
                            <UserMinus size={16} />
                          </IconButton>
                        </span>
                      </Tooltip>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>Close</Button>
      </DialogActions>
    </Dialog>
  );
}
