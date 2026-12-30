import { Router, Response, NextFunction } from 'express';
import { randomUUID } from 'node:crypto';
import db from '../lib/db';
import type { AuthRequest } from '../middleware/auth';
import { ministryRoster } from '../lib/ministryRoster';
import { sendPushToUser, dueDatePhrase } from '../lib/push';

/**
 * Cross-portal task workspace.
 *
 * Tasks belong to a ministry but are visible to the member they are assigned
 * to in their own account. Access rules enforced here (never trusted from the
 * browser):
 *  - Only the creator, a pastor or a church admin may edit, reassign or delete.
 *  - The assignee may update status and write a report/comment.
 *  - Completed tasks are locked until the creator / pastor / admin reopens them.
 */
const router = Router();

type Actor = {
  uid: string;
  name: string;
  role: string;
  tenantId: string;
  memberId: string | null;
  privileged: boolean;
};

const PRIVILEGED = new Set(['SUPER_ADMIN', 'CHURCH_ADMIN', 'PASTOR']);
const LEADER_ROLES = new Set(['MINISTRY_LEADER', 'CHURCH_ADMIN', 'PASTOR', 'SUPER_ADMIN']);
const PRIORITIES = new Set(['low', 'medium', 'high']);
const STATUSES = new Set(['todo', 'in_progress', 'done']);

const genId = (prefix: string) => `${prefix}_${randomUUID()}`;
const actorOf = (req: AuthRequest): Actor => (req as any).actor;
const fullName = (m: any) => `${m?.firstName || ''} ${m?.lastName || ''}`.trim() || m?.name || m?.email || 'Member';

async function resolveActor(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const dbUser = await db('users').where({ uid: req.user?.uid }).first();
    if (!dbUser) return res.status(401).json({ error: 'User not found' });
    let tenantId = dbUser.tenantId;
    if (dbUser.role === 'SUPER_ADMIN' && req.query.tenantId) tenantId = String(req.query.tenantId);
    if (!tenantId) return res.status(400).json({ error: 'No church is associated with this account.' });

    let memberRecord: any = null;
    if (dbUser.memberId) {
      memberRecord = await db('members').where({ id: dbUser.memberId, tenantId }).first().catch(() => null);
    }
    if (!memberRecord) {
      memberRecord = await db('members').where({ tenantId, portalUserUid: dbUser.uid }).first().catch(() => null);
    }
    if (!memberRecord && dbUser.email) {
      memberRecord = await db('members').where({ tenantId }).whereRaw('lower(email) = ?', [String(dbUser.email).toLowerCase()]).first().catch(() => null);
      if (memberRecord) await db('users').where({ uid: dbUser.uid }).update({ memberId: memberRecord.id }).catch(() => undefined);
    }

    (req as any).dbUser = dbUser;
    (req as any).tenantId = tenantId;
    (req as any).actor = {
      uid: String(dbUser.uid),
      name: String(dbUser.name || dbUser.email || 'Church account'),
      role: String(dbUser.role || ''),
      tenantId: String(tenantId),
      memberId: memberRecord?.id ? String(memberRecord.id) : null,
      privileged: PRIVILEGED.has(String(dbUser.role || '')),
    } as Actor;
    next();
  } catch (error) {
    console.error('Task context error:', error);
    res.status(500).json({ error: 'Could not resolve your account for tasks.' });
  }
}

router.use(resolveActor);

async function ledMinistryIds(actor: Actor): Promise<string[]> {
  if (actor.privileged) {
    const rows = await db('ministries').where({ tenantId: actor.tenantId }).select('id');
    return rows.map((r: any) => String(r.id));
  }
  const rows = await db('ministries').where({ tenantId: actor.tenantId, leaderId: actor.uid }).select('id');
  return rows.map((r: any) => String(r.id));
}

