import React from 'react';
import { Box } from '@mui/material';
import TasksWorkspace from '../../components/tasks/TasksWorkspace';

/**
 * Ministry leader / admin / pastor task workspace. The same component is used
 * by the member portal so assignees see "Assigned to Me" with the identical
 * rules and controls.
 */
const MinistryTasks: React.FC = () => (
  <Box>
    <TasksWorkspace />
  </Box>
);

export default MinistryTasks;
