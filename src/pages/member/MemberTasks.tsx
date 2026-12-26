import React from 'react';
import { Box } from '@mui/material';
import TasksWorkspace from '../../components/tasks/TasksWorkspace';

/**
 * Assignee task view inside the member's own account. A task assigned to this
 * member appears under "Assigned to Me", where they update status, write their
 * report and comment for the leader.
 */
const MemberTasks: React.FC = () => (
  <Box sx={{ p: { xs: 0, md: 0 } }}>
    <TasksWorkspace />
  </Box>
);

export default MemberTasks;