async function findLinkedUser(member: any, tenantId: string): Promise<any | null> {
  const clauses: any[] = [];
  if (member.portalUserUid) clauses.push(['uid', member.portalUserUid]);
  if (member.id) clauses.push(['memberId', member.id]);
  if (member.email) clauses.push(['emailLower', String(member.email).toLowerCase()]);
  if (!clauses.length) return null;
  let query = db('users').where({ tenantId });
  // Include active accounts only; a suspended account cannot sign in to see tasks.
  query = query.where(function () {
    this.whereNull('status').orWhere('status', 'active');
  });
  query = query.where(function () {
    if (member.id) this.where('memberId', member.id);
    if (member.portalUserUid) this.orWhere('uid', member.portalUserUid);
    if (member.email) this.orWhereRaw('lower(email) = ?', [String(member.email).toLowerCase()]);
  });
  return query.orderBy('createdAt', 'asc').first().catch(() => null);
}

function isAssignee(actor: Actor, task: any): boolean {
  if (task.assigneeId && String(task.assigneeId) === actor.uid) return true;
  if (actor.memberId && task.assigneeMemberId && String(task.assigneeMemberId) === actor.memberId) return true;
  // Legacy rows stored a member id in assigneeId.
  if (actor.memberId && task.assigneeId && String(task.assigneeId) === actor.memberId) return true;
  return false;
}

function canManage(actor: Actor, task: any): boolean {
  return actor.privileged || String(task.createdBy || '') === actor.uid;
}

function decorate(actor: Actor, task: any, ministry?: any, now = new Date()) {
  const assignee = isAssignee(actor, task);
  const manager = canManage(actor, task);
  const locked = task.status === 'done';
  const due = task.dueDate ? new Date(task.dueDate) : null;
  const isOverdue = Boolean(due && !locked && due.getTime() < now.getTime());
  return {
    ...task,
    ministryName: ministry?.name || null,
    assigneeName: task.assigneeName || null,
    isOverdue,
    isAssignee: assignee,
    isCreator: String(task.createdBy || '') === actor.uid,
    locked,
    canEdit: manager && !locked,
    canDelete: manager && !locked,
    canReassign: manager && !locked,
    canUpdateStatus: assignee && !locked,
    canReopen: manager && locked,
    canComment: assignee || manager,
  };
}

function canViewInScope(actor: Actor, task: any, ledIds: string[]): boolean {
  return (
    actor.privileged ||
    String(task.createdBy || '') === actor.uid ||
    isAssignee(actor, task) ||
    (task.ministryId && ledIds.includes(String(task.ministryId)))
  );
}

/* ------------------------------------------------------------------ */
/* Task metadata: ministries the caller can assign in, and members     */
/* ------------------------------------------------------------------ */

router.get('/ministries', async (req: AuthRequest, res: Response) => {
  try {
    const actor = actorOf(req);
    if (!LEADER_ROLES.has(actor.role)) return res.json({ data: [] });
    let query = db('ministries').where({ tenantId: actor.tenantId });
    if (!actor.privileged) query = query.where({ leaderId: actor.uid });
    const rows = await query.orderBy('name', 'asc');
    res.json({ data: rows.map((r: any) => ({ id: r.id, name: r.name, type: r.type || 'ministry' })) });
  } catch (error) {
    console.error('GET /tasks/ministries error:', error);
    res.status(500).json({ error: 'Could not load ministries for tasks.' });
  }
});

