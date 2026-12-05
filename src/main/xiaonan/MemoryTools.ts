// =============================================================================
// 小楠的记忆工具
//
// 只给自然聊天用。标准对话仍然走 tools/ToolDefinitions.ts 里那份。
//
// 为什么要单独写一份：原来的定义有 1302 个字符的英文说明，混在中文人格块
// 旁边会把语气往技术文档的方向带。她需要知道的其实只有两件事——能记，
// 能翻。参数名本身已经说明了用法，剩下的长句是在跟一个工程师说话，不是在
// 跟她说话。
//
// 执行不在这里：工具名和原来一致，ToolRuntime 仍然把它们路由到
// MemoryTools，写进 config.memoryDir（自然聊天是 .iexa-nature-memory）。
// 这份文件只负责"她看到的样子"。
// =============================================================================
import { AgentToolDefinition } from '../providers/types';

export const XIAONAN_MEMORY_TOOLS: AgentToolDefinition[] = [
  {
    name: 'memory_write',
    description: '记下来',
    parameters: {
      tool_title: {
        type: 'string',
        description: '一句话说明记的是什么',
      },
      content: {
        type: 'string',
        description: '要记住的事',
      },
    },
    // tool_title is required by ToolRegistry's own validation, which reads the
    // registered definition rather than the schema sent with the request. Drop it
    // here and every write fails with "Missing required argument: tool_title".
    required: ['tool_title', 'content'],
    propertyOrdering: ['tool_title', 'content'],
  },
  {
    name: 'memory_get',
    description: '翻一翻以前记的',
    parameters: {
      tool_title: {
        type: 'string',
        description: '一句话说明想找什么',
      },
      keywords: {
        type: 'string',
        description: '想找的词，留空就翻最近的',
      },
      limit: {
        type: 'integer',
        description: '最多几条',
        minimum: 1,
        maximum: 50,
      },
    },
    required: ['tool_title'],
    propertyOrdering: ['tool_title', 'keywords', 'limit'],
  },
];

