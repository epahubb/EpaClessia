import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Box,
  CircularProgress,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material';
import { History } from 'lucide-react';
import memberAttendanceApi, { AttendanceHistoryRow } from '../../services/memberAttendanceApi';

/**
 * The member's own attendance history.
 *
 * Self check-in (QR scanning) has been removed: only church leaders record
 * attendance, by ticking names present on the event roll call. Members only
 * register/RSVP for events.
 */
export const MemberAttendance: React.FC = () => {
  const [history, setHistory] = useState<AttendanceHistoryRow[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(true);

  const loadHistory = useCallback(async () => {
    setLoadingHistory(true);
    try {
      setHistory(await memberAttendanceApi.getHistory({ limit: 50 }));
    } catch {
      setHistory([]);
    } finally {
      setLoadingHistory(false);
    }
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  return (
    <Box sx={{ p: { xs: 2, md: 3 } }}>
      <Box sx={{ mb: 3 }}>
        <Typography variant="h4" fontWeight={800} sx={{ letterSpacing: '-0.5px' }}>My attendance</Typography>
        <Typography variant="body2" color="text.secondary">
          Attendance is recorded by church leaders during services and events.
        </Typography>
      </Box>

      <Alert severity="info" sx={{ mb: 3 }}>
        To attend an event, open Events and tap <strong>Register / RSVP</strong>. Ushers and leaders will mark
        attendance at the service — there is no self check-in.
      </Alert>

      <Paper sx={{ borderRadius: 3, border: '1px solid', borderColor: 'divider' }}>
        <Box sx={{ p: 2.5 }}>
          <Typography variant="h6" fontWeight={700}>Attendance history</Typography>
        </Box>
        {loadingHistory ? (
          <Box sx={{ display: 'flex', justifyContent: 'center', p: 5 }}><CircularProgress /></Box>
        ) : history.length === 0 ? (
          <Box sx={{ textAlign: 'center', p: 5, color: 'text.secondary' }}>
            <History size={40} />
            <Typography sx={{ mt: 1 }}>No attendance recorded yet.</Typography>
          </Box>
        ) : (
          <TableContainer>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell sx={{ fontWeight: 700 }}>Service / Event</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>When</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Recorded by</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {history.map((h, i) => (
                  <TableRow key={`${h.eventId || i}-${i}`} hover>
                    <TableCell>{h.eventName || 'Service'}</TableCell>
                    <TableCell>
                      {h.checkInAt || h.date ? new Date((h.checkInAt || h.date) as string).toLocaleString() : '-'}
                    </TableCell>
                    <TableCell>{String(h.method || 'leader').replaceAll('_', ' ')}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </Paper>
    </Box>
  );
};

export default MemberAttendance;