router.get('/assignable-members', async (req: AuthRequest, res: Response) => {
  try {
    const actor = actorOf(req);
    if (!LEADER_ROLES.has(actor.role)) return res.status(403).json({ error: 'Only leaders, pastors and admins can assign tasks.' });
    const ministryId = String(req.query.ministryId || '');
    if (!ministryId) return res.status(400).json({ error: 'Choose a ministry first.' });
    const ministry = await db('ministries').where({ id: ministryId, tenantId: actor.tenantId }).first();
    if (!ministry) return res.status(404).json({ error: 'Ministry not found.' });
    if (!actor.privileged && String(ministry.leaderId || '') !== actor.uid) {
      return res.status(403).json({ error: 'You do not lead this ministry.' });
    }

    const members = await ministryRoster(db, actor.tenantId, ministryId)
      .select(
        'm.id',
        'm.firstName',
        'm.lastName',
        'm.email',
        'm.membershipId',
        'm.membershipStatus',
        'm.portalUserUid',
      )
      .orderBy('m.lastName', 'asc')
      .orderBy('m.firstName', 'asc')
      .limit(5000);

    const active = (members as any[]).filter(
      (m) => !['deceased', 'transferred', 'visitor'].includes(String(m.membershipStatus || 'active')),
    );
    const users = await db('users')
      .where({ tenantId: actor.tenantId })
      .where(function () { this.whereNull('status').orWhere('status', 'active'); })
      .select('uid', 'name', 'email', 'memberId', 'role');

    const userIds = new Set(users.map((u: any) => String(u.uid)));
    const byMember = new Map<string, any>();
    const byEmail = new Map<string, any>();
    for (const u of users as any[]) {
      if (u.memberId) byMember.set(String(u.memberId), u);
      if (u.email) byEmail.set(String(u.email).toLowerCase(), u);
    }

    const data = active.map((m) => {
      const user =
        (m.portalUserUid && userIds.has(String(m.portalUserUid))
          ? users.find((u: any) => String(u.uid) === String(m.portalUserUid))
          : null) ||
        byMember.get(String(m.id)) ||
        (m.email ? byEmail.get(String(m.email).toLowerCase()) : null) ||
        null;
      return {
        id: m.id,
        name: fullName(m),
        membershipId: m.membershipId || null,
        relationship: 'member',
        hasAccount: Boolean(user),
        userId: user?.uid || null,
      };
    });

    res.json({ data, ministry: { id: ministry.id, name: ministry.name } });
  } catch (error) {
    console.error('GET /tasks/assignable-members error:', error);
    res.status(500).json({ error: 'Could not load the member list for this ministry.' });
  }
});

/* ------------------------------------------------------------------ */
/* List + counts for tabs                                              */
/* ------------------------------------------------------------------ */

router.get('/', async (req: AuthRequest, res: Response) => {
  try {
    const actor = actorOf(req);
    const ledIds = await ledMinistryIds(actor);
    const ministryFilter = req.query.ministryId ? String(req.query.ministryId) : '';
    const tab = String(req.query.tab || 'assigned_to_me');

    let query = db('ministry_tasks').where({ tenantId: actor.tenantId });
    if (ministryFilter) query = query.where({ ministryId: ministryFilter });

    if (!actor.privileged) {
      query = query.where(function () {
        this.where('createdBy', actor.uid).orWhere('assigneeId', actor.uid);
        if (actor.memberId) this.orWhere('assigneeMemberId', actor.memberId).orWhere('assigneeId', actor.memberId);
        if (ledIds.length) this.orWhereIn('ministryId', ledIds);
      });
    }

    const rows = await query.orderBy('createdAt', 'desc').limit(1000);
    const ministries = await db('ministries').where({ tenantId: actor.tenantId }).select('id', 'name');
    const ministryMap = new Map<string, any>((ministries as any[]).map((m) => [String(m.id), m]));

    const now = new Date();
    const decorated = (rows as any[]).map((t) => decorate(actor, t, ministryMap.get(String(t.ministryId)), now));

    const assignedToMe = decorated.filter((t) => t.isAssignee);
    const assignedByMe = decorated.filter((t) => t.isCreator);
    const overdue = decorated.filter((t) => t.isOverdue);

    let data = decorated;
    if (tab === 'assigned_by_me') data = assignedByMe;
    else if (tab === 'overdue') data = overdue;
    else if (tab === 'all') data = decorated;
    else data = assignedToMe;

    data = data.slice().sort((a, b) => {
      const ad = a.dueDate ? new Date(a.dueDate).getTime() : Number.MAX_SAFE_INTEGER;
      const bd = b.dueDate ? new Date(b.dueDate).getTime() : Number.MAX_SAFE_INTEGER;
      if (ad !== bd) return ad - bd;
      return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
    });

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      data,
      counts: {
        assignedToMe: assignedToMe.length,
        assignedByMe: assignedByMe.length,
        overdue: overdue.length,
      },
      canCreate: LEADER_ROLES.has(actor.role),
      role: actor.role,
    });
  } catch (error) {
    console.error('GET /tasks error:', error);
    res.status(500).json({ error: 'Could not load tasks.' });
  }
});

