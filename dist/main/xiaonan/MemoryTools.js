"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.XIAONAN_MEMORY_TOOLS = void 0;
exports.XIAONAN_MEMORY_TOOLS = [
    {
        name: 'memory_write',
        description: '记下来',
        parameters: {
            content: {
                type: 'string',
                description: '要记住的事',
            },
        },
        required: ['content'],
        propertyOrdering: ['content'],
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
//# sourceMappingURL=MemoryTools.js.map