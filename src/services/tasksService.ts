import api from './api';

export interface TaskMinistry {
  id: string;
  name: string;
  type?: string;
}

export interface AssignableMember {
  id: string;
  name: string;
  membershipId?: string | null;
  hasAccount: boolean;
  userId?: string | null;
}

export interface TaskComment {
  id: string;
  authorId?: string | null;
  authorName?: string | null;
  authorRole?: string | null;
  body: string;
  createdAt: string;
}

export interface WorkspaceTask {
  id: string;
  tenantId: string;
  ministryId: string;
  ministryName?: string | null;
  title: string;
  description?: string | null;
  assigneeId?: string | null;
  assigneeMemberId?: string | null;
  assigneeName?: string | null;
  status: 'todo' | 'in_progress' | 'done' | string;
  priority: 'low' | 'medium' | 'high' | string;
  dueDate?: string | null;
  report?: string | null;
  completedAt?: string | null;
  completedBy?: string | null;
  reopenedAt?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  createdAt: string;
  updatedAt?: string | null;
  isOverdue?: boolean;
  isAssignee?: boolean;
  isCreator?: boolean;
  locked?: boolean;
  canEdit?: boolean;
  canDelete?: boolean;
  canReassign?: boolean;
  canUpdateStatus?: boolean;
  canReopen?: boolean;
  canComment?: boolean;
  comments?: TaskComment[];
}

export type TaskTab = 'assigned_to_me' | 'assigned_by_me' | 'overdue';

export const tasksService = {
  getMinistries: async (): Promise<TaskMinistry[]> => {
    const { data } = await api.get('/tasks/ministries');
    return data.data || [];
  },
  getAssignableMembers: async (ministryId: string): Promise<AssignableMember[]> => {
    const { data } = await api.get('/tasks/assignable-members', { params: { ministryId } });
    return data.data || [];
  },
  list: async (params: { tab?: TaskTab; ministryId?: string }) => {
    const { data } = await api.get('/tasks', { params });
    return data as {
      data: WorkspaceTask[];
      counts: { assignedToMe: number; assignedByMe: number; overdue: number };
      canCreate: boolean;
      role: string;
    };
  },
  get: async (id: string): Promise<WorkspaceTask> => {
    const { data } = await api.get(`/tasks/${encodeURIComponent(id)}`);
    return data;
  },
  create: async (payload: {
    ministryId: string;
    title: string;
    description?: string;
    assigneeMemberId: string;
    priority?: string;
    dueDate?: string | null;
  }): Promise<WorkspaceTask> => {
    const { data } = await api.post('/tasks', payload);
    return data;
  },
  update: async (id: string, payload: Record<string, unknown>): Promise<WorkspaceTask> => {
    const { data } = await api.put(`/tasks/${encodeURIComponent(id)}`, payload);
    return data.data || data;
  },
  remove: async (id: string): Promise<void> => {
    await api.delete(`/tasks/${encodeURIComponent(id)}`);
  },
  addComment: async (id: string, body: string): Promise<TaskComment> => {
    const { data } = await api.post(`/tasks/${encodeURIComponent(id)}/comments`, { body });
    return data;
  },
};

export default tasksService;