/* ------------------------------------------------------------------ */
/* Single task + comments                                              */
/* ------------------------------------------------------------------ */

router.get('/:id', async (req: AuthRequest, res: Response) => {
  try {
    const actor = actorOf(req);
    const task = await db('ministry_tasks').where({ id: req.params.id, tenantId: actor.tenantId }).first();
    if (!task) return res.status(404).json({ error: 'Task not found.' });
    const ledIds = await ledMinistryIds(actor);
    if (!canViewInScope(actor, task, ledIds)) return res.status(403).json({ error: 'You cannot view this task.' });
    const ministry = await db('ministries').where({ id: task.ministryId, tenantId: actor.tenantId }).first();
    const comments = await db('task_comments')
      .where({ tenantId: actor.tenantId, taskId: task.id })
      .orderBy('createdAt', 'asc');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ...decorate(actor, task, ministry), comments });
  } catch (error) {
    console.error('GET /tasks/:id error:', error);
    res.status(500).json({ error: 'Could not load this task.' });
  }
});

router.post('/:id/comments', async (req: AuthRequest, res: Response) => {
  try {
    const actor = actorOf(req);
    const task = await db('ministry_tasks').where({ id: req.params.id, tenantId: actor.tenantId }).first();
    if (!task) return res.status(404).json({ error: 'Task not found.' });
    if (!canViewInScope(actor, task, await ledMinistryIds(actor))) {
      return res.status(403).json({ error: 'You cannot comment on this task.' });
    }
    if (!isAssignee(actor, task) && !canManage(actor, task)) {
      return res.status(403).json({ error: 'Only the assignee, task creator, pastor or admin can comment.' });
    }
    if (task.status === 'done') {
      return res.status(409).json({ error: 'This task is done and locked. Reopen it before adding comments.' });
    }
    const body = String(req.body?.body ?? req.body?.message ?? '').trim();
    if (!body) return res.status(400).json({ error: 'Write a comment first.' });
    if (body.length > 2000) return res.status(400).json({ error: 'A comment cannot exceed 2,000 characters.' });
    const row = {
      id: genId('tcm'),
      tenantId: actor.tenantId,
      taskId: task.id,
      authorId: actor.uid,
      authorName: actor.name,
      authorRole: actor.role,
      body,
      createdAt: new Date(),
    };
    await db('task_comments').insert(row);
    await db('ministry_tasks').where({ id: task.id, tenantId: actor.tenantId }).update({ updatedAt: new Date() });
    const noticeBody = `${actor.name} commented: ${body.slice(0, 100)}${body.length > 100 ? '…' : ''}`;
    for (const target of [task.createdBy, task.assigneeId]) {
      if (target && String(target) !== actor.uid) {
        void sendPushToUser(String(target), { title: `Task comment: ${task.title}`, body: noticeBody, url: `/member/tasks?task=${encodeURIComponent(task.id)}`, taskId: task.id, tag: `task-${task.id}` }, actor.tenantId).catch(() => undefined);
      }
    }
    res.status(201).json(row);
  } catch (error) {
    console.error('POST /tasks/:id/comments error:', error);
    res.status(500).json({ error: 'Could not save this comment.' });
  }
});

/* ------------------------------------------------------------------ */
/* Create                                                              */
/* ------------------------------------------------------------------ */

