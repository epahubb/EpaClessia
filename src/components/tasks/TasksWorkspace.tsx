import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Autocomplete,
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
  Divider,
  FormControl,
  IconButton,
  InputLabel,
  Menu,
  MenuItem,
  Paper,
  Select,
  Snackbar,
  Stack,
  Tab,
  Tabs,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import {
  AlertTriangle,
  CheckSquare,
  Clock,
  Flag,
  Lock,
  MoreVertical,
  Plus,
  RefreshCw,
  Send,
  User,
} from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import tasksService, {
  AssignableMember,
  TaskMinistry,
  TaskTab,
  WorkspaceTask,
} from '../../services/tasksService';

type Toast = { open: boolean; message: string; severity: 'success' | 'error' | 'info' };

const STATUS_META: Record<string, { label: string; color: any }> = {
  todo: { label: 'To do', color: 'default' },
  in_progress: { label: 'In progress', color: 'warning' },
  done: { label: 'Done', color: 'success' },
};
const PRIORITY_META: Record<string, { label: string; color: any }> = {
  low: { label: 'Low', color: 'info' },
  medium: { label: 'Medium', color: 'warning' },
  high: { label: 'High', color: 'error' },
};

const shortDate = (value?: string | null) =>
  value ? new Date(value).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
const shortDateTime = (value?: string | null) => (value ? new Date(value).toLocaleString() : '');

