import { useEffect, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Checkbox,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  FormControlLabel,
  Grid,
  IconButton,
  Menu,
  MenuItem,
  Paper,
  Snackbar,
  Stack,
  Tab,
  Tabs,
  TextField,
  Typography,
} from '@mui/material';
import { CheckCircle2, HandHeart, MessageSquarePlus, MoreVertical, Send, Users } from 'lucide-react';
import {
  memberEngagementService,
  PrayerFeed,
  PrayerRequest,
} from '../../services/memberEngagementService';

type Toast = { open: boolean; message: string; severity: 'success' | 'error' | 'info' };

const CATEGORIES = ['general', 'healing', 'family', 'financial', 'thanksgiving', 'guidance'];

const STATUS_COLORS: Record<string, 'default' | 'info' | 'success' | 'warning'> = {
  open: 'info',
  praying: 'warning',
  answered: 'success',
  closed: 'default',
};

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  } catch {
    return iso;
  }
}

export default function MemberPrayer() {
  const [feed, setFeed] = useState<PrayerFeed>({ mine: [], wall: [] });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState(0);
  const [toast, setToast] = useState<Toast>({ open: false, message: '', severity: 'success' });

  const [request, setRequest] = useState('');
  const [category, setCategory] = useState('general');
  const [isPrivate, setIsPrivate] = useState(false);
  const [anonymous, setAnonymous] = useState(false);

  const [menu, setMenu] = useState<{ anchor: HTMLElement | null; prayer: PrayerRequest | null }>({
    anchor: null,
    prayer: null,
  });
  const [editOpen, setEditOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<PrayerRequest | null>(null);
  const [editForm, setEditForm] = useState({ request: '', category: 'general', isPrivate: false, anonymous: false });

  const [updateOpen, setUpdateOpen] = useState(false);
  const [updateTarget, setUpdateTarget] = useState<PrayerRequest | null>(null);
  const [updateText, setUpdateText] = useState('');

  const notify = (message: string, severity: Toast['severity'] = 'success') =>
    setToast({ open: true, message, severity });

  const load = async () => {
    setLoading(true);
    try {
      const res = await memberEngagementService.getPrayers();
      setFeed(res);
    } catch (e: any) {
      notify(e?.response?.data?.error || 'Failed to load prayer requests', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const handleSubmit = async () => {
    if (!request.trim()) return notify('Please write your prayer request', 'error');
    setBusy(true);
    try {
      await memberEngagementService.submitPrayer({
        request: request.trim(),
        category,
        isPrivate,
        anonymous,
      });
      notify('Your prayer request has been submitted.', 'success');
      setRequest('');
      setIsPrivate(false);
      setAnonymous(false);
      setCategory('general');
      await load();
    } catch (e: any) {
      notify(e?.response?.data?.error || 'Failed to submit prayer request', 'error');
    } finally {
      setBusy(false);
    }
  };

  const openEdit = (prayer: PrayerRequest) => {
    setEditTarget(prayer);
    setEditForm({
      request: prayer.request,
      category: prayer.category || 'general',
      isPrivate: Boolean(prayer.isPrivate),
      anonymous: prayer.requesterName === 'Anonymous',
    });
    setEditOpen(true);
  };

  const saveEdit = async () => {
    if (!editTarget) return;
    if (!editForm.request.trim()) return notify('Please write your prayer request', 'error');
    setBusy(true);
    try {
      await memberEngagementService.editPrayer(editTarget.id, {
        request: editForm.request.trim(),
        category: editForm.category,
        isPrivate: editForm.isPrivate,
        anonymous: editForm.anonymous,
      });
      notify('Prayer request updated.');
      setEditOpen(false);
      setEditTarget(null);
      await load();
    } catch (e: any) {
      notify(e?.response?.data?.error || 'Could not update the prayer request', 'error');
    } finally {
      setBusy(false);
    }
  };

  const deletePrayer = async (prayer: PrayerRequest) => {
    if (!window.confirm('Are you sure you want to delete this prayer request?')) return;
    setBusy(true);
    try {
      await memberEngagementService.deletePrayer(prayer.id);
      notify('Prayer request deleted.', 'info');
      await load();
    } catch (e: any) {
      notify(e?.response?.data?.error || 'Could not delete the prayer request', 'error');
    } finally {
      setBusy(false);
    }
  };

  const markAnswered = async (prayer: PrayerRequest) => {
    setBusy(true);
    try {
      await memberEngagementService.markPrayerAnswered(prayer.id);
      notify('Praise God! Marked as answered.', 'success');
      await load();
    } catch (e: any) {
      notify(e?.response?.data?.error || 'Could not mark this prayer answered', 'error');
    } finally {
      setBusy(false);
    }
  };

  const openUpdate = (prayer: PrayerRequest) => {
    setUpdateTarget(prayer);
    setUpdateText('');
    setUpdateOpen(true);
  };

  const saveUpdate = async () => {
    if (!updateTarget) return;
    if (!updateText.trim()) return notify('Write an update first.', 'error');
    setBusy(true);
    try {
      await memberEngagementService.addPrayerUpdate(updateTarget.id, updateText.trim());
      notify('Update added to your prayer request.');
      setUpdateOpen(false);
      setUpdateTarget(null);
      setUpdateText('');
      await load();
    } catch (e: any) {
      notify(e?.response?.data?.error || 'Could not add the update', 'error');
    } finally {
      setBusy(false);
    }
  };

  const renderCard = (p: PrayerRequest, showName: boolean, mine = false) => {
    const locked = p.status !== 'open';
    const updates = p.updates || [];
    return (
      <Card key={p.id} variant="outlined" sx={{ mb: 2 }}>
        <CardContent>
          <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 1 }}>
            <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
              {showName && (
                <Typography variant="subtitle2" fontWeight={700}>
                  {p.requesterName}
                </Typography>
              )}
              <Chip size="small" label={p.category} />
            </Stack>
            <Stack direction="row" spacing={0.5} alignItems="center">
              <Chip size="small" color={STATUS_COLORS[p.status] || 'default'} label={p.status} sx={{ textTransform: 'capitalize' }} />
              {mine && (
                <IconButton
                  size="small"
                  aria-label="Prayer request actions"
                  onClick={(e) => setMenu({ anchor: e.currentTarget, prayer: p })}
                >
                  <MoreVertical size={18} />
                </IconButton>
              )}
            </Stack>
          </Stack>

          <Typography variant="body1" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{p.request}</Typography>
          <Typography variant="caption" color="text.secondary">
            {formatDate(p.createdAt)}
          </Typography>

          {mine && locked && p.status === 'praying' && (
            <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1 }}>
              Locked while the pastor is praying. You can still add an update below.
            </Typography>
          )}
          {mine && p.status === 'answered' && (
            <Typography variant="caption" color="success.main" display="block" sx={{ mt: 1, fontWeight: 700 }}>
              Answered — praise God!
            </Typography>
          )}

          {updates.length > 0 && (
            <Box sx={{ mt: 1.5 }}>
              <Typography variant="caption" fontWeight={700} color="text.secondary">Updates</Typography>
              <Stack spacing={1} sx={{ mt: 0.5 }}>
                {updates.map((u) => (
                  <Paper key={u.id} variant="outlined" sx={{ p: 1, bgcolor: 'action.hover' }}>
                    <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{u.body}</Typography>
                    <Typography variant="caption" color="text.secondary">
                      {formatDate(u.createdAt)}
                    </Typography>
                  </Paper>
                ))}
              </Stack>
            </Box>
          )}

          {mine && (
            <Stack direction="row" spacing={1} sx={{ mt: 1.5 }} flexWrap="wrap" useFlexGap>
              <Button
                size="small"
                variant="outlined"
                startIcon={<MessageSquarePlus size={15} />}
                onClick={() => openUpdate(p)}
                disabled={busy}
              >
                Add update
              </Button>
              {(p.status === 'open' || p.status === 'praying') && (
                <Button
                  size="small"
                  variant="outlined"
                  color="success"
                  startIcon={<CheckCircle2 size={15} />}
                  disabled={busy}
                  onClick={() => markAnswered(p)}
                >
                  Mark answered
                </Button>
              )}
            </Stack>
          )}
        </CardContent>
      </Card>
    );
  };

  return (
    <Box>
      <Box sx={{ mb: 3 }}>
        <Typography variant="h4" fontWeight={700}>
          Prayer Requests
        </Typography>
        <Typography variant="body2" color="text.secondary">
          Share your needs and join others in prayer.
        </Typography>
      </Box>

      <Grid container spacing={3}>
        <Grid size={{ xs: 12, md: 5 }}>
          <Paper sx={{ p: 3 }}>
            <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 2 }}>
              <HandHeart size={20} />
              <Typography variant="h6">Submit a request</Typography>
            </Stack>
            <TextField
              fullWidth
              multiline
              minRows={4}
              label="Your prayer request"
              value={request}
              onChange={(e) => setRequest(e.target.value)}
              sx={{ mb: 2 }}
            />
            <TextField
              select
              fullWidth
              label="Category"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              sx={{ mb: 1 }}
            >
              {CATEGORIES.map((c) => (
                <MenuItem key={c} value={c} sx={{ textTransform: 'capitalize' }}>
                  {c}
                </MenuItem>
              ))}
            </TextField>
            <FormControlLabel
              control={<Checkbox checked={isPrivate} onChange={(e) => setIsPrivate(e.target.checked)} />}
              label="Keep private (pastoral team only)"
            />
            <FormControlLabel
              control={<Checkbox checked={anonymous} onChange={(e) => setAnonymous(e.target.checked)} />}
              label="Post anonymously"
            />
            <Divider sx={{ my: 2 }} />
            <Button
              fullWidth
              variant="contained"
              startIcon={<Send size={16} />}
              disabled={busy || !request.trim()}
              onClick={handleSubmit}
            >
              {busy ? 'Submitting…' : 'Submit request'}
            </Button>
          </Paper>
        </Grid>

        <Grid size={{ xs: 12, md: 7 }}>
          <Paper sx={{ p: 3 }}>
            <Tabs value={tab} onChange={(_, v) => setTab(v)} sx={{ mb: 2 }}>
              <Tab label={`My Requests (${feed.mine.length})`} />
              <Tab icon={<Users size={16} />} iconPosition="start" label="Prayer Wall" />
            </Tabs>
            {loading ? (
              <Box sx={{ display: 'flex', justifyContent: 'center', p: 4 }}>
                <CircularProgress />
              </Box>
            ) : tab === 0 ? (
              feed.mine.length === 0 ? (
                <Typography color="text.secondary">You have not submitted any prayer requests yet.</Typography>
              ) : (
                feed.mine.map((p) => renderCard(p, false, true))
              )
            ) : feed.wall.length === 0 ? (
              <Typography color="text.secondary">No public prayer requests right now.</Typography>
            ) : (
              feed.wall.map((p) => renderCard(p, true, false))
            )}
          </Paper>
        </Grid>
      </Grid>

      {/* ⋮ menu for the member's own request */}
      <Menu
        anchorEl={menu.anchor}
        open={Boolean(menu.anchor)}
        onClose={() => setMenu({ anchor: null, prayer: null })}
      >
        <MenuItem
          disabled={!menu.prayer || menu.prayer.status !== 'open' || busy}
          onClick={() => { const p = menu.prayer!; setMenu({ anchor: null, prayer: null }); openEdit(p); }}
        >
          Edit {menu.prayer && menu.prayer.status !== 'open' ? '(locked)' : ''}
        </MenuItem>
        <MenuItem
          disabled={!menu.prayer || menu.prayer.status !== 'open' || busy}
          onClick={() => { const p = menu.prayer!; setMenu({ anchor: null, prayer: null }); void deletePrayer(p); }}
          sx={{ color: 'error.main' }}
        >
          Delete
        </MenuItem>
        {menu.prayer && (menu.prayer.status === 'open' || menu.prayer.status === 'praying') && (
          <MenuItem onClick={() => { const p = menu.prayer!; setMenu({ anchor: null, prayer: null }); void markAnswered(p); }}>
            Mark as Answered
          </MenuItem>
        )}
        <MenuItem onClick={() => { const p = menu.prayer!; setMenu({ anchor: null, prayer: null }); openUpdate(p); }}>
          Add Update
        </MenuItem>
      </Menu>

      {/* Edit (only while Open) */}
      <Dialog open={editOpen} onClose={() => { if (!busy) setEditOpen(false); }} fullWidth maxWidth="sm">
        <DialogTitle>Edit prayer request</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <Alert severity="info">You can edit the original request only while it is still Open. Once the pastor begins praying, it locks — add an update instead.</Alert>
            <TextField
              label="Prayer request"
              fullWidth
              required
              multiline
              minRows={4}
              value={editForm.request}
              onChange={(e) => setEditForm((f) => ({ ...f, request: e.target.value }))}
            />
            <TextField
              select
              label="Category"
              fullWidth
              value={editForm.category}
              onChange={(e) => setEditForm((f) => ({ ...f, category: e.target.value }))}
            >
              {CATEGORIES.map((c) => (
                <MenuItem key={c} value={c} sx={{ textTransform: 'capitalize' }}>{c}</MenuItem>
              ))}
            </TextField>
            <FormControlLabel
              control={<Checkbox checked={editForm.isPrivate} onChange={(e) => setEditForm((f) => ({ ...f, isPrivate: e.target.checked }))} />}
              label="Keep private (pastoral team only)"
            />
            <FormControlLabel
              control={<Checkbox checked={editForm.anonymous} onChange={(e) => setEditForm((f) => ({ ...f, anonymous: e.target.checked }))} />}
              label="Post anonymously"
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button disabled={busy} onClick={() => setEditOpen(false)}>Cancel</Button>
          <Button variant="contained" disabled={busy} onClick={saveEdit}>{busy ? 'Saving…' : 'Save changes'}</Button>
        </DialogActions>
      </Dialog>

      {/* Add update (anytime) */}
      <Dialog open={updateOpen} onClose={() => { if (!busy) setUpdateOpen(false); }} fullWidth maxWidth="sm">
        <DialogTitle>Add an update</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <Alert severity="info">This stays attached to the same prayer request. Use it to correct a detail, report progress, or share praise.</Alert>
            {updateTarget && <Typography variant="body2" color="text.secondary">{updateTarget.request}</Typography>}
            <TextField
              label="Update"
              fullWidth
              required
              multiline
              minRows={3}
              value={updateText}
              onChange={(e) => setUpdateText(e.target.value)}
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button disabled={busy} onClick={() => setUpdateOpen(false)}>Cancel</Button>
          <Button variant="contained" disabled={busy || !updateText.trim()} onClick={saveUpdate}>{busy ? 'Saving…' : 'Add update'}</Button>
        </DialogActions>
      </Dialog>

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