router.post('/', async (req: AuthRequest, res: Response) => {
  try {
    const actor = actorOf(req);
    if (!LEADER_ROLES.has(actor.role)) return res.status(403).json({ error: 'Only ministry leaders, pastors and church admins can create tasks.' });
    const body = req.body || {};
    const ministryId = String(body.ministryId || '');
    if (!ministryId) return res.status(400).json({ error: 'Choose the ministry this task belongs to.' });
    const ministry = await db('ministries').where({ id: ministryId, tenantId: actor.tenantId }).first();
    if (!ministry) return res.status(404).json({ error: 'Ministry not found.' });
    if (!actor.privileged && String(ministry.leaderId || '') !== actor.uid) {
      return res.status(403).json({ error: 'You do not lead this ministry.' });
    }

    const title = String(body.title || '').trim();
    if (!title) return res.status(400).json({ error: 'Task title is required.' });
    if (title.length > 200) return res.status(400).json({ error: 'Task title cannot exceed 200 characters.' });
    const assigneeMemberId = String(body.assigneeMemberId || '');
    if (!assigneeMemberId) return res.status(400).json({ error: 'Choose a member from the assignee list.' });

    const member = await ministryRoster(db, actor.tenantId, ministryId).where('m.id', assigneeMemberId).first();
    if (!member) return res.status(400).json({ error: 'Choose a member of this ministry as the assignee.' });
    const linkedUser = await findLinkedUser(member, actor.tenantId);
    if (!linkedUser) {
      return res.status(400).json({
        error: 'This member does not have an active portal login yet. Give them portal access first so they can see the task in their own account.',
      });
    }

    let dueDate: Date | null = null;
    if (body.dueDate) {
      dueDate = new Date(body.dueDate);
      if (Number.isNaN(dueDate.getTime())) return res.status(400).json({ error: 'Choose a valid due date.' });
    }
    const priority = PRIORITIES.has(String(body.priority)) ? String(body.priority) : 'medium';
    const now = new Date();
    const record = {
      id: genId('task'),
      tenantId: actor.tenantId,
      ministryId,
      title,
      description: body.description ? String(body.description).trim() : null,
      assigneeId: linkedUser.uid,
      assigneeMemberId: member.id,
      assigneeName: fullName(member),
      status: 'todo',
      priority,
      dueDate,
      completedAt: null,
      completedBy: null,
      report: null,
      createdBy: actor.uid,
      createdByName: actor.name,
      createdAt: now,
      updatedAt: now,
    };
    await db('ministry_tasks').insert(record);

    const dueText = dueDatePhrase(dueDate);
    void sendPushToUser(
      linkedUser.uid,
      {
        title: `New Task: ${title}`,
        body: `${dueText.charAt(0).toUpperCase()}${dueText.slice(1)}. Assigned by ${actor.name}.`,
        url: `/member/tasks?task=${encodeURIComponent(record.id)}`,
        taskId: record.id,
        tag: `task-${record.id}`,
      },
      actor.tenantId,
    ).catch(() => undefined);

    res.status(201).json(decorate(actor, record, ministry));
  } catch (error) {
    console.error('POST /tasks error:', error);
    res.status(500).json({ error: 'Could not create this task.' });
  }
});

/* ------------------------------------------------------------------ */
/* Update / reassign / reopen / status + report                        */
/* ------------------------------------------------------------------ */

