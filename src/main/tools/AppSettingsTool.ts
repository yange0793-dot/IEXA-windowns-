import { AgentToolDefinition } from '../providers/types';

export const appSettingsToolDefinition: AgentToolDefinition = {
  name: 'app_settings',
  description: 'Read iExA application settings and effective context capacity, or update context compaction settings requested by the user. Works without an opened project. Returns saved values and the effective window; changes apply from the next user turn. This changes the application budget, not the upstream model capacity.',
  parameters: {
    tool_title: { type: 'string', description: 'Short description of the settings check or change.' },
    action: { type: 'string', description: 'Read current settings or save the requested change.', enumValues: ['get', 'update'] },
    contextCompactionLimit: { type: 'integer', description: 'Context budget in tokens, 128000 to 10000000; 1000000 means 1M. Use 0 for automatic model capacity. Omit to retain the current setting.' },
    compactionThresholdPercent: { type: 'integer', description: 'Compaction trigger from 50 to 100 percent. Use 0 for the default 80 percent. Omit to retain the current setting.' },
  },
  required: ['tool_title', 'action'],
  propertyOrdering: ['tool_title', 'action', 'contextCompactionLimit', 'compactionThresholdPercent'],
};