/** A date input is a calendar day; the task stays due until the end of that day. */
const endOfLocalDayIso = (date: string): string | null => {
  if (!date) return null;
  const d = new Date(`${date}T23:59:59`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const dateInputValue = (iso?: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const emptyTaskForm = {
  ministryId: '',
  title: '',
  description: '',
  assigneeMemberId: '',
  priority: 'medium',
  dueDate: '',
};

export default function TasksWorkspace() {
  const { user, currentContext } = useAuth();
  const role = String(currentContext?.role || user?.role || '');
  const defaultTabForRole = (value: string): TaskTab => (value === 'PASTOR' ? 'assigned_by_me' : 'assigned_to_me');
  const [searchParams, setSearchParams] = useSearchParams();
  const [ministries, setMinistries] = useState<TaskMinistry[]>([]);
  const [ministryFilter, setMinistryFilter] = useState(
    () => new URLSearchParams(window.location.search).get('ministryId') || '',
  );
  const [tab, setTab] = useState<TaskTab>(() => defaultTabForRole(role));
  const [tasks, setTasks] = useState<WorkspaceTask[]>([]);
  const [counts, setCounts] = useState({ assignedToMe: 0, assignedByMe: 0, overdue: 0 });
  const [canCreate, setCanCreate] = useState(false);
  const [loading, setLoading] = useState(true);
  const [toast, setToast] = useState<Toast>({ open: false, message: '', severity: 'success' });

  const notify = (message: string, severity: Toast['severity'] = 'success') =>
    setToast({ open: true, message, severity });

  // Card menu
  const [menu, setMenu] = useState<{ anchor: HTMLElement | null; task: WorkspaceTask | null }>({
    anchor: null,
    task: null,
  });

  // Create / edit dialog
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<WorkspaceTask | null>(null);
  const [form, setForm] = useState<any>(emptyTaskForm);
  const [memberOptions, setMemberOptions] = useState<AssignableMember[]>([]);
  const [membersLoading, setMembersLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  // Reassign dialog
  const [reassignOpen, setReassignOpen] = useState(false);
  const [reassignTask, setReassignTask] = useState<WorkspaceTask | null>(null);
  const [reassignOptions, setReassignOptions] = useState<AssignableMember[]>([]);
  const [reassignMemberId, setReassignMemberId] = useState('');

  // Detail / work dialog
  const [detailId, setDetailId] = useState<string | null>(null);
  const [detail, setDetail] = useState<WorkspaceTask | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [workStatus, setWorkStatus] = useState('todo');
  const [workReport, setWorkReport] = useState('');
  const [commentText, setCommentText] = useState('');

  useEffect(() => {
    tasksService.getMinistries().then(setMinistries).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (role === 'PASTOR' && tab === 'assigned_to_me') setTab('assigned_by_me');
    if ((role === 'MEMBER' || role === 'GROUP_LEADER') && tab === 'assigned_by_me') setTab('assigned_to_me');
  }, [role, tab]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await tasksService.list({ tab, ministryId: ministryFilter || undefined });
      setTasks(res.data || []);
      setCounts(res.counts || { assignedToMe: 0, assignedByMe: 0, overdue: 0 });
      setCanCreate(Boolean(res.canCreate));
    } catch (e: any) {
      notify(e?.friendlyMessage || 'Could not load tasks.', 'error');
    } finally {
      setLoading(false);
    }
  }, [tab, ministryFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  const closeDetail = useCallback(() => {
    setDetailId(null);
    setDetail(null);
    if (searchParams.get('task')) {
      const next = new URLSearchParams(searchParams);
      next.delete('task');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const openDetail = useCallback(
    async (id: string, syncUrl = true) => {
      setDetailId(id);
      setDetail(null);
      setDetailLoading(true);
      if (syncUrl) {
        const next = new URLSearchParams(searchParams);
        next.set('task', id);
        setSearchParams(next, { replace: true });
      }
      try {
        const data = await tasksService.get(id);
        setDetail(data);
        setWorkStatus(data.status || 'todo');
        setWorkReport(data.report || '');
        setCommentText('');
      } catch (e: any) {
        notify(e?.friendlyMessage || 'Could not open this task.', 'error');
        setDetailId(null);
      } finally {
        setDetailLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [searchParams, setSearchParams],
  );

  // A push notification opens /member/tasks?task=<id> directly.
  useEffect(() => {
    const wanted = searchParams.get('task');
    if (wanted && wanted !== detailId) void openDetail(wanted, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  const loadMembers = async (ministryId: string) => {
    if (!ministryId) {
      setMemberOptions([]);
      return;
    }
    setMembersLoading(true);
    try {
      setMemberOptions(await tasksService.getAssignableMembers(ministryId));
    } catch (e: any) {
      setMemberOptions([]);
      notify(e?.friendlyMessage || 'Could not load members for this ministry.', 'error');
    } finally {
      setMembersLoading(false);
    }
  };

  const openCreate = () => {
    const defaultMinistry = ministryFilter || ministries[0]?.id || '';
    setEditing(null);
    setForm({ ...emptyTaskForm, ministryId: defaultMinistry });
    setMemberOptions([]);
    if (defaultMinistry) void loadMembers(defaultMinistry);
    setFormOpen(true);
  };

  const openEdit = (task: WorkspaceTask) => {
    setEditing(task);
    setForm({
      ministryId: task.ministryId,
      title: task.title || '',
      description: task.description || '',
      assigneeMemberId: task.assigneeMemberId || '',
      priority: task.priority || 'medium',
      dueDate: dateInputValue(task.dueDate),
    });
    setMemberOptions([]);
    if (task.ministryId) void loadMembers(task.ministryId);
    setFormOpen(true);
  };

  const assigneeChoices = useMemo<AssignableMember[]>(() => {
    if (!editing?.assigneeMemberId || memberOptions.some((m) => m.id === editing.assigneeMemberId)) {
      return memberOptions;
    }
    return [
      {
        id: editing.assigneeMemberId,
        name: editing.assigneeName || 'Current assignee',
        hasAccount: true,
      },
      ...memberOptions,
    ];
  }, [editing, memberOptions]);

  const saveTask = async () => {
    if (!form.ministryId) return notify('Choose the ministry this task belongs to.', 'error');
    if (!String(form.title || '').trim()) return notify('Task title is required.', 'error');
    if (!form.assigneeMemberId) return notify('Select an assignee from the member list.', 'error');
    setSaving(true);
    try {
      const payload = {
        ministryId: form.ministryId,
        title: String(form.title).trim(),
        description: String(form.description || '').trim() || undefined,
        assigneeMemberId: form.assigneeMemberId,
        priority: form.priority || 'medium',
        dueDate: endOfLocalDayIso(form.dueDate),
      };
      if (editing) {
        await tasksService.update(editing.id, payload);
        notify('Task updated.');
      } else {
        await tasksService.create(payload);
        notify('Task created and assigned.');
      }
      setFormOpen(false);
      setEditing(null);
      await load();
      if (detailId && editing && detailId === editing.id) await openDetail(detailId, false);
    } catch (e: any) {
      notify(e?.response?.data?.error || e?.friendlyMessage || 'Could not save this task.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const openReassign = async (task: WorkspaceTask) => {
    setReassignTask(task);
    setReassignMemberId(task.assigneeMemberId || '');
    setReassignOptions([]);
    setReassignOpen(true);
    try {
      const list = await tasksService.getAssignableMembers(task.ministryId);
      setReassignOptions(list);
    } catch (e: any) {
      notify(e?.friendlyMessage || 'Could not load the member list.', 'error');
      setReassignOpen(false);
    }
  };

  const saveReassign = async () => {
    if (!reassignTask || !reassignMemberId) return notify('Choose the new assignee.', 'error');
    setSaving(true);
    try {
      await tasksService.update(reassignTask.id, { assigneeMemberId: reassignMemberId });
      notify('Task reassigned.');
      setReassignOpen(false);
      setReassignTask(null);
      await load();
      if (detailId === reassignTask.id) await openDetail(reassignTask.id, false);
    } catch (e: any) {
      notify(e?.response?.data?.error || e?.friendlyMessage || 'Could not reassign this task.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const deleteTask = async (task: WorkspaceTask) => {
    if (!window.confirm('Are you sure you want to delete this task?')) return;
    try {
      await tasksService.remove(task.id);
      notify('Task deleted.');
      if (detailId === task.id) closeDetail();
      await load();
    } catch (e: any) {
      notify(e?.response?.data?.error || e?.friendlyMessage || 'Could not delete this task.', 'error');
    }
  };

  const reopenTask = async (task: WorkspaceTask) => {
    setSaving(true);
    try {
      await tasksService.update(task.id, { status: 'in_progress' });
      notify('Task reopened.');
      await load();
      if (detailId === task.id) await openDetail(task.id, false);
    } catch (e: any) {
      notify(e?.response?.data?.error || e?.friendlyMessage || 'Could not reopen this task.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const saveWork = async () => {
    if (!detail) return;
    setSaving(true);
    try {
      await tasksService.update(detail.id, { status: workStatus, report: workReport });
      notify(workStatus === 'done' ? 'Task marked done and locked.' : 'Task updated.');
      await load();
      await openDetail(detail.id, false);
    } catch (e: any) {
      notify(e?.response?.data?.error || e?.friendlyMessage || 'Could not update this task.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const postComment = async () => {
    if (!detail || !commentText.trim()) return;
    setSaving(true);
    try {
      await tasksService.addComment(detail.id, commentText.trim());
      setCommentText('');
      await openDetail(detail.id, false);
      await load();
    } catch (e: any) {
      notify(e?.response?.data?.error || e?.friendlyMessage || 'Could not add this comment.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const assigneeOnlyRole = role === 'MEMBER' || role === 'GROUP_LEADER';
  const tabDefs: Array<{ key: TaskTab; label: string; count: number }> = [
    ...(role === 'PASTOR' ? [] : [{ key: 'assigned_to_me' as TaskTab, label: 'Assigned to Me', count: counts.assignedToMe }]),
    ...(assigneeOnlyRole ? [] : [{ key: 'assigned_by_me' as TaskTab, label: 'Assigned by Me', count: counts.assignedByMe }]),
    { key: 'overdue', label: 'Overdue', count: counts.overdue },
  ];
  const assignedToMeTab = tab === 'assigned_to_me';
  const showCardMenu = !assignedToMeTab && !assigneeOnlyRole;
  const showSingleWorkButton = assignedToMeTab || assigneeOnlyRole;

  return (
    <Box>
      <Box sx={{ mb: 3, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 2 }}>
        <Box>
          <Typography variant="h4" fontWeight={800} sx={{ letterSpacing: '-0.5px' }}>Tasks</Typography>
          <Typography variant="body2" color="color.secondary" sx={{ color: 'text.secondary' }}>
            Assign work to a member, track status and keep leaders informed with reports and comments.
          </Typography>
        </Box>
        <Stack direction="row" spacing={1.5} alignItems="center" flexWrap="wrap" useFlexGap>
          {ministries.length > 0 && (
            <TextField
              select
              size="small"
              label="Ministry"
              value={ministryFilter}
              onChange={(e) => setMinistryFilter(e.target.value)}
              sx={{ minWidth: 220 }}
              slotProps={{ inputLabel: { shrink: true } }}
              SelectProps={{ MenuProps: { PaperProps: { sx: { maxHeight: 360 } } } }}
            >
              <MenuItem value="">All ministries</MenuItem>
              {ministries.map((m) => (
                <MenuItem key={m.id} value={m.id}>{m.name}</MenuItem>
              ))}
            </TextField>
          )}
          <Button variant="outlined" startIcon={<RefreshCw size={16} />} onClick={() => load()}>Refresh</Button>
          {canCreate && (
            <Button variant="contained" startIcon={<Plus size={18} />} onClick={openCreate} disabled={!ministries.length}>
              New task
            </Button>
          )}
        </Stack>
      </Box>

      <Paper sx={{ mb: 3, borderRadius: 2 }} variant="outlined">
        <Tabs value={tab} onChange={(_, value) => setTab(value)} variant="scrollable" scrollButtons="auto">
          {tabDefs.map((t) => (
            <Tab
              key={t.key}
              value={t.key}
              label={
                <Stack direction="row" spacing={1} alignItems="center">
                  <span>{t.label}</span>
                  <Chip
                    size="small"
                    label={t.count}
                    color={t.key === 'overdue' && t.count > 0 ? 'error' : 'default'}
                    variant={t.key === tab ? 'filled' : 'outlined'}
                  />
                </Stack>
              }
            />
          ))}
        </Tabs>
      </Paper>

      {loading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', p: 6 }}><CircularProgress /></Box>
      ) : tasks.length === 0 ? (
        <Paper variant="outlined" sx={{ p: 5, textAlign: 'center', borderRadius: 2 }}>
          <CheckSquare size={32} style={{ opacity: 0.35 }} />
          <Typography color="text.secondary" sx={{ mt: 1 }}>
            {tab === 'assigned_to_me'
              ? 'No tasks are assigned to you.'
              : tab === 'assigned_by_me'
                ? 'You have not assigned any tasks yet.'
                : 'No overdue tasks. Everything is on track.'}
          </Typography>
        </Paper>
      ) : (
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: 'repeat(2, minmax(0, 1fr))' }, gap: 2 }}>
          {tasks.map((task) => {
            const sMeta = STATUS_META[task.status] || STATUS_META.todo;
            const pMeta = PRIORITY_META[task.priority] || PRIORITY_META.medium;
            return (
              <Card key={task.id} variant="outlined" sx={{ borderRadius: 2, borderColor: task.isOverdue ? 'error.light' : undefined }}>
                <CardContent>
                  <Stack direction="row" justifyContent="space-between" alignItems="flex-start" spacing={1}>
                    <Box sx={{ minWidth: 0 }}>
                      <Typography fontWeight={700} sx={{ overflowWrap: 'anywhere' }}>{task.title}</Typography>
                      <Typography variant="caption" color="text.secondary">
                        {task.ministryName || 'Ministry'} · Created by {task.createdByName || 'Church account'}
                      </Typography>
                    </Box>
                    <Stack direction="row" spacing={0.5} alignItems="center">
                      <Chip size="small" icon={<Flag size={12} />} label={pMeta.label} color={pMeta.color} variant="outlined" />
                      {showCardMenu && (
                        <Tooltip title="Task actions">
                          <IconButton size="small" aria-label="Task actions" onClick={(e) => setMenu({ anchor: e.currentTarget, task })}>
                            <MoreVertical size={18} />
                          </IconButton>
                        </Tooltip>
                      )}
                    </Stack>
                  </Stack>

                  {task.description && (
                    <Typography variant="body2" color="text.secondary" sx={{ mt: 1, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                      {task.description}
                    </Typography>
                  )}

                  <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap" alignItems="center" sx={{ mt: 1.5 }}>
                    <Chip size="small" label={sMeta.label} color={sMeta.color} />
                    {task.locked && <Chip size="small" icon={<Lock size={12} />} label="Locked" variant="outlined" />}
                    {task.assigneeName && <Chip size="small" icon={<User size={12} />} label={task.assigneeName} variant="outlined" />}
                    {task.dueDate && (
                      task.isOverdue ? (
                        <Chip
                          size="small"
                          icon={<AlertTriangle size={12} />}
                          label={`Overdue · ${shortDate(task.dueDate)}`}
                          color="error"
                          sx={{ fontWeight: 700 }}
                        />
                      ) : (
                        <Chip size="small" icon={<Clock size={12} />} label={`Due ${shortDate(task.dueDate)}`} variant="outlined" />
                      )
                    )}
                  </Stack>

                  {task.isOverdue && (
                    <Typography variant="caption" color="error" fontWeight={700} display="block" sx={{ mt: 1 }}>
                      Overdue — was due {shortDate(task.dueDate)}. Follow up with {task.assigneeName || 'the assignee'}.
                    </Typography>
                  )}

                  <Stack direction="row" spacing={1} sx={{ mt: 2 }}>
                    {showSingleWorkButton ? (
                      <Button size="small" variant="contained" onClick={() => openDetail(task.id)}>
                        Update status &amp; report
                      </Button>
                    ) : (
                      <Button size="small" variant="outlined" onClick={() => openDetail(task.id)}>Open</Button>
                    )}
                  </Stack>
                </CardContent>
              </Card>
            );
          })}
        </Box>
      )}

      {/* Task card / detail actions menu */}
      <Menu
        anchorEl={menu.anchor}
        open={Boolean(menu.anchor)}
        onClose={() => setMenu({ anchor: null, task: null })}
      >
        {menu.task && [
          <MenuItem key="view" onClick={() => { const t = menu.task!; setMenu({ anchor: null, task: null }); void openDetail(t.id); }}>
            View
          </MenuItem>,
          menu.task.canEdit ? (
            <MenuItem key="edit" onClick={() => { const t = menu.task!; setMenu({ anchor: null, task: null }); openEdit(t); }}>
              Edit
            </MenuItem>
          ) : null,
          menu.task.canReassign ? (
            <MenuItem key="reassign" onClick={() => { const t = menu.task!; setMenu({ anchor: null, task: null }); void openReassign(t); }}>
              Reassign
            </MenuItem>
          ) : null,
          menu.task.canReopen ? (
            <MenuItem key="reopen" onClick={() => { const t = menu.task!; setMenu({ anchor: null, task: null }); void reopenTask(t); }}>
              Reopen task
            </MenuItem>
          ) : null,
          menu.task.canDelete ? (
            <MenuItem key="delete" sx={{ color: 'error.main' }} onClick={() => { const t = menu.task!; setMenu({ anchor: null, task: null }); void deleteTask(t); }}>
              Delete
            </MenuItem>
          ) : null,
        ]}
      </Menu>

      {/* Create / edit task */}
      <Dialog open={formOpen} onClose={() => { if (!saving) { setFormOpen(false); setEditing(null); } }} fullWidth maxWidth="sm">
        <DialogTitle>{editing ? 'Edit task' : 'New task'}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <TextField
              select
              label="Ministry"
              fullWidth
              value={form.ministryId}
              slotProps={{ inputLabel: { shrink: true } }}
              onChange={(e) => {
                const ministryId = e.target.value;
                setForm((f: any) => ({ ...f, ministryId, assigneeMemberId: '' }));
                void loadMembers(ministryId);
              }}
            >
              <MenuItem value="">Choose a ministry…</MenuItem>
              {ministries.map((m) => <MenuItem key={m.id} value={m.id}>{m.name}</MenuItem>)}
            </TextField>
            <TextField
              label="Title"
              fullWidth
              required
              value={form.title}
              onChange={(e) => setForm((f: any) => ({ ...f, title: e.target.value }))}
            />
            <TextField
              label="Description"
              fullWidth
              multiline
              minRows={3}
              value={form.description}
              onChange={(e) => setForm((f: any) => ({ ...f, description: e.target.value }))}
            />
            <Autocomplete
              options={assigneeChoices}
              loading={membersLoading}
              value={assigneeChoices.find((m) => m.id === form.assigneeMemberId) || null}
              onChange={(_, value) => setForm((f: any) => ({ ...f, assigneeMemberId: value?.id || '' }))}
              getOptionLabel={(o) => `${o.name}${o.membershipId ? ` · ${o.membershipId}` : ''}${o.hasAccount ? '' : ' · no portal login'}`}
              getOptionDisabled={(o) => !o.hasAccount}
              isOptionEqualToValue={(a, b) => a.id === b.id}
              noOptionsText={form.ministryId ? 'No members in this ministry' : 'Choose a ministry first'}
              renderInput={(params) => (
                <TextField
                  {...params}
                  label="Assignee (member)"
                  required
                  helperText="Pick a member — names are never typed manually. Only members with a portal login can be assigned so they see the task in their own account."
                  InputProps={{
                    ...params.InputProps,
                    endAdornment: (
                      <>
                        {membersLoading ? <CircularProgress size={16} /> : null}
                        {params.InputProps.endAdornment}
                      </>
                    ),
                  }}
                />
              )}
            />
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
              <FormControl fullWidth size="small">
                <InputLabel>Priority</InputLabel>
                <Select label="Priority" value={form.priority} onChange={(e) => setForm((f: any) => ({ ...f, priority: e.target.value }))}>
                  <MenuItem value="low">Low</MenuItem>
                  <MenuItem value="medium">Medium</MenuItem>
                  <MenuItem value="high">High</MenuItem>
                </Select>
              </FormControl>
              <TextField
                fullWidth
                type="date"
                label="Due date"
                InputLabelProps={{ shrink: true }}
                value={form.dueDate}
                onChange={(e) => setForm((f: any) => ({ ...f, dueDate: e.target.value }))}
              />
            </Stack>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button disabled={saving} onClick={() => { setFormOpen(false); setEditing(null); }}>Cancel</Button>
          <Button variant="contained" disabled={saving} onClick={saveTask}>{saving ? 'Saving…' : editing ? 'Save changes' : 'Create task'}</Button>
        </DialogActions>
      </Dialog>

      {/* Reassign */}
      <Dialog open={reassignOpen} onClose={() => { if (!saving) setReassignOpen(false); }} fullWidth maxWidth="xs">
        <DialogTitle>Reassign task</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <Typography variant="body2" color="text.secondary">
              {reassignTask?.title}
            </Typography>
            <Autocomplete
              options={reassignOptions}
              value={reassignOptions.find((m) => m.id === reassignMemberId) || null}
              onChange={(_, value) => setReassignMemberId(value?.id || '')}
              getOptionLabel={(o) => `${o.name}${o.membershipId ? ` · ${o.membershipId}` : ''}${o.hasAccount ? '' : ' · no portal login'}`}
              getOptionDisabled={(o) => !o.hasAccount}
              isOptionEqualToValue={(a, b) => a.id === b.id}
              renderInput={(params) => <TextField {...params} label="New assignee" required helperText="The new assignee receives a push notification." />}
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button disabled={saving} onClick={() => setReassignOpen(false)}>Cancel</Button>
          <Button variant="contained" disabled={saving || !reassignMemberId} onClick={saveReassign}>{saving ? 'Saving…' : 'Reassign'}</Button>
        </DialogActions>
      </Dialog>

      {/* Task detail + work */}
      <Dialog open={Boolean(detailId)} onClose={closeDetail} fullWidth maxWidth="md">
        <DialogTitle sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 2 }}>
          <span>{detail?.title || 'Task'}</span>
          {detail && (
            <Stack direction="row" spacing={1} alignItems="center">
              {detail.isOverdue && <Chip size="small" color="error" icon={<AlertTriangle size={12} />} label="Overdue" />}
              {detail.locked && <Chip size="small" icon={<Lock size={12} />} label="Locked" variant="outlined" />}
            </Stack>
          )}
        </DialogTitle>
        <DialogContent dividers>
          {detailLoading || !detail ? (
            <Box sx={{ py: 6, display: 'flex', justifyContent: 'center' }}><CircularProgress /></Box>
          ) : (
            <Stack spacing={2}>
              <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap">
                <Chip size="small" label={(STATUS_META[detail.status] || STATUS_META.todo).label} color={(STATUS_META[detail.status] || STATUS_META.todo).color} />
                <Chip size="small" variant="outlined" label={`Priority: ${detail.priority}`} />
                <Chip size="small" variant="outlined" label={detail.ministryName || 'Ministry'} />
                {detail.assigneeName && <Chip size="small" variant="outlined" label={`Assignee: ${detail.assigneeName}`} />}
                {detail.dueDate && (
                  <Chip
                    size="small"
                    icon={detail.isOverdue ? <AlertTriangle size={12} /> : <Clock size={12} />}
                    label={detail.isOverdue ? `Overdue · due ${shortDate(detail.dueDate)}` : `Due ${shortDate(detail.dueDate)}`}
                    color={detail.isOverdue ? 'error' : 'default'}
                    variant={detail.isOverdue ? 'filled' : 'outlined'}
                    sx={{ fontWeight: detail.isOverdue ? 700 : 500 }}
                  />
                )}
              </Stack>

              {detail.description && (
                <Box>
                  <Typography variant="subtitle2" fontWeight={700}>Details</Typography>
                  <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{detail.description}</Typography>
                </Box>
              )}
              <Typography variant="caption" color="text.secondary">
                Created by {detail.createdByName || 'Church account'} · {shortDateTime(detail.createdAt)}
                {detail.completedAt ? ` · Completed ${shortDateTime(detail.completedAt)}` : ''}
              </Typography>

              {detail.report && (
                <Box>
                  <Typography variant="subtitle2" fontWeight={700}>Assignee report</Typography>
                  <Paper variant="outlined" sx={{ p: 1.5, mt: 0.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                    {detail.report}
                  </Paper>
                </Box>
              )}

              {detail.isAssignee && !detail.locked && (
                <Paper variant="outlined" sx={{ p: 2 }}>
                  <Typography variant="subtitle2" fontWeight={700} sx={{ mb: 1 }}>Update your task</Typography>
                  <Stack spacing={1.5}>
                    <TextField
                      select
                      size="small"
                      label="Status"
                      value={workStatus}
                      onChange={(e) => setWorkStatus(e.target.value)}
                      sx={{ maxWidth: 240 }}
                    >
                      <MenuItem value="todo">To do</MenuItem>
                      <MenuItem value="in_progress">In progress</MenuItem>
                      <MenuItem value="done">Done</MenuItem>
                    </TextField>
                    <TextField
                      label="Report / progress note"
                      multiline
                      minRows={3}
                      fullWidth
                      value={workReport}
                      onChange={(e) => setWorkReport(e.target.value)}
                      helperText={workStatus === 'done' ? 'Marking Done locks this task. Your leader can reopen it if more work is needed.' : 'The leader can read this report.'}
                    />
                    <Box>
                      <Button variant="contained" disabled={saving} onClick={saveWork}>{saving ? 'Saving…' : 'Save status & report'}</Button>
                    </Box>
                  </Stack>
                </Paper>
              )}

              {detail.canReopen && (
                <Alert severity="info" action={
                  <Button color="inherit" size="small" disabled={saving} onClick={() => reopenTask(detail)}>Reopen task</Button>
                }>
                  This task is complete and locked. Reopen it before editing, reassigning or deleting.
                </Alert>
              )}

              <Divider />
              <Box>
                <Typography variant="subtitle2" fontWeight={700} sx={{ mb: 1 }}>Comments</Typography>
                {(detail.comments || []).length === 0 ? (
                  <Typography variant="body2" color="text.secondary">No comments yet.</Typography>
                ) : (
                  <Stack spacing={1}>
                    {(detail.comments || []).map((c) => (
                      <Paper key={c.id} variant="outlined" sx={{ p: 1.5 }}>
                        <Typography variant="caption" color="text.secondary">
                          {c.authorName || 'Member'} · {shortDateTime(c.createdAt)}
                        </Typography>
                        <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{c.body}</Typography>
                      </Paper>
                    ))}
                  </Stack>
                )}
                {detail.canComment && !detail.locked && (
                  <Stack direction="row" spacing={1} sx={{ mt: 1.5 }}>
                    <TextField
                      fullWidth
                      size="small"
                      label="Add a comment"
                      value={commentText}
                      onChange={(e) => setCommentText(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void postComment(); } }}
                    />
                    <Button variant="contained" startIcon={<Send size={16} />} disabled={saving || !commentText.trim()} onClick={postComment}>
                      Send
                    </Button>
                  </Stack>
                )}
              </Box>
            </Stack>
          )}
        </DialogContent>
        <DialogActions>
          {detail && detail.canEdit && (
            <Button onClick={() => { openEdit(detail); }}>Edit</Button>
          )}
          {detail && detail.canReassign && (
            <Button onClick={() => openReassign(detail)}>Reassign</Button>
          )}
          {detail && detail.canDelete && (
            <Button color="error" onClick={() => deleteTask(detail)}>Delete</Button>
          )}
          <Button onClick={closeDetail}>Close</Button>
        </DialogActions>
      </Dialog>

      <Snackbar
        open={toast.open}
        autoHideDuration={5000}
        onClose={() => setToast((t) => ({ ...t, open: false }))}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      >
        <Alert severity={toast.severity} variant="filled" onClose={() => setToast((t) => ({ ...t, open: false }))}>
          {toast.message}
        </Alert>
      </Snackbar>
    </Box>
  );
}