router.put('/:id', async (req: AuthRequest, res: Response) => {
  try {
    const actor = actorOf(req);
    const existing = await db('ministry_tasks').where({ id: req.params.id, tenantId: actor.tenantId }).first();
    if (!existing) return res.status(404).json({ error: 'Task not found.' });
    const body = req.body || {};
    const manager = canManage(actor, existing);
    const assignee = isAssignee(actor, existing);
    if (!manager && !assignee) return res.status(403).json({ error: 'You cannot update this task.' });

    const wantsReopen = existing.status === 'done' && body.status !== undefined && body.status !== 'done';
    if (existing.status === 'done' && !wantsReopen) {
      return res.status(409).json({
        error: canManage(actor, existing)
          ? 'This task is done and locked. Reopen it before making changes.'
          : 'This task is done and locked. Ask the leader to reopen it if more work is needed.',
      });
    }
    if (wantsReopen && !manager) {
      return res.status(403).json({ error: 'Only the task creator, a pastor or an admin can reopen a completed task.' });
    }

    const metadataFields = ['title', 'description', 'priority', 'dueDate', 'assigneeMemberId', 'ministryId'];
    const touchesMetadata = metadataFields.some((key) => key in body);
    if (touchesMetadata && !manager) {
      return res.status(403).json({ error: 'Only the task creator, a pastor or an admin can edit task details.' });
    }

    const patch: any = { updatedAt: new Date() };
    if ('title' in body) {
      const title = String(body.title ?? '').trim();
      if (!title) return res.status(400).json({ error: 'Task title is required.' });
      if (title.length > 200) return res.status(400).json({ error: 'Task title cannot exceed 200 characters.' });
      patch.title = title;
    }
    if ('description' in body) patch.description = body.description ? String(body.description).trim() : null;
    if ('priority' in body) {
      if (!PRIORITIES.has(String(body.priority))) return res.status(400).json({ error: 'Choose low, medium or high priority.' });
      patch.priority = String(body.priority);
    }
    if ('dueDate' in body) {
      if (!body.dueDate) patch.dueDate = null;
      else {
        const due = new Date(body.dueDate);
        if (Number.isNaN(due.getTime())) return res.status(400).json({ error: 'Choose a valid due date.' });
        patch.dueDate = due;
      }
    }
    if ('ministryId' in body) {
      const ministryId = String(body.ministryId || '');
      if (!ministryId) return res.status(400).json({ error: 'A task must belong to a ministry.' });
      const ministry = await db('ministries').where({ id: ministryId, tenantId: actor.tenantId }).first();
      if (!ministry) return res.status(400).json({ error: 'Ministry not found.' });
      if (!actor.privileged && String(ministry.leaderId || '') !== actor.uid) {
        return res.status(403).json({ error: 'You do not lead that ministry.' });
      }
      patch.ministryId = ministryId;
    }
    if ('report' in body) {
      if (!assignee && !manager) return res.status(403).json({ error: 'Only the assignee or a leader can write the task report.' });
      if (body.report !== null && typeof body.report !== 'string') return res.status(400).json({ error: 'Report must be text.' });
      const report = body.report === null || body.report === undefined ? null : String(body.report).trim() || null;
      if (report && report.length > 4000) return res.status(400).json({ error: 'The report cannot exceed 4,000 characters.' });
      patch.report = report;
    }

    let newAssigneeUser: any = null;
    if ('assigneeMemberId' in body) {
      const nextMemberId = String(body.assigneeMemberId || '');
      if (!nextMemberId) return res.status(400).json({ error: 'Choose an assignee from the list.' });
      if (nextMemberId !== String(existing.assigneeMemberId || '')) {
        const ministryId = patch.ministryId || existing.ministryId;
        const member = await ministryRoster(db, actor.tenantId, ministryId).where('m.id', nextMemberId).first();
        if (!member) return res.status(400).json({ error: 'Choose a member of this ministry as the assignee.' });
        const linkedUser = await findLinkedUser(member, actor.tenantId);
        if (!linkedUser) {
          return res.status(400).json({
            error: 'This member does not have an active portal login yet. Give them portal access first so they can see the task in their own account.',
          });
        }
        patch.assigneeId = linkedUser.uid;
        patch.assigneeMemberId = member.id;
        patch.assigneeName = fullName(member);
        newAssigneeUser = linkedUser;
      }
    }

    if ('status' in body) {
      const nextStatus = String(body.status);
      if (!STATUSES.has(nextStatus)) return res.status(400).json({ error: 'Choose To do, In progress or Done.' });
      patch.status = nextStatus;
      if (nextStatus === 'done' && existing.status !== 'done') {
        patch.completedAt = new Date();
        patch.completedBy = actor.uid;
      }
      if (nextStatus !== 'done' && existing.status === 'done') {
        patch.completedAt = null;
        patch.completedBy = null;
        patch.reopenedAt = new Date();
      }
      if (nextStatus !== 'done' && existing.status !== 'done') {
        patch.completedAt = null;
      }
    }

    if (Object.keys(patch).length === 1) return res.status(400).json({ error: 'No task changes were supplied.' });
    await db('ministry_tasks').where({ id: existing.id, tenantId: actor.tenantId }).update(patch);
    const updated = await db('ministry_tasks').where({ id: existing.id, tenantId: actor.tenantId }).first();

    if (newAssigneeUser) {
      const dueText = dueDatePhrase(updated.dueDate);
      void sendPushToUser(
        newAssigneeUser.uid,
        {
          title: `Task reassigned: ${updated.title}`,
          body: `${dueText.charAt(0).toUpperCase()}${dueText.slice(1)}. Assigned by ${actor.name}.`,
          url: `/member/tasks?task=${encodeURIComponent(updated.id)}`,
          taskId: updated.id,
          tag: `task-${updated.id}`,
        },
        actor.tenantId,
      ).catch(() => undefined);
    } else if ('status' in body || 'report' in body) {
      const recipient = actor.uid === String(updated.assigneeId || '') ? updated.createdBy : updated.assigneeId;
      if (recipient && String(recipient) !== actor.uid) {
        const statusLabel = String(updated.status || 'todo').replace('_', ' ');
        const reportNote = 'report' in body && body.report ? ' Report added.' : '';
        void sendPushToUser(
          String(recipient),
          {
            title: `Task update: ${updated.title}`,
            body: `${actor.name} set the status to ${statusLabel}.${reportNote}`,
            url: `/member/tasks?task=${encodeURIComponent(updated.id)}`,
            taskId: updated.id,
            tag: `task-${updated.id}`,
          },
          actor.tenantId,
        ).catch(() => undefined);
      }
    }

    const ministry = await db('ministries').where({ id: updated.ministryId, tenantId: actor.tenantId }).first();
    res.json({ success: true, data: decorate(actor, updated, ministry) });
  } catch (error) {
    console.error('PUT /tasks/:id error:', error);
    res.status(500).json({ error: 'Could not update this task.' });
  }
});

