import api from './api';

/**
 * Member-facing engagement APIs: prayer wall, ministry groups, sermon library,
 * and the opt-in church directory. All are tenant-scoped on the server and
 * built on the shared axios client (Bearer token + X-Tenant-ID headers).
 */

export interface PrayerUpdate {
  id: string;
  body: string;
  authorName?: string | null;
  createdAt: string;
}

export interface PrayerRequest {
  id: string;
  requesterName: string;
  request: string;
  category: string;
  status: string;
  isPrivate?: boolean;
  createdAt: string;
  updatedAt?: string | null;
  answeredAt?: string | null;
  updates?: PrayerUpdate[];
}

export interface PrayerFeed {
  mine: PrayerRequest[];
  wall: PrayerRequest[];
}

export interface MemberGroup {
  id: string;
  name: string;
  type?: string;
  description?: string;
  leaderName?: string;
  meetingDay?: string;
  meetingDays?: string[];
  meetingTime?: string;
  location?: string;
  memberCount: number;
  joined: boolean;
  canJoin?: boolean;
  canRequest?: boolean;
  requestPending?: boolean;
  kind?: string;
}

export interface Sermon {
  id: string;
  title: string;
  speaker?: string;
  seriesName?: string;
  description?: string;
  scripture?: string;
  videoUrl?: string;
  audioUrl?: string;
  notesUrl?: string;
  thumbnailUrl?: string;
  date?: string;
  durationMinutes?: number;
  tags?: string;
}

export interface DirectoryEntry {
  id: string;
  name: string;
  photoUrl?: string | null;
  hasPhoto?: boolean;
  occupation?: string | null;
  phone?: string | null;
  email?: string | null;
}

export interface DirectoryPreferences {
  hasProfile: boolean;
  directoryOptIn: boolean;
  directoryShowPhone: boolean;
  directoryShowEmail: boolean;
}

export const memberEngagementService = {
  // Prayer
  getPrayers: async (): Promise<PrayerFeed> => {
    const res = await api.get<PrayerFeed>('/member/prayers');
    return res.data;
  },
  submitPrayer: async (payload: {
    request: string;
    category?: string;
    isPrivate?: boolean;
    anonymous?: boolean;
  }): Promise<PrayerRequest> => {
    const res = await api.post<PrayerRequest>('/member/prayers', payload);
    return res.data;
  },
  editPrayer: async (
    id: string,
    payload: { request?: string; category?: string; isPrivate?: boolean; anonymous?: boolean },
  ): Promise<PrayerRequest> => {
    const res = await api.put<PrayerRequest>(`/member/prayers/${encodeURIComponent(id)}`, payload);
    return res.data;
  },
  deletePrayer: async (id: string): Promise<void> => {
    await api.delete(`/member/prayers/${encodeURIComponent(id)}`);
  },
  markPrayerAnswered: async (id: string): Promise<PrayerRequest> => {
    const res = await api.patch<PrayerRequest>(`/member/prayers/${encodeURIComponent(id)}/status`, { status: 'answered' });
    return res.data;
  },
  addPrayerUpdate: async (id: string, body: string): Promise<PrayerUpdate> => {
    const res = await api.post<PrayerUpdate>(`/member/prayers/${encodeURIComponent(id)}/updates`, { body });
    return res.data;
  },

  // Groups
  getGroups: async (): Promise<MemberGroup[]> => {
    const res = await api.get<MemberGroup[]>('/member/groups');
    return res.data;
  },
  joinGroup: async (id: string) => {
    const res = await api.post(`/member/groups/${id}/join`);
    return res.data;
  },
  leaveGroup: async (id: string) => {
    const res = await api.post(`/member/groups/${id}/leave`);
    return res.data;
  },
  // Sermons
  getSermons: async (): Promise<Sermon[]> => {
    const res = await api.get<{ data: Sermon[] }>('/member/sermons');
    return res.data.data || [];
  },

  // Directory
  getDirectory: async (): Promise<DirectoryEntry[]> => {
    const res = await api.get<{ data: DirectoryEntry[] }>('/member/directory');
    return res.data.data || [];
  },
  getDirectoryPreferences: async (): Promise<DirectoryPreferences> => {
    const res = await api.get<DirectoryPreferences>('/member/directory/preferences');
    return res.data;
  },
  updateDirectoryPreferences: async (payload: {
    directoryOptIn?: boolean;
    directoryShowPhone?: boolean;
    directoryShowEmail?: boolean;
  }) => {
    const res = await api.put('/member/directory/preferences', payload);
    return res.data;
  },
};

export default memberEngagementService;
