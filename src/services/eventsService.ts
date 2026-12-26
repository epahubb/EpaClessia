import api from './api';

export interface MemberEvent {
  id: string;
  tenantId: string;
  title: string;
  description: string | null;
  location: string | null;
  startTime: string;
  endTime: string | null;
  category: string;
  capacity: number | null;
  requiresRegistration: boolean | number | null;
  imageUrl?: string | null;
  registeredCount: number;
  spotsLeft: number | null;
  myStatus: 'registered' | 'checked_in' | 'checked_out' | 'cancelled' | null;
  myAttendanceId: number | null;
  status?: string;
  isCancelled?: boolean;
  scopeName?: string | null;
}

export interface EventsResponse {
  data: MemberEvent[];
}

export interface RegisterResponse {
  success: boolean;
  alreadyRegistered?: boolean;
  attendanceId?: number;
}

export interface CheckInResponse {
  success: boolean;
  checkInCode: string;
  alreadyCheckedIn?: boolean;
  attendanceId?: number;
}

export const eventsService = {
  async getEvents(): Promise<EventsResponse> {
    const { data } = await api.get('/member/events');
    return data;
  },
  async register(eventId: string): Promise<RegisterResponse> {
    const { data } = await api.post(`/member/events/${eventId}/register`);
    return data;
  },
  async cancel(eventId: string): Promise<{ success: boolean }> {
    const { data } = await api.post(`/member/events/${eventId}/cancel`);
    return data;
  },
  /** Self check-in is disabled; kept only so stale callers fail loudly. */
  async checkIn(_eventId: string): Promise<CheckInResponse> {
    throw new Error('Self check-in is no longer available. A leader will mark attendance at the event.');
  },
};

export default eventsService;