router.delete('/:id', async (req: AuthRequest, res: Response) => {
  try {
    const actor = actorOf(req);
    const existing = await db('ministry_tasks').where({ id: req.params.id, tenantId: actor.tenantId }).first();
    if (!existing) return res.status(404).json({ error: 'Task not found.' });
    if (!canManage(actor, existing)) {
      return res.status(403).json({ error: 'Only the task creator, a pastor or an admin can delete this task.' });
    }
    if (existing.status === 'done') {
      return res.status(409).json({ error: 'Completed tasks are locked. Reopen the task before deleting it.' });
    }
    await db('task_comments').where({ tenantId: actor.tenantId, taskId: existing.id }).delete();
    await db('ministry_tasks').where({ id: existing.id, tenantId: actor.tenantId }).delete();
    for (const target of [existing.assigneeId, existing.createdBy]) {
      if (target && String(target) !== actor.uid) {
        void sendPushToUser(String(target), { title: `Task deleted: ${existing.title}`, body: `Deleted by ${actor.name}.`, url: '/member/tasks' }, actor.tenantId).catch(() => undefined);
      }
    }
    res.json({ success: true, message: 'The task was deleted.' });
  } catch (error) {
    console.error('DELETE /tasks/:id error:', error);
    res.status(500).json({ error: 'Could not delete this task.' });
  }
});

export default router;
